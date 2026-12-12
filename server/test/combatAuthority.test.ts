import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ServerArsenal, type ArsenalHost } from '../src/match/serverArsenal.ts';
import { CombatWeapons } from '../src/match/combatWeapons.ts';
import { decodeCombatRequest, encodeCombatRequest, encodeCombatState, decodeCombatState, type CombatState, type CombatRequest } from '../../src/net/combat.ts';
const gun = {
    id: 103004, family: 'AR', slot: 1, damage: 27, range: 100, fireDelay: .1, loadedBullet: 2, totalBullet: 4, helmetPenetrate: 85, changeTime: .2, pb: { reloadTime: .5, deviation: 0 }
};
async function fixture() {
    const dir = await mkdtemp(path.join(tmpdir(), 'pb-combat-'));
    await writeFile(path.join(dir, 'weapons.json'), JSON.stringify({ defaultLoadout: { primary: 103004 }, weapons: [gun, {
                ...gun, id: 202022, family: 'HG', slot: 2
            }, {
                ...gun, id: 407001, family: 'GRENADE', slot: 4, loadedBullet: 1
            }] }));
    const states: CombatState[] = [], shots: number[] = [], throws: number[] = [];
    let enabled = true, canThrow = true;
    const host: ArsenalHost = {
        canThrow: () => canThrow, allowed: () => enabled, state: s => states.push(s), equipped() { }, fire: slot => shots.push(slot), throw: slot => throws.push(slot), trigger() { }
    };
    const a = new ServerArsenal(new CombatWeapons(path.join(dir, 'weapons.json')), host);
    a.spawn(0, {
        generation: 7, weapons: [103004, 202022, 407001], effects: {}, title: {
            fireSpeed: 0, hitRate: 0, dpd: 0, range: 0
        }
    }, 0);
    let seq = 0;
    const request = (action: CombatRequest['action'], now: number) => a.receive({
        slot: 0, generation: 7, seq: ++seq, action
    }, now);
    return {
        a, request, shots, throws, states, blockThrows: () => { canThrow = false; }, disable: () => { enabled = false; }, dispose: () => rm(dir, { recursive: true, force: true })
    };
}
test('server owns ammunition and clock: spam, duplicates and fabricated weapons cannot fire', async () => {
    const f = await fixture();
    try {
        const fire = {
            kind: 'fire', yaw: 0, pitch: 0, heavy: false
        } satisfies CombatRequest['action'];
        assert.equal(f.request(fire, 0), true);
        for (let i = 0; i < 100; i++)
            assert.equal(f.request(fire, 0), false);
        assert.equal(f.shots.length, 1);
        assert.equal(f.request({ kind: 'switch', weapon: 999 }, 100), false);
        assert.equal(f.request(fire, 100), true);
        assert.equal(f.request(fire, 200), false, 'empty magazine');
        assert.equal(f.shots.length, 2);
        assert.equal(f.a.receive({
            slot: 0, generation: 6, seq: 1000, action: fire
        }, 300), false);
        f.disable();
        assert.equal(f.request({ kind: 'reload' }, 300), false, 'dead/frozen cannot reload');
    }
    finally {
        await f.dispose();
    }
});
test('reload completes on the server, switching cannot reset fire delay, drops transfer exact remaining ammo', async () => {
    const f = await fixture();
    try {
        const fire = {
            kind: 'fire', yaw: 0, pitch: 0, heavy: false
        } satisfies CombatRequest['action'];
        f.request(fire, 0);
        f.request(fire, 100);
        assert.equal(f.request({ kind: 'reload' }, 110), true);
        assert.equal(f.request(fire, 200), false);
        f.a.tick(609);
        assert.equal(f.a.state(0)?.items[0].ammo, 0);
        f.a.tick(610);
        assert.equal(f.a.state(0)?.items[0].ammo, 2);
        assert.equal(f.a.state(0)?.items[0].reserve, 2);
        assert.equal(f.request({ kind: 'switch', weapon: 202022 }, 620), true);
        assert.equal(f.request(fire, 700), false, 'draw time enforced');
        assert.equal(f.request(fire, 820), true);
        const stock = f.a.drop(0, 202022, 830);
        assert.deepEqual(stock, {
            weapon: 202022, ammo: 1, reserve: 4
        });
        assert.equal(f.a.drop(0, 202022, 830), null);
        assert.ok(stock);
        assert.equal(f.request(fire, 900), false, 'dropping equipped weapon enforces fallback draw');
        assert.equal(f.a.pickup(0, stock), true);
        assert.equal(f.a.pickup(0, stock), false);
        const s = f.a.state(0);
        assert.ok(s);
        assert.deepEqual(decodeCombatState(encodeCombatState(s)), s);
    }
    finally {
        await f.dispose();
    }
});
test('combat input contains no damage/victim/origin and rejects malformed or non-finite aim', () => {
    const r: CombatRequest = {
        slot: 0, generation: 1, seq: 1, action: {
            kind: 'fire', yaw: 0, pitch: 0, heavy: false
        }
    }, b = encodeCombatRequest(r);
    assert.deepEqual(decodeCombatRequest(b), r);
    assert.equal(decodeCombatRequest(b.slice(0, -1)), null);
    assert.equal(decodeCombatRequest(new Uint8Array([...b, 0])), null);
    assert.equal(decodeCombatRequest(encodeCombatRequest({ ...r, action: {
            kind: 'fire', yaw: NaN, pitch: 0, heavy: false
        } })), null);
});
test('combat events and cumulative prop/visibility snapshots reject truncation and retain authoritative values', async () => {
    const { encodeCombatEvent, decodeCombatEvent } = await import('../../src/net/combat.ts');
    const { encodeVisibility, decodeVisibility } = await import('../../src/net/visibility.ts');
    const events = [{
            kind: 'hit', slot: 0, victim: 1, damage: 27, head: false, killed: false
        }, {
            kind: 'flash', slot: 1, duration: 2
        }, {
            kind: 'projectile', slot: 0, weapon: 407001, id: 1, phase: 'hide', pos: [1, 2, 3], vel: [0, 0, 0]
        }] satisfies import('../../src/net/combat.ts').CombatEvent[];
    for (const e of events) {
        const b = encodeCombatEvent(e);
        assert.deepEqual(decodeCombatEvent(b), e);
        assert.equal(decodeCombatEvent(b.slice(0, -1)), null);
    }
    const v = { revision: 9, mask: 3 }, b = encodeVisibility(v);
    assert.deepEqual(decodeVisibility(b), v);
    assert.equal(decodeVisibility(b.slice(0, -1)), null);
});
test('a rejected grenade spawn preserves server ammunition', async () => {
    const f = await fixture();
    try {
        assert.equal(f.request({ kind: 'switch', weapon: 407001 }, 0), true);
        f.blockThrows();
        assert.equal(f.request({ kind: 'throw', yaw: 0, pitch: 0 }, 1000), false);
        assert.equal(f.a.state(0)?.items.find(i => i.weapon === 407001)?.ammo, 1);
        assert.equal(f.throws.length, 0);
    }
    finally {
        await f.dispose();
    }
});
test('owned dual modes retain separate ammunition and mission items cannot fire', () => {
    const catalog = new CombatWeapons(), shots: {
        weapon: number;
        pellets: number;
    }[] = [];
    const host: ArsenalHost = { allowed: () => true, state() { }, equipped() { }, fire: (_slot, w) => shots.push({ weapon: w.id, pellets: w.pellets }), throw() { }, trigger() { } };
    const arsenal = new ServerArsenal(catalog, host);
    arsenal.spawn(0, { generation: 1, weapons: [104013, 5009001], effects: {}, title: { fireSpeed: 0, hitRate: 0, dpd: 0, range: 0 } }, 0);
    let seq = 0;
    const request = (action: CombatRequest['action'], now: number) => arsenal.receive({ slot: 0, generation: 1, seq: ++seq, action }, now);
    assert.equal(request({ kind: 'switch', weapon: 118001 }, 0), true);
    assert.equal(request({ kind: 'fire', yaw: 0, pitch: 0, heavy: false }, 2000), true);
    assert.equal(shots.at(-1)?.pellets, 2);
    assert.equal(arsenal.state(0)?.items.find(i => i.weapon === 118001)?.ammo, 58);
    assert.equal(request({ kind: 'switch', weapon: 104013 }, 2100), true);
    assert.equal(arsenal.state(0)?.items.find(i => i.weapon === 104013)?.ammo, 30);
    assert.equal(request({ kind: 'switch', weapon: 118001 }, 4000), true);
    assert.equal(arsenal.state(0)?.items.find(i => i.weapon === 118001)?.ammo, 58, 'mode changes cannot replenish ammo');
    assert.equal(request({ kind: 'switch', weapon: 103004 }, 6000), false, 'unowned catalog weapon refused');
    assert.equal(request({ kind: 'switch', weapon: 5009001 }, 6000), true);
    assert.equal(request({ kind: 'fire', yaw: 0, pitch: 0, heavy: false }, 8000), false, 'C4 is a mission item, not a firearm');
});
test('spent ballistic knives become the server default knife without restoring blades', () => {
    const catalog = new CombatWeapons();
    const arsenal = new ServerArsenal(catalog, { allowed: () => true, state() { }, equipped() { }, fire() { }, throw() { }, trigger() { } });
    arsenal.spawn(0, { generation: 1, weapons: [301018], effects: {}, title: { fireSpeed: 0, hitRate: 0, dpd: 0, range: 0 } }, 0);
    for (let seq = 1; seq <= 5; seq++)
        assert.equal(arsenal.receive({ slot: 0, generation: 1, seq, action: { kind: 'fire', yaw: 0, pitch: 0, heavy: true } }, seq * 3000), true);
    arsenal.tick(20000);
    assert.equal(arsenal.current(0), catalog.defaults.melee);
    assert.equal(arsenal.state(0)?.items.some(i => i.weapon === 301018), false);
});
