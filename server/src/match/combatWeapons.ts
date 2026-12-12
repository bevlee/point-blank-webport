import { throwKind, isDualGrenade, type ThrowKind } from "../../../src/weapons/throwables.ts";
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { weaponBase } from '../../../src/lobby/equipment/variants.ts';
import { FAMILY_PB } from '../../../src/weapons/pbFamilyDefaults.ts';
import { assetsDir } from './mapAssets.ts';
const n = z.number().finite(), optional = n.optional();
const pb = z.object({
    dualId: optional, dualOf: optional, extType: z.string().optional(), range: optional,
    damage: optional, damageMax: optional, fireDelay: optional, fireBulletCount: optional, fireDecBulletCount: optional, autoFireCount: optional, autoFireDelay: optional, loadBulletTime: optional, needToLoadBullet: optional, reloadTime: optional, reloadBulletCount: optional, dpdRate: optional, deviation: optional, deviationMax: optional, deviationDecrement: optional, helmetPenetrate: optional, bulletWeight: optional, loadBullet: optional, maxBullet: optional,
    grenade: z.object({
        explosionRange: optional, explosionSlope: optional, explosionTime: optional, effectiveTime: optional, throwSpeed: optional, throwDelay: optional
    }).optional(),
    melee: z.object({
        damageA1: optional, damageB1: optional, damageA2: optional, damageB2: optional, timeA1: optional, timeB1: optional, timeA2: optional, timeB2: optional, fireDelay2: optional, autoFireCount2: optional
    }).optional()
});
const row = z.object({
    id: n.int(), family: z.enum(['AR', 'SMG', 'MG', 'SR', 'SG', 'HG', 'KNIFE', 'GRENADE', 'OTHER']), slot: n.int(), className: z.string().optional(), damage: n, range: n, fireDelay: n, loadedBullet: n.int(), totalBullet: n.int(), helmetPenetrate: n, changeTime: optional, loadBulletClip: optional, pb: pb.optional()
});
const schema = z.object({ defaultLoadout: z.record(z.string(), n), weapons: z.array(row) });
export interface CombatWeapon {
    id: number;
    family: z.infer<typeof row>['family'];
    kind: ThrowKind | null;
    slot: number;
    alternate: number | null;
    dualGrenade: boolean;
    ballistic: boolean;
    thrownMelee: boolean;
    damage: number;
    range: number;
    delay: number;
    capacity: number;
    reserve: number;
    change: number;
    reload: number;
    perShell: boolean;
    pellets: number;
    cost: number;
    burst: number;
    burstDelay: number;
    cycle: number;
    dpd: number;
    spread: number;
    spreadMax: number;
    recovery: number;
    penetrate: number;
    bulletWeight: number;
    melee: {
        damage: number;
        heavyDamage: number;
        delay: number;
        heavyDelay: number;
        light: {
            at: number;
            damage: number;
        }[];
        heavy: {
            at: number;
            damage: number;
        }[];
    };
    grenade: {
        range: number;
        slope: number;
        fuse: number;
        speed: number;
        delay: number;
        effective: number;
    };
}
export class CombatWeapons {
    readonly defaults: Record<string, number>;
    private readonly weapons = new Map<number, CombatWeapon>();
    constructor(file = path.join(assetsDir(), 'portable/weapons/weapons.json')) {
        const json: unknown = JSON.parse(readFileSync(file, 'utf8'));
        const data = schema.parse(json);
        this.defaults = data.defaultLoadout;
        for (const s of data.weapons) {
            const p = { ...FAMILY_PB[s.family], ...s.pb }, g = p.grenade ?? {}, m = p.melee ?? {};
            const dual = s.className === 'DualKnife' || s.className === 'Knuckle';
            const light = [{ at: m.timeA1 ?? .1, damage: m.damageA1 ?? s.damage }];
            const heavy = [{ at: m.timeB1 ?? 0, damage: m.damageB1 ?? s.damage }];
            if ((m.timeA2 ?? 0) > 0 && (dual || (p.autoFireCount ?? 1) >= 2))
                light.push({ at: m.timeA2 ?? 0, damage: m.damageA2 ?? s.damage });
            if ((m.timeB2 ?? 0) > 0 && (dual || (m.autoFireCount2 ?? 1) >= 2))
                heavy.push({ at: m.timeB2 ?? 0, damage: m.damageB2 ?? s.damage });
            this.weapons.set(s.id, {
                id: s.id, family: s.family, kind: throwKind({ id: s.id, family: s.family }), slot: s.slot, alternate: p.dualId ?? p.dualOf ?? null, dualGrenade: isDualGrenade(s.id), ballistic: s.family === 'KNIFE' && !!p.needToLoadBullet && (p.loadBullet ?? 0) > 0, thrownMelee: s.family === 'KNIFE' && (!!p.needToLoadBullet || s.className === 'DualKnife' && p.extType === 'Throw'), damage: p.damage ?? s.damage, range: p.range ?? s.range, delay: Math.max(.03, p.fireDelay ?? s.fireDelay), capacity: s.loadedBullet, reserve: s.totalBullet, change: s.changeTime ?? .6667, reload: p.reloadTime ?? 2.5, perShell: p.reloadBulletCount === 1, pellets: Math.max(1, Math.min(32, p.fireBulletCount ?? 1)) * (s.className === 'DualSMG' ? 2 : 1), cost: s.className === 'DualSMG' ? 2 : 1, burst: p.autoFireCount ?? 0, burstDelay: p.autoFireDelay ?? .1, cycle: p.needToLoadBullet ? (p.loadBulletTime ?? s.loadBulletClip ?? 0) : 0, dpd: p.dpdRate ?? 0, spread: p.deviation ?? 0, spreadMax: p.deviationMax ?? 0, recovery: p.deviationDecrement ?? 8, bulletWeight: p.bulletWeight ?? 100, penetrate: p.helmetPenetrate ?? s.helmetPenetrate / 100, melee: {
                    damage: m.damageA1 ?? p.damage ?? s.damage, heavyDamage: m.damageB1 ?? p.damage ?? s.damage, light, heavy, delay: Math.max(s.fireDelay, ...light.map(h => h.at)), heavyDelay: Math.max(m.fireDelay2 ?? 1, ...heavy.map(h => h.at))
                }, grenade: {
                    range: g.explosionRange ?? 7, slope: g.explosionSlope ?? .9, fuse: g.explosionTime ?? .9, speed: g.throwSpeed ?? 18.5, delay: g.throwDelay ?? .1, effective: g.effectiveTime ?? .8
                }
            });
        }
        const c5 = this.weapons.get(407002);
        if (c5)
            this.weapons.set(412001, {
                ...c5, id: 412001, family: 'OTHER', kind: null, damage: 0
            });
    }
    get(id: number): CombatWeapon | undefined { return this.weapons.get(weaponBase(id)); }
}
