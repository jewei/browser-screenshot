// The browser injects this function into the source tab's isolated world as source text.
// Keep it self-contained: it cannot use imports or variables from this module.
export async function pageTask(task, ...args) {
  const key = "__fullPageCapture";

  function beginPage() {
    globalThis[key]?.restore();
    const state = {
      x: scrollX,
      y: scrollY,
      url: location.href,
      images: [],
      style: document.createElement("style"),
    };
    state.style.textContent = `
      html, body { scroll-behavior: auto !important; scroll-snap-type: none !important; }
      /* Overlay scrollbars appear after each scroll and would repeat in every screen. */
      html { scrollbar-width: none !important; }
      *, *::before, *::after {
        animation-play-state: paused !important;
        transition: none !important;
        caret-color: transparent !important;
      }
      [data-full-page-sticky] { position: relative !important; inset: auto !important; }
      [data-full-page-fixed] { opacity: 0 !important; }
    `;
    state.style.dataset.fullPageCapture = "";
    document.documentElement.append(state.style);
    state.restore = () => {
      clearTimeout(state.timer);
      for (const [image, loading] of state.images) {
        if (loading === null) image.removeAttribute("loading");
        else image.setAttribute("loading", loading);
      }
      for (const element of document.querySelectorAll("[data-full-page-sticky], [data-full-page-fixed]")) {
        element.removeAttribute("data-full-page-sticky");
        element.removeAttribute("data-full-page-fixed");
      }
      scrollTo({ left: state.x, top: state.y, behavior: "instant" });
      state.style.remove();
      delete globalThis[key];
    };
    // Cleanup still runs if the browser stops the extension before capture ends.
    state.timer = setTimeout(state.restore, 120_000);
    globalThis[key] = state;
    return { url: location.href, title: document.title };
  }

  function measure() {
    const root = document.documentElement;
    return {
      height: Math.max(root.scrollHeight, document.body?.scrollHeight || 0),
      width: Math.max(root.scrollWidth, document.body?.scrollWidth || 0),
      // The client size excludes scrollbars. The window size includes them, as tab captures do.
      viewport: root.clientHeight,
      viewportWidth: root.clientWidth,
      windowWidth: innerWidth,
      windowHeight: innerHeight,
      x: scrollX,
      y: scrollY,
    };
  }

  async function scrollPage(x, y, loadImages) {
    const state = globalThis[key];
    if (!state || state.url !== location.href) throw new Error("The page changed during capture.");
    if (loadImages) {
      for (const image of document.images) {
        if (image.getAttribute("loading") === "lazy") {
          state.images.push([image, image.getAttribute("loading")]);
          image.loading = "eager";
        }
      }
    }
    scrollTo({ left: x, top: y, behavior: "instant" });
    await new Promise((resolve) => setTimeout(resolve, 160));
    return measure();
  }

  async function settlePage() {
    if (!globalThis[key]) throw new Error("Page preparation expired. Try again.");
    const tasks = [...document.images].map((image) => image.decode().catch(() => {}));
    tasks.push(document.fonts.ready);
    let timer;
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise((resolve) => { timer = setTimeout(resolve, 3000); }),
    ]);
    clearTimeout(timer);
    scrollTo({ left: 0, top: 0, behavior: "instant" });
    await new Promise((resolve) => setTimeout(resolve, 250));
    return {
      url: location.href,
      title: document.title,
      incompleteImages: [...document.images].filter((image) => !image.complete || !image.naturalWidth).length,
      size: measure(),
    };
  }

  function restorePage() {
    globalThis[key]?.restore();
  }

  // Keep each fixed or sticky element at one place in the stitched PNG.
  function pinLayers(hideFixed) {
    if (!globalThis[key]) throw new Error("Page preparation expired. Try again.");
    for (const element of document.querySelectorAll("body *")) {
      const { position } = getComputedStyle(element);
      if (position === "sticky") element.setAttribute("data-full-page-sticky", "");
      else if (position === "fixed" && hideFixed) element.setAttribute("data-full-page-fixed", "");
    }
  }

  const tasks = { beginPage, scrollPage, settlePage, restorePage, pinLayers };
  // Return errors as values. Browsers differ in how they report exceptions from injected functions.
  try {
    if (!Object.hasOwn(tasks, task)) throw new Error(`Unknown page task: ${task}`);
    return { value: await tasks[task](...args) };
  } catch (error) {
    return { error: error?.message || String(error) };
  }
}
