import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MapGeometry } from '../../src/host/mapGeometry.ts';
import { buildHandshake, decodeServerGameData, decodeActions } from '../../src/net/matchUdp.ts';
import { encodeCombatRequest } from '../../src/net/combat.ts';
import { mintMatchTicket } from '../src/web/matchTicket.ts';
import { setMapGeometrySource } from '../src/match/mapAssets.ts';
import {
  admitMatchPeer, matchOpen, matchEnd, matchRespawn, matchRemoveSlot, matchHooks,
  MATCH_DISCONNECT_GRACE_MS, matchUnlinkSlot, matchKey, matchCoreOf, matchLife, matchMovementOf, matchCombatOf, matchBombBlast,
} from '../src/match/serverMatch.ts';

let nextUid = 9100;
async function fixture() {
  const uid = ++nextUid, seed = (4 << 20) | 4, key = matchKey(uid, seed);
  const previous = { ...matchHooks };
  const geo = new MapGeometry(4, 'reconnect-arena', [{
    name: 'floor', vertices: new Float32Array([-30,0,-30,30,0,-30,-30,0,30,30,0,30]),
    indices: new Uint32Array([0,2,1,1,2,3]),
  }]);
  geo.spawns = [[0,0,0],[0,0,-6]];
  geo.movementSpawns = [
    {feet:[0,0,0],yaw:0,team:0}, {feet:[0,0,-6],yaw:0,team:1},
  ];
  setMapGeometrySource(() => geo);
  matchHooks.allow = () => true;
  const deaths: number[] = [];
  matchHooks.game = (_key, message) => {
    if (message.t === 'death') deaths.push(...message.deaths.map(d => d.slot));
  };
  matchOpen(uid, seed, { barefistOnly: false }, () => {});
  const connect = (slot: number, register = true) => {
    const received: Uint8Array[] = [], closed: string[] = [];
    const link = admitMatchPeer(key, slot, mintMatchTicket(key, slot, BigInt(slot + 1)), {
      kind:'websocket', send: d => received.push(d), close: (_code,reason) => closed.push(reason),
    }, () => {});
    assert.ok(link);
    if (register) link.receive(buildHandshake(65, slot, slot + 1, {uniqueRoomId:uid,roomSeed:seed}));
    return {link,received,closed};
  };
  const a = connect(0), b = connect(1);
  for (const slot of [0,1]) matchRespawn(uid, seed, {
    slot, accountId:slot+1, respawnCount:1,
    weapons:{primary:103004,secondary:202022,melee:301001,explosive:407001,special:0},
  });
  for (let i=0;i<100&&!matchCombatOf(uid,seed,1);i++) await new Promise(r=>setTimeout(r,10));
  assert.ok(matchCombatOf(uid,seed,1));
  const core = matchCoreOf(uid,seed);
  assert.ok(core);
  for (const p of core.rooms[0].players) p.protectedUntil = 0;
  return {
    uid,seed,key,a,b,core,deaths,connect,
    cleanup: () => {matchEnd(uid,seed);Object.assign(matchHooks,previous);setMapGeometrySource(null);},
  };
}

test('a disconnected avatar remains damageable and reconnects with its current HP and spent ammo', async () => {
  const f = await fixture();
  try {
    const state=matchMovementOf(f.uid,f.seed,1),ammo=matchCombatOf(f.uid,f.seed,1);
    assert.ok(state&&ammo);
    f.b.link.receive(encodeCombatRequest({slot:1,generation:state.generation,seq:1,action:{kind:'fire',yaw:0,pitch:0,heavy:false}}));
    const spent=matchCombatOf(f.uid,f.seed,1);
    assert.equal(spent?.items[0].ammo,29);
    const position=f.core.rooms[0].players[1].track.last?.p;
    f.b.link.disconnect();
    assert.equal(f.core.serverHit(0,1,103004,20),20);
    assert.deepEqual(matchLife(f.uid,f.seed,1),{life:80,dead:false});
    const replacement=f.connect(1);
    assert.deepEqual(matchLife(f.uid,f.seed,1),{life:80,dead:false});
    assert.equal(matchMovementOf(f.uid,f.seed,1)?.generation,state.generation);
    assert.equal(matchCombatOf(f.uid,f.seed,1)?.items[0].ammo,29);
    assert.deepEqual(f.core.rooms[0].players[1].track.last?.p,position);
    assert.ok(replacement.received.some(bytes=>{
      const packet=decodeServerGameData(bytes);
      return packet&&decodeActions(packet.actions).some(a=>a.slot===1&&a.hp===80);
    }),'new connection receives current authoritative HP');
  } finally {f.cleanup();}
});

test('disconnecting cannot avoid a server blast or undo its death and scoring on reconnect', async () => {
  const f=await fixture();
  try {
    const state=matchMovementOf(f.uid,f.seed,1);assert.ok(state);
    f.b.link.disconnect();
    matchBombBlast(f.uid,f.seed,0,[state.state[0],state.state[1]+.6,state.state[2]]);
    assert.equal(matchLife(f.uid,f.seed,1)?.dead,true);
    assert.ok(f.deaths.includes(1),'server emits the death while the victim has no transport');
    const replacement=f.connect(1);
    assert.deepEqual(matchLife(f.uid,f.seed,1),{life:0,dead:true});
    assert.ok(replacement.received.some(bytes=>{
      const packet=decodeServerGameData(bytes);
      return packet&&decodeActions(packet.actions).some(a=>a.slot===1&&a.hp===0);
    }));
  } finally {f.cleanup();}
});

test('replacement before registration and native unregister cannot erase the avatar', async () => {
  const f=await fixture();
  try {
    const replacement=f.connect(1,false);
    assert.ok(f.b.closed.includes('replaced'));
    assert.equal(f.core.serverHit(0,1,103004,20),20);
    replacement.link.receive(buildHandshake(65,1,2,{uniqueRoomId:f.uid,roomSeed:f.seed}));
    assert.equal(matchLife(f.uid,f.seed,1)?.life,80);
    replacement.link.receive(buildHandshake(67,1,2,{uniqueRoomId:f.uid,roomSeed:f.seed}));
    assert.equal(f.core.serverHit(0,1,103004,20),20);
    f.connect(1);
    assert.equal(matchLife(f.uid,f.seed,1)?.life,60);
    matchRemoveSlot(f.uid,f.seed,1);
    assert.equal(f.core.rooms[0].players[1].client,null,'Game slot removal still retires the avatar');
    assert.equal(matchMovementOf(f.uid,f.seed,1),null);
    assert.equal(matchCombatOf(f.uid,f.seed,1),null);
  } finally {f.cleanup();}
});

test('a forged account header during reconnect cannot reset the retained life', async () => {
  const f=await fixture();
  try {
    f.b.link.disconnect();
    f.core.serverHit(0,1,103004,30);
    const replacement=f.connect(1,false);
    replacement.link.receive(buildHandshake(65,1,99,{uniqueRoomId:f.uid,roomSeed:f.seed}));
    assert.deepEqual(matchLife(f.uid,f.seed,1),{life:70,dead:false});
    replacement.link.receive(buildHandshake(65,1,2,{uniqueRoomId:f.uid,roomSeed:f.seed}));
    assert.deepEqual(matchLife(f.uid,f.seed,1),{life:70,dead:false});
  } finally {f.cleanup();}
});

test('the last match transport disconnecting does not remove the room or move its grounded avatars', async () => {
  const f=await fixture();
  try {
    await new Promise(r=>setTimeout(r,100));
    const state=matchMovementOf(f.uid,f.seed,1);assert.ok(state);
    const before=f.core.rooms[0].players[1].track.last?.p;assert.ok(before);
    f.a.link.disconnect();f.b.link.disconnect();
    await new Promise(r=>setTimeout(r,100));
    assert.equal(f.core.rooms.length,1);
    assert.ok(f.core.rooms[0].players[1].client,'avatar remains part of combat without a transport');
    const after=f.core.rooms[0].players[1].track.last?.p;assert.ok(after);
    assert.ok(Math.hypot(after[0]-before[0],after[2]-before[2])<.001);
    assert.equal(matchMovementOf(f.uid,f.seed,1)?.generation,state.generation);
    assert.equal(f.core.serverHit(0,1,103004,20),20);
  } finally {f.cleanup();}
});


test('Game disconnect stops controls but retains damageable life and spent inventory', async () => {
  const f = await fixture();
  try {
    const before = matchMovementOf(f.uid,f.seed,1);
    assert.ok(before);
    matchUnlinkSlot(f.uid,f.seed,1);
    assert.ok(f.b.closed.includes('GAME_LINK_LOST'));
    f.core.movementDamage(1,20);
    assert.equal(matchLife(f.uid,f.seed,1)?.life,80);
    assert.equal(matchMovementOf(f.uid,f.seed,1)?.generation,before.generation);
    matchHooks.controls = () => false;
    const reconnect = f.connect(1);
    reconnect.link.receive(encodeCombatRequest({slot:1,generation:before.generation,seq:1,action:{kind:'fire',yaw:0,pitch:0,heavy:false}}));
    assert.equal(matchCombatOf(f.uid,f.seed,1)?.items[0].ammo,30,'no firing while Game owner is offline');
    matchHooks.controls = () => true;
    reconnect.link.receive(encodeCombatRequest({slot:1,generation:before.generation,seq:1,action:{kind:'fire',yaw:0,pitch:0,heavy:false}}));
    assert.equal(matchCombatOf(f.uid,f.seed,1)?.items[0].ammo,29);
    assert.equal(matchLife(f.uid,f.seed,1)?.life,80);
  } finally {f.cleanup();}
});


test('match-only disconnect expires at 30 seconds and reconnect cancels its removal', async t => {
  const f = await fixture();
  t.mock.timers.enable({apis:['setTimeout']});
  try {
    f.b.link.disconnect();
    t.mock.timers.tick(MATCH_DISCONNECT_GRACE_MS-1);
    assert.equal(matchLife(f.uid,f.seed,1)?.life,100);
    const replacement = f.connect(1);
    t.mock.timers.tick(1);
    assert.equal(matchLife(f.uid,f.seed,1)?.life,100);
    replacement.link.disconnect();
    t.mock.timers.tick(MATCH_DISCONNECT_GRACE_MS);
    assert.equal(matchLife(f.uid,f.seed,1),null);
  } finally {f.cleanup();}
});
