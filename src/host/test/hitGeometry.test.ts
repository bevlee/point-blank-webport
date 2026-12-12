// (d) hit geometry and (e) movement of the server-hosted match (matchCore.ts hitGeometryOk / trackMove, lagComp.ts,
// mapGeometry.ts): every rule lets the honest case through and stops the forged one.
//   node --test src/host/test/hitGeometry.test.ts   (part of npm run test:match)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildGameData, buildHandshake, decodeActions, decodeServerGameData, encodeActions, type ActionIn, type ActionOut, type HitInfo } from "../../net/matchUdp.ts";
import { MatchCore, type MatchData } from "../matchCore.ts";
import { MapGeometry, applyTerrain, parseCollisionGlb, type GeometryShape } from "../mapGeometry.ts";
import { MOVE_LIMITS, PositionTrack, missOnTrail, rewindWindow, BODY } from "../lagComp.ts";

const mapData = JSON.parse(readFileSync(new URL("../data/matchData.json", import.meta.url), "utf8")) as MatchData;
const KEY = { uniqueRoomId: (1 << 20) | 7, roomSeed: (36 << 20) | (1 << 12) | 4 }; // Metro TDM
const K2 = 103004; // damage 27, range 140
const M7 = 301001; // knife, range 1.5
const K400 = 407001; // grenade

/** a vertical wall in the plane x = `x` (z -50..50, y -10..20) as one shape */
function wall(name: string, x: number, terrain?: number): GeometryShape {
  return {
    name, terrain,
    vertices: Float32Array.from([x, -10, -50, x, 20, -50, x, 20, 50, x, -10, 50]),
    indices: Uint32Array.from([0, 1, 2, 0, 2, 3]),
  };
}
const SOLID = 1, THIN_METAL = 13; // I3_TERRAIN_TYPE: concrete / steel_thin (penetration.ts penetrableTerrain)

// ---------------------------------------------------------------- mapGeometry

test("walls: a solid wall stops a bullet, one penetrable wall does not, melee goes through none", () => {
  const g = new MapGeometry(36, "t", [wall("CCR_", 10, SOLID), wall("TH_MET_x", 30, THIN_METAL), wall("MET_THIN", 20, THIN_METAL)]);
  assert.equal(g.triangles, 4, "TH_ shapes (breakable boards) are left out");
  assert.equal(g.wallsBetween([0, 1.6, 0], [5, 1.2, 0], 140, false).blocked, false, "open line");
  assert.equal(g.wallsBetween([0, 1.6, 0], [15, 1.2, 0], 140, false).blocked, true, "concrete at x = 10");
  assert.equal(g.wallsBetween([12, 1.6, 0], [25, 1.2, 0], 140, false).blocked, false, "one thin metal wall");
  assert.equal(g.wallsBetween([12, 1.6, 0], [25, 1.2, 0], 140, true).blocked, true, "a blade does not cut through it");
  assert.equal(g.wallsBetween([10.05, 1.6, 0], [5, 1.2, 0], 140, false).blocked, false, "an eye against the wall: the trimmed end");
});

test("walls: after a penetration, a second wall stops the bullet only within half the range left (0x6097b4)", () => {
  const g = new MapGeometry(36, "t", [wall("MET_A", 10, THIN_METAL), wall("MET_B", 14, THIN_METAL)]);
  // h1 = 10, h2 4 m behind it: blocks while (range - 10) / 2 > 4
  assert.equal(g.wallsBetween([0, 1, 0], [20, 1, 0], 140, false).blocked, true);
  assert.equal(g.wallsBetween([0, 1, 0], [20, 1, 0], 17, false).blocked, false, "range 17: (17 - 10) / 2 = 3.5 < 4");
});

test("walls: unknown terrain (no surfaces.json) counts as penetrable; GLASS and WR_ shapes are ignored", () => {
  const g = new MapGeometry(36, "t", [wall("CCR_", 10), wall("GLASS_01", 5, SOLID), wall("WR_01", 6, SOLID)]);
  assert.equal(g.wallsBetween([0, 1, 0], [15, 1, 0], 140, false).blocked, false);
  assert.equal(g.wallsBetween([0, 1, 0], [8, 1, 0], 140, false).walls, 0, "glass / wire are not walls to the server");
  assert.equal(g.crosses([9, 0.7, 0], [11, 0.7, 0]), true, "a body crossing x = 10");
  assert.equal(g.crosses([8, 0.7, 0], [9.9, 0.7, 0]), false);
});

/** a GLB of one node (translated) with one triangle, as pb-extract-tools writes collision.glb */
function tinyGlb(): Uint8Array {
  const pos = Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const idx = Uint32Array.from([0, 1, 2]);
  const bin = new Uint8Array(pos.byteLength + idx.byteLength);
  bin.set(new Uint8Array(pos.buffer), 0); bin.set(new Uint8Array(idx.buffer), pos.byteLength);
  const json = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: "CCR_", mesh: 0, translation: [10, 0, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }, { bufferView: 1, componentType: 5125, count: 3, type: "SCALAR" }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.byteLength }, { buffer: 0, byteOffset: pos.byteLength, byteLength: idx.byteLength }],
    buffers: [{ byteLength: bin.byteLength }],
  };
  let js = new TextEncoder().encode(JSON.stringify(json));
  const pad = (4 - (js.length % 4)) % 4;
  js = Uint8Array.from([...js, ...new Array(pad).fill(0x20)]);
  const total = 12 + 8 + js.length + 8 + bin.length;
  const out = new Uint8Array(total), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, js.length, true); dv.setUint32(16, 0x4e4f534a, true); out.set(js, 20);
  const o = 20 + js.length;
  dv.setUint32(o, bin.length, true); dv.setUint32(o + 4, 0x004e4942, true); out.set(bin, o + 8);
  return out;
}

test("collision.glb: shapes in world space, terrain from surfaces.json by shape index", () => {
  const shapes = applyTerrain(parseCollisionGlb(tinyGlb()), { terrain: [[13, 90]] });
  assert.equal(shapes.length, 1);
  assert.equal(shapes[0].name, "CCR_");
  assert.equal(shapes[0].terrain, 13);
  assert.deepEqual(Array.from(shapes[0].vertices), [10, 0, 0, 11, 0, 0, 10, 1, 0], "node translation applied");
});

// ---------------------------------------------------------------- lagComp

test("movement budget: an honest run passes, a speed hack is clamped, a teleport is far over, a respawn is free", () => {
  const t = new PositionTrack();
  let now = 0;
  t.accept(now, [0, 0, 0], true);
  for (let i = 1; i <= 50; i++) { now += 40; assert.equal(t.accept(now, [i * 0.26, 0, 0], true).over, 0, "6.5 m/s at 25 Hz"); }
  now += 40;
  const fast = t.accept(now, [13 + 3, 0, 0], true); // 3 m in 40 ms
  assert.ok(fast.over > 0 && fast.p[0] < 16, "clamped toward the last position");
  now += 40;
  assert.ok(t.accept(now, [200, 0, 0], true).over > MOVE_LIMITS.teleport, "a teleport");
  t.reset(now);
  now += 40;
  assert.equal(t.accept(now, [-40, 2, 30], true).over, 0, "the respawn point");
  now += 40;
  assert.equal(t.accept(now, [-40, -8, 30], true).over, 0, "falling");
});

test("rewind window and body volume", () => {
  assert.equal(rewindWindow(60), 340);
  assert.equal(rewindWindow(undefined), 580, "unknown round trip: 300 ms assumed");
  assert.equal(rewindWindow(5000), 800, "capped");
  const seg: [[number, number, number], [number, number, number]][] = [[[0, 0, 0], [2, 0, 0]]];
  assert.equal(missOnTrail(seg, [1, 1.2, 0.5], BODY), 0);
  assert.ok(missOnTrail(seg, [1, 1.2, 5], BODY) > 3);
  assert.ok(missOnTrail(seg, [1, 0.3, 0], { ...BODY, low: BODY.headLow }) > 0, "a head hit at the knees");
});

// ---------------------------------------------------------------- the core

const GEO = new MapGeometry(36, "test", [wall("CCR_", 10, SOLID), wall("MET_THIN", 20, THIN_METAL)]);

class Bench {
  t = 20_000_000;
  sent: { peer: string; data: Uint8Array }[] = [];
  kicks: string[] = [];
  warns: string[] = [];
  readonly core: MatchCore;
  constructor(config: Record<string, unknown> = {}, rtt?: number) {
    this.core = new MatchCore({ send: (peer, data) => this.sent.push({ peer, data }), kick: (p) => this.kicks.push(p), warn: (l) => this.warns.push(l) },
      { now: () => this.t, data: mapData, geometry: (id) => (id === 36 ? GEO : null), rttOf: () => rtt, config });
  }
  peer(slot: number) { return slot === 0 ? "host" : `g${slot}`; }
  join(slot: number, w: Partial<Record<"primary" | "secondary" | "melee" | "explosive", number>> = { primary: K2, melee: M7, explosive: K400 }): void {
    this.core.receive(this.peer(slot), buildHandshake(65, slot, slot + 1, KEY));
    this.core.respawnSync({ ...KEY, startTick: 15_000_000, type: 0, round: 1, slot, respawnCount: 1, accountId: slot + 1, charaId: 602002,
      weapons: { primary: 0, secondary: 0, melee: 0, explosive: 0, special: 0, ...w } });
  }
  send(slot: number, a: ActionOut): ActionIn[] {
    this.sent.length = 0;
    this.core.receive(this.peer(slot), buildGameData({ slot, time: 1, round: 0, respawn: 1, roundNumber: 0, accountId: slot + 1, unk1: 0 }, encodeActions(slot, a), KEY));
    const out = this.sent[0];
    return out ? decodeActions(decodeServerGameData(out.data)!.actions) : [];
  }
  /** feet position of `slot` (relayed as is unless the limits change it); returns the relayed one */
  at(slot: number, x: number, y: number, z: number): [number, number, number] | undefined {
    const r = this.send(slot, { posRot: { x, y, z, yaw: 0, pitch: 0, area: 0 } }).find((a) => a.slot === slot)?.posRot;
    return r ? [r.x, r.y, r.z] : undefined;
  }
  /** one hit of `from` (ObjectType.User: the server applies it); true = it went through */
  hit(from: number, victim: number, start: [number, number, number], end: [number, number, number], o: Partial<HitInfo> = {}): boolean {
    const life = this.life(victim);
    const hits = this.send(from, { hits: [{ start, end, victimSlot: victim, damage: 20, part: 1, objectType: 1, weaponId: K2, ...o }] }).find((a) => a.slot === from)?.hits ?? [];
    return hits.length === 1 && this.life(victim) < life;
  }
  life(slot: number) { return this.core.rooms[0].players[slot].life; }
  /** past the respawn's free movement window */
  settle() { this.t += 2500; }
  step(ms = 40) { this.t += ms; }
}

/** shooter 1 at the origin, victim 2 at x = `vx`; both placed and settled */
function duel(vx: number, config: Record<string, unknown> = {}, rtt?: number): Bench {
  const b = new Bench(config, rtt);
  b.join(0); b.join(1); b.join(2);
  b.settle();
  b.at(1, 0, 0, 0); b.at(2, vx, 0, 0);
  b.step();
  return b;
}
const EYE: [number, number, number] = [0, 1.6, 0];

test("(d) an honest hit (eye -> body, open line) is applied", () => {
  const b = duel(5);
  assert.equal(b.hit(1, 2, EYE, [5, 1.2, 0]), true);
  assert.equal(b.life(2), 80);
  assert.equal(b.hit(1, 2, EYE, [5.1, 1.7, 0], { part: 14, damage: 30 }), true, "a headshot at head height");
  assert.deepEqual(b.kicks, []);
});

test("(d) a hit without a bullet origin, or from somewhere the shooter is not, is refused and struck", () => {
  const b = duel(5, { strikeLimit: 2 });
  assert.equal(b.hit(1, 2, [5, 1.2, 0], [5, 1.2, 0]), false, "start = end: no origin");
  assert.equal(b.life(2), 100);
  b.step(200);
  assert.equal(b.hit(1, 2, [3, 1.6, 0], [5, 1.2, 0]), false, "a shot fired from 3 m ahead: dropped, within the gross margin");
  assert.deepEqual(b.kicks, []);
  b.step(200);
  assert.equal(b.hit(1, 2, [9, 1.6, 0], [5, 1.2, 0]), false, "a shot fired from behind the victim, 9 m from the shooter");
  assert.deepEqual(b.kicks, ["g1"]);
  assert.ok(b.warns.some((l) => /shot starts \d+\.\d m off its own position/.test(l)), b.warns.join("\n")); // one line per kind every 5 s
});

test("(d) the hit point must be on the victim: a hit on empty space is refused", () => {
  const b = duel(5);
  assert.equal(b.hit(1, 2, EYE, [5, 1.2, 3]), false, "3 m beside the victim (no strike: within the gross margin)");
  assert.equal(b.hit(1, 2, EYE, [5, 0.2, 0], { part: 14 }), false, "a head hit at its shins");
  assert.equal(b.hit(1, 2, EYE, [40, 1.2, 0]), false, "35 m away");
  assert.equal(b.life(2), 100);
});

test("(d) lag compensation: where the victim was in the shooter's rewind window counts, older positions do not", () => {
  const b = duel(0.001, {}, 100); // rtt 100 -> window 380 ms
  b.at(2, 5, 0, 0); // victim at x = 5 ...
  for (let i = 1; i <= 8; i++) { b.step(); b.at(2, 5, 0, i * 0.25); } // ... runs 2 m along z in 320 ms
  b.step();
  assert.equal(b.hit(1, 2, EYE, [5, 1.2, 0]), true, "where the shooter saw it ~350 ms ago");
  b.step(600);
  b.at(2, 5, 0, 2); // still at z = 2
  b.step();
  assert.equal(b.hit(1, 2, EYE, [5, 1.2, 0]), false, "1 s ago is out of the window");
});

test("(d) walls: no hit through concrete (a strike); through one thin metal wall it lands; a grenade reaches through", () => {
  const b = duel(25, { strikeLimit: 2 });
  assert.equal(b.hit(1, 2, EYE, [25, 1.2, 0]), false, "concrete at x = 10");
  assert.ok(b.warns.some((l) => /through solid CCR_/.test(l)), b.warns.join("\n"));
  // the shooter walks around to x = 12 (past the concrete; the move itself never crosses it: z detour is not modelled here)
  b.core.respawnSync({ ...KEY, startTick: 15_000_000, type: 2, round: 1, slot: 1, respawnCount: 1, accountId: 2, charaId: 602002, weapons: { primary: K2, secondary: 0, melee: M7, explosive: K400, special: 0 } });
  b.at(1, 12, 0, 0); b.at(2, 25, 0, 0.1); b.step(100);
  assert.equal(b.hit(1, 2, [12, 1.6, 0], [25, 1.2, 0]), true, "MET_THIN at x = 20 is penetrable");
  b.step(200);
  b.send(1, { grenades: [{ idx: 0x10, g: { state: 1, owner: 1, weaponId: K400, pos: [12, 1.6, 0], vel: [5, 2, 0] } }] }); // thrown first
  b.step(200);
  assert.equal(b.hit(1, 2, [16, 1, 0], [25, 1.2, 0], { weaponId: K400, damage: 40 }), true, "a blast from its centre, through the wall");
  assert.deepEqual(b.kicks, [], "one strike so far");
});

test("(d) a knife reaches 1.5 m (+ slack), not across the room", () => {
  const b = duel(1.2);
  assert.equal(b.hit(1, 2, EYE, [1.1, 1.3, 0], { weaponId: M7, damage: 60 }), true);
  b.at(2, 6, 0, 0); b.step(1000); b.at(2, 6, 0, 0); b.step();
  assert.equal(b.hit(1, 2, EYE, [6, 1.3, 0], { weaponId: M7, damage: 60 }), false);
});

test("(e) a speed hack is clamped in the relay, a teleport is struck, a respawn may move anywhere", () => {
  const b = duel(5, { strikeLimit: 2 });
  for (let i = 1; i <= 10; i++) { b.step(); assert.deepEqual(b.at(2, 5, 0, i * 0.26)?.map((v) => Math.round(v * 10) / 10), [5, 0, Math.round(i * 2.6) / 10], "honest run"); }
  b.step();
  const z0 = 2.6;
  const fast = b.at(2, 5, 0, z0 + 6)!; // the bank holds ~2.8 m (burst 2.5 + 40 ms at 8.5 m/s)
  assert.ok(fast[2] < z0 + 3.2, `6 m in 40 ms relayed as ${fast[2].toFixed(2)}`);
  assert.deepEqual(b.kicks, [], "a clamp is no strike");
  b.step();
  const tp = b.at(2, -30, 0, 30)!;
  assert.ok(Math.hypot(tp[0] - 5, tp[2] - z0) < 4, "the teleport goes nowhere");
  b.step(); b.at(2, -30, 0, 30);
  assert.deepEqual(b.kicks, ["g2"], "two teleports: two strikes");
  const c = duel(5);
  c.core.respawnSync({ ...KEY, startTick: 15_000_000, type: 2, round: 1, slot: 2, respawnCount: 1, accountId: 3, charaId: 602002, weapons: { primary: K2, secondary: 0, melee: 0, explosive: 0, special: 0 } });
  c.step();
  assert.deepEqual(c.at(2, -30, 0, 30), [-30, 0, 30], "the respawn point");
});

test("(e) walking through a wall is held back, then taken and struck so nobody freezes for good", () => {
  const b = duel(9, { strikeLimit: 1 });
  b.at(2, 9.8, 0, 0); b.step();
  const held = b.at(2, 10.2, 0, 0)!;
  assert.ok(held[0] < 10, `held at ${held[0]}`);
  for (let i = 0; i < 6; i++) { b.step(); b.at(2, 10.2 + i * 0.05, 0, 0); }
  assert.deepEqual(b.kicks, []);
  b.step();
  b.at(2, 10.6, 0, 0);
  assert.deepEqual(b.kicks, ["g2"], "8 updates through the wall: a strike");
});

test("(d)/(e) off: the hits and moves of a core without them are not checked", () => {
  const b = duel(5, { hitGeometry: false, moveCheck: false });
  assert.equal(b.hit(1, 2, [5, 1.2, 0], [5, 1.2, 0]), true);
  b.step();
  assert.deepEqual(b.at(2, -30, 0, 30), [-30, 0, 30]);
});

// ---------------------------------------------------------------- (a') damage at distance

test("(a') a hit does at most what the weapon does at its distance: more is cut to that, titles counted", () => {
  const b = duel(-100);
  const titles = (dpd: number) => {
    b.core.respawnSync({ ...KEY, startTick: 15_000_000, type: 2, round: 1, slot: 1, respawnCount: 1, accountId: 2, charaId: 602002,
      weapons: { primary: K2, secondary: 0, melee: M7, explosive: K400, special: 0 }, titleFx: { dpd, range: 0 } });
    b.settle(); b.at(1, 0, 0, 0); b.at(2, -100, 0, 0); b.step();
  };
  // unknown titles: the point-blank cap only (27 x 1.1 + 1 = 31)
  assert.equal(b.hit(1, 2, EYE, [-100, 1.2, 0], { damage: 30 }), true);
  assert.equal(b.life(2), 70);
  titles(0);
  // 27 x 1.1 x (1 - 99.5 / 140 x 0.25) = 24.4 -> 24, + 1
  b.step(200);
  assert.equal(b.hit(1, 2, EYE, [-100, 1.2, 0], { damage: 30 }), true, "applied, cut");
  assert.equal(b.life(2), 45, "25, not 30");
  assert.ok(b.warns.some((l) => /hit 30 cut to 25 at 100\.\d m/.test(l)), b.warns.join("\n"));
  assert.deepEqual(b.kicks, [], "no strike for it");
  titles(-100); // the DPD titles take the whole slope away
  b.step(200);
  assert.equal(b.hit(1, 2, EYE, [-100, 1.2, 0], { damage: 30 }), true);
  assert.equal(b.life(2), 15);
});

// ---------------------------------------------------------------- (e') respawn on a spawn point

test("(e') a respawn lands on a spawn point; a jump anywhere else is put back on the nearest and struck", () => {
  GEO.spawns = [[-30, 0, 0], [30, 0, 5]];
  try {
    const b = new Bench({ strikeLimit: 100 });
    b.join(0); b.join(1);
    assert.deepEqual(b.at(1, -29, 0, 0.5), [-29, 0, 0.5], "on the spawn point: relayed as is");
    b.step(); assert.deepEqual(b.at(1, -28.75, 0, 0.5), [-28.75, 0, 0.5], "walking off it");
    b.step(2500);
    b.at(1, -10, 0, 0); // ran up the map
    b.core.respawnSync({ ...KEY, startTick: 15_000_000, type: 2, round: 1, slot: 1, respawnCount: 1, accountId: 2, charaId: 602002,
      weapons: { primary: K2, secondary: 0, melee: M7, explosive: K400, special: 0 } });
    const died = b.core.rooms[0].players[1].track.anchor!.p;
    b.step(); const stay = b.at(1, died[0] + 0.25, 0, died[2])!;
    assert.ok(Math.abs(stay[0] - died[0] - 0.25) < 0.02 && Math.abs(stay[2] - died[2]) < 0.02, `one step from where it died: the packets before the teleport (${stay})`);
    assert.equal(b.warns.filter((l) => /spawn point/.test(l)).length, 0);
    b.step(); assert.deepEqual(b.at(1, 25, 0, 0), [30, 0, 5], "a respawn 7 m off the enemy's point: put on the nearest spawn point");
    assert.ok(b.warns.some((l) => /respawned 7\.1 m from any spawn point/.test(l)), b.warns.join("\n"));
    b.step(); const next = b.at(1, 0, 0, 0);
    assert.ok(next && next[0] > 27, `and the run budget holds from there, no second free jump (${next})`);
    b.step(2500);
    b.core.respawnSync({ ...KEY, startTick: 15_000_000, type: 2, round: 1, slot: 1, respawnCount: 1, accountId: 2, charaId: 602002,
      weapons: { primary: K2, secondary: 0, melee: M7, explosive: K400, special: 0 } });
    b.step(); assert.deepEqual(b.at(1, -30, 0, 0.25), [-30, 0, 0.25], "an honest teleport onto a spawn point");
  } finally { GEO.spawns = []; }
});

// ---------------------------------------------------------------- (d) objective hits

test("(d) a hit on a map objective: from the shooter's eye, near the objective, not through a solid wall", () => {
  GEO.objectives.set(0, [-6, 1, 0]);
  try {
    const b = duel(-20);
    const obj = () => b.core.rooms[0].objects[0].life;
    const shoot = (start: [number, number, number], end: [number, number, number]) => {
      b.step(200);
      const before = obj();
      b.send(1, { hits: [{ start, end, victimSlot: 0, damage: 10, part: 1, objectType: 3, weaponId: K2 }] });
      return obj() < before;
    };
    assert.equal(shoot(EYE, [-6, 1, 0]), true, "an honest hit");
    assert.equal(shoot([-6, 1, 0], [-6, 1, 0]), false, "no origin (the old client sent the centre twice)");
    assert.equal(shoot([-5, 1.6, 0], [-6, 1, 0]), false, "fired from beside the objective, 5 m from the shooter");
    assert.equal(shoot(EYE, [-6, 1, 12]), false, "12 m from the objective");
    GEO.objectives.set(0, [30, 1, 0]);
    assert.equal(shoot(EYE, [30, 1, 0]), false, "behind the concrete wall at x = 10");
  } finally { GEO.objectives.clear(); }
});

// ---------------------------------------------------------------- (g) pick-ups

test("(g) a pick-up takes a weapon lying near the slot, each weapon once", () => {
  const b = duel(5);
  b.join(0); b.settle(); b.at(0, 20, 0, 0); b.at(1, 0, 0, 0); b.at(2, 5, 0, 0);
  const gun = { ammo: 5, extra: 0, reserve: 0, flags: 0x80, weaponId: K2 };
  const picked = (slot: number) => b.send(slot, { pickup: gun }).find((a) => a.slot === slot)?.pickup !== undefined;
  b.send(2, { drop: gun });
  b.step();
  assert.equal(picked(1), false, "5 m away: not relayed");
  assert.ok(b.warns.some((l) => /pick-up of 103004 5\.0 m from the nearest one/.test(l)), b.warns.join("\n"));
  for (const x of [1.25, 2.5, 3.75]) { b.step(200); b.at(1, x, 0, 0); }
  b.step();
  assert.equal(picked(1), true, "walked up to it");
  for (let x = 18; x >= 4; x -= 2) { b.step(300); b.at(0, x, 0, 0); }
  b.step(5000); // past the warn line's rate limit
  assert.equal(picked(0), false, "already taken");
  assert.ok(b.warns.some((l) => /slot 0: pick-up of 103004: none lies on the floor/.test(l)), b.warns.join("\n"));
});

// ---------------------------------------------------------------- (h) server HP, suicide credit

test("(h) life values: the match's own; the slot itself and a dead (watching) player get the number, the others alive / dead", () => {
  const b = duel(5);
  b.join(3); b.settle(); b.at(1, 0, 0, 0); b.at(2, 5, 0, 0); b.at(3, -5, 0, 0); b.step();
  b.sent.length = 0;
  b.send(1, { hits: [{ start: EYE, end: [5, 1.2, 0], victimSlot: 2, damage: 20, part: 1, objectType: 1, weaponId: K2 }] });
  const lifeOf = (peer: string, slot: number) => {
    const d = b.sent.find((x) => x.peer === peer);
    return d ? decodeActions(decodeServerGameData(d.data)!.actions).find((a) => a.slot === slot && a.hp !== undefined)?.hp : undefined;
  };
  assert.equal(b.life(2), 80);
  assert.equal(lifeOf("g2", 2), 80, "the victim learns its own life");
  assert.equal(lifeOf("g3", 2), 100, "a third player only learns it is alive");
  b.step();
  b.core.rooms[0].players[3].dead = true; // slot 3 died and watches
  b.sent.length = 0;
  b.send(2, { hp: 100, posRot: { x: 5, y: 0, z: 0, yaw: 0, pitch: 0, area: 0 } });
  assert.equal(lifeOf("g1", 2), 100, "the shooter: alive, not how hurt (and not the victim's own claim either)");
  assert.equal(lifeOf("g3", 2), 80, "a watching player sees the number, the match's, not the claim");
});

test("(h) a self-inflicted death within 3 s of an enemy's hit is that enemy's kill; later, a plain suicide", () => {
  const b = duel(5);
  const room = b.core.rooms[0], victim = room.players[2];
  assert.equal(b.core.recentAttacker(room, victim), null, "never hit");
  assert.equal(b.hit(1, 2, EYE, [5, 1.2, 0]), true);
  b.step(2900);
  assert.equal(b.core.recentAttacker(room, victim)?.killer.slot, 1, "2.9 s after slot 1's hit");
  assert.equal(b.core.recentAttacker(room, victim)?.weaponId, K2);
  b.step(200);
  assert.equal(b.core.recentAttacker(room, victim), null, "3.1 s: a suicide");
});

// ---------------------------------------------------------------- (i) throwables

test("(i) a blast hit is one thrown grenade going off: once, at one point; no throw, no blast", () => {
  const b = duel(8, { strikeLimit: 100 });
  const throwG = (idx: number, state: number, pos: [number, number, number], owner = 1, weaponId = K400) =>
    b.send(1, { grenades: [{ idx, g: { state, owner, weaponId, pos, vel: [4, 3, 0] } }] }).some((a) => a.slot === idx && a.grenade !== undefined);
  const blast = (c: [number, number, number], victim = 2) => { b.step(50); return b.hit(1, victim, c, [8, 1.2, 0], { weaponId: K400, damage: 30 }); };
  assert.equal(blast([7, 0.3, 0]), false, "no grenade was thrown");
  assert.ok(b.warns.some((l) => /blast of 407001 with no grenade of it going off/.test(l)), b.warns.join("\n"));
  assert.equal(throwG(0x10, 1, [0, 1.6, 0], 2), false, "a throw record for another slot is not relayed");
  assert.equal(throwG(0x10, 1, [0, 1.6, 0]), true, "the throw");
  b.step(2000);
  assert.equal(throwG(0x10, 2, [7, 0.3, 0]), true, "it goes off near the victim");
  assert.equal(blast([7, 0.3, 0]), true, "its blast");
  assert.equal(blast([7.2, 0.3, 0]), true, "the head line of the same blast");
  b.step(1500);
  assert.equal(blast([7, 0.3, 0]), false, "the same grenade a second time");
  assert.equal(throwG(0x11, 1, [0, 1.6, 0]), true);
  b.step(500);
  assert.equal(blast([70, 0.3, 0]), false, "a blast 70 m from the throw");
  assert.equal(throwG(0x12, 1, [0, 1.6, 0]), true);
  assert.equal(throwG(0x13, 1, [0, 1.6, 0]), false, "past the throws of one life");
  assert.equal(throwG(0x14, 1, [0, 1.6, 0], 1, K2), false, "a rifle is no throwable");
});
