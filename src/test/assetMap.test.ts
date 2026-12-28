import { test } from "node:test";
import assert from "node:assert/strict";
import { directAssetResolver, assetResolver, type AssetMap } from "../assetMap.ts";

const resolver = (dirs: AssetMap["dirs"]) =>
  assetResolver("https://cdn.test/", { v: 1, dirs }, "https://game.test/");

test("exact paths win and folded collisions use the last manifest entry", () => {
  const resolve = resolver({
    "assets/Maps": { "Sky.png": "11111111", "Fog.png": "22222222" },
    "assets/maps": { "sky.png": "33333333", "SKY.PNG": "Cloud Atlas.webp" },
  });
  assert.equal(resolve("/assets/maps/Sky.png"), "https://cdn.test/assets/maps/Cloud%20Atlas.webp");
  assert.equal(resolve("/assets/Maps/Sky.png"), "https://cdn.test/assets/Maps/Sky.11111111.png");
  assert.equal(resolve("/assets/maps/sky.png"), "https://cdn.test/assets/maps/sky.33333333.png");
  assert.equal(resolve.has("/assets/MAPS/fog.PNG"), true);
  assert.equal(resolve("/assets/MAPS/fog.PNG"), "https://cdn.test/assets/Maps/Fog.22222222.png");
});

test("only a fallback in a listed directory enumerates its files, once", () => {
  let scans = 0;
  const resolve = resolver({
    "assets/map": new Proxy({ "A.png": "12345678" }, {
      ownKeys(target) { scans++; return Reflect.ownKeys(target); },
    }),
    "assets/other": {},
  });
  assert.equal(resolve.has("/assets/map/A.png"), true);
  assert.equal(resolve.has("/assets/other/ambient.json"), false);
  assert.equal(resolve("/assets/missing/file"), "https://cdn.test/assets/missing/file");
  assert.equal(scans, 0);
  assert.equal(resolve.has("/assets/map/ambient.json"), false);
  assert.equal(resolve.has("/assets/map/constructor"), false);
  assert.equal(resolve("/assets/MAP/a.png"), "https://cdn.test/assets/map/A.12345678.png");
  assert.equal(scans, 1);
});

test("direct CDN preserves URL components and leaves non-game requests alone", () => {
  const resolve = directAssetResolver("https://cdn.test/", "https://game.test/");
  assert.equal(resolve("/assets/a b.dds?v=4#x"), "https://cdn.test/assets/a%20b.dds?v=4#x");
  assert.equal(resolve("https://game.test/assets/maps/index.json"), "https://cdn.test/assets/maps/index.json");
  assert.equal(resolve.has("/assets/optional.wav"), true);
  for (const url of ["/api/session", "/bundle/main.js", "/assets/../health", "https://other.test/assets/x", "blob:https://game.test/abc", "data:,test"])
    assert.equal(resolve(url), url);
});
