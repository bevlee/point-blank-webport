import { startCacheGuard } from "./cacheProbe.ts";

export function installAssetCache(): void {
  const base = import.meta.env.VITE_ASSET_BASE;
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  const origin = base ? new URL(base, location.href).origin : location.origin;
  const script = origin === location.origin
    ? `/asset-worker.js?v=${encodeURIComponent(new URL(import.meta.url).pathname)}`
    : `/sw.js?base=${encodeURIComponent(origin)}`;
  navigator.serviceWorker.register(script, { updateViaCache: "none" }).catch((e) => console.warn("[cache] service worker failed:", e));
  // Use ordinary, evictable Cache Storage. Requesting persistence can prompt on first click.
  startCacheGuard((reasons) => {
    console.warn("[cache] browser may discard game assets:", reasons.join(", "));
  });
}
