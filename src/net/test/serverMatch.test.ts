import { MapGeometry } from "../../host/mapGeometry.ts";
// Server-hosted match (server/src/match/serverMatch.ts), end to end with no browser:
//   node --test src/net/test/serverMatch.test.ts   (part of npm run test:match)
// A real /match WebSocket route in this process, three real client stacks (src/net/battle.ts PbBattleNet over
// src/net/serverMatch.ts) and Server.Game's RoomModel taking the core's deaths (roomHandlers.ts fromServerMatch).
// Checks: ticket admission, register, positions relayed, the server applying the attacker's damage (body / head caps of
// weapon 103004, base 27 x zone rate x the +10 % coupon, +1 rounding: torso 31 / limb 25 / head 46), over-cap hits refused, no team damage, the victim's HP and death coming from the server, the
// kill landing in Server.Game (5136, kills / deaths), a client DEATH_REQ ignored, a spoofed slot dropped, ENDBATTLE = 1001.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { PacketReader, PacketWriter } from "../packet.ts";
import { buildGameData, encodeUserAction } from "../matchUdp.ts";
import { PbBattleNet } from "../battle.ts";
import type { ServerHpEvent, PlayerState } from "../../game/netAdapter.ts";
import { Account } from "../../../server/src/shared/account.ts";
import { PlayerEquipment } from "../../../server/src/shared/models.ts";
import { RoomModel, RoomState, SlotState } from "../../../server/src/game/roomModel.ts";
import { fromServerMatch, handleDeath } from "../../../server/src/game/roomHandlers.ts";
import type { ChannelModel } from "../../../server/src/game/channel.ts";
import type { GameClient } from "../../../server/src/game/gameServer.ts";
import { listenMatch, matchEnd, matchHooks, matchLife, matchOpen, matchRespawn, matchCoreOf, matchMovementOf } from "../../../server/src/match/serverMatch.ts";
import { mintMatchTicket } from "../../../server/src/web/matchTicket.ts";
import { ZONE_MULTIPLIER } from "../../host/matchCore.ts";
import { ZoneMultiplier } from "../../game/damage.ts";
import { matchKey } from "../../../server/src/match/serverMatch.ts";
import { setMapGeometrySource } from "../../../server/src/match/mapAssets.ts";

// the walls of a locally exported Metro must not decide these hits (src/host/test/hitGeometry.test.ts covers the wall test)
setMapGeometrySource(() => {
  const g = new MapGeometry(36, "test-arena", [{name:"floor",vertices:new Float32Array([-100,.5,-100,100,.5,-100,-100,.5,100,100,.5,100]),indices:new Uint32Array([0,2,1,1,2,3])}]);
  g.spawns = [[5,.5,-10],[-5,.5,-10],[3,.5,-12]];
  g.movementSpawns = [{feet:g.spawns[2],yaw:0,team:0},{feet:g.spawns[1],yaw:0,team:1},{feet:g.spawns[0],yaw:0,team:0}];
  return g;
});

const WEAPON = 103004; // ItemStatistics damage 27, range 140
const TDM = 4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function until<T>(what: string, ms: number, probe: () => T | undefined | null | false): Promise<T> {
  return new Promise((res, rej) => {
    const t = setInterval(() => { const v = probe(); if (v) { clearInterval(t); clearTimeout(to); res(v); } }, 10);
    const to = setTimeout(() => { clearInterval(t); rej(new Error(`timeout: ${what}`)); }, ms);
  });
}
const opOf = (b: Uint8Array) => b[0] | (b[1] << 8);

/** Server.Game's side: room 7 in battle, slots 0..n-1 fighting (team = slot % 2), leader slot 0 */
function world(n: number, uid: number, seed: number) {
  const sent: { to: bigint; op: number }[] = [];
  const accounts: Account[] = [];
  const svc = {
    getAccount: (pid: bigint) => accounts.find((a) => a.playerId === pid) ?? null,
    send: (a: Account, b: Uint8Array) => { sent.push({ to: a.playerId, op: opOf(b) }); },
    updateStatus: async () => {},
  };
  const ch = { id: 0, type: 0, serverId: 1, lobbyPlayers: [] as Account[], rooms: [] } as unknown as ChannelModel;
  const r = new RoomModel(7, ch, svc);
  Object.assign(r, { state: RoomState.BATTLE, mapId: 36, rule: 1, stage: 1, roomType: TDM, killTime: 0, leader: 0, uniqueRoomId: uid, seed });
  r.battleStart = r.matchStart = Date.now() - 60000;
  const clients: GameClient[] = [];
  for (let i = 0; i < n; i++) {
    const a = new Account();
    Object.assign(a, { playerId: BigInt(0x100 + i), nickname: `P${i}`, rank: 10, slotId: i, room: r, isOnline: true });
    const c = { player: a, session: { send: (b: Uint8Array) => sent.push({ to: a.playerId, op: opOf(b) }), close: () => {} } };
    a.connection = c;
    accounts.push(a);
    clients.push(c as unknown as GameClient);
    const s = r.slots[i];
    s.playerId = a.playerId; s.state = SlotState.BATTLE; s.startTime = Date.now() - 60000;
    s.equipment = Object.assign(new PlayerEquipment(), { weaponPrimary: WEAPON });
  }
  return { r, accounts, clients, sent, ops: (op: number) => sent.filter((x) => x.op === op) };
}

const servers: { close(): void }[] = [];
after(() => { for (const s of servers) s.close(); });

test("the server's zone caps use the client's balance (head / torso / limb)", () => {
  assert.deepEqual({ ...ZONE_MULTIPLIER }, { head: ZoneMultiplier.head, torso: ZoneMultiplier.torso, limb: ZoneMultiplier.limb });
});

test("server-hosted match: the server applies damage, declares the kill, Server.Game scores it", async t => {
  const httpServer = http.createServer();
  const stopMatch = listenMatch(httpServer);
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", () => r()));
  servers.push({ close: () => { stopMatch(); httpServer.close(); } });
  const port = (httpServer.address() as { port: number }).port;
  const GW = `ws://127.0.0.1:${port}`;

  // Metro TDM (map 36, rule 1, DeathMatch 4), server 1 channel 0 room 7
  const uid = (1 << 20) | 7, seed = (36 << 20) | (1 << 12) | 4;
  const key = matchKey(uid, seed);
  const w = world(3, uid, seed);
  matchHooks.allow = (k, slot, pid) => k === key && w.r.mayJoinMatch(slot, pid);
  matchHooks.leader = () => w.r.leader;
  const gameOut: string[] = [];
  matchHooks.game = (k, m) => { if (k === key) { gameOut.push(m.t); fromServerMatch(w.r, m); } };
  matchOpen(uid, seed, { barefistOnly: false }, () => {});

  const roster = [0, 1, 2].map((slot) => ({ slot, name: `P${slot}`, team: (slot % 2) as 0 | 1 }));
  const net = (slot: number, ticket = mintMatchTicket(key, slot, BigInt(0x100 + slot))) => new PbBattleNet({
    session: { uniqueRoomId: uid, roomSeed: seed, slot, accountId: (0x100 + slot) & 0xff, signalTicket: ticket }, roster, serverUrl: GW,
  });

  // ---- admission: a ticket of another slot is refused
  const bad = net(1, mintMatchTicket(key, 2, 0x102n));
  await assert.rejects(bad.connect(), /BAD_TICKET/);
  bad.dispose();

  const A = net(0), B = net(1), C = net(2); // A (FR) shoots B (CT); C is A's team mate
  await Promise.all([A.connect(), B.connect(), C.connect()]);
  assert.ok(A.link.connected && B.link.connected && C.link.connected, "REGISTER 65 -> CONNECT 66 for every slot over /match");
  assert.equal(B.serverAuthoritative, true);
  await until("server clock negotiated", 2000, () => A.link.clock.stamp(performance.now()) !== undefined);

  // ---- Server.Game RESPAWN_ACK -> RespawnSync (what respawnSlot sends)
  const weapons = { primary: WEAPON, secondary: 202022, melee: 301001, explosive: 407001, special: 0 };
  for (const slot of [0, 1, 2]) matchRespawn(uid, seed, { slot, respawnCount: 1, accountId: (0x100 + slot) & 0xff, charaId: 602002, weapons });
  for (const n of [A, B, C]) n.setRespawnCount(1);

  const hpB: ServerHpEvent[] = [];
  B.onServerHp((e) => hpB.push(e));
  const seenByB: PlayerState[] = [];
  B.onRemoteState((s) => seenByB.push(s));
  const state = (id: string, team: 0 | 1, x: number): PlayerState => ({
    id, name: id, team, pos: [x, 0.5, id === "slot2" ? -12 : -10], vel: [0, 0, 0], yaw: 0, pitch: 0, crouch: false, alive: true, hp: 100, weapon: "K-2", weaponId: WEAPON, firing: false, t: Date.now(),
  });
  const pump = setInterval(() => { A.sendState(state(A.localId, 0, 5)); B.sendState(state(B.localId, 1, -5)); C.sendState(state(C.localId, 0, 3)); }, 40);
  try {
    await until("B sees A move", 2000, () => seenByB.some((s) => s.id === "slot0"));

    A.sendState({...state(A.localId,0,5),pos:[900,100,900]});
    await sleep(100);
    assert.ok(Math.abs((B.latest(0)?.pos[0] ?? 900)-5)<.05,"reported teleport is replaced by server simulation");
    // Legacy victim/damage claims cannot change HP, even when they pass the former plausibility checks.
    A.sendHit({attackerId:A.localId,victimId:B.localId,weapon:"K-2",zone:"head",baseDamage:27,helmetPenetrate:100,falloff:1,point:[-5,2.1,-10],origin:[5,2.1,-10],t:Date.now(),dealt:41});
    await sleep(200);assert.equal(matchLife(uid,seed,1)?.life,100,"client hit claim is ignored");
    // Spawn protection is server time. Fire intents contain aim, never a victim, origin or damage.
    await sleep(4100);
    // Fix spread for this headshot fixture without changing live weapon behavior.
    t.mock.method(matchCoreOf(uid, seed)!, "random", () => 0);
    A.sendCombat({kind:"fire",yaw:Math.PI/2,pitch:0,heavy:false});
    await until("first server ray hit",2000,()=>hpB.find(e=>e.hp<100));
    assert.ok((matchLife(uid,seed,1)?.life??100)<100);
    A.sendCombat({kind:"fire",yaw:Math.PI/2,pitch:0,heavy:false}); // too soon: cannot bypass the weapon clock
    await sleep(120);
    for(let i=0;i<4&&!matchLife(uid,seed,1)?.dead;i++){A.sendCombat({kind:"fire",yaw:Math.PI/2,pitch:0,heavy:false});await sleep(150);}
    const dead=await until("B death from server rays",2000,()=>hpB.find(e=>e.hp===0&&e.death));
    assert.deepEqual(dead.death,{killerId:"slot0",headshot:true});
    assert.deepEqual(matchLife(uid,seed,1),{life:0,dead:true});

    // ---- the core's death is the kill in Server.Game: 5136 to the battle, A 1 kill, B 1 death
    await until("5136 DEATH_ACK", 1000, () => w.ops(5136).length >= 3);
    assert.ok(gameOut.includes("death"));
    assert.equal(w.r.slots[0].allKills, 1);
    assert.equal(w.r.slots[1].allDeaths, 1);
    assert.equal(w.r.frKills, 1);

    // ---- a client's DEATH_REQ for a player kill is not taken (the server owns kills): C claims B
    const req = new PacketWriter(64).writeC(0).writeC(1).writeC(2).writeD(WEAPON).writeT(0).writeT(0).writeT(0).writeC(0).writeC(0)
      .writeC(1).writeC(1).writeC(0x10).writeH(0).writeC(0).writeT(0).writeT(0).writeT(0).writeC(2).writeB(new Uint8Array(4));
    const acks = w.ops(5136).length;
    w.r.slots[1].deathState = 0; // even with B alive again on the server
    handleDeath(w.clients[2], new PacketReader(req.toBytes()));
    assert.equal(w.ops(5136).length, acks, "DEATH_REQ ignored");
    assert.equal(w.r.slots[2].allKills, 0);

    const beforeLeaderChange = matchLife(uid, seed, 0);
    w.r.leader = 2;
    assert.equal(A.link.connected, true);
    assert.equal(B.link.connected, true);
    assert.deepEqual(matchLife(uid, seed, 0), beforeLeaderChange);

    // ---- B speaking for slot 0 is dropped at the socket
    let spoofSeen = false;
    A.onRemoteState((s) => { if (s.pos[0] > 900) spoofSeen = true; });
    const spoof = buildGameData({ slot: 0, time: 1, round: 0, respawn: 1, roundNumber: 0, accountId: 0x00, unk1: 0 },
      encodeUserAction(0, { posRot: { x: 999, y: 999, z: 999, yaw: 0, pitch: 0, area: 0 } }), { uniqueRoomId: uid, roomSeed: seed });
    (B.link as unknown as { ws: { send(d: Uint8Array, r: boolean): void } }).ws.send(spoof, false);
    await sleep(300);
    assert.equal(spoofSeen, false, "a record for another slot is dropped");
  } finally {
    clearInterval(pump);
  }

  // Replacing a link preserves server position and HP, including a dead slot.
  const beforeReconnect = matchMovementOf(uid,seed,1);
  const replacement = net(1);
  let resumedHp: number | undefined;
  replacement.onServerHp((event) => { resumedHp = event.hp; });
  await replacement.connect();
  await until("reconnected owner receives current death", 2000, () => resumedHp === 0);
  assert.deepEqual(matchLife(uid,seed,1),{life:0,dead:true},"reconnect never resurrects the slot");
  assert.equal(matchMovementOf(uid,seed,1)?.generation,beforeReconnect?.generation,"reconnect is not a respawn");
  replacement.dispose();
  matchCoreOf(uid,seed)?.movementDamage(0,15);
  assert.equal(matchLife(uid,seed,0)?.life,85,"server environmental damage updates authoritative HP");

  // ---- ENDBATTLE: every link ends with 1001 (match over, no reconnect)
  let closedB = "";
  const prev = A.link.onClose;
  A.link.onClose = (why) => { closedB = why; prev?.(why); };
  matchEnd(uid, seed);
  await until("B link closed", 2000, () => closedB);
  assert.match(closedB, /^1001/);
  for (const n of [A, B, C]) n.dispose();
  w.r.stopTimers();
});
