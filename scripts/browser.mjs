import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

export const root = fileURLToPath(new URL("../", import.meta.url));

async function bravePath() {
  const candidates = process.env.BRAVE_PATH ? [process.env.BRAVE_PATH] : {
    darwin: ["/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"],
    linux: ["/usr/bin/brave-browser", "/usr/bin/brave", "/opt/brave.com/brave/brave-browser"],
    win32: [
      path.join(process.env.PROGRAMFILES || "C:\\Program Files", "BraveSoftware/Brave-Browser/Application/brave.exe"),
      path.join(process.env.LOCALAPPDATA || "", "BraveSoftware/Brave-Browser/Application/brave.exe"),
    ],
  }[process.platform] || [];
  for (const candidate of candidates) {
    try { await access(candidate); return candidate; } catch { /* Try the next installation. */ }
  }
  throw new Error("Brave was not found. Set BRAVE_PATH to the Brave executable.");
}

export async function launchBrave({ headless = true, deviceScaleFactor = 1, viewport = { width: 1440, height: 900 } } = {}) {
  const executablePath = await bravePath();
  const profile = await mkdtemp(path.join(tmpdir(), "full-page-brave-"));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      executablePath,
      channel: "chromium",
      headless,
      // Use the real window size. The extension captures the browser's view, which ignores viewport emulation.
      viewport: null,
      acceptDownloads: true,
      // Keep scrollbars visible, as users see them, so captures prove they leave them out.
      ignoreDefaultArgs: ["--disable-extensions", "--hide-scrollbars"],
      args: [
        `--disable-extensions-except=${root}`,
        `--load-extension=${root}`,
        "--no-first-run",
        "--no-default-browser-check",
        `--window-size=${viewport.width},${viewport.height}`,
        `--force-device-scale-factor=${deviceScaleFactor}`,
        // Allow the Extensions protocol domain, which clicks the toolbar button like a user.
        "--enable-unsafe-extension-debugging",
        "--remote-debugging-port=0",
      ],
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15_000 });
    const extensionId = new URL(worker.url()).host;
    // Grow the window by its toolbar height, so the page view has the requested size.
    const page = context.pages()[0] || await context.newPage();
    const session = await context.newCDPSession(page);
    const { windowId, bounds } = await session.send("Browser.getWindowForTarget");
    const inner = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await session.send("Browser.setWindowBounds", {
      windowId,
      bounds: { width: bounds.width + viewport.width - inner.width, height: bounds.height + viewport.height - inner.height },
    });
    await session.detach();
    const [port, browserPath] = (await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).trim().split("\n");
    const socket = new WebSocket(`ws://127.0.0.1:${port}${browserPath}`);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let lastId = 0;
    const pending = new Map();
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
      else request.resolve(message.result);
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++lastId;
      pending.set(id, { method, resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
    return {
      context,
      worker,
      extensionId,
      // Click the toolbar button for a page. This grants activeTab for that tab, as a real click does.
      async clickAction(page) {
        await page.bringToFront();
        const { targetInfos } = await send("Target.getTargets", { filter: [{ type: "tab" }] });
        const tabs = targetInfos.filter((target) => target.url === page.url());
        if (tabs.length !== 1) throw new Error(`Expected one tab at ${page.url()}, found ${tabs.length}.`);
        await send("Extensions.triggerAction", { id: extensionId, targetId: tabs[0].targetId });
      },
      async close() {
        socket.close();
        await context.close();
        await rm(profile, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
    throw error;
  }
}
