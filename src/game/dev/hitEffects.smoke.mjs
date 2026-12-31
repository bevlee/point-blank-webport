import "../../../scripts/dev/lib/nodeTs.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as THREE from "three";
import { installNodeEnv } from "./navLevel.node.ts";

installNodeEnv();
globalThis.location = window.location;
const { WeaponEffects, setFxTextureLoader } = await import("../../weapons/effects.ts");
const { getSettings } = await import("../../gameplay/settings.ts");
const { loadWeaponFx } = await import("../../weapons/sights.ts");
const scene = new THREE.Scene(), effects = new WeaponEffects(scene);
const at = new THREE.Vector3(0,1,-4), dir = new THREE.Vector3(0,0,-1);
const empty = scene.children.length;
getSettings().showBlood = false;
effects.blood(at,dir);
assert.equal(scene.children.length,empty);
getSettings().showBlood = true;
effects.blood(at,dir);
assert(scene.children.some(o => o.isSprite && o.position.z > at.z));
effects.update(.25);
assert.equal(scene.children.length,empty);
const dist = process.argv[2] ?? "dist";
globalThis.fetch = async url => url.startsWith("/hit-fx/")
  ? new Response(readFileSync(dist+url)) : new Response("",{status:404});
const sheets = new Set();
setFxTextureLoader(url => {
  const image = readFileSync(dist+url);
  sheets.add(url);
  return new THREE.Texture({ width: image.readUInt32BE(16), height: image.readUInt32BE(20) });
});
assert((await loadWeaponFx())?.effects.ExpHu01_1);
effects.blood(at,dir);
assert.equal(sheets.size,2);
assert(scene.children.some(o => o.isGroup && o.children.length));
for (let i=0; i<120; ++i) effects.update(1/60);
assert.equal(scene.children.length,empty);
console.log("PASS blood setting, missing FX fallback, both packaged atlases, particle creation and expiry");
