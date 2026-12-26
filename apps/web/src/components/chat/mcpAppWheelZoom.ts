const LINE_HEIGHT_PX = 16;

const zoomableFrames = new Map<HTMLIFrameElement, (deltaY: number) => void>();

/** How much of the frame is on screen, after every scroller around it has clipped it. */
function visibleArea(frame: HTMLIFrameElement, view: Window): number {
  let { left, top, right, bottom } = frame.getBoundingClientRect();
  const clip = (rect: { left: number; top: number; right: number; bottom: number }) => {
    left = Math.max(left, rect.left);
    top = Math.max(top, rect.top);
    right = Math.min(right, rect.right);
    bottom = Math.min(bottom, rect.bottom);
  };
  for (let parent = frame.parentElement; parent !== null; parent = parent.parentElement) {
    if (view.getComputedStyle(parent).overflowY !== "visible") clip(parent.getBoundingClientRect());
    // A full-screen app is in the top layer, which nothing further out clips.
    if (parent.matches(":popover-open")) break;
  }
  clip({ left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight });
  return Math.max(0, right - left) * Math.max(0, bottom - top);
}

function onWheel(event: WheelEvent) {
  if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0 || event.defaultPrevented) return;
  const view = event.currentTarget as Window;
  let largest = 0;
  let zoom: ((deltaY: number) => void) | undefined;
  for (const [frame, zoomFrame] of zoomableFrames) {
    if (frame.ownerDocument !== view.document) continue;
    const area = visibleArea(frame, view);
    if (area > largest) {
      largest = area;
      zoom = zoomFrame;
    }
  }
  if (zoom === undefined) return;
  event.preventDefault();
  zoom(
    event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * LINE_HEIGHT_PX : event.deltaY,
  );
}

/**
 * Sends Ctrl/Cmd+scroll and trackpad pinches made elsewhere in the window to the app, which only
 * sees the ones over its own frame. With several such apps on screen, the most visible one zooms.
 *
 * Attach only for apps that asked for it: a cancelable wheel listener makes the browser wait for
 * this page before every scroll.
 */
export function attachMcpAppWheelZoom(
  frame: HTMLIFrameElement,
  zoom: (deltaY: number) => void,
): () => void {
  const view = frame.ownerDocument.defaultView;
  if (view === null) return () => undefined;
  zoomableFrames.set(frame, zoom);
  // The browser keeps one registration of the shared listener per window.
  view.addEventListener("wheel", onWheel, { passive: false });
  return () => {
    zoomableFrames.delete(frame);
    const document = view.document;
    if (![...zoomableFrames.keys()].some((other) => other.ownerDocument === document)) {
      view.removeEventListener("wheel", onWheel);
    }
  };
}
