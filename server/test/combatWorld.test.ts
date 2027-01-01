import { ServerDrops } from '../src/match/serverDrops.ts';
import { PacketWriter } from '../../src/net/packet.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { MatchCore } from '../../src/host/matchCore.ts';
import { MapGeometry } from '../../src/host/mapGeometry.ts';
import { buildHandshake, buildGameData, encodeUserAction, decodeServerGameData, decodeActions } from '../../src/net/matchUdp.ts';
import { PlayerMovement } from '../src/match/playerMovement.ts';
import { CombatWorld } from '../src/match/combatWorld.ts';
import { CombatWeapons } from '../src/match/combatWeapons.ts';
import { MatchVisibility } from '../src/match/matchVisibility.ts';
import type { CombatEvent } from '../../src/net/combat.ts';
async function fixture(wall = false, terrain?: [
    number,
    number
], prop = false) {
    const geo = new MapGeometry(3, 'arena', [{
            name: 'floor', vertices: new Float32Array([-30, 0, -30, 30, 0, -30, -30, 0, 30, 30, 0, 30]), indices: new Uint32Array([0, 2, 1, 1, 2, 3])
        }]);
    if (wall)
        geo.shapes.push({
            name: 'wall', vertices: new Float32Array([-5, 0, -3, 5, 0, -3, -5, 6, -3, 5, 6, -3]), indices: new Uint32Array([0, 1, 2, 1, 3, 2])
        });
    if (prop) {
        geo.movementProps = { boxes: [{ owner: 0, center: [0, 1, -4], half: [1, 1, .1], rotation: [0, 0, 0, 1] }], shapes: [], objects: [{ index: 0, center: [0, 1, -4], life: 20, breakable: true, objective: false, netIndex: null, broken: { boxes: [], shapes: [] }, explosion: null }] };
    }
    if (terrain)
        geo.surfaces = { terrain: [null, terrain] };
    geo.spawns = [[0, 0, 0], [0, 0, -6]];
    geo.movementSpawns = [{
            feet: [0, 0, 0], yaw: 0, team: 0
        }, {
            feet: [0, 0, -6], yaw: 0, team: 1
        }];
    const packets: {
        peer: string;
        bytes: Uint8Array;
    }[] = [];
    const core = new MatchCore({ send(peer, bytes) { packets.push({ peer, bytes }); } }, { serverCombat: true, random: () => .5 });
    const key = { uniqueRoomId: 7, roomSeed: (3 << 20) | 4 };
    for (const slot of [0, 1]) {
        core.receive('p' + slot, buildHandshake(65, slot, slot + 1, key));
        core.respawnSync({
            ...key, slot, accountId: slot + 1, respawnCount: 1, type: 0, startTick: Date.now() - 5000, round: 1, weapons: {
                primary: 103004, secondary: 202022, melee: 301001, explosive: 407001, special: 0
            }
        });
        const p = core.rooms[0].players[slot];
        p.protectedUntil = 0;
        core.setMovementPosition(slot, geo.spawns[slot]);
    }
    const movement = new PlayerMovement(Promise.resolve(geo), {
        weaponMovement: () => null, life: () => ({
            alive: true, running: true, hold: false, weapon: 103004
        }), position() { }, send() { }, damage() { }, failed: e => { throw e; }
    }, 0);
    await movement.ready;
    const events: CombatEvent[] = [];
    const world = new CombatWorld(core, movement, e => events.push(e), () => 0);
    return {
        core, key, geo, movement, world, events, packets, catalog: new CombatWeapons()
    };
}
const fx = {}, title = {
    fireSpeed: 0, hitRate: 0, dpd: 0, range: 0
};
test('server rays hit real authoritative targets and legacy client hit claims cannot apply damage', async () => {
    const f = await fixture();
    try {
        const gun = f.catalog.get(103004);
        assert.ok(gun);
        f.world.fire(0, gun, 0, 0, false, 0, fx, title);
        assert.ok(f.core.rooms[0].players[1].life < 100);
        assert.ok(f.events.some(e => e.kind === 'hit' && e.victim === 1));
        const hp = f.core.rooms[0].players[1].life;
        f.core.receive('p0', buildGameData({
            slot: 0, accountId: 1, respawn: 1, time: 1, round: 1, roundNumber: 1, unk1: 0
        }, encodeUserAction(0, { hits: [{
                    weaponId: 103004, victimSlot: 1, damage: 99, part: 14, objectType: 1, start: [0, 1.6, 0], end: [0, 1.6, -6]
                }] }), f.key));
        assert.equal(f.core.rooms[0].players[1].life, hp, 'an old-format hit report is ignored');
    }
    finally {
        f.movement.dispose();
    }
});
test('world occlusion blocks shots, blast damage and enemy replication on the server', async () => {
    const f = await fixture(true);
    try {
        const gun = f.catalog.get(103004);
        assert.ok(gun);
        f.world.fire(0, gun, 0, 0, false, 0, fx, title);
        assert.equal(f.core.rooms[0].players[1].life, 100);
        const v = new MatchVisibility(f.core, f.movement, () => f.world);
        assert.equal(v.canSee(0, 1), false);
        assert.equal(v.canSee(0, 0), true);
        f.core.setMovementPosition(1, [12, 0, -6]);
        assert.equal(v.canSee(0, 1), true, 'visible around the wall edge');
        f.core.setMovementPosition(1, [0, 0, -6]);
        f.world.blast(0, 407001, new Vector3(0, 1, 0), 90, 10, .9);
        assert.equal(f.core.rooms[0].players[1].life, 100);
    }
    finally {
        f.movement.dispose();
    }
});
test('projectiles bounce and detonate on server time without a client explosion report', async () => {
    const f = await fixture();
    try {
        const grenade = f.catalog.get(407001);
        assert.ok(grenade);
        f.world.throw(0, grenade, 0, -.5, fx);
        assert.ok(f.events.some(e => e.kind === 'projectile' && e.phase === 'spawn'));
        for (let i = 0; i < 1800; i++)
            f.world.tick(1 / 60);
        assert.ok(f.events.some(e => e.kind === 'projectile' && e.phase === 'move'));
        assert.ok(f.events.some(e => e.kind === 'projectile' && e.phase === 'explode'));
    }
    finally {
        f.movement.dispose();
    }
});
test('hidden actor records and nested target coordinates are removed before packet serialization', async () => {
    const { decodeServerGameData, decodeActions } = await import('../../src/net/matchUdp.ts');
    const packets: Uint8Array[] = [];
    let visible = false;
    const core = new MatchCore({ send: (peer, b) => {
            if (peer === 'p0')
                packets.push(b);
        } }, { visible: (rx, target) => rx === target || visible, visiblePoint: () => visible });
    const key = { uniqueRoomId: 17, roomSeed: (3 << 20) | 4 };
    for (const slot of [0, 1]) {
        core.receive('p' + slot, buildHandshake(65, slot, slot + 1, key));
        core.respawnSync({
            ...key, slot, accountId: slot + 1, respawnCount: 1, type: 0, startTick: Date.now() - 5000, round: 1
        });
    }
    const send = () => core.receive('p1', buildGameData({
        slot: 1, accountId: 2, respawn: 1, time: 1, round: 1, roundNumber: 1, unk1: 0
    }, encodeUserAction(1, { posRot: {
            x: 9, y: 0, z: 9, yaw: 0, pitch: 0, area: 0
        } }), key));
    packets.length = 0;
    send();
    assert.equal(packets.flatMap(b => { const d = decodeServerGameData(b); return d ? decodeActions(d.actions) : []; }).some(a => a.slot === 1 && a.posRot), false);
    visible = true;
    packets.length = 0;
    send();
    assert.equal(packets.flatMap(b => { const d = decodeServerGameData(b); return d ? decodeActions(d.actions) : []; }).some(a => a.slot === 1 && a.posRot), true);
});
test('server terrain penetration reduces body damage but solid walls and melee remain blocking', async () => {
    const f = await fixture(true, [13, 10]);
    try {
        const gun = f.catalog.get(103004);
        assert.ok(gun);
        f.world.fire(0, gun, 0, -.12, false, 0, fx, title);
        const hp = f.core.rooms[0].players[1].life;
        assert.ok(hp < 100, 'thin wall can be penetrated');
        assert.ok(hp > 100 - gun.damage, 'wall thickness and distance reduce body damage');
    }
    finally {
        f.movement.dispose();
    }
});
test('a sniper hits each authoritative character on the ray while ordinary guns stop at the first', async () => {
    const f = await fixture();
    try {
        f.core.receive('p2', buildHandshake(65, 2, 3, f.key));
        f.core.respawnSync({ ...f.key, slot: 2, accountId: 3, respawnCount: 1, type: 0, startTick: Date.now() - 5000, round: 1, weapons: { primary: 103004, secondary: 0, melee: 301001, explosive: 0, special: 0 } });
        const third = f.core.rooms[0].players[2];
        third.protectedUntil = 0;
        third.team = 1;
        f.core.setMovementPosition(2, [0, 0, -10]);
        const gun = f.catalog.get(103004);
        assert.ok(gun);
        f.world.fire(0, gun, 0, 0, false, 0, fx, title);
        assert.equal(third.life, 100);
        f.world.fire(0, { ...gun, family: 'SR' }, 0, 0, false, 0, fx, title);
        assert.ok(third.life < 100);
    }
    finally {
        f.movement.dispose();
    }
});
test('melee damage waits for the server attack time and cannot land after the attacker dies', async () => {
    const f = await fixture();
    try {
        const knife = f.catalog.get(301001);
        assert.ok(knife);
        f.core.rooms[0].players[0].weaponId = knife.id;
        f.core.setMovementPosition(1, [0, 0, -1]);
        f.world.fire(0, knife, 0, 0, false, 0, fx, title);
        assert.equal(f.core.rooms[0].players[1].life, 100);
        f.world.tick(.1);
        assert.equal(f.core.rooms[0].players[1].life, 100);
        f.world.tick(.1);
        assert.ok(f.core.rooms[0].players[1].life < 100);
        const hp = f.core.rooms[0].players[1].life;
        f.world.fire(0, knife, 0, 0, true, 0, fx, title);
        f.core.rooms[0].players[0].dead = true;
        f.world.tick(.4);
        assert.equal(f.core.rooms[0].players[1].life, hp);
    }
    finally {
        f.movement.dispose();
    }
});
test('hosted raw suicide and map-control records cannot mutate or replicate match results', async () => {
    const f = await fixture();
    try {
        const suicide = new PacketWriter().writeH(26).writeH(0).writeC(0).writeD(0x100000).writeC(1).writeH(0).writeH(0).writeH(0).writeD(103004).writeC(0).writeC(0).writeD(0xffffffff).toBytes();
        const before = f.core.rooms[0].players[0].life;
        f.core.receive('p0', buildGameData({ slot: 0, accountId: 1, respawn: 1, time: 1, round: 1, roundNumber: 1, unk1: 0 }, suicide, f.key));
        assert.equal(f.core.rooms[0].players[0].life, before);
        assert.equal(f.core.rooms[0].players[0].dead, false);
        const control = new PacketWriter().writeH(21).writeH(5).writeC(4).writeB(new Uint8Array(16)).toBytes();
        f.core.receive('p0', buildGameData({ slot: 0, accountId: 1, respawn: 1, time: 2, round: 1, roundNumber: 1, unk1: 0 }, control, f.key));
        assert.equal(f.core.rooms[0].players[0].life, before);
        assert.equal(f.packets.some(p => { const d = decodeServerGameData(p.bytes); if (!d)
            return false; for (let at = 0; at + 5 <= d.actions.length;) {
            const len = d.actions[at] | d.actions[at + 1] << 8;
            if (len < 5)
                break;
            if (d.actions[at + 4] === 4)
                return true;
            at += len;
        } return false; }), false, 'client object transform is never relayed');
    }
    finally {
        f.movement.dispose();
    }
});
test('server drop physics settles on collision and expires pickup eligibility without owner reports', async () => {
    const f = await fixture();
    try {
        const drop = { idx: 1, owner: 0, group: 103004, origin: [0, 0, 0] satisfies [
                number,
                number,
                number
            ], pos: [0, 0, 0] satisfies [
                number,
                number,
                number
            ], taken: false, born: Date.now(), flags: 128, ammo: { weapon: 103004, ammo: 12, reserve: 40 } };
        f.core.rooms[0].drops.push(drop);
        const drops = new ServerDrops(f.core, f.movement);
        for (let i = 0; i < 120; i++)
            drops.tick(1 / 60);
        assert.ok(drop.pos[1] >= .03 && drop.pos[1] < .1, 'server drop rests just above floor');
        assert.ok(drop.pos[2] < -.3, 'server derives toss velocity');
        assert.equal(drop.taken, false);
        drop.born = Date.now() - 11000;
        drops.tick(1 / 60);
        assert.equal(drop.taken, true, 'expired drop cannot be picked up');
        assert.ok(f.packets.some(p=>{const d=decodeServerGameData(p.bytes);return d&&decodeActions(d.actions).some(a=>a.dropped?.weaponId===103004&&a.dropped.ammo===0&&a.dropped.reserve===0);}), 'expiry is published as a trusted removal');
    }
    finally {
        f.movement.dispose();
    }
});
test('blast line of sight ignores the target prop itself while intervening world geometry blocks it', async () => {
    for (const wall of [false, true]) {
        const f = await fixture(wall, undefined, true);
        try {
            f.world.blast(0, 407001, new Vector3(0, 1, 0), 100, 10, .9);
            assert.deepEqual(f.movement.props?.state().broken, wall ? [] : [0]);
        }
        finally {
            f.movement.dispose();
        }
    }
});

test('rewind uses historical crouch and drops history on respawn', async () => {
    const f = await fixture();
    try {
        const track = f.core.rooms[0].players[1].track;
        const gun = f.catalog.get(103004)!;
        track.reset(Date.now());
        f.core.setMovementPosition(1, [0, 0, -6], true);
        track.last!.at -= 120;
        f.core.setMovementPosition(1, [0, 0, -6], false);
        f.world.fire(0, gun, 0, 0, false, 0, fx, title, 1, 90);
        assert.equal(f.core.rooms[0].players[1].life, 100);
        track.reset(Date.now());
        f.core.setMovementPosition(1, [0, 0, -6], false);
        f.world.fire(0, gun, 0, 0, false, 0, fx, title, 2, 90);
        assert.ok(f.core.rooms[0].players[1].life < 100);
    } finally { f.movement.dispose(); }
});

test('spectator masks reuse living teammates only within the current frame', () => {
  const players = [0,1,2,3].map(slot => ({slot, team: slot%2, dead: slot === 2, client: 'p'+slot, track:{last:{p:[slot,0,0]}}}));
  const room = {players, roomType:4};
  let rays = 0, clear = true;
  const visibility = new MatchVisibility({rooms:[room]} as unknown as MatchCore,
    {props:{clear:()=>{rays++;return clear;}}, state:()=>null} as unknown as PlayerMovement, () => null);
  const masks = new Map<number,number>();
  const expected = visibility.mask(2);
  visibility.frameMask(0,masks);
  const before = rays;
  assert.equal(visibility.frameMask(2,masks),expected);
  assert.equal(rays,before);
  clear = false;
  assert.equal(visibility.frameMask(2,new Map()),5);
  room.roomType = 24;
  assert.equal(visibility.frameMask(2,new Map()),4);
});
