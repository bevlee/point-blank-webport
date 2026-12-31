const cacheName = 'pb-art-v1';
const budget = 200 * 1024 * 1024;
const release = new URL(self.location.href).searchParams.get('v') ?? '';
let pending = Promise.resolve();
let inventory;

async function openInventory(cache) {
  const sizes = new Map();
  let bytes = 0;
  for (const key of await cache.keys()) {
    const size = Number(key.headers.get('x-asset-bytes'));
    if (size > 0) {
      sizes.set(key.url, size);
      bytes += size;
    } else {
      await cache.delete(key);
    }
  }
  return { sizes, bytes };
}

async function save(cache, url, response, size) {
  inventory ??= await openInventory(cache);
  const { sizes } = inventory;
  const previous = sizes.get(url) ?? 0;
  for (const [key, bytes] of sizes) {
    if (inventory.bytes - previous + size <= budget) break;
    if (key === url) continue;
    await cache.delete(key);
    sizes.delete(key);
    inventory.bytes -= bytes;
  }
  const key = new Request(url, {
    headers: { 'x-asset-bytes': String(size), 'x-asset-release': release, 'x-asset-time': String(Date.now()) },
  });
  await cache.put(key, response);
  sizes.delete(url);
  sizes.set(url, size);
  inventory.bytes += size - previous;
}

async function load(request, immutable) {
  let cache;
  let hit;
  try {
    cache = await caches.open(cacheName);
    hit = await cache.match(request.url);
    if (hit && immutable) return { response: hit };
    if (hit) {
      const [key] = await cache.keys(request.url);
      const age = Date.now() - Number(key?.headers.get('x-asset-time'));
      if (key?.headers.get('x-asset-release') === release && age >= 0 && age < 3600000)
        return { response: hit };
    }
  } catch {
    return { response: await fetch(request) };
  }

  const tag = hit?.headers.get('etag');
  const result = hit
    ? await fetch(request.url, { cache: 'no-store', headers: tag ? { 'If-None-Match': tag } : {} })
    : await fetch(request);
  const response = result.status === 304 && hit ? hit : result;
  const policy = response.headers.get('cache-control') ?? '';
  if (response.status !== 200 || response.redirected || /private|no-store|no-cache/i.test(policy) ||
      response.headers.get('content-type')?.includes('text/html')) return { response };

  const copy = response.clone();
  const length = Number(response.headers.get('content-length'));
  pending = pending.then(async () => {
    const size = length && !response.headers.has('content-encoding') ? length : (await copy.clone().blob()).size;
    if (size > 0 && size <= budget) await save(cache, request.url, copy, size);
  }).catch(() => { inventory = undefined; });
  return { response, saved: pending };
}

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
// Coalesce identical static reads until headers arrive. Each consumer owns its stream.
const inFlight = new Map();
function sharedLoad(request, pathname) {
  const key = JSON.stringify([request.url, request.credentials, request.mode, request.cache, [...request.headers]]);
  const active = inFlight.get(key);
  if (active) return active.then(({ response, saved }) => ({ response: response.clone(), saved }));
  const task = load(new Request(request, { signal: null }), /\.[a-f0-9]{8,64}\.[a-z0-9]+$/i.test(pathname))
    .finally(() => inFlight.delete(key));
  inFlight.set(key, task);
  return task;
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('range') || request.mode === 'navigate') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/assets/')) return;
  const task = sharedLoad(request, url.pathname);
  event.respondWith(task.then(({ response }) => response));
  event.waitUntil(task.then(({ saved }) => saved));
});
