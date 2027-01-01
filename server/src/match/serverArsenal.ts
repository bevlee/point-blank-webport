import type { PbItemEffects } from '../../../src/weapons/types.ts';
import type { CombatRequest, CombatState } from '../../../src/net/combat.ts';
import { CombatWeapons, type CombatWeapon } from './combatWeapons.ts';
export interface CombatBonuses {
    fireSpeed: number;
    hitRate: number;
    dpd: number;
    range: number;
    throwSpeed?: number;
    bombTime?: number;
    bombRange?: number;
}
export interface ArsenalSpawn {
    generation: number;
    weapons: number[];
    effects: PbItemEffects;
    title: CombatBonuses;
}
export interface Ammo {
    weapon: number;
    ammo: number;
    reserve: number;
}
interface Seat {
    generation: number;
    ack: number;
    revision: number;
    weapon: number;
    items: Map<number, Ammo>;
    ready: number;
    next: number;
    reload: number;
    lastShot: number;
    spread: number;
    burst: number;
    fired: boolean;
    effects: PbItemEffects;
    title: CombatBonuses;
}
export interface ArsenalHost {
    allowed(slot: number): boolean;
    state(s: CombatState): void;
    equipped(slot: number, weapon: number): void;
    fire(slot: number, w: CombatWeapon, yaw: number, pitch: number, heavy: boolean, spread: number, fx: PbItemEffects, title: CombatBonuses, shotSeq?: number, rewindMs?: number): void;
    canThrow?(slot: number): boolean;
    throw(slot: number, w: CombatWeapon, yaw: number, pitch: number, fx: PbItemEffects, title: CombatBonuses): void;
    trigger(slot: number): void;
}
/** Inventory, ammo, weapon clocks and random spread are server state. Requests carry no victim or damage. */
export class ServerArsenal {
    private readonly seats = new Map<number, Seat>();
    private readonly catalog: CombatWeapons;
    private readonly host: ArsenalHost;
    constructor(catalog: CombatWeapons, host: ArsenalHost) { this.catalog = catalog; this.host = host; }
    spawn(slot: number, s: ArsenalSpawn, now: number): void {
        const old = this.seats.get(slot);
        if (old?.generation === s.generation)
            return;
        const items = new Map<number, Ammo>();
        const granted = new Set(s.weapons);
        for (const id of s.weapons) {
            const alternate = this.catalog.get(id)?.alternate;
            if (alternate && this.catalog.get(alternate))
                granted.add(alternate);
        }
        for (const id of granted) {
            const w = this.catalog.get(id);
            if (!w)
                continue;
            if (w.ballistic && this.catalog.defaults.melee && this.catalog.get(this.catalog.defaults.melee))
                granted.add(this.catalog.defaults.melee);
            const extra = w.slot === 4 && s.effects.extraGrenade ? (w.dualGrenade ? 2 : 1) : w.slot === 5 && s.effects.extraSpecialThrow ? 1 : 0;
            items.set(id, {
                weapon: id, ammo: w.family === 'GRENADE' ? Math.max(1, w.capacity) + extra : w.capacity, reserve: w.family === 'GRENADE' || w.ballistic ? 0 : Math.floor(w.reserve * (1 + (s.effects.ammoUp ?? 0)))
            });
        }
        const weapon = items.keys().next().value ?? 0;
        const seat: Seat = {
            generation: s.generation, ack: 0, revision: 0, weapon, items, ready: now, next: now, reload: 0, lastShot: now, spread: 0, burst: 0, fired: false, effects: s.effects, title: s.title
        };
        this.seats.set(slot, seat);
        this.host.equipped(slot, weapon);
        this.publish(slot, seat);
    }
    receive(r: CombatRequest, now: number, rewindMs?: number): boolean {
        const s = this.seats.get(r.slot);
        if (!s || s.generation !== r.generation || r.seq <= s.ack || r.seq > s.ack + 4096)
            return false;
        s.ack = r.seq;
        this.finishReload(r.slot, s, now);
        const a = r.action;
        if (!this.host.allowed(r.slot)) {
            this.publish(r.slot, s);
            return false;
        }
        let accepted = false;
        if (a.kind === 'switch') {
            const w = this.catalog.get(a.weapon);
            if (w && this.owned(s, a.weapon) !== undefined && s.weapon !== this.owned(s, a.weapon)) {
                s.weapon = this.owned(s, a.weapon) ?? a.weapon;
                s.reload = 0;
                s.burst = 0;
                s.ready = now + w.change / this.swapScale(s.effects) * 1000;
                s.spread = 0;
                this.host.equipped(r.slot, s.weapon);
                accepted = true;
            }
        }
        else {
            const w = this.catalog.get(s.weapon), item = s.items.get(s.weapon);
            if (w && item) {
                if (a.kind === 'reload' && now >= s.ready && !s.reload && w.family !== 'KNIFE' && w.family !== 'GRENADE' && item.ammo < w.capacity && item.reserve > 0) {
                    s.reload = now + this.reloadTime(w, s) * 1000;
                    accepted = true;
                }
                if ((a.kind === 'fire' || a.kind === 'throw') && (w.family !== 'OTHER' || w.id === 412001) && !s.reload && now >= s.ready && now >= s.next) {
                    const melee = w.family === 'KNIFE' && (!w.ballistic || a.kind === 'fire' && !a.heavy);
                    if ((melee || item.ammo >= 1) && ((a.kind === 'throw') === (w.family === 'GRENADE')) && (a.kind !== 'throw' || (this.host.canThrow?.(r.slot) ?? true))) {
                        const rounds = Math.min(item.ammo, w.cost);
                        if (!melee)
                            item.ammo = Math.max(0, item.ammo - w.cost);
                        const elapsed = Math.max(0, (now - s.lastShot) / 1000);
                        s.spread = Math.max(0, s.spread - w.recovery * elapsed);
                        const spread = Math.max(0, (w.spread + s.spread) * (1 + .01 * s.title.hitRate));
                        let delay = melee ? (a.kind === 'fire' && a.heavy ? w.melee.heavyDelay : w.melee.delay) : Math.max(.03, w.delay + s.title.fireSpeed);
                        if (!melee && w.burst > 1 && a.kind === 'fire') {
                            s.burst++;
                            if (s.burst >= w.burst) {
                                delay = Math.max(delay, w.burstDelay);
                                s.burst = 0;
                            }
                        }
                        s.next = now + Math.max(delay, w.cycle) * 1000;
                        s.lastShot = now;
                        s.fired = true;
                        s.spread = Math.min(w.spreadMax, s.spread + w.spread);
                        if (a.kind === 'throw') {
                            if (w.kind === 'c5')
                                s.items.set(412001, {
                                    weapon: 412001, ammo: 1, reserve: 0
                                });
                            s.next = now + Math.max(w.dualGrenade ? .833 : .1, w.grenade.delay) * 1000;
                            this.host.throw(r.slot, w, a.yaw, a.pitch, s.effects, s.title);
                        }
                        else if (w.id === 412001)
                            this.host.trigger(r.slot);
                        else
                            this.host.fire(r.slot, w.cost > 1 && rounds < w.cost ? { ...w, pellets: w.pellets / w.cost * rounds } : w, a.yaw, a.pitch, a.heavy, spread, s.effects, s.title, r.seq, rewindMs);
                        accepted = true;
                    }
                }
                if (a.kind === 'trigger' && (w.kind === 'c5' || w.id === 412001) && now >= s.ready && now >= s.next) {
                    this.host.trigger(r.slot);
                    s.next = now + 50;
                    accepted = true;
                }
            }
        }
        this.publish(r.slot, s);
        return accepted;
    }
    tick(now: number): void {
        for (const [slot, s] of this.seats) {
            this.finishReload(slot, s, now);
            const w = this.catalog.get(s.weapon), item = s.items.get(s.weapon);
            if (w?.ballistic && item?.ammo === 0 && now > s.next + 50) {
                s.items.delete(s.weapon);
                s.weapon = this.catalog.defaults.melee ?? 0;
                s.ready = now + (this.catalog.get(s.weapon)?.change ?? 0) * 1000;
                this.host.equipped(slot, s.weapon);
                this.publish(slot, s);
            }
        }
    }
    private finishReload(slot: number, s: Seat, now: number): void {
        if (!s.reload || now < s.reload)
            return;
        const item = s.items.get(s.weapon), w = this.catalog.get(s.weapon);
        if (!item || !w) {
            s.reload = 0;
            return;
        }
        const n = Math.min(w.perShell ? 1 : w.capacity - item.ammo, item.reserve);
        item.ammo += n;
        item.reserve -= n;
        s.reload = w.perShell && item.ammo < w.capacity && item.reserve > 0 ? now + this.reloadTime(w, s) * 1000 : 0;
        this.publish(slot, s);
    }
    private reloadTime(w: CombatWeapon, s: Seat): number { return Math.max(.05, w.reload) / ((s.effects.beretFastReload ? 1.25 : 1) * (s.effects.quickChangeReload ? 1.25002 : 1)); }
    private swapScale(fx: PbItemEffects): number { return Math.min(2.3, (fx.quickChangeWeapon ? 1.50002 : 1) * (fx.beretQuickChange ? 1.50002 : 1)); }
    drop(slot: number, weapon: number, now: number): Ammo | null {
        const s = this.seats.get(slot), w = this.catalog.get(weapon), item = s?.items.get(weapon);
        if (!s || !w || w.slot > 2 || !item)
            return null;
        s.items.delete(weapon);
        if (w.alternate)
            for (const id of s.items.keys())
                if (this.catalog.get(id)?.id === w.alternate)
                    s.items.delete(id);
        if (s.weapon === weapon) {
            s.weapon = [...s.items.keys()][0] ?? 0;
            s.reload = 0;
            s.ready = now + (this.catalog.get(s.weapon)?.change ?? 0) / this.swapScale(s.effects) * 1000;
            this.host.equipped(slot, s.weapon);
        }
        this.publish(slot, s);
        return { ...item };
    }
    pickup(slot: number, item: Ammo): boolean {
        const s = this.seats.get(slot), w = this.catalog.get(item.weapon);
        if (!s || !w || w.slot > 2 || [...s.items.keys()].some(id => this.catalog.get(id)?.slot === w.slot))
            return false;
        s.items.set(item.weapon, { ...item });
        this.publish(slot, s);
        return true;
    }
    private owned(s: Seat, id: number): number | undefined {
        if (s.items.has(id))
            return id;
        const w = this.catalog.get(id);
        return w ? [...s.items.keys()].find(k => this.catalog.get(k)?.id === w.id) : undefined;
    }
    firing(slot: number, now: number): boolean {
        const s = this.seats.get(slot), w = s ? this.catalog.get(s.weapon) : undefined;
        return !!s?.fired && !!w && now - s.lastShot < Math.max(.1, w.delay * 1.5) * 1000;
    }
    canAim(slot: number, now: number): boolean {
        const s = this.seats.get(slot), w = s ? this.catalog.get(s.weapon) : undefined;
        return !!s && !!w && w.family !== 'KNIFE' && w.family !== 'GRENADE' && w.family !== 'OTHER' && !s.reload && now >= s.ready;
    }
    current(slot: number): number | undefined { return this.seats.get(slot)?.weapon; }
    generation(slot: number): number | undefined { return this.seats.get(slot)?.generation; }
    state(slot: number): CombatState | null {
        const s = this.seats.get(slot);
        return s ? {
            slot, generation: s.generation, revision: s.revision, ack: s.ack, weapon: s.weapon, reloading: !!s.reload, items: [...s.items.values()].map(i => ({ ...i }))
        } : null;
    }
    private publish(slot: number, s: Seat): void {
        s.revision++;
        const state = this.state(slot);
        if (state)
            this.host.state(state);
    }
    remove(slot: number): void { this.seats.delete(slot); }
}
