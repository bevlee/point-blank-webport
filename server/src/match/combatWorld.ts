import { weaponBase } from '../../../src/lobby/equipment/variants.ts';
import { wallPenetrates, wallDamageThickness, secondWallStops } from '../../../src/weapons/penetration.ts';
import { flashDuration } from "../../../src/weapons/throwables.ts";
import RAPIER from '@dimforge/rapier3d-compat';
import { Vector3 } from 'three';
import { WORLD_ONLY_QUERY } from '../../../src/gameplay/kcc.ts';
import { GRENADE, grenadeSegmentPos, grenadeBounce } from '../../../src/gameplay/grenadePhysics.ts';
import { explosionHits } from '../../../src/weapons/explosion.ts';
import type { PbItemEffects } from '../../../src/weapons/types.ts';
import type { CombatEvent } from '../../../src/net/combat.ts';
import type { MatchCore } from '../../../src/host/matchCore.ts';
import type { PhysicsProp } from '../../../src/gameplay/propPhysics.ts';
import type { PlayerMovement } from './playerMovement.ts';
import type { CombatWeapon } from './combatWeapons.ts';
import type { CombatBonuses } from './serverArsenal.ts';
interface Projectile {
    id: number;
    slot: number;
    w: CombatWeapon;
    pos: Vector3;
    p0: Vector3;
    dir: Vector3;
    speed: number;
    t: number;
    fuse: number;
    age: number;
    rest: boolean;
    triggered: boolean;
    look: Vector3;
}
const rotation = {
    x: 0, y: 0, z: 0, w: 1
};
export class CombatWorld {
    private readonly core: MatchCore;
    private readonly movement: PlayerMovement;
    private readonly emit: (e: CombatEvent, reliable: boolean) => void;
    private readonly rtt: (slot: number) => number;
    private readonly blindUntil = new Map<number, number>();
    private readonly clouds: {
        pos: Vector3;
        until: number;
    }[] = [];
    private elapsed = 0;
    private readonly blastQueue: {
        slot: number;
        weapon: number;
        at: Vector3;
        damage: number;
        range: number;
        slope: number;
        allTeams: boolean;
        passes: number;
    }[] = [];
    private blasting = false;
    private readonly projectiles = new Map<number, Projectile>();
    private readonly strikes: {
        shotSeq?: number;
        rewindMs?: number;
        at: number;
        slot: number;
        generation: number | undefined;
        w: CombatWeapon;
        yaw: number;
        pitch: number;
        heavy: boolean;
        fx: PbItemEffects;
        title: CombatBonuses;
    }[] = [];
    private nextId = 0;
    private tickNumber = 0;
    constructor(core: MatchCore, movement: PlayerMovement, emit: (e: CombatEvent, reliable: boolean) => void, rtt: (slot: number) => number) { this.core = core; this.movement = movement; this.emit = emit; this.rtt = rtt; }
    private feet(slot: number): Vector3 | null {
        return this.pose(slot, Date.now())?.feet ?? null;
    }
    private pose(slot: number, at: number) {
        const p = this.core.rooms[0]?.players[slot];
        if (!p)
            return null;
        const samples = p.track.history;
        if (!samples.length)
            return null;
        const sample = (s: typeof samples[number], feet = new Vector3(...s.p)) =>
            ({ feet, crouch: s.crouching ?? this.crouch(slot) });
        // Position history resets on respawn. Do not interpolate across long gaps or teleports.
        for (let i = samples.length - 1; i > 0; --i) {
            const a = samples[i - 1], b = samples[i];
            if (at >= b.at) return sample(b);
            if (at < a.at) continue;
            const start = new Vector3(...a.p), end = new Vector3(...b.p);
            const t = (at - a.at) / (b.at - a.at);
            if (b.at - a.at > 150 || start.distanceToSquared(end) > 9) return t < .5 ? sample(a) : sample(b);
            return sample(a, start.lerp(end, t));
        }
        return sample(samples[0]);
    }
    private crouch(slot: number): boolean { return !!((this.movement.state(slot)?.state[6] ?? 0) & 2); }
    eye(slot: number): Vector3 | null {
        const f = this.feet(slot);
        if (f)
            f.y += this.crouch(slot) ? 1 : 1.6;
        return f;
    }
    private direction(yaw: number, pitch: number): Vector3 { return new Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)); }
    fire(slot: number, w: CombatWeapon, yaw: number, pitch: number, heavy: boolean, spread: number, fx: PbItemEffects, title: CombatBonuses, shotSeq?: number, rewindMs?: number): void {
        if (w.family === 'KNIFE') {
            const p = this.core.rooms[0]?.players[slot];
            if (p)
                p.protectedUntil = 0;
            for (const hit of heavy ? w.melee.heavy : w.melee.light)
                this.strikes.push({ shotSeq, rewindMs, at: this.elapsed + hit.at, slot, generation: this.movement.state(slot)?.generation, w: { ...w, pellets: 1, melee: { ...w.melee, damage: hit.damage, heavyDamage: hit.damage } }, yaw, pitch, heavy, fx, title });
            return;
        }
        this.resolveFire(slot, w, yaw, pitch, heavy, spread, fx, title, shotSeq, rewindMs);
    }
    private resolveFire(slot: number, w: CombatWeapon, yaw: number, pitch: number, heavy: boolean, spread: number, fx: PbItemEffects, title: CombatBonuses, shotSeq?: number, rewindMs?: number): void {
        const origin = this.eye(slot), scene = this.movement.props;
        if (!origin || !scene)
            return;
        const shooter = this.core.rooms[0]?.players[slot];
        if (shooter)
            shooter.protectedUntil = 0;
        const forward = this.direction(yaw, pitch), range = (w.family === 'KNIFE' && !(heavy && w.thrownMelee) ? Math.min(3, w.range) : w.range) + title.range, rewind = Math.min(250, Math.max(0, rewindMs ?? this.rtt(slot)));
        const viewAt = Date.now() - rewind;
        for (let pellet = 0; pellet < w.pellets; pellet++) {
            const angle = spread * Math.PI / 180 * Math.sqrt(this.core.random()), az = this.core.random() * Math.PI * 2;
            const right = new Vector3(Math.cos(yaw), 0, -Math.sin(yaw)), up = new Vector3().crossVectors(right, forward);
            const dir = forward.clone().addScaledVector(right, Math.tan(angle) * Math.cos(az)).addScaledVector(up, Math.tan(angle) * Math.sin(az)).normalize();
            let travelled = 0, end = origin.clone().addScaledVector(dir, range);
            for (let segment = 0; segment < 6 && travelled < range; segment++) {
                const from = origin.clone().addScaledVector(dir, travelled), first = scene.castBullet(from, dir, range - travelled);
                const entry = first ? travelled + first.distance : range;
                const terrain = first ? scene.bulletSurface(first.hit).terrain : null;
                const crossed = !!(first && terrain && w.family !== 'KNIFE' && wallPenetrates(terrain, entry, range, w.penetrate + (fx.bulletPenetrateUp ?? 0), w.bulletWeight, Math.floor(this.core.random() * 100)));
                let limit = crossed ? range : entry;
                let second: ReturnType<typeof scene.castBullet> = null;
                if (crossed && first) {
                    second = scene.castBullet(origin.clone().addScaledVector(dir, entry + .01), dir, Math.max(0, range - entry - .01), first.hit);
                    if (second && secondWallStops(range, entry, second.distance))
                        limit = entry + .01 + second.distance;
                }
                const ray = new RAPIER.Ray(origin, dir), targets: {
                    slot: number;
                    distance: number;
                    head: boolean;
                }[] = [];
                for (const p of this.core.rooms[0]?.players ?? []) {
                    if (p.slot === slot || p.dead || !p.client)
                        continue;
                    const pose = this.pose(p.slot, viewAt);
                    if (!pose)
                        continue;
                    const { feet: f, crouch } = pose;
                    const h = new RAPIER.Ball(.22).castRay(ray, { x: f.x, y: f.y + (crouch ? 1 : 1.6), z: f.z }, rotation, limit, true);
                    const body = new RAPIER.Capsule(crouch ? .18 : .38, .32).castRay(ray, { x: f.x, y: f.y + (crouch ? .5 : .85), z: f.z }, rotation, limit, true);
                    const head = h >= travelled && h < limit && !(body >= travelled && body < h);
                    const distance = head ? h : body;
                    if (distance >= travelled && distance < limit)
                        targets.push({ slot: p.slot, distance, head });
                }
                targets.sort((a, b) => a.distance - b.distance);
                if (w.family !== 'SR')
                    targets.splice(1);
                for (const target of targets) {
                    const thickness = crossed && terrain && target.distance > entry ? wallDamageThickness(terrain.thickness) : 0;
                    this.hitCharacter(slot, target.slot, w, heavy, target.head, target.distance, range, thickness, fx, title, dir, shotSeq);
                    end = origin.clone().addScaledVector(dir, target.distance);
                }
                if (crossed && first)
                    this.hitProp(slot, w, first.hit.collider.handle, entry, range, fx, title);
                if (targets.length)
                    break;
                if (!first)
                    break;
                end = origin.clone().addScaledVector(dir, entry);
                if (!crossed && this.hitProp(slot, w, first.hit.collider.handle, entry, range, fx, title)) {
                    travelled = entry + .01;
                    continue;
                }
                if (crossed && second && limit < range) {
                    end = origin.clone().addScaledVector(dir, limit);
                    this.hitProp(slot, w, second.hit.collider.handle, limit, range, fx, title);
                }
                break;
            }
            this.emit({ kind: 'shot', slot, weapon: w.id, origin: [origin.x, origin.y, origin.z], end: [end.x, end.y, end.z] }, false);
        }
    }
    private bulletDamage(w: CombatWeapon, heavy: boolean, head: boolean, distance: number, range: number, thickness: number, fx: PbItemEffects, title: CombatBonuses): number {
        const base = w.family === 'KNIFE' ? (heavy ? w.melee.heavyDamage : w.melee.damage) : w.damage;
        const rate = 1 - Math.min(1, Math.max(0, distance / Math.max(.01, range))) * Math.min(1, Math.max(0, w.dpd * (1 + .01 * title.dpd)));
        const wall = thickness > 0 && thickness < 100 ? 1 - thickness * .01 : 1;
        return Math.trunc(Math.max(1, base * (head ? 1.5 : 1) * (1 + (fx.bulletDamageUp ?? 0)) * (head ? 1 : rate * wall) + .5));
    }
    private hitCharacter(slot: number, victim: number, w: CombatWeapon, heavy: boolean, head: boolean, distance: number, range: number, thickness: number, fx: PbItemEffects, title: CombatBonuses, dir: Vector3, shotSeq?: number): void {
        const room = this.core.rooms[0], target = room?.players[victim], attacker = room?.players[slot];
        if (!target || target.immortal || target.protectedUntil > Date.now() || room?.roomType !== 24 && attacker?.team === target.team)
            return;
        let blocked = false;
        if (head && target && target.helmetDefense > 0) {
            blocked = this.core.random() > (w.penetrate + (fx.bulletPenetrateUp ?? 0)) / target.helmetDefense;
            target.helmetDefense = 0;
        }
        const dealt = blocked ? 0 : this.core.serverHit(slot, victim, w.id, this.bulletDamage(w, heavy, head, distance, range, thickness, fx, title), head, false, false, { dir: [dir.x, dir.y, dir.z], blast: false });
        if (dealt > 0 || blocked)
            this.emit({ kind: 'hit', slot, victim, ...(shotSeq ? { shotSeq } : {}), damage: dealt, head, killed: !!target?.dead }, true);
    }
    private hitProp(slot: number, w: CombatWeapon, handle: number, distance: number, range: number, fx: PbItemEffects, title: CombatBonuses): boolean {
        const scene = this.movement.props, owner = scene?.owner(handle);
        if (!scene || owner === undefined)
            return false;
        const prop = scene.object(owner), damage = this.bulletDamage(w, false, false, distance, range, 0, fx, title);
        if (prop?.objective && prop.netIndex !== null) {
            if (this.core.serverObjectHit(slot, prop.netIndex, damage) === 0)
                scene.objective(prop.netIndex);
        }
        else
            scene.damage(owner, damage, slot, w.id);
        return !scene.world.getCollider(handle)?.isEnabled();
    }
    canThrow(slot: number): boolean { return this.projectiles.size < 128 && this.eye(slot) !== null; }
    throw(slot: number, w: CombatWeapon, yaw: number, pitch: number, _fx: PbItemEffects, title: Partial<CombatBonuses> = {}): void {
        if (this.projectiles.size >= 128)
            return;
        const shooter = this.core.rooms[0]?.players[slot];
        if (shooter)
            shooter.protectedUntil = 0;
        const origin = this.eye(slot);
        if (!origin)
            return;
        const dir = this.direction(yaw, pitch), id = ++this.nextId;
        const p: Projectile = {
            id, slot, w, pos: origin.clone(), p0: origin.clone(), dir, speed: w.grenade.speed, t: 0, fuse: w.kind === 'c5' || w.kind === 'mine' ? Infinity : w.grenade.fuse, age: 0, rest: false, triggered: false, look: dir.clone()
        };
        p.speed += title.throwSpeed ?? 0;
        p.fuse += title.bombTime ?? 0;
        p.w = { ...w, grenade: { ...w.grenade, range: w.grenade.range + (title.bombRange ?? 0) } };
        this.projectiles.set(id, p);
        this.event(p, 'spawn', true);
    }
    trigger(slot: number): void {
        for (const p of this.projectiles.values())
            if (p.slot === slot && p.w.kind === 'c5' && !p.triggered) {
                p.triggered = true;
                p.fuse = p.w.grenade.fuse + .05;
            }
    }
    tick(dt: number): void {
        const scene = this.movement.props;
        if (!scene)
            return;
        this.drainBlasts();
        this.tickNumber++;
        this.elapsed += dt;
        for (let i = this.strikes.length - 1; i >= 0; i--) {
            const hit = this.strikes[i];
            if (hit.at > this.elapsed)
                continue;
            this.strikes.splice(i, 1);
            const player = this.core.rooms[0]?.players[hit.slot];
            if (player && !player.dead && weaponBase(player.weaponId) === hit.w.id && this.movement.state(hit.slot)?.generation === hit.generation)
                this.resolveFire(hit.slot, hit.w, hit.yaw, hit.pitch, hit.heavy, 0, hit.fx, hit.title, hit.shotSeq, hit.rewindMs);
        }
        for (let i = this.clouds.length - 1; i >= 0; i--)
            if (this.clouds[i].until < this.elapsed)
                this.clouds.splice(i, 1);
        for (const p of this.projectiles.values()) {
            p.age += dt;
            p.t += dt;
            if (!p.rest) {
                const target = grenadeSegmentPos(p.p0, p.dir, p.speed, p.t), chord = target.clone().sub(p.pos), distance = chord.length();
                const hit = distance > 1e-7 ? scene.world.castRayAndGetNormal(new RAPIER.Ray(p.pos, chord.clone().normalize()), distance, true, undefined, WORLD_ONLY_QUERY) : null;
                if (hit) {
                    const at = p.pos.clone().addScaledVector(chord.normalize(), hit.timeOfImpact), normal = new Vector3(hit.normal.x, hit.normal.y, hit.normal.z);
                    if (p.w.kind === 'c5' || p.w.kind === 'mine' || p.w.kind === 'heal') {
                        p.pos.copy(at).addScaledVector(normal, .03);
                        p.rest = true;
                        p.speed = 0;
                    }
                    else {
                        const bounce = grenadeBounce(p.pos, at, normal, p.dir, p.speed);
                        p.p0 = bounce.p0;
                        p.pos.copy(bounce.p0);
                        p.dir = bounce.dir;
                        p.speed = bounce.speed;
                        p.t = 0;
                        if (p.speed < GRENADE.stopSpeed) {
                            p.rest = true;
                            p.speed = 0;
                        }
                    }
                }
                else
                    p.pos.copy(target);
            }
            if (p.w.kind === 'mine' && p.rest && !p.triggered)
                for (const victim of this.core.rooms[0]?.players ?? []) {
                    if (victim.dead || victim.team === (p.slot % 2))
                        continue;
                    const f = this.feet(victim.slot);
                    if (!f)
                        continue;
                    const d = f.sub(p.pos);
                    if (d.length() < 3.5 && d.normalize().dot(p.look) > .5 && scene.clear([p.pos.x, p.pos.y, p.pos.z], [p.pos.x + d.x * 3.5, p.pos.y + d.y * 3.5, p.pos.z + d.z * 3.5])) {
                        p.triggered = true;
                        p.fuse = p.w.grenade.fuse;
                        break;
                    }
                }
            if (p.rest || p.speed < GRENADE.armSpeed || p.triggered)
                p.fuse -= dt;
            if (p.w.kind === 'heal' && p.age > .5) {
                const owner = this.core.rooms[0]?.players[p.slot], f = this.feet(p.slot);
                if (owner && !owner.dead && owner.life < owner.maxLife && f && f.distanceTo(p.pos) < Math.max(.85, p.w.grenade.range)) {
                    this.core.serverHeal(p.slot, p.w.damage);
                    p.fuse = 0;
                }
            }
            if (p.fuse <= 0 || (!p.rest && p.t > 15)) {
                this.projectiles.delete(p.id);
                this.event(p, 'explode', true);
                if (p.w.kind === 'smoke' || p.w.kind === 'wpsmoke')
                    this.clouds.push({ pos: p.pos.clone(), until: this.elapsed + 13 });
                if (p.w.kind === 'flash')
                    this.flash(p);
                if (p.w.kind !== 'smoke' && p.w.kind !== 'flash' && p.w.kind !== 'heal')
                    this.blast(p.slot, p.w.id, p.pos, p.w.damage, p.w.grenade.range, p.w.grenade.slope);
            }
            else if (this.tickNumber % 3 === 0)
                this.event(p, 'move', false);
        }
    }
    private event(p: Projectile, phase: 'spawn' | 'move' | 'explode' | 'hide', reliable: boolean): void {
        const vel = p.dir.clone().multiplyScalar(p.speed);
        this.emit({
            kind: 'projectile', slot: p.slot, weapon: p.w.id, id: p.id, phase, pos: [p.pos.x, p.pos.y, p.pos.z], vel: [vel.x, vel.y, vel.z]
        }, reliable);
    }
    blast(slot: number, weapon: number, at: Vector3, damage: number, range: number, slope: number, allTeams = false, passes = 1): void {
        this.blastQueue.push({
            slot, weapon, at: at.clone(), damage, range, slope, allTeams, passes
        });
        this.drainBlasts();
    }
    private drainBlasts(): void {
        if (this.blasting)
            return;
        this.blasting = true;
        try {
            for (let i = 0; this.blastQueue.length && i < 128; i++) {
                const b = this.blastQueue.shift();
                if (b)
                    this.applyBlast(b.slot, b.weapon, b.at, b.damage, b.range, b.slope, b.allTeams, b.passes);
            }
        }
        finally {
            this.blasting = false;
        }
    }
    private applyBlast(slot: number, weapon: number, at: Vector3, damage: number, range: number, slope: number, allTeams: boolean, passes: number): void {
        const scene = this.movement.props;
        if (!scene)
            return;
        for (const p of this.core.rooms[0]?.players ?? []) {
            if (p.dead || !p.client)
                continue;
            const f = this.feet(p.slot);
            if (!f)
                continue;
            const head = f.clone().add(new Vector3(0, this.crouch(p.slot) ? 1 : 1.6, 0)), ik = f.clone().add(new Vector3(0, .8, 0));
            const hits = explosionHits({
                damage, range, slope, passes, hp: p.life
            }, {
                ikDist: ik.distanceTo(at), rootDist: ik.distanceTo(at), headClear: scene.clear([at.x, at.y, at.z], [head.x, head.y, head.z]), ikClear: scene.clear([at.x, at.y, at.z], [ik.x, ik.y, ik.z])
            });
            for (const h of hits)
                this.core.serverHit(slot, p.slot, weapon, h.damage, false, true, allTeams, { dir: [ik.x - at.x, ik.y - at.y, ik.z - at.z], blast: true });
        }
        for (const p of this.movement.geometryProps()) {
            const d = Math.hypot(p.center[0] - at.x, p.center[1] - at.y, p.center[2] - at.z);
            if (d < range && scene.clearToProp([at.x, at.y, at.z], p.index)) {
                const amount = damage * (1 - d / range);
                if (p.objective && p.netIndex !== null) {
                    if (this.core.serverObjectHit(slot, p.netIndex, amount) === 0)
                        scene.objective(p.netIndex);
                }
                else
                    scene.damage(p.index, amount, slot, weapon);
            }
        }
    }
    propExplosion(p: PhysicsProp, slot: number, weapon: number): void {
        if (p.explosion)
            this.blast(slot, weapon, new Vector3(...p.center), p.explosion.damage, p.explosion.range, 1);
    }
    private flash(p: Projectile): void {
        const scene = this.movement.props;
        if (!scene)
            return;
        for (const victim of this.core.rooms[0]?.players ?? []) {
            if (victim.dead)
                continue;
            const eye = this.eye(victim.slot);
            if (!eye)
                continue;
            const to = p.pos.clone().sub(eye), d = to.length();
            if (d >= p.w.grenade.range || !scene.clear([p.pos.x, p.pos.y, p.pos.z], [eye.x, eye.y, eye.z]))
                continue;
            const s = this.movement.state(victim.slot), facing = this.direction(s?.yaw ?? 0, s?.pitch ?? 0);
            const duration = flashDuration(p.w.grenade.effective, p.w.grenade.range, p.w.grenade.slope, d, facing.dot(to.normalize())) * (victim.combatEffects.flashProtect ? .5 : 1);
            if (duration > 0) {
                this.blindUntil.set(victim.slot, this.elapsed + duration);
                this.emit({
                    kind: 'flash', slot: victim.slot, duration
                }, true);
            }
        }
    }
    blind(slot: number): boolean { return (this.blindUntil.get(slot) ?? 0) > this.elapsed; }
    smokeBlocks(a: readonly number[], b: readonly number[]): boolean { const from = new Vector3(...[a[0], a[1], a[2]]), delta = new Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]), len = delta.lengthSq(); return this.clouds.some(c => { const t = len ? Math.max(0, Math.min(1, c.pos.clone().sub(from).dot(delta) / len)) : 0; return from.clone().addScaledVector(delta, t).distanceToSquared(c.pos) < 9; }); }
    reset(): void {
        for (const p of this.projectiles.values())
            this.event(p, 'hide', true);
        this.projectiles.clear();
        this.blindUntil.clear();
        this.clouds.length = 0;
        this.blastQueue.length = 0;
        this.strikes.length = 0;
    }
}
