// (f) the server-hosted match decides the C4 plant / defuse (matchCore.ts MissionData, missionServerClock): on the site, the
// right side, held for the plant time on the server's own clock. The client's packet time and a one-off claim count for nothing.
//   node --test src/host/test/mission.test.ts   (part of npm run test:match)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildGameData, buildHandshake, encodeUserAction, type ActionOut } from "../../net/matchUdp.ts";
import { MatchCore, type GameSyncOut, type MatchData } from "../matchCore.ts";

const mapData = JSON.parse(readFileSync(new URL("../data/matchData.json", import.meta.url), "utf8")) as MatchData;
const MAP = 12; // two sites (matchData.json maps[12].bombs)
const SITE_A = mapData.maps[MAP].bombs[0] as [number, number, number];
const KEY = { uniqueRoomId: (1 << 20) | 7, roomSeed: (MAP << 20) | (1 << 12) | 8 }; // RoomCondition.Bomb = 8
const START = 1, DEFUSE = 4; // BombFlag

class Bench {
  t = 20_000_000;
  bombs: Extract<GameSyncOut, { t: "bomb" }>[] = [];
  readonly core: MatchCore;
  constructor(config: Record<string, unknown> = {}) {
    this.core = new MatchCore({ send: () => {}, game: (m) => { if (m.t === "bomb") this.bombs.push(m); } },
      { now: () => this.t, data: mapData, config: { hitGeometry: false, moveCheck: false, ...config } });
  }
  peer(slot: number) { return `p${slot}`; }
  join(slot: number): void {
    this.core.receive(this.peer(slot), buildHandshake(65, slot, slot + 1, KEY));
    this.core.respawnSync({ ...KEY, startTick: 15_000_000, type: 0, round: 1, slot, respawnCount: 1, accountId: slot + 1, charaId: 602002,
      weapons: { primary: 0, secondary: 0, melee: 0, explosive: 0, special: 0 } });
  }
  send(slot: number, a: ActionOut, time = 1): void {
    this.core.receive(this.peer(slot), buildGameData({ slot, time, round: 0, respawn: 1, roundNumber: 0, accountId: slot + 1, unk1: 0 }, encodeUserAction(slot, a), KEY));
  }
  /** one state packet at `p` carrying the hold (id, site area, flag); 40 ms later */
  hold(slot: number, p: [number, number, number], id: number, flag: number, site = 0, time = 1): void {
    this.send(slot, { posRot: { x: p[0], y: p[1], z: p[2], yaw: 0, pitch: 0, area: 0 }, mission: { time: id, bomb: (site << 4) | flag } }, time);
    this.t += 40;
  }
  holdFor(slot: number, p: [number, number, number], id: number, flag: number, ms: number): void {
    for (let e = 0; e < ms; e += 40) this.hold(slot, p, id, flag);
  }
}
const near = (p: [number, number, number], dx = 0.5): [number, number, number] => [p[0] + dx, p[1], p[2]];

function bench(): Bench {
  const b = new Bench();
  b.join(0); b.join(1); // slot 0 FR (plants), slot 1 CT (defuses)
  return b;
}

test("(f) a plant held on the site for the plant time is the match's to announce", () => {
  const b = bench();
  b.holdFor(0, near(SITE_A), 1, START, 4900);
  assert.equal(b.bombs.length, 0, "not before 5 s");
  b.holdFor(0, near(SITE_A), 1, START, 200);
  assert.equal(b.bombs.length, 1);
  assert.equal(b.bombs[0].type, 0);
  assert.equal(b.bombs[0].slot, 0);
});

test("(f) the packet's own time does not shorten the hold, and a one-off claim plants nothing", () => {
  const b = bench();
  b.hold(0, near(SITE_A), 1, START, 0, 9999); // "my clock says the hold is long done"
  assert.equal(b.bombs.length, 0);
  b.t += 6000;
  b.hold(0, near(SITE_A), 1, START); // 6 s later, same hold id, nothing in between: a new hold
  assert.equal(b.bombs.length, 0);
});

test("(f) off the site, on the wrong side or after a gap the hold starts over", () => {
  const b = bench();
  b.holdFor(0, [SITE_A[0] + 10, SITE_A[1], SITE_A[2]], 1, START, 6000);
  assert.equal(b.bombs.length, 0, "10 m from the site");
  b.holdFor(1, near(SITE_A), 2, START, 6000);
  assert.equal(b.bombs.length, 0, "CT cannot plant");
  b.holdFor(0, near(SITE_A), 3, START, 3000);
  b.holdFor(0, [SITE_A[0] + 10, SITE_A[1], SITE_A[2]], 3, START, 400);
  b.holdFor(0, near(SITE_A), 3, START, 3000);
  assert.equal(b.bombs.length, 0, "left the site for a moment: 3 s + 3 s is no plant");
  b.holdFor(0, near(SITE_A), 3, START, 2100);
  assert.equal(b.bombs.length, 1, "5 s since it came back");
});

test("(f) the defuse: CT only, at the planted bomb, for the defuse time", () => {
  const b = bench();
  b.holdFor(0, near(SITE_A), 1, START, 5100);
  assert.equal(b.bombs.length, 1);
  b.holdFor(0, near(SITE_A), 2, DEFUSE, 8000);
  assert.equal(b.bombs.length, 1, "FR cannot defuse");
  b.holdFor(1, near(SITE_A, 15), 3, DEFUSE, 8000);
  assert.equal(b.bombs.length, 1, "15 m from the bomb");
  b.holdFor(1, near(SITE_A, -0.5), 4, DEFUSE, 6900);
  assert.equal(b.bombs.length, 1, "not before 7 s");
  b.holdFor(1, near(SITE_A, -0.5), 4, DEFUSE, 200);
  assert.equal(b.bombs.length, 2);
  assert.equal(b.bombs[1].type, 1);
  assert.equal(b.bombs[1].slot, 1);
});
