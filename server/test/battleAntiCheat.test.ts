// Battle guard: the client declares kills (DEATH_REQ 5135), respawns (5137),
// the end of the clock (TIMERSYNC 5168) and the F2 test menu (5199). Each rule: one packet taken, one refused.
//   node --test test/battleAntiCheat.test.ts
import { coreDeath } from "./fakeRoom.ts";
import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { PacketReader, PacketWriter } from "../../src/net/packet.ts";
import { Account } from "../src/shared/account.ts";
import { PlayerEquipment, PlayerMissions } from "../src/shared/models.ts";
import { CouponEffects, data } from "../src/shared/data.ts";
import { MT } from "../src/game/progress.ts";
import { RoomModel, RoomState, SlotState, DeadEnum } from "../src/game/roomModel.ts";
import { battleGuard, handleDeath, handleDevBomb, handleRespawn, advanceBattleClock, handleTimerSync, fromServerMatch, handlePreStartBattle, handleStartBattle } from "../src/game/roomHandlers.ts";
import type { ChannelModel } from "../src/game/channel.ts";
import type { GameClient } from "../src/game/gameServer.ts";
import { matchCoreOf, matchEnd, matchOpen, matchHooks } from "../src/match/serverMatch.ts";
import { buildHandshake } from "../../src/net/matchUdp.ts";

const WEAPON = 105007, TDM = 4, BOMB = 8;
const opOf = (b: Uint8Array) => b[0] | (b[1] << 8);

/** n accounts fighting (slot i, team i % 2), the leader in slot 0, in battle for a minute */
function world(n = 2, roomType = TDM) {
  const sent: { to: bigint; op: number; bytes: Uint8Array }[] = [];
  const accounts: Account[] = [];
  const svc = {
    getAccount: (pid: bigint) => accounts.find((a) => a.playerId === pid) ?? null,
    send: (a: Account, b: Uint8Array) => { sent.push({ to: a.playerId, op: opOf(b), bytes: b }); },
    updateStatus: async () => {},
  };
  const ch = { id: 0, type: 0, serverId: 1, lobbyPlayers: [] as Account[], rooms: [] } as unknown as ChannelModel;
  const r = new RoomModel(3, ch, svc);
  Object.assign(r, { state: RoomState.BATTLE, mapId: 4, rule: 0, stage: 1, roomType, killTime: roomType === BOMB ? 0x03 : 0, leader: 0 });
  r.battleStart = r.matchStart = Date.now() - 60000;
  const clients: GameClient[] = [];
  const closed: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = new Account();
    Object.assign(a, { playerId: BigInt(100 + i), nickname: `P${i}`, rank: 10, slotId: i, room: r, isOnline: true });
    const c = { player: a, session: { send: (b: Uint8Array) => sent.push({ to: a.playerId, op: opOf(b), bytes: b }), close: () => closed.push(i) } };
    a.connection = c;
    accounts.push(a);
    clients.push(c as unknown as GameClient);
    const s = r.slots[i];
    s.playerId = a.playerId; s.state = SlotState.BATTLE; s.startTime = Date.now() - 60000;
    s.equipment = Object.assign(new PlayerEquipment(), { weaponPrimary: WEAPON });
  }
  return { r, accounts, clients, sent, closed, ops: (op: number) => sent.filter((x) => x.op === op) };
}

/** DEATH_REQ: C type, C count, C killer, D weapon, T xyz, C flag, C unk; frag: C victim, C class, C hitspot, H flag, C unk, T xyz, C assist, 4 B */
function deathReq(killer: number, victim: number, weapon = WEAPON, hitspot = 0x10): PacketReader {
  const w = new PacketWriter(64).writeC(0).writeC(1).writeC(killer).writeD(weapon).writeT(0).writeT(0).writeT(0).writeC(0).writeC(0);
  w.writeC(victim).writeC(Math.trunc(weapon / 100000)).writeC(hitspot).writeH(0).writeC(0).writeT(0).writeT(0).writeT(0).writeC(killer).writeB(new Uint8Array(4));
  return new PacketReader(w.toBytes());
}
const timerSync = (time: number, round = 1) => new PacketReader(new PacketWriter().writeD(time).writeT(0).writeC(round).writeC(5).writeC(0).writeH(30).toBytes());
const respawnReq = () => new PacketReader(new Uint8Array(160));

const guard0 = { ...battleGuard };
beforeEach(() => { mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000_000 }); });
afterEach(() => { mock.timers.reset(); Object.assign(battleGuard, guard0); });
const done = (w: ReturnType<typeof world>) => { w.r.stopTimers(); for (const s of w.r.slots) s.resetSlot(); };

// -----------------------------------------------------------------------------------------------------------------

test("5199 ends the bomb round only with PB_DEV_OPS", () => {
  const w = world(2, BOMB);
  battleGuard.devOps = false;
  handleDevBomb(w.clients[1], new PacketReader(new Uint8Array([2])));
  assert.equal(w.ops(5155).length, 0, "prod: ignored");
  assert.equal(w.r.ctRounds, 0);
  battleGuard.devOps = true;
  handleDevBomb(w.clients[1], new PacketReader(new Uint8Array([2])));
  assert.equal(w.ops(5155).length, 2, "dev: round over for both fighters");
  done(w);
});

// -----------------------------------------------------------------------------------------------------------------

test("clock expiry uses server time equally for every player", () => {
  const w = world(2, BOMB);
  w.r.battleStart = Date.now() - 181000; // TIMES[0] = 3 min: the server's round clock is out
  handleTimerSync(w.clients[1], timerSync(0));
  assert.equal(w.ops(5155).length, 2);
  assert.equal(w.r.slots[1].strikes, 0);
  handleTimerSync(w.clients[0], timerSync(0));
  assert.equal(w.ops(5155).length, 2, 'expiry is applied once');
  assert.equal(w.r.ctRounds, 1);
  done(w);
});

test("the server clock ends the round without a leader update", () => {
  const w = world(2, BOMB);
  w.r.battleStart = Date.now() - 60000; // 2 min left
  handleTimerSync(w.clients[0], timerSync(0));
  assert.equal(w.ops(5155).length, 0);
  assert.equal(w.r.slots[0].strikes, 1);
  w.r.battleStart = Date.now() - 178000; // 2 s left: inside the 3 s slack
  handleTimerSync(w.clients[0], timerSync(0));
  assert.equal(w.ops(5155).length, 0, "two seconds remain");
  w.r.battleStart = Date.now() - 181000;
  advanceBattleClock(w.r);
  assert.equal(w.ops(5155).length, 2);
  done(w);
});

// -----------------------------------------------------------------------------------------------------------------

test("the respawn after a core death waits RespawnTime (5 s minus the 1.5 s slack), then is served", () => {
  const w = world();
  coreDeath(w.r, 0, 1, WEAPON);
  assert.ok(w.r.slots[1].deathState & DeadEnum.Dead);
  handleRespawn(w.clients[1], respawnReq());
  assert.equal(w.ops(5138).length, 0, "held");
  mock.timers.tick(3400);
  assert.equal(w.ops(5138).length, 0);
  mock.timers.tick(200);
  assert.equal(w.ops(5138).length, 2, "served when due, to both fighters");
  assert.equal(w.r.slots[1].deathState, DeadEnum.Alive);
  done(w);
});


test("round modes: a core death on a fighter already dead this round is still skipped", () => {
  const w = world(2, BOMB);
  coreDeath(w.r, 0, 1, WEAPON);
  const n = w.ops(5136).length;
  mock.timers.tick(5000);
  coreDeath(w.r, 0, 1, WEAPON);
  assert.equal(w.ops(5136).length, n, "no second kill");
  assert.equal(w.r.slots[1].allDeaths, 1);
  done(w);
});

test("a Respawn100 coupon respawns at once", () => {
  const w = world();
  w.accounts[1].effects = CouponEffects.Respawn100;
  coreDeath(w.r, 0, 1, WEAPON);
  handleRespawn(w.clients[1], respawnReq());
  assert.equal(w.ops(5138).length, 2);
  done(w);
});


test("a weapon no slot of the match has still kills (honest clients report some by name) but earns no weapon mission", () => {
  // 1 card, 1 task: 5 kills with a weapon of class 5 (WEAPON 105007 and 105099 are both class 5)
  data.missionCards = [{ missionId: 99, cardBasicId: 0, missionBasicId: 0, arrayIdx: 0, flag: 15, missionLimit: 5, missionType: MT.KILL, mapId: 0, weaponReq: 5, weaponReqId: 0 }];
  const w = world();
  const ks = w.r.slots[0], v = w.r.slots[1];
  const m = new PlayerMissions();
  m.actualMission = 1; m.at(1).cardSetId = 99; m.at(1).currentCard = 0;
  w.accounts[0].mission = m; ks.missions = m.clone();
  coreDeath(w.r, 0, 1, 105099);
  assert.equal(w.ops(5136).length, 2, "the kill counts");
  assert.equal(ks.missions!.current.progress[0], 0, "no weapon mission");
  v.deathState = DeadEnum.Alive;
  coreDeath(w.r, 0, 1, WEAPON);
  assert.equal(ks.missions!.current.progress[0], 1);
  done(w);
});


test("the victim is a live fighter of the other team (or the killer itself)", () => {
  const w = world(3);
  handleDeath(w.clients[0], deathReq(0, 2)); // slot 2 = team 0, the killer's
  assert.equal(w.ops(5136).length, 0);
  handleDeath(w.clients[0], deathReq(0, 5)); // nobody in slot 5
  assert.equal(w.ops(5136).length, 0);
  handleDeath(w.clients[0], deathReq(0, 0)); // suicide
  assert.equal(w.ops(5136).length, 0);
  assert.equal(w.r.slots[0].deathState, DeadEnum.Alive);
  done(w);
});


test("strikes reach PB_BATTLE_STRIKES = the session drops once", () => {
  const w = world();
  battleGuard.strikes = 3;
  for (let i = 0; i < 4; i++) handleTimerSync(w.clients[1], timerSync(0));
  assert.deepEqual(w.closed, [1]);
  done(w);
});

test("client-reported kills cannot change the server score, including AI rooms", () => {
  const w = world(3);
  w.r.stage = 2;
  handleDeath(w.clients[0], deathReq(0, 1));
  assert.equal(w.ops(5136).length, 0);
  assert.equal(w.r.slots[1].deathState, DeadEnum.Alive);
  assert.equal(w.r.slots[0].allKills, 0);
  done(w);
});

test("a fall right after an enemy's hit is that enemy's kill; long after, a suicide", () => {
  const w = world(2);
  matchOpen(w.r.uniqueRoomId, w.r.seed, { barefistOnly: false }, () => {});
  try {
    const core = matchCoreOf(w.r.uniqueRoomId, w.r.seed)!;
    const key = { uniqueRoomId: w.r.uniqueRoomId >>> 0, roomSeed: w.r.seed >>> 0 };
    for (const slot of [0, 1]) core.receive(`p${slot}`, buildHandshake(65, slot, 100 + slot, key));
    const v = core.rooms[0].players[1];
    v.lastHitBy = 0; v.lastHitAt = Date.now() - 1000; v.lastHitWeapon = WEAPON;
    matchHooks.game=(_key,m)=>fromServerMatch(w.r,m);
    v.life=100;v.dead=false;
    core.movementDamage(1,100); // server detects the fall 1 s after slot 0 shot it
    assert.equal(w.r.slots[0].allKills, 1, "slot 0's kill");
    assert.equal(w.r.slots[1].allDeaths, 1);
    const ack = w.ops(5136).at(-1)!.bytes;
    assert.equal(ack[2 + 2], 0, "the 5136 names slot 0 as the killer");
    w.r.slots[1].deathState = DeadEnum.Alive;
    v.lastHitAt = Date.now() - 4000;
    v.life=100;v.dead=false;
    core.movementDamage(1,100); // server detects the fall 4 s after the hit
    assert.equal(w.r.slots[0].allKills, 1);
    assert.equal(w.r.slots[1].allDeaths, 2);
  } finally { matchHooks.game=null;matchEnd(w.r.uniqueRoomId, w.r.seed); done(w); }
});

test('Game kill notifications redact hidden enemy coordinates for each recipient', () => {
  const w=world(3);
  try {
    fromServerMatch(w.r,{t:'death',room:{roomId:w.r.roomId,channelId:w.r.channelId,serverId:w.r.serverId,uniqueRoomId:w.r.uniqueRoomId,roomSeed:w.r.seed},killerSlot:0,objectId:1,weaponId:WEAPON,killerPos:[19,3,28],deaths:[{slot:1,weaponClass:5,deathType:1,pos:[22,4,29],assistSlot:0}]});
    const killer=w.ops(5136).find(p=>p.to===100n),enemy=w.ops(5136).find(p=>p.to===101n),teammate=w.ops(5136).find(p=>p.to===102n);
    assert.ok(killer&&enemy&&teammate);
    const x=(bytes:Uint8Array)=>new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getFloat32(9,true);
    assert.equal(x(killer.bytes),19);assert.equal(x(teammate.bytes),19);
    assert.equal(x(enemy.bytes),0,'hidden killer location is absent from the Game channel too');
  } finally {done(w);}
});

test('a repeated respawn request cannot refill a living player or advance its generation', () => {
  const w=world();
  try {
    handleRespawn(w.clients[0],respawnReq());
    const count=w.r.slots[0].spawnsCount,packets=w.ops(5138).length;
    assert.equal(count,1);
    for(let i=0;i<5;i++)handleRespawn(w.clients[0],respawnReq());
    assert.equal(w.r.slots[0].spawnsCount,count);
    assert.equal(w.ops(5138).length,packets);
  } finally {done(w);}
});
test('a round-mode death and a late spectator wait for a server-authorized round restart', () => {
  const w=world(2,BOMB);
  try {
    w.r.slots[0].firstRespawn=false;w.r.slots[0].deathState=DeadEnum.Dead;w.r.slots[0].deathAt=Date.now()-60000;
    handleRespawn(w.clients[0],respawnReq());assert.equal(w.ops(5138).length,0);
    w.r.slots[1].spectator=true;
    handleRespawn(w.clients[1],respawnReq());assert.equal(w.ops(5138).length,0);
    w.r.slots[0].deathState|=DeadEnum.UseChat;
    handleRespawn(w.clients[0],respawnReq());assert.equal(w.ops(5138).length,2);
  } finally {done(w);}
});

test('replaying loading transitions cannot remove a living fighter from authoritative battle state', () => {
  const w=world();
  try {
    handlePreStartBattle(w.clients[0],new PacketReader(new PacketWriter().writeC(w.r.mapId).writeC(w.r.rule).writeC(w.r.stage).writeC(w.r.roomType).toBytes()));
    assert.equal(w.r.slots[0].state,SlotState.BATTLE);
    handleStartBattle(w.clients[0]);
    assert.equal(w.r.slots[0].state,SlotState.BATTLE);
  } finally {done(w);}
});
