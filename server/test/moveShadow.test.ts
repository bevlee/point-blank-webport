// Stage 1 of server-owned movement (server/src/match/moveShadow.ts): the browser's movement steps, recorded as it records them
// (src/net/moveTrace.ts) and replayed by the server, land where the browser's did, on a real map.
//   node --test test/moveShadow.test.ts      (needs the exported library map in public/assets; skipped without it)
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import RAPIER from "@dimforge/rapier3d-compat";
import { MoveSim, type MoveCmd, type MoveKeys } from "../../src/gameplay/moveSim.ts";
import { MoveTraceRecorder, decodeMoveTrace, encodeMoveTrace } from "../../src/net/moveTrace.ts";
import { MapGeometry, parseCollisionGlb, type GeometryShape } from "../../src/host/mapGeometry.ts";
import { MoveShadow, initRapier, movementWorld } from "../src/match/moveShadow.ts";

const DIR = new URL("../../public/assets/maps/library/", import.meta.url);
const HAVE = existsSync(new URL("collision.glb", DIR));
const skip = HAVE ? false : "no exported library map (public/assets/maps/library)";

function shapes(): GeometryShape[] {
  const b = readFileSync(new URL("collision.glb", DIR));
  return parseCollisionGlb(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
}
function geometry(): MapGeometry {
  const g = new MapGeometry(3, "library", shapes());
  g.surfaces = JSON.parse(readFileSync(new URL("surfaces.json", DIR), "utf8"));
  return g;
}
function spawnFeet(): [number, number, number] {
  const r = (JSON.parse(readFileSync(new URL("collision.json", DIR), "utf8")) as { respawns: { pos: number[]; floorY?: number }[] }).respawns[0];
  return [r.pos[0], r.floorY ?? r.pos[1], r.pos[2]];
}
/** a world of one trimesh per shape (not how the browser builds it: the measurement below) */
function perShapeWorld(sh: GeometryShape[]): RAPIER.World {
  const w = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  for (const s of sh) if (s.indices.length >= 3) w.createCollider(RAPIER.ColliderDesc.trimesh(s.vertices, s.indices), w.createRigidBody(RAPIER.RigidBodyDesc.fixed()));
  w.step();
  return w;
}

const none: MoveKeys = { forward: false, back: false, left: false, right: false, walk: false, crouch: false, jump: false };
/** 8 s of play: run, turn, strafe, jump, crouch-walk, Shift-walk, stand still; frame times from 60 to 144 Hz */
function script(): MoveCmd[] {
  const out: MoveCmd[] = [];
  let t = 0, yaw = 0, i = 0;
  while (t < 8) {
    const dt = [1 / 60, 1 / 144, 1 / 90, 1 / 120, 1 / 75][i++ % 5];
    t += dt;
    yaw += t < 3 ? 0.4 * dt : t < 5 ? -0.9 * dt : 0.2 * dt;
    const k: MoveKeys = { ...none };
    if (t < 6) k.forward = true;
    if (t > 1.5 && t < 2.5) k.left = true;
    if (t > 3 && t < 4) k.crouch = true;
    if (t > 4.2 && t < 5) k.walk = true;
    if ([1, 2.8, 5.2].some((j) => t >= j && t - dt < j)) k.jump = true;
    out.push({ dt, yaw, keys: k, move: true, hold: false, moveNormal: { stand: 100, fire: 90, sit: 100, zoom: 0, scope: 0 }, aiming: false, firing: t > 5.5 && t < 5.8 });
  }
  return out;
}

/** the browser: the recorder hooks in Player.update's order, the world stepped once a frame (main.ts) */
function browser(w: RAPIER.World, cmds: MoveCmd[], send: (b: Uint8Array) => void): MoveSim {
  const [x, y, z] = spawnFeet();
  const sim = new MoveSim(w, RAPIER, { x, y: y + 1, z });
  const rec = new MoveTraceRecorder(3, send);
  rec.teleport(sim, x, y, z, 0);
  sim.teleportFeet(x, y, z);
  w.step();
  for (const c of cmds) {
    w.timestep = c.dt;
    rec.beforeStep(sim);
    sim.step(c);
    rec.step(c, sim);
    w.step();
  }
  rec.flush();
  return sim;
}

test("trace encoding round-trips", { skip }, async () => {
  await initRapier();
  const w = movementWorld(geometry());
  const sent: Uint8Array[] = [];
  browser(w, script().slice(0, 50), (b) => sent.push(b));
  for (const b of sent) {
    const t = decodeMoveTrace(b)!;
    assert.ok(t, "decodes");
    assert.deepEqual(encodeMoveTrace(t), b, "re-encodes to the same bytes");
  }
  assert.equal(decodeMoveTrace(Uint8Array.from([200, 3, 0])), null, "a cut datagram");
  w.free();
});

test("the server's replay of the browser's steps lands where the browser did (library, 8 s of play)", { skip }, async () => {
  await initRapier();
  const logs: string[] = [];
  const shadow = new MoveShadow(Promise.resolve(geometry()), (l) => logs.push(l));
  while (!shadow.ready) await new Promise((r) => setTimeout(r, 5));
  const w = movementWorld(geometry()); // the browser's own world, built by the same grouping (mapCollision.ts mergeShapeGroups)
  const sent: Uint8Array[] = [];
  const sim = browser(w, script(), (b) => sent.push(b));
  for (const b of sent) shadow.handle(3, b);
  const s = shadow.total;
  const start = spawnFeet(), end = sim.feet();
  const moved = Math.hypot(end.x - start[0], end.z - start[2]);
  assert.ok(moved > 10, `the script moves the player (${moved.toFixed(1)} m)`);
  assert.equal(s.dropped, 0);
  assert.equal(s.buckets[0], s.batches, `every batch within 1 mm (worst ${s.worst} m): ${logs.join(" | ")}`);
  assert.equal(s.stateMismatch, 0);
  console.log(`# ${s.batches} batches, ${s.frames} frames, ${(s.cpuMs * 1000 / s.frames).toFixed(0)} us a frame on the server`);
  shadow.handle(4, sent[0]);
  assert.equal(shadow.total.dropped, 1, "a trace on another slot's link is dropped");
  shadow.dispose();
  w.free();
});

test("measure: one trimesh per shape against the browser's merged ones (why the server must build the world the same way)", { skip }, async () => {
  await initRapier();
  const shadow = new MoveShadow(Promise.resolve(geometry()), () => {});
  while (!shadow.ready) await new Promise((r) => setTimeout(r, 5));
  const w = perShapeWorld(shapes());
  const sent: Uint8Array[] = [];
  browser(w, script(), (b) => sent.push(b));
  for (const b of sent) shadow.handle(3, b);
  const s = shadow.total;
  console.log(`# per-shape vs merged world: within 1 mm ${s.buckets[0]}/${s.batches}, 1 cm ${s.buckets[0] + s.buckets[1]}, worst ${(s.worst * 100).toFixed(2)} cm`);
  shadow.dispose();
  w.free();
});

test("shadow players do not collide with each other when browsers have no remote capsules", { skip }, async () => {
  await initRapier();
  const shadow = new MoveShadow(Promise.resolve(geometry()), () => {});
  while (!shadow.ready) await new Promise((r) => setTimeout(r, 5));
  const world = movementWorld(geometry());
  const batches: Uint8Array[] = [];
  browser(world, script().slice(0, 200), (b) => batches.push(b));
  try {
    for (const batch of batches) {
      shadow.handle(3, batch);
      const other = decodeMoveTrace(batch);
      assert.ok(other);
      shadow.handle(5, encodeMoveTrace({ ...other, slot: 5 }));
    }
    assert.equal(shadow.total.dropped, 0);
    assert.equal(shadow.total.buckets[0], shadow.total.batches, `overlapping player traces must still agree within 1 mm (worst ${shadow.total.worst} m)`);
  } finally {
    shadow.dispose(); world.free();
  }
});


test("diagnostic replay has its own per-slot work allowance", { skip }, async () => {
  await initRapier();
  let now = 0;
  const shadow = new MoveShadow(Promise.resolve(geometry()), () => {}, () => now);
  while (!shadow.ready) await new Promise((r) => setTimeout(r, 5));
  const world = movementWorld(geometry()), batches: Uint8Array[] = [];
  browser(world, script().slice(0, 1), b => batches.push(b));
  try {
    for (let i = 0; i < 21; i++) shadow.handle(3, batches[0]);
    assert.equal(shadow.total.batches, 20);
    assert.equal(shadow.total.dropped, 1);
    now += 50;
    shadow.handle(3, batches[0]);
    assert.equal(shadow.total.batches, 21, 'allowance replenishes without touching gameplay');
  } finally { shadow.dispose(); world.free(); }
});
