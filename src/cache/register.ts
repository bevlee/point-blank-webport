import { startCacheGuard } from "./cacheProbe.ts";

const WARNED = "pb-cache-warned";

export function installAssetCache(): void {
  const base = import.meta.env.VITE_ASSET_BASE;
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  const origin = base ? new URL(base, location.href).origin : location.origin;
  const script = origin === location.origin
    ? `/asset-worker.js?v=${encodeURIComponent(new URL(import.meta.url).pathname)}`
    : `/sw.js?base=${encodeURIComponent(origin)}`;
  navigator.serviceWorker.register(script, { updateViaCache: "none" }).catch((e) => console.warn("[cache] service worker failed:", e));
  // persist(): Chrome decides alone; Firefox asks the player, so wait for the first click
  addEventListener("pointerdown", () => { void navigator.storage?.persist?.().catch(() => false); }, { once: true });
  let warned = false;
  try { warned = sessionStorage.getItem(WARNED) === "1"; } catch { /* storage blocked */ }
  if (warned) return;
  startCacheGuard((reasons) => {
    console.warn("[cache] browser does not keep the assets:", reasons.join(", "));
    try { sessionStorage.setItem(WARNED, "1"); } catch { /* storage blocked */ }
    void import("../game/cacheNotice.ts").then((m) => m.showCacheNotice(document.getElementById("app") ?? document.body));
  });
}
