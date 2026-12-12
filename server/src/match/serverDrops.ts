import RAPIER from '@dimforge/rapier3d-compat';
import { DROP_MOTION, PB_DROP, dropLaunch } from '../../../src/gameplay/pbDrop.ts';
import { WORLD_ONLY_QUERY } from '../../../src/gameplay/kcc.ts';
import type { MatchCore, RoomModel } from '../../../src/host/matchCore.ts';
import type { PlayerMovement } from './playerMovement.ts';
type Drop = RoomModel['drops'][number];
/** The match ledger is the only pickup location. Clients never advance these transforms. */
export class ServerDrops {
    private readonly core: MatchCore;
    private readonly movement: PlayerMovement;
    private readonly moving = new Map<Drop, {
        vel: {
            x: number;
            y: number;
            z: number;
        };
        rest: boolean;
    }>();
    private ticks = 0;
    constructor(core: MatchCore, movement: PlayerMovement) { this.core = core; this.movement = movement; }
    tick(dt: number): void {
        const room = this.core.rooms[0], world = this.movement.props?.world;
        if (!room || !world)
            return;
        const updates: Drop[] = [];
        const live = new Set(room.drops);
        for (const d of this.moving.keys())
            if (!live.has(d) || d.taken) {
                updates.push({...d,taken:true});
                this.moving.delete(d);
            }
        for (const d of room.drops) {
            if (d.taken || !d.ammo)
                continue;
            let state = this.moving.get(d);
            if (!state) {
                const launch = dropLaunch({ x: d.origin[0], y: d.origin[1], z: d.origin[2] }, this.movement.state(d.owner)?.yaw ?? 0);
                d.pos = [launch.pos.x, launch.pos.y, launch.pos.z];
                state = { vel: launch.vel, rest: false };
                this.moving.set(d, state);
            }
            const age = (Date.now() - (d.born ?? Date.now())) / 1000;
            const limit = d.ammo.ammo + d.ammo.reserve <= 0 ? PB_DROP.emptyLife : PB_DROP.timedStageModes.includes(room.roomType >> 2) ? PB_DROP.life : Infinity;
            if (age > limit) {
                d.taken = true;
                updates.push(d);
                continue;
            }
            if (!state.rest) {
                state.vel.y -= DROP_MOTION.gravity * dt;
                const dx = state.vel.x * dt, dy = state.vel.y * dt, dz = state.vel.z * dt, len = Math.hypot(dx, dy, dz);
                if (len > 1e-6) {
                    const hit = world.castRayAndGetNormal(new RAPIER.Ray({ x: d.pos[0], y: d.pos[1], z: d.pos[2] }, { x: dx / len, y: dy / len, z: dz / len }), len + DROP_MOTION.rest, true, undefined, WORLD_ONLY_QUERY);
                    const move = hit ? Math.max(0, hit.timeOfImpact - DROP_MOTION.rest) / len : 1;
                    d.pos = [d.pos[0] + dx * move, d.pos[1] + dy * move, d.pos[2] + dz * move];
                    if (hit) {
                        if (hit.normal.y > .5)
                            state.rest = true;
                        else
                            state.vel = { x: 0, y: Math.min(0, state.vel.y), z: 0 };
                    }
                }
                if (state.vel.y < -40) {
                    d.taken = true;
                    state.rest = true;
                }
            }
            if (this.ticks % 3 === 0)
                updates.push(d);
        }
        this.ticks++;
        if (updates.length)
            this.core.publishDrops(updates);
    }
}
