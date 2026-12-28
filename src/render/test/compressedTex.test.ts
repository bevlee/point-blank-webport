import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { loadDetailTexture } from "../compressedTex.ts";

test("detail loads share a promise until disposal and ignore stale disposal", async (t) => {
  const loader = t.mock.method(THREE.TextureLoader.prototype, "loadAsync", async () => new THREE.Texture());
  const url = "normal.png";
  const first = loadDetailTexture(url);
  assert.equal(loadDetailTexture(url), first);
  const texture = await first;
  assert.ok(texture);
  assert.equal(loadDetailTexture(url), first);

  texture.dispose();
  const replacement = loadDetailTexture(url);
  texture.dispose();
  assert.equal(loadDetailTexture(url), replacement);
  const next = await replacement;
  assert.ok(next);
  assert.notEqual(next, texture);
  assert.equal(loader.mock.callCount(), 2);
  next.dispose();
});

test("a failed detail load drops the cache entry so the next request can retry", async (t) => {
  const loader = t.mock.method(THREE.TextureLoader.prototype, "loadAsync", async () => new THREE.Texture());
  loader.mock.mockImplementationOnce(async () => { throw new Error("offline"); });
  assert.equal(await loadDetailTexture("spec.png"), null);
  const texture = await loadDetailTexture("spec.png");
  assert.ok(texture);
  assert.equal(loader.mock.callCount(), 2);
  texture.dispose();
});
