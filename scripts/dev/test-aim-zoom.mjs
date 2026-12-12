// Run with: node --experimental-transform-types --import ./scripts/dev/lib/nodeTs.mjs scripts/dev/test-aim-zoom.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { WeaponSystem } from '../../src/weapons/WeaponSystem.ts';

const noop = new Proxy(function () {}, {
  get: (_target, key) => key === Symbol.toPrimitive ? () => 0 : key === 'then' ? undefined : noop,
  apply: () => noop, construct: () => noop, set: () => true,
});
for (const name of ['document', 'window', 'AudioContext', 'Image']) Object.defineProperty(globalThis, name, { value: noop });
Object.defineProperties(globalThis, { innerWidth: { value: 1280 }, innerHeight: { value: 800 } });
const pub = path.resolve('public');
globalThis.fetch = async url => {
  const file = path.join(pub, String(url).replace(/^\//, ''));
  return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response('', { status: 404 });
};
await RAPIER.init();
const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(70, 1.6, 0.05, 500);
scene.add(camera);
const weapons = new WeaponSystem({ scene, camera, world, RAPIER, viewmodel: false, audioListener: noop, resolveTarget: () => null, loadout: { primary: 103004 } });
await weapons.ready;
const frame = input => weapons.update(1 / 60, { fire: false, aim: false, grounded: true, ...input });
const settle = () => { for (let i = 0; i < 180; i++) frame({}); };
for (const [id, name, scoped] of [[103004, 'K-2', false], [103037, 'AUG red dot', false], [103015, 'AK-47 SOPMOD scope', true], [105030, 'CheyTac scope', true]]) {
  assert.ok(weapons.equip(id), name + ' is available');
  settle();
  assert.equal(camera.fov, 70);
  frame({ aim: true }); settle();
  const hud = weapons.getHudState();
  assert.equal(hud.aiming, id !== 103004, name + ' only aims when it has an optic');
  assert.equal(hud.aimOverlay, id !== 103004, name + ' only shows an optic reticle');
  assert.equal(hud.scoped, scoped, name + ' selects the correct presentation');
  if (scoped) assert.ok(camera.fov < 70, name + ' magnifies');
  else assert.equal(camera.fov, 70, name + ' never changes field of view');
  frame({ cancelZoom: true }); settle();
  assert.equal(camera.fov, 70, name + ' returns to base FOV');
  assert.equal(weapons.getHudState().aimOverlay, false);
  console.log(name + ': aim FOV ' + hud.fov + '°, scope=' + scoped + ', cancel restores 70°');
}
weapons.dispose(); world.free();
console.log('Unscoped weapons stay in normal view; only scopes magnify: passed');
