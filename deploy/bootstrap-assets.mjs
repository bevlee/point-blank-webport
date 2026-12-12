import { createHash } from 'node:crypto';
import { mkdir, readdir, rm, readFile, stat } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Download and verify a pinned private archive before exposing any assets to the app. */
export async function bootstrapAssets({ url, sha256, directory = '/game-assets' }) {
  if (!/^[a-f0-9]{64}$/.test(sha256 || '')) throw new Error('A SHA-256 asset digest is required.');
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))) throw new Error('Asset download requires HTTPS.');
  const destination = path.resolve(directory);
  if (destination === '/' || destination === '/app') throw new Error('Unsafe asset directory.');
  await mkdir(destination, { recursive: true });
  // The mount is a disposable emptyDir; clear partial files from a failed init attempt.
  for (const entry of await readdir(destination)) await rm(path.join(destination, entry), { recursive: true, force: true });
  try {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(300000), redirect: 'error' });
    if (!response.ok || !response.body) throw new Error(`Asset download HTTP ${response.status}.`);
    const hash = createHash('sha256');
    let bytes = 0;
    const digest = new Transform({ transform(chunk, encoding, callback) { bytes += chunk.length; hash.update(chunk); callback(null, chunk); } });
    // Stream the pinned archive into the emptyDir so compressed and unpacked copies
    // never compete for node disk. App containers start only after the digest passes.
    const child = spawn('tar', ['-xzf', '-', '--no-same-owner', '-C', destination], { stdio: ['pipe', 'ignore', 'ignore'] });
    const extracted = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error('Asset archive extraction failed.')));
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 300000);
    try {
      await Promise.all([pipeline(Readable.fromWeb(response.body), digest, child.stdin), extracted]);
    } catch (error) {
      child.kill('SIGKILL');
      await extracted.catch(() => {});
      throw error;
    } finally { clearTimeout(timer); }
    if (hash.digest('hex') !== sha256) throw new Error('Asset archive checksum mismatch.');
    const maps = JSON.parse(await readFile(path.join(destination, 'maps/index.json'), 'utf8'));
    if (!Array.isArray(maps) || !maps.some(map => map.id === 'nstation')) throw new Error('Asset map catalogue is incomplete.');
    for (const file of ['maps/nstation/visual.glb', 'maps/nstation/collision.glb', 'portable/weapons/weapons.json']) {
      if (!(await stat(path.join(destination, file))).isFile()) throw new Error('Required asset file is missing.');
    }
    return { bytes, sha256, maps: maps.length };
  } catch (error) {
    // Never let a retry or an app container use an incomplete asset tree.
    for (const entry of await readdir(destination)) await rm(path.join(destination, entry), { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await bootstrapAssets({ url: process.env.PB_ASSETS_ARCHIVE_URL, sha256: process.env.PB_ASSETS_ARCHIVE_SHA256, directory: process.env.PB_ASSETS_DIR });
    console.log(JSON.stringify({ event: 'assets-ready', ...result }));
  } catch {
    // The source URL is a scoped credential: keep exception details and URLs out of pod logs.
    console.error('Asset bootstrap failed. Check the archive credential, pinned digest, connectivity and ephemeral disk capacity.');
    process.exitCode = 1;
  }
}
