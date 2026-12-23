import {
  FILE_PREVIEW_RESTORE_SCROLL_METHOD,
  FILE_PREVIEW_SCROLL_METHOD,
  FILE_PREVIEW_SCROLL_RESTORED_METHOD,
} from "./protocol.ts";

const host = window.parent;
if (host !== window) {
  let frame = 0;
  const report = () =>
    host.postMessage(
      {
        jsonrpc: "2.0",
        method: FILE_PREVIEW_SCROLL_METHOD,
        params: { x: scrollX, y: scrollY },
      },
      "*",
    );
  window.addEventListener(
    "scroll",
    () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        report();
      });
    },
    { passive: true },
  );

  // A page can load before its frame has a size, when there is nothing to scroll.
  const restore = (x, y) => {
    if (innerHeight === 0) {
      window.addEventListener("resize", () => restore(x, y), { once: true });
      return;
    }
    window.scrollTo({ left: x, top: y, behavior: "instant" });
    report();
    host.postMessage({ jsonrpc: "2.0", method: FILE_PREVIEW_SCROLL_RESTORED_METHOD }, "*");
  };

  window.addEventListener("message", ({ source, data }) => {
    if (
      source !== host ||
      data?.jsonrpc !== "2.0" ||
      data.method !== FILE_PREVIEW_RESTORE_SCROLL_METHOD
    )
      return;
    const { x, y } = data.params ?? {};
    if (typeof x !== "number" || typeof y !== "number") return;
    restore(x, y);
  });
}
