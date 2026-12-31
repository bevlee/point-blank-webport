import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

for (const file of ['asset-worker.js', 'sw.js']) test(file + ' shares concurrent downloads, retries errors and caches the response', async () => {
  const origin = 'https://assets.example';
  const listeners = {}, saved = new Map();
  const cache = {
    match: async url => saved.get(url)?.clone(),
    keys: async () => [],
    put: async (key, value) => saved.set(key.url ?? key, value),
  };
  let calls = 0, offline = true;
  runInNewContext(readFileSync(new URL('../../public/' + file, import.meta.url), 'utf8'), {
    self: { location: new URL(origin + '/?base=' + origin), addEventListener: (name, fn) => listeners[name] = fn },
    caches: { open: async () => cache }, navigator: {}, URL, Request, Response, console,
    fetch: async () => {
      calls++;
      await new Promise(resolve => setTimeout(resolve, 10));
      if (offline) throw Error('offline');
      return new Response('asset');
    },
  });
  async function read() {
    const waits = [];
    let answer;
    listeners.fetch({ request: new Request(origin + '/assets/test.12345678.glb'),
      respondWith: p => answer = p, waitUntil: p => waits.push(p) });
    const [body] = await Promise.all([answer.then(r => r.text()), ...waits]);
    await Promise.all(waits);
    return body;
  }
  await assert.rejects(read(), /offline/);
  offline = false;
  calls = 0;
  assert.deepEqual(await Promise.all(Array.from({ length: 4 }, read)), Array(4).fill('asset'));
  assert.equal(calls, 1);
  assert.equal(await read(), 'asset');
  assert.equal(calls, 1);
});
