// [RECRIADO] Landscape-only page on portrait phones (as EK's GameApp stage): a touch-first device held upright gets the whole page turned
// 90 degrees clockwise (html.pb-rotated, index.html), so the game, HUD, touch controls and lobby keep their landscape layout.
// Code that sizes or hit-tests by hand reads the page's own (landscape) size and coordinates here instead of window.innerWidth /
// clientX: under the rotation, screen x runs down the page and screen y runs right to left.

const coarse = typeof matchMedia !== "undefined" ? matchMedia("(pointer: coarse)") : null;

export const isRotated = (): boolean => !!coarse?.matches && window.innerHeight > window.innerWidth;
/** page width / height (landscape when rotated) */
export const viewW = (): number => (isRotated() ? window.innerHeight : window.innerWidth);
export const viewH = (): number => (isRotated() ? window.innerWidth : window.innerHeight);

/** screen (client) point -> page point */
export function toPage(clientX: number, clientY: number): { x: number; y: number } {
  return isRotated() ? { x: clientY, y: window.innerWidth - clientX } : { x: clientX, y: clientY };
}

/** getBoundingClientRect (screen space) of an element -> its rect in page space */
export function pageRect(r: DOMRect): { left: number; top: number; width: number; height: number } {
  return isRotated()
    ? { left: r.top, top: window.innerWidth - r.right, width: r.height, height: r.width }
    : { left: r.left, top: r.top, width: r.width, height: r.height };
}

function apply(): void {
  const root = document.documentElement;
  root.classList.toggle("pb-rotated", isRotated());
  root.style.setProperty("--pb-screen-w", `${window.innerWidth}px`);
  root.style.setProperty("--pb-screen-h", `${window.innerHeight}px`);
}

/** Once, before any other resize listener (boot.ts), so layout code sees the new rotation on the same resize. */
export function installViewport(): void {
  apply();
  window.addEventListener("resize", apply);
  coarse?.addEventListener("change", apply);
}
