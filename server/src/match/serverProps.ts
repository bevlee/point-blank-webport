import RAPIER from '@dimforge/rapier3d-compat';
import type { MapGeometry } from '../../../src/host/mapGeometry.ts';
import type { PhysicsProp } from '../../../src/gameplay/propPhysics.ts';
import { WORLD_ONLY_QUERY } from '../../../src/gameplay/kcc.ts';
import type { PropState } from '../../../src/net/propState.ts';
import { movementWorld, type BulletSurface } from './moveShadow.ts';
export class ServerProps {
    readonly world: RAPIER.World;
    private readonly surfaces = new Map<number, BulletSurface>();
    private readonly intact = new Map<number, Set<RAPIER.Collider>>();
    private readonly brokenColliders: RAPIER.Collider[] = [];
    private readonly owners = new Map<number, number[]>();
    private readonly life = new Map<number, number>();
    private readonly broken = new Set<number>();
    private readonly objects: PhysicsProp[];
    private readonly changed: (s: PropState) => void;
    private readonly explode: (p: PhysicsProp, slot: number, weapon: number) => void;
    private round = 0;
    private revision = 0;
    constructor(geo: MapGeometry, changed: (s: PropState) => void, explode: (p: PhysicsProp, slot: number, weapon: number) => void) {
        this.objects = geo.movementProps.objects;
        this.changed = changed;
        this.explode = explode;
        this.world = movementWorld(geo, (owners, c) => {
            this.owners.set(c.handle, owners);
            for (const i of owners) {
                const set = this.intact.get(i) ?? new Set();
                set.add(c);
                this.intact.set(i, set);
            }
        }, (c, data) => this.surfaces.set(c.handle, data));
        for (const p of this.objects)
            if (p.life !== null)
                this.life.set(p.index, p.life);
    }
    object(index: number): PhysicsProp | undefined { return this.objects.find(p => p.index === index); }
    owner(handle: number): number | undefined { return this.owners.get(handle)?.[0]; }
    bulletSurface(hit: RAPIER.RayColliderIntersection): {
        terrain: BulletSurface['terrain'];
        part: number;
        walk: boolean;
    } {
        const s = this.surfaces.get(hit.collider.handle), triangle = hit.featureId;
        const p = triangle === undefined ? undefined : s?.parts.find(p => triangle >= p.start && triangle < p.end);
        return { terrain: s?.terrain ?? null, part: p?.id ?? -1, walk: p?.walk ?? false };
    }
    castBullet(origin: {
        x: number;
        y: number;
        z: number;
    }, dir: {
        x: number;
        y: number;
        z: number;
    }, range: number, leaving?: RAPIER.RayColliderIntersection): {
        hit: RAPIER.RayColliderIntersection;
        distance: number;
    } | null {
        let travelled = 0;
        for (let i = 0; i < 16 && travelled < range; i++) {
            const ray = new RAPIER.Ray({ x: origin.x + dir.x * travelled, y: origin.y + dir.y * travelled, z: origin.z + dir.z * travelled }, dir);
            const hit = this.world.castRayAndGetNormal(ray, range - travelled, false, undefined, WORLD_ONLY_QUERY);
            if (!hit)
                return null;
            const data = this.bulletSurface(hit), side = hit.normal.x * dir.x + hit.normal.y * dir.y + hit.normal.z * dir.z;
            const prior = leaving ? this.bulletSurface(leaving) : null;
            const exit = leaving && leaving.collider.handle === hit.collider.handle && prior?.part === data.part && side > 0;
            if (!exit && !(data.walk && side > 0))
                return { hit, distance: travelled + hit.timeOfImpact };
            travelled += hit.timeOfImpact + .002;
        }
        return null;
    }
    state(): PropState {
        return {
            round: this.round, revision: this.revision, broken: [...this.broken].sort((a, b) => a - b)
        };
    }
    reset(round: number): void {
        if (round === this.round)
            return;
        this.round = round;
        this.revision++;
        this.broken.clear();
        for (const c of this.brokenColliders)
            this.world.removeCollider(c, true);
        this.brokenColliders.length = 0;
        for (const cs of this.intact.values())
            for (const c of cs)
                c.setEnabled(true);
        this.life.clear();
        for (const p of this.objects)
            if (p.life !== null)
                this.life.set(p.index, p.life);
        this.refresh();
        this.changed(this.state());
    }
    /** Client endpoints are only a request to hit this prop; the first server collider on the ray must belong to it. */
    hit(index: number, damage: number, slot: number, weapon: number, start: readonly number[], end: readonly number[]): boolean {
        const p = this.objects.find(p => p.index === index);
        if (!p?.breakable || p.objective || this.broken.has(index))
            return false;
        const dx = end[0] - start[0], dy = end[1] - start[1], dz = end[2] - start[2], distance = Math.hypot(dx, dy, dz);
        if (distance < 1e-5)
            return false;
        this.refresh();
        const hit = this.world.castRay(new RAPIER.Ray({
            x: start[0], y: start[1], z: start[2]
        }, {
            x: dx / distance, y: dy / distance, z: dz / distance
        }), distance + .25, true, undefined, WORLD_ONLY_QUERY);
        if (!hit || !this.owners.get(hit.collider.handle)?.includes(index))
            return false;
        this.damage(index, damage, slot, weapon);
        return true;
    }
    damage(index: number, amount: number, slot: number, weapon: number): void {
        const p = this.objects.find(p => p.index === index), hp = this.life.get(index);
        if (!p?.breakable || p.objective || hp === undefined || this.broken.has(index) || !Number.isFinite(amount) || amount <= 0)
            return;
        const left = Math.max(0, hp - amount);
        this.life.set(index, left);
        if (left > 0)
            return;
        this.breakProp(p);
        this.explode(p, slot, weapon);
    }
    objective(index: number): void {
        const p = this.objects.find(p => p.objective && p.netIndex === index);
        if (p && !this.broken.has(p.index))
            this.breakProp(p);
    }
    private breakProp(p: PhysicsProp): void {
        this.broken.add(p.index);
        for (const c of this.intact.get(p.index) ?? [])
            c.setEnabled(false);
        for (const b of p.broken.boxes) {
            const [x, y, z, w] = b.rotation;
            this.brokenColliders.push(this.world.createCollider(RAPIER.ColliderDesc.cuboid(...b.half).setTranslation(...b.center).setRotation({
                x, y, z, w
            })));
        }
        for (const s of p.broken.shapes)
            this.brokenColliders.push(this.world.createCollider(RAPIER.ColliderDesc.trimesh(s.vertices, s.indices)));
        this.refresh();
        this.revision++;
        this.changed(this.state());
    }
    clear(a: readonly number[], b: readonly number[]): boolean {
        const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], d = Math.hypot(dx, dy, dz);
        if (d < .05)
            return true;
        return !this.world.castRay(new RAPIER.Ray({
            x: a[0], y: a[1], z: a[2]
        }, {
            x: dx / d, y: dy / d, z: dz / d
        }), Math.max(0, d - .1), true, undefined, WORLD_ONLY_QUERY);
    }
    clearToProp(a: readonly number[], index: number): boolean {
        const p = this.object(index);
        if (!p)
            return false;
        const dx = p.center[0] - a[0], dy = p.center[1] - a[1], dz = p.center[2] - a[2], distance = Math.hypot(dx, dy, dz);
        if (distance < .01)
            return true;
        return !this.world.castRay(new RAPIER.Ray({ x: a[0], y: a[1], z: a[2] }, { x: dx / distance, y: dy / distance, z: dz / distance }), distance, true, undefined, WORLD_ONLY_QUERY, undefined, undefined, c => !this.owners.get(c.handle)?.includes(index));
    }
    private refresh(): void { this.world.propagateModifiedBodyPositionsToColliders(); this.world.queryPipeline.update(this.world.colliders); }
}
