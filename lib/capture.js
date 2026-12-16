import { pageTask } from "./page.js";
import { captureBounds, isCapturableUrl, LIMITS, pngBlob, screenshotFilename } from "./shared.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function captureFullPage(tabId, { loadImages = true, onProgress = async () => {} } = {}) {
  let prepared = false;
  let lastShot = 0;

  async function withTimeout(promise) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("The page did not respond. Reload it and try again.")), LIMITS.commandTimeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function run(task, ...args) {
    const [injection] = await withTimeout(chrome.scripting.executeScript({ target: { tabId }, func: pageTask, args: [task, ...args] }));
    const outcome = injection?.result;
    if (!outcome) throw new Error(injection?.error?.message || "The page did not respond. Reload it and try again.");
    if ("error" in outcome) throw new Error(outcome.error);
    return outcome.value;
  }

  async function visibleTab() {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active) throw new Error("Keep the page in view until capture ends, then try again.");
    return tab;
  }

  // Capture the visible part of the tab. Returns the image and its pixels per CSS pixel.
  async function shoot(page) {
    const { windowId } = await visibleTab();
    for (let attempt = 0; ; attempt++) {
      // Chrome allows about two visible-tab captures each second.
      await sleep(lastShot + LIMITS.captureInterval - Date.now());
      lastShot = Date.now();
      try {
        const url = await withTimeout(chrome.tabs.captureVisibleTab(windowId, { format: "png" }));
        // A tab switch during the capture call would put another page in the image.
        await visibleTab();
        const bitmap = await createImageBitmap(pngBlob(url.slice(url.indexOf(",") + 1)));
        const ratio = bitmap.width / page.windowWidth;
        // Device emulation in developer tools makes the page view differ from the browser's view.
        if (Math.abs(bitmap.height / ratio - page.windowHeight) > 2) {
          bitmap.close();
          throw new Error("The page view does not match the browser window. Turn off device emulation in developer tools and try again.");
        }
        return { bitmap, ratio };
      } catch (error) {
        if (attempt > 0 || !/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(error.message)) throw error;
        await sleep(1000);
      }
    }
  }

  try {
    await onProgress("Connecting to the page", 5);
    const tab = await visibleTab();
    if (!isCapturableUrl(tab.url)) {
      throw new Error("Open an HTTP or HTTPS website to capture it. Browser settings pages cannot be captured.");
    }
    const original = await run("beginPage");
    prepared = true;
    const deadline = Date.now() + LIMITS.prepareTimeout;
    let page = await run("scrollPage", 0, 0, loadImages);
    // Zoom and display scaling set the capture density, so measure it.
    const sample = await shoot(page);
    const pixelRatio = sample.ratio;
    sample.bitmap.close();
    captureBounds(page, pixelRatio);
    if (loadImages) {
      let stableBottom = 0;
      let finished = false;
      for (let step = 0; step < LIMITS.maxScrollSteps && Date.now() < deadline; step++) {
        const bottom = Math.max(0, page.height - page.viewport);
        const nextY = Math.min(page.y + Math.max(200, page.viewport * 0.8), bottom);
        const previousHeight = page.height;
        page = await run("scrollPage", 0, nextY, true);
        // Stop at the PNG height limit. Feeds can keep growing as they scroll.
        const { height: limit } = captureBounds(page, pixelRatio);
        if (limit < Math.ceil(page.height) && page.y + page.viewport >= limit) { finished = true; break; }
        await onProgress("Loading page images", 10 + Math.round(55 * Math.min(1, (page.y + page.viewport) / page.height)));
        stableBottom = page.y + page.viewport >= page.height - 2 && page.height === previousHeight ? stableBottom + 1 : 0;
        if (stableBottom >= 3) { finished = true; break; }
      }
      if (!finished) {
        throw new Error("The page keeps growing or is too long to prepare. Turn off 'Load page images' to capture its current content.");
      }
    }
    await onProgress("Preparing the full page", 72);
    const details = await run("settlePage");
    if (details.url !== original.url) throw new Error("The page changed during capture. Try again.");
    const clip = captureBounds(details.size, pixelRatio);
    // Capture one viewport at a time, so virtual lists, such as X replies, render each row.
    const ratio = pixelRatio * clip.scale;
    const canvas = new OffscreenCanvas(Math.round(clip.width * ratio), Math.round(clip.height * ratio));
    const context = canvas.getContext("2d");
    context.imageSmoothingQuality = "high";
    let tile = 0;
    for (let top = 0; top < clip.height;) {
      let rowHeight = 0;
      for (let left = 0; left < clip.width; tile++) {
        await run("pinLayers", tile > 0);
        page = await run("scrollPage", left, top, false);
        if (page.y > top || page.y + page.viewport <= top || page.x > left || page.x + page.viewportWidth <= left) {
          throw new Error("The page changed during capture. Try again.");
        }
        const height = Math.min(page.y + page.viewport, clip.height) - top;
        const width = Math.min(page.x + page.viewportWidth, clip.width) - left;
        const shot = await shoot(page);
        const x = Math.round(left * ratio);
        const y = Math.round(top * ratio);
        context.drawImage(
          shot.bitmap,
          (left - page.x) * shot.ratio, (top - page.y) * shot.ratio, width * shot.ratio, height * shot.ratio,
          x, y, Math.round((left + width) * ratio) - x, Math.round((top + height) * ratio) - y,
        );
        shot.bitmap.close();
        left += width;
        rowHeight = height;
      }
      top += rowHeight;
      await onProgress("Capturing the PNG", 75 + Math.round(20 * top / clip.height));
    }
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return {
      id: crypto.randomUUID(),
      url: details.url,
      title: details.title,
      incompleteImages: details.incompleteImages,
      width: canvas.width,
      height: canvas.height,
      pixelRatio: canvas.width / clip.width,
      pageWidth: clip.width,
      pageHeight: clip.height,
      scaledDown: clip.scale < 1,
      truncated: clip.height < Math.ceil(details.size.height),
      createdAt: new Date().toISOString(),
      filename: screenshotFilename(details.url),
      blob,
      bytes: blob.size,
    };
  } finally {
    if (prepared) {
      try { await run("restorePage"); } catch { /* The page closed. Its own timer restores it if it is still open. */ }
    }
  }
}
