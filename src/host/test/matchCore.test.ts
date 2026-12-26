// The Server.Match port (src/host/matchCore.ts) against the vectors made by the original C# (src/net/test/match-vectors.json:
// Udp121Cipher.cs + Bitwise.cs + BaseWriteCode compiled with csc), and against the client codec.
//   node --test src/host/test/matchCore.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bitwiseDecrypt } from "../../net/bitwise.ts";
import { buildGameData, buildHandshake, buildPing, decodeActions, decodeServerGameData, encodeUserAction, type ActionIn, type ActionOut, type HitInfo } from "../../net/matchUdp.ts";
import { DEFAULT_CONFIG, MatchCore, type GameSyncOut, type MatchData } from "../matchCore.ts";

const v = JSON.parse(readFileSync(new URL("../../net/test/match-vectors.json", import.meta.url), "utf8"));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const bytes = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));
const KEY = { uniqueRoomId: 0x00101005, roomSeed: 0x02401004 };
/** Settings.ini as deployed for the dedicated server (AntiScript = False): the port's own behaviour, nochecks */
const SERVER_MATCH = { antiScript: false, checkLoadout: false, fireRateCap: false, hitGeometry: false, moveCheck: false };

test("BaseWriteCode + EncryptServerToClient reproduce the C# S->C datagram byte for byte", () => {
  const dg = bytes(v.s2cDatagram);
  const view = new DataView(dg.buffer);
  const time = view.getFloat32(2, true);
  const len = view.getUint16(7, true);
  const blob = bitwiseDecrypt(dg.slice(25, len), (len % 6) + 1);
  // the 7 random bytes: key2 (header off 13) + iv1, iv2, mix (blob head)
  const rnd = Uint8Array.from([...dg.subarray(13, 17), blob[0], blob[1], blob[2]]);
  const core = new MatchCore({ send() {} }, { cipherBytes: () => rnd });
  const out = core.baseWriteCode(dg[0], bytes(v.actions), dg[1], time, dg[6], dg[9], dg[10], dg[11]);
  assert.equal(hex(out), v.s2cDatagram);
});

test("a C# C->S datagram through register, respawn, damage and relay", () => {
  const sent: { peer: string; data: Uint8Array; rel: boolean }[] = [];
  const game: GameSyncOut[] = [];
  let now = 1_000_000;
  const core = new MatchCore({ send: (peer, data, rel) => sent.push({ peer, data, rel }), game: (m) => game.push(m) }, { now: () => now, config: SERVER_MATCH });
  // the vector's sender: slot 3, accountId 42, respawn 1; a victim in slot 2
  core.receive("pA", buildHandshake(65, 3, 42, KEY));
  core.receive("pB", buildHandshake(65, 2, 7, KEY));
  assert.deepEqual(sent.map((s) => [s.peer, s.data[0], s.rel]), [["pA", 66, true], ["pB", 66, true]]);
  // before any RespawnSync the room has no StartTime: game data is dropped (ProcessPVPPacket)
  core.receive("pA", bytes(v.c2sDatagram));
  assert.equal(sent.length, 2);
  for (const [slot, acc] of [[3, 42], [2, 7]]) core.respawnSync({ ...KEY, startTick: now - 5000, type: 0, round: 1, slot, respawnCount: 1, accountId: acc, charaId: 602002 });
  sent.length = 0;
  now += 10;
  core.receive("pA", bytes(v.c2sDatagram));
  assert.equal(sent.length, 1, "relayed to the other slot only");
  assert.equal(sent[0].peer, "pB");
  assert.equal(sent[0].rel, true, "hit + events ride the reliable channel");
  const dec = decodeServerGameData(sent[0].data)!;
  assert.equal(dec.header.slot, 255);
  const acts = decodeActions(dec.actions);
  const rec = acts.find((a) => a.slot === 3)!;
  // Method0 re-encodes the record: PosRotation gains SoundPosRotation (the packet time)
  assert.ok(rec.flags & 0x00800000);
  assert.deepEqual([rec.posRot!.x, rec.posRot!.y, rec.posRot!.z], [12.5, 1.75, -30.25]);
  assert.equal(rec.hits![0].damage, 33);
  // ObjectType.User hit: Server.Match applies it (100 - 33) and appends the events (PROTOCOL_EVENTS_ACTION type 2)
  const hp = acts.find((a: ActionIn) => a.slot === 2 && a.hp !== undefined && !a.posRot)!;
  assert.equal(hp.hp, 67);
  assert.equal(game.length, 0, "no death yet");
});

test("ping is echoed, unregister frees the slot, a wrong UDP version is refused", () => {
  const sent: { peer: string; data: Uint8Array }[] = [];
  const core = new MatchCore({ send: (peer, data) => sent.push({ peer, data }) });
  core.receive("p1", buildHandshake(65, 0, 1, KEY));
  const ping = buildPing(0, 1, KEY, 3);
  core.receive("p1", ping);
  assert.equal(hex(sent[1].data), hex(ping));
  core.receive("p1", buildHandshake(67, 0, 1, KEY));
  assert.equal(core.getRoom(KEY.uniqueRoomId, KEY.roomSeed), null, "last player out removes the room");
  const bad = new MatchCore({ send: (peer, data) => sent.push({ peer, data }) }, { config: { udpVersion: "1508.7" } });
  const n = sent.length;
  bad.receive("p1", buildHandshake(65, 0, 1, KEY));
  assert.equal(sent.length, n);
});

test("a stale respawn counter makes the shooter's User hits invalid (RespawnIsValid)", () => {
  const sent: Uint8Array[] = [];
  const core = new MatchCore({ send: (_p, d) => sent.push(d) }, { config: SERVER_MATCH });
  core.receive("a", buildHandshake(65, 0, 1, KEY));
  core.receive("b", buildHandshake(65, 1, 2, KEY));
  for (const [slot, acc] of [[0, 1], [1, 2]]) core.respawnSync({ ...KEY, startTick: Date.now() - 1000, type: 0, round: 1, slot, respawnCount: 4, accountId: acc });
  const hit = (respawn: number) => buildGameData({ slot: 0, time: 1, round: 0, respawn, roundNumber: 0, accountId: 1, unk1: 0 },
    encodeUserAction(0, { hits: [{ start: [0, 0, 0], end: [1, 0, 0], victimSlot: 1, damage: 10, part: 1, objectType: 1, weaponId: 100003001 }] }), KEY);
  sent.length = 0;
  core.receive("a", hit(3));
  const stale = decodeActions(decodeServerGameData(sent[0])!.actions);
  assert.equal(stale.find((a) => a.slot === 0)!.hits!.length, 0, "hit removed");
  assert.ok(!stale.some((a) => a.slot === 1));
  sent.length = 0;
  core.receive("a", hit(4));
  const ok = decodeActions(decodeServerGameData(sent[0])!.actions);
  assert.equal(ok.find((a) => a.slot === 1 && a.hp !== undefined)!.hp, 90);
});

// ---- shared match data

const mapData = JSON.parse(readFileSync(new URL("../data/matchData.json", import.meta.url), "utf8")) as MatchData;
// Metro TDM seed (map 36, rule 1, DeathMatch 4): MapStructure objects load at the first respawn
const MAP_KEY = { uniqueRoomId: (1 << 20) | 7, roomSeed: (36 << 20) | (1 << 12) | 4 };
// ----anti-cheat: every rule lets an honest case through and
// drops a forged one. The web client's hits are ObjectType.UserObject: Server.Match relays them untouched and the victim
// applies them, so a dropped hit is one missing from the relayed record.

const ST = mapData.itemStats!;
const K2 = 103004, K2_SAME_NAME = 103047, CHEYTAC = 105030, SHOTGUN = 106001, JACKHAMMER = 106019, UZI = 118004;
const MK23_DUAL = 214001, M7 = 301001, KRISS = 104013, KRISS_DUAL = 118001, PISTOL = 202022, K400 = 407001;
type Hit = { victim: number; damage: number; part?: number; weapon: number; objectType?: number };
const webHit = (h: Hit): HitInfo => ({ start: [0, 1.5, 0], end: [0, 1.5, 0], victimSlot: h.victim, damage: h.damage, part: h.part ?? 1,
  objectType: h.objectType ?? 2, weaponId: h.weapon });
const concat = (parts: Uint8Array[]) => {
  const o = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { o.set(p, i); i += p.length; }
  return o;
};
type Loadout = Partial<{ primary: number; secondary: number; melee: number; explosive: number; special: number }>;

/** a server core with delegated AI seats: peer "host" = the leader's own link (slot 0), "g<slot>" = a guest */
class Bench {
  t = 20_000_000;
  sent: { peer: string; data: Uint8Array }[] = [];
  kicks: string[] = [];
  warns: string[] = [];
  readonly core: MatchCore;
  readonly key: typeof MAP_KEY;
  constructor(key = MAP_KEY, config: Partial<typeof DEFAULT_CONFIG> = {}) {
    this.key = key;
    this.core = new MatchCore({ send: (peer, data) => this.sent.push({ peer, data }), kick: (peer) => this.kicks.push(peer), warn: (l) => this.warns.push(l) },
      { now: () => this.t, data: mapData, config });
  }
  peer(slot: number): string { return slot === 0 ? "host" : `g${slot}`; }
  join(slot: number, w: Loadout = {}): void {
    this.core.receive(this.peer(slot), buildHandshake(65, slot, slot + 1, this.key));
    this.core.respawnSync({ ...this.key, startTick: 15_000_000, type: 0, round: 1, slot, respawnCount: 1, accountId: slot + 1, charaId: 602002,
      weapons: { primary: 0, secondary: 0, melee: 0, explosive: 0, special: 0, ...w } });
  }
  /** one datagram of `slot`'s peer with these records; the records as the core relays them */
  send(slot: number, ...records: [number, ActionOut][]): ActionIn[] {
    this.sent.length = 0;
    const body = concat(records.map(([s, a]) => encodeUserAction(s, a)));
    this.core.receive(this.peer(slot), buildGameData({ slot, time: 1, round: 0, respawn: 1, roundNumber: 0, accountId: slot + 1, unk1: 0 }, body, this.key));
    const out = this.sent[0];
    return out ? decodeActions(decodeServerGameData(out.data)!.actions) : [];
  }
  /** the hits of `from`'s own record that were relayed */
  hits(from: number, ...hs: Hit[]): HitInfo[] {
    return this.send(from, [from, { hits: hs.map(webHit) }]).find((a) => a.slot === from)?.hits ?? [];
  }
}

test("anti-cheat is on by default; ItemStatistics + pef in matchData.json", () => {
  assert.equal(DEFAULT_CONFIG.antiScript, true);
  assert.equal(DEFAULT_CONFIG.checkLoadout, true);
  assert.equal(DEFAULT_CONFIG.fireRateCap, true);
  assert.ok(DEFAULT_CONFIG.strikeLimit > 1, "never on the first rejection");
  assert.deepEqual([ST[K2].damage, ST[K2].fireDelay], [27, 0.075]);
  assert.ok(ST[CHEYTAC].damageMax! > ST[CHEYTAC].damage, "the active client's pef maximum exceeds the XML base");
  assert.equal(ST[SHOTGUN].hits, 8);
  assert.equal(ST[UZI].hits, 2, "DualSMG: both guns every shot");
  assert.equal(mapData.weaponGroup![702001001], mapData.weaponGroup![M7], "battle.ts WEAPON_IDS M-7 = the knife's name group");
});

test("(a) damage: honest maximum passes, inflated damage is dropped", () => {
  const b = new Bench();
  b.join(0, { primary: K2 }); b.join(1, { primary: CHEYTAC, melee: M7 }); b.join(2);
  // K-2 27 x Body 1.2 x coupon 1.1 = 36 (the original allowed 27 + 30 % = 35)
  assert.equal(b.hits(0, { victim: 1, damage: 36, weapon: K2 }).length, 1);
  assert.equal(b.hits(0, { victim: 1, damage: 37, weapon: K2 }).length, 0);
  assert.equal(b.hits(0, { victim: 1, damage: 2047, weapon: K2 }).length, 0);
  // Headshots are bounded by 1.5x weapon damage.
  assert.equal(b.hits(0, { victim: 1, damage: 41, part: 14, weapon: K2 }).length, 1);
  assert.equal(b.hits(0, { victim: 1, damage: Math.round((ST[K2].damageMax ?? ST[K2].damage) * 1.5) + 1, part: 14, weapon: K2 }).length, 0);
  // Cross and Portable have different pef maxima. Exercise the active table's exact boundary, not Cross's 173.
  const sniperMax = Math.trunc((ST[CHEYTAC].damageMax ?? ST[CHEYTAC].damage) * 1.2 * 1.1 + 0.5);
  assert.equal(b.hits(1, { victim: 0, damage: sniperMax, weapon: CHEYTAC }).length, 1);
  assert.equal(b.hits(1, { victim: 0, damage: sniperMax + 1, weapon: CHEYTAC }).length, 0);
  assert.equal(b.hits(1, { victim: 0, damage: 108, weapon: M7 }).length, 1);
  assert.equal(b.hits(1, { victim: 0, damage: 130, weapon: M7 }).length, 0);
  assert.ok(b.warns.some((l) => /slot 0: hit 37 part 1 with 103004/.test(l)), b.warns.join("\n"));
});

test("(a) a client prop-break notification cannot authorize extra car-blast damage", () => {
  const b = new Bench({ uniqueRoomId: MAP_KEY.uniqueRoomId, roomSeed: (6 << 20) | (1 << 12) | 4 }); // a map with exploding cars
  assert.equal(mapData.propBlast![6], 100);
  b.join(0); b.join(1, { secondary: PISTOL }); b.join(2);
  const car: Hit = { victim: 0x8000 + 3, damage: 1, weapon: PISTOL, objectType: 3 }; // battle.ts prop break
  assert.equal(b.hits(1, { victim: 2, damage: 90, weapon: PISTOL }).length, 0, "pistol 25: 90 is no bullet");
  assert.equal(b.hits(1, { victim: 2, damage: 90, weapon: PISTOL }, car).length, 0, "only a server-confirmed prop explosion can apply blast damage");
});

test("(b) loadout: the RESPAWN's items (by name group), Dual swap, defaults and dropped pick-ups pass; any other weapon is dropped", () => {
  const b = new Bench();
  b.join(0); b.join(1, { primary: K2_SAME_NAME, secondary: KRISS, melee: M7 }); b.join(2, { primary: CHEYTAC });
  assert.equal(b.hits(1, { victim: 0, damage: 30, weapon: K2_SAME_NAME }).length, 1);
  assert.equal(b.hits(1, { victim: 0, damage: 30, weapon: K2 }).length, 1, "weaponIdOfName gives the first K-2 id");
  assert.equal(b.hits(1, { victim: 0, damage: 60, weapon: 702001001 }).length, 1, "WEAPON_IDS M-7 = the slot's knife");
  assert.equal(b.hits(1, { victim: 0, damage: 22, weapon: KRISS_DUAL }).length, 1, "Extension2 Dual swap");
  assert.equal(b.hits(1, { victim: 0, damage: 90, weapon: K400 }).length, 1, "RESPAWN grenade 0: the client's default K-400");
  assert.equal(b.hits(1, { victim: 0, damage: 100, weapon: CHEYTAC }).length, 0, "not in slot 1's loadout");
  // WeaponSync: a weapon the slot does not have is not relayed
  assert.equal(b.send(1, [1, { weapon: { weaponId: CHEYTAC } }]).find((a) => a.slot === 1)?.weaponId, undefined);
  assert.equal(b.send(1, [1, { weapon: { weaponId: K2_SAME_NAME } }]).find((a) => a.slot === 1)?.weaponId, K2_SAME_NAME);
  // a pick-up counts only for an item somebody dropped
  b.send(1, [1, { pickup: { ammo: 5, extra: 0, reserve: 0, flags: 0, weaponId: SHOTGUN } }]);
  assert.equal(b.hits(1, { victim: 0, damage: 20, weapon: SHOTGUN }).length, 0, "nobody dropped a shotgun");
  b.send(2, [2, { drop: { ammo: 5, extra: 0, reserve: 0, flags: 0, weaponId: CHEYTAC } }]);
  b.send(1, [1, { pickup: { ammo: 5, extra: 0, reserve: 0, flags: 0, weaponId: CHEYTAC } }]);
  assert.equal(b.hits(1, { victim: 0, damage: 100, weapon: CHEYTAC }).length, 1, "slot 2's dropped Cheytac, picked up");
});

test("(b) the active client's Claymore hits pass in the explosive slot and over-damage is dropped", () => {
  const claymore = ST[407113] ? 407113 : 407023;
  assert.equal(ST[claymore]?.damage, 65, "the exported Claymore base damage");
  const b = new Bench();
  b.join(0); b.join(1, { explosive: claymore }); b.join(2);
  assert.equal(b.hits(1, { victim: 0, damage: 65, weapon: claymore }).length, 1);
  assert.equal(b.hits(1, { victim: 0, damage: 2047, weapon: claymore }).length, 0);
});

test("(b) all clients, including the leader, may only send their own slot", () => {
  const b = new Bench();
  b.join(0, { primary: K2 }); b.join(1, { primary: K2 }); b.join(2, { primary: K2 });
  const forged = b.send(1, [1, { hp: 100 }], [2, { hits: [webHit({ victim: 0, damage: 30, weapon: K2 })] }]);
  assert.ok(forged.some((a) => a.slot === 1) && !forged.some((a) => a.slot === 2), "slot 1 may not speak for slot 2");
  // the host's bot in seat 5 (no RESPAWN): legacy WEAPON_IDS K-2 id, damage still capped
  const bot = (damage: number) => b.send(0, [0, { hp: 100 }], [5, { hits: [webHit({ victim: 1, damage, weapon: 100003001 })] }]).find((a) => a.slot === 5)?.hits ?? [];
  assert.equal(bot(27).length, 0);
  assert.equal(bot(300).length, 0);
});

test("(c) fire rate: the honest maximum of K-2, dual pistol, DualSMG, shotguns, sniper and knife passes", () => {
  // fastest honest cadence: FireDelay minus the best titles' Fire_Speed (floor 0.06), not even the frame the exe adds, for 3 s
  for (const w of [K2, MK23_DUAL, UZI, SHOTGUN, JACKHAMMER, CHEYTAC, M7]) {
    const b = new Bench();
    b.join(0, { primary: w, melee: M7 }); b.join(1); b.join(2);
    const st = ST[w], period = Math.max(0.06, st.fireDelay - 0.01) * 1000, n = st.hits ?? 1;
    let sent = 0, relayed = 0;
    for (const end = b.t + 3000; b.t < end; b.t += period) {
      sent += n;
      relayed += b.hits(0, ...Array.from({ length: n }, () => ({ victim: 1, damage: 1, weapon: w }))).length;
    }
    assert.equal(relayed, sent, `${w}: ${relayed} / ${sent} hits relayed at ${period.toFixed(1)} ms`);
  }
  // a sniper bullet goes through every character on its line: its rate is per victim
  const b = new Bench();
  b.join(0, { primary: CHEYTAC }); b.join(1); b.join(2);
  for (let i = 0; i < 4; i++, b.t += 340) assert.equal(b.hits(0, { victim: 1, damage: 1, weapon: CHEYTAC }, { victim: 2, damage: 1, weapon: CHEYTAC }).length, 2);
});

test("(c) fire rate: K-2 at twice its rate loses the excess, not a strike", () => {
  const b = new Bench(MAP_KEY, { strikeLimit: 2 });
  b.join(0); b.join(1, { primary: K2 });
  let relayed = 0;
  for (let i = 0; i < 80; i++, b.t += 37.5) relayed += b.hits(1, { victim: 0, damage: 27, weapon: K2 }).length; // 3 s at 2x
  const limit = Math.floor((1 / 0.065) * 1.15) + 1; // 18 a second
  assert.ok(relayed <= limit * 3 + 1 && relayed >= 40, `${relayed} of 80 relayed`);
  assert.deepEqual(b.kicks, [], "jitter can bunch honest hits: the rate never strikes");
});

test("strikes: strikeLimit hard rejections drop the guest and its slot may not register again; the leader is subject to the same limit", () => {
  const b = new Bench(MAP_KEY, { strikeLimit: 3 });
  b.join(0, { primary: K2 }); b.join(1, { primary: K2 });
  for (let i = 0; i < 2; i++) b.hits(1, { victim: 0, damage: 500, weapon: K2 });
  assert.deepEqual(b.kicks, [], "not on the first rejections");
  b.hits(1, { victim: 0, damage: 500, weapon: K2 });
  assert.deepEqual(b.kicks, ["g1"]);
  assert.ok(b.core.rooms[0].kicked.has(1));
  b.sent.length = 0;
  b.core.peerClosed("g1");
  b.core.receive("g1b", buildHandshake(65, 1, 2, MAP_KEY));
  assert.equal(b.sent.length, 0, "no CONNECT for the dropped slot");
  for (let i = 0; i < 10; i++) b.hits(0, { victim: 1, damage: 500, weapon: K2 });
  assert.deepEqual(b.kicks, ["g1", "host"], "the leader is dropped under the same strike limit");

});

test('late reliable hits retain events without rolling the actor position backwards', () => {
  const sent: { peer: string; data: Uint8Array; rel: boolean }[] = [];
  const now = 1_000_000;
  const core = new MatchCore({ send: (peer, data, rel) => sent.push({ peer, data, rel }) }, { now: () => now, config: SERVER_MATCH });
  core.receive('a', buildHandshake(65, 3, 42, KEY)); core.receive('b', buildHandshake(65, 2, 7, KEY));
  for (const [slot, accountId] of [[3,42],[2,7]]) core.respawnSync({ ...KEY, startTick: now - 5000, type: 0, round: 1, slot, respawnCount: 1, accountId, charaId: 602002 });
  const fresh = buildGameData({slot:3,time:2,round:0,respawn:1,roundNumber:0,accountId:42,unk1:0}, encodeUserAction(3,{posRot:{x:20,y:1.75,z:-30,yaw:0,pitch:0,area:0}}), KEY);
  core.receive('a', fresh);
  const player = core.getRoom(KEY.uniqueRoomId,KEY.roomSeed)?.getPlayer(3);
  assert.ok(player); const position = {...player.position}; sent.length = 0;
  core.receive('a', bytes(v.c2sDatagram), true);
  assert.deepEqual(player.position,position);
  const relay = sent.find(s=>s.peer==='b'); assert.ok(relay); assert.equal(relay.rel,true);
  const decoded=decodeServerGameData(relay.data);assert.ok(decoded);
  const action=decodeActions(decoded.actions).find(a=>a.slot===3);assert.ok(action);
  assert.equal(action.posRot,undefined);assert.equal(action.hits?.[0].damage,33);
});

test("virtual peers still deal and take damage without receiving PvP packets", () => {
  const now = 1_000_000;
  const sent: string[] = [];
  const receivers = new Set<number>();
  let encoded = 0;
  const packets: Uint8Array[] = [];
  const core = new MatchCore({
    receivesPvp: peer => !peer.startsWith("bot:"),
    send: (peer, data) => { sent.push(peer); if (data[0] === 4) packets.push(data); },
  }, {
    now: () => now, config: SERVER_MATCH,
    visible: (rx) => { receivers.add(rx); return true; },
    cipherBytes: () => { encoded++; return new Uint8Array(7); },
  });
  for (const [peer, slot, accountId] of [["bot:3", 3, 42], ["bot:2", 2, 7], ["p1", 1, 8]] as const) {
    core.receive(peer, buildHandshake(65, slot, accountId, KEY));
    core.respawnSync({ ...KEY, startTick: now - 5000, type: 0, round: 1, slot, respawnCount: 1, accountId, charaId: 602002 });
  }
  assert.deepEqual(sent, ["bot:3", "bot:2", "p1"]);
  sent.length = 0;
  encoded = 0;
  const tx = core.stats.tx;
  core.receive("bot:3", bytes(v.c2sDatagram));
  assert.deepEqual(sent, ["p1"]);
  assert.deepEqual([...receivers], [1]);
  const actions = decodeActions(decodeServerGameData(packets[0])!.actions);
  assert.equal(actions.find(a => a.slot === 3)?.hits?.[0].damage, 33);
  assert.equal(core.rooms[0].players[2].life, 67);

  core.peerClosed("p1");
  core.receive("bot:3", bytes(v.c2sDatagram));
  assert.equal(core.rooms[0].players[2].life, 34);
  assert.equal(encoded, 1);
  assert.equal(core.stats.tx - tx, 1);
  assert.equal(core.stats.relayed, 1);
});
