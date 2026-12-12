import type { MatchCore } from '../../../src/host/matchCore.ts';
import type { PlayerMovement } from './playerMovement.ts';
import type { CombatWorld } from './combatWorld.ts';
/** Visibility is computed before serialization. Hidden clients retain only their last disclosed state. */
export class MatchVisibility {
    private readonly core: MatchCore;
    private readonly movement: PlayerMovement;
    private readonly world: () => CombatWorld | null;
    constructor(core: MatchCore, movement: PlayerMovement, world: () => CombatWorld | null) { this.core = core; this.movement = movement; this.world = world; }
    canSee(receiver: number, target: number): boolean {
        if (receiver === target)
            return true;
        const room = this.core.rooms[0], r = room?.players[receiver], t = room?.players[target], scene = this.movement.props;
        if (!room || !r || !t || !scene || !t.client)
            return false;
        const freeForAll = room.roomType === 24;
        if (!freeForAll && r.team === t.team)
            return true;
        const targetFeet = t.track.last?.p;
        if (!targetFeet)
            return false;
        const observers = r.dead && !freeForAll ? room.players.filter(p => p.client && !p.dead && p.team === r.team) : [r];
        for (const observer of observers) {
            if (this.world()?.blind(observer.slot))
                continue;
            const f = observer.track.last?.p;
            if (!f)
                continue;
            const crouch = !!((this.movement.state(observer.slot)?.state[6] ?? 0) & 2);
            const eye: [
                number,
                number,
                number
            ] = [f[0], f[1] + (crouch ? 1 : 1.6), f[2]];
            const targetCrouch = !!((this.movement.state(target)?.state[6] ?? 0) & 2), height = targetCrouch ? 1 : 1.6;
            for (const [dx, dy, dz] of [[0, height, 0], [0, .6, 0], [.3, 1, 0], [-.3, 1, 0], [0, 1, .3], [0, 1, -.3]]) {
                const to: [
                    number,
                    number,
                    number
                ] = [targetFeet[0] + dx, targetFeet[1] + dy, targetFeet[2] + dz];
                if (scene.clear(eye, to) && !this.world()?.smokeBlocks(eye, to))
                    return true;
            }
        }
        return false;
    }
    point(receiver: number, to: readonly number[]): boolean {
        const room = this.core.rooms[0], p = room?.players[receiver], scene = this.movement.props;
        if (!room || !p || !scene)
            return false;
        const observers = p.dead && room.roomType !== 24 ? room.players.filter(o => o.client && !o.dead && o.team === p.team) : [p];
        for (const observer of observers) {
            if (this.world()?.blind(observer.slot))
                continue;
            const f = observer.track.last?.p;
            if (!f)
                continue;
            const crouch = !!((this.movement.state(observer.slot)?.state[6] ?? 0) & 2);
            const eye: [
                number,
                number,
                number
            ] = [f[0], f[1] + (crouch ? 1 : 1.6), f[2]];
            if (scene.clear(eye, to) && !this.world()?.smokeBlocks(eye, to))
                return true;
        }
        return false;
    }
    mask(receiver: number): number {
        let mask = 0;
        for (let i = 0; i < 18; i++)
            if (this.canSee(receiver, i))
                mask |= 1 << i;
        return mask;
    }
}
