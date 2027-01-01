import { PacketReader, PacketWriter } from './packet.ts';
export const COMBAT_INPUT = 204, COMBAT_STATE = 205, COMBAT_EVENT = 206;
export type CombatAction = {
    kind: 'fire';
    bufferMs?: number;
    firedAt?: number;
    yaw: number;
    pitch: number;
    heavy: boolean;
} | {
    kind: 'switch';
    weapon: number;
} | {
    kind: 'reload';
} | {
    kind: 'throw';
    yaw: number;
    pitch: number;
} | {
    kind: 'trigger';
};
export interface CombatRequest {
    slot: number;
    generation: number;
    seq: number;
    action: CombatAction;
}
export interface CombatState {
    slot: number;
    generation: number;
    revision: number;
    ack: number;
    weapon: number;
    reloading: boolean;
    items: {
        weapon: number;
        ammo: number;
        reserve: number;
    }[];
}
export type CombatEvent = {
    kind: 'hit';
    shotSeq?: number;
    slot: number;
    victim: number;
    damage: number;
    head: boolean;
    killed: boolean;
} | {
    kind: 'flash';
    slot: number;
    duration: number;
} | {
    kind: 'shot';
    slot: number;
    weapon: number;
    origin: [
        number,
        number,
        number
    ];
    end: [
        number,
        number,
        number
    ];
} | {
    kind: 'projectile';
    slot: number;
    weapon: number;
    id: number;
    phase: 'spawn' | 'move' | 'explode' | 'hide';
    pos: [
        number,
        number,
        number
    ];
    vel: [
        number,
        number,
        number
    ];
};
export function encodeCombatRequest(s: CombatRequest): Uint8Array {
    const w = new PacketWriter().writeC(COMBAT_INPUT).writeC(s.slot).writeD(s.generation).writeD(s.seq), a = s.action;
    if (a.kind === 'fire' || a.kind === 'throw')
        w.writeC(a.kind === 'fire' ? 1 : 4).writeT(a.yaw).writeT(a.pitch).writeC(a.kind === 'fire' && a.heavy ? 1 : 0);
    else if (a.kind === 'switch')
        w.writeC(2).writeD(a.weapon);
    else
        w.writeC(a.kind === 'reload' ? 3 : 5);
    if (a.kind === 'fire' && a.bufferMs !== undefined) {
        w.writeC(a.bufferMs);
        if (a.firedAt !== undefined) w.writeD(a.firedAt);
    }
    return w.toBytes();
}
export function decodeCombatRequest(bytes: Uint8Array): CombatRequest | null {
    try {
        const r = new PacketReader(bytes);
        if (r.readC() !== COMBAT_INPUT)
            return null;
        const slot = r.readC(), generation = r.readD(), seq = r.readD(), kind = r.readC();
        let action: CombatAction;
        if (slot > 17 || !generation || !seq)
            return null;
        if (kind === 1 || kind === 4) {
            const yaw = r.readT(), pitch = r.readT(), heavy = r.readC();
            if (!Number.isFinite(yaw) || Math.abs(yaw) > 1e6 || !Number.isFinite(pitch) || Math.abs(pitch) > Math.PI / 2 || heavy > 1)
                return null;
            action = kind === 1 ? {
                kind: 'fire', yaw, pitch, heavy: !!heavy
            } : {
                kind: 'throw', yaw, pitch
            };
        }
        else if (kind === 2)
            action = { kind: 'switch', weapon: r.readD() };
        else if (kind === 3)
            action = { kind: 'reload' };
        else if (kind === 5)
            action = { kind: 'trigger' };
        else
            return null;
        if (action.kind === 'fire' && (r.remaining === 1 || r.remaining === 5)) {
            const delay = r.readC();
            if (delay < 20 || delay > 120) return null;
            action.bufferMs = delay;
            if (r.remaining) action.firedAt = r.readD();
        }
        return r.remaining === 0 ? {
            slot, generation, seq, action
        } : null;
    }
    catch {
        return null;
    }
}
export function encodeCombatState(s: CombatState): Uint8Array {
    const w = new PacketWriter().writeC(COMBAT_STATE).writeC(s.slot).writeD(s.generation).writeD(s.revision).writeD(s.ack).writeD(s.weapon).writeC(s.reloading ? 1 : 0).writeC(s.items.length);
    for (const i of s.items)
        w.writeD(i.weapon).writeH(i.ammo).writeH(i.reserve);
    return w.toBytes();
}
export function decodeCombatState(bytes: Uint8Array): CombatState | null {
    try {
        const r = new PacketReader(bytes);
        if (r.readC() !== COMBAT_STATE)
            return null;
        const slot = r.readC(), generation = r.readD(), revision = r.readD(), ack = r.readD(), weapon = r.readD(), reload = r.readC(), n = r.readC();
        if (slot > 17 || !generation || reload > 1 || n > 32)
            return null;
        const items = Array.from({ length: n }, () => ({
            weapon: r.readD(), ammo: r.readH(), reserve: r.readH()
        }));
        return r.remaining === 0 ? {
            slot, generation, revision, ack, weapon, reloading: !!reload, items
        } : null;
    }
    catch {
        return null;
    }
}
export function encodeCombatEvent(e: CombatEvent): Uint8Array {
    const w = new PacketWriter().writeC(COMBAT_EVENT).writeC(e.slot).writeC(e.kind === 'shot' ? 1 : e.kind === 'projectile' ? 2 : e.kind === 'hit' ? 3 : 4).writeD('weapon' in e ? e.weapon : e.kind === 'hit' ? e.shotSeq ?? 0 : 0);
    if (e.kind === 'hit')
        return w.writeC(e.victim).writeH(e.damage).writeC((e.head ? 1 : 0) | (e.killed ? 2 : 0)).toBytes();
    if (e.kind === 'flash')
        return w.writeT(e.duration).toBytes();
    if (e.kind === 'shot') {
        for (const v of [...e.origin, ...e.end])
            w.writeT(v);
    }
    else {
        w.writeD(e.id).writeC(e.phase === 'spawn' ? 0 : e.phase === 'move' ? 1 : e.phase === 'explode' ? 2 : 3);
        for (const v of [...e.pos, ...e.vel])
            w.writeT(v);
    }
    return w.toBytes();
}
export function decodeCombatEvent(bytes: Uint8Array): CombatEvent | null {
    try {
        const r = new PacketReader(bytes);
        if (r.readC() !== COMBAT_EVENT)
            return null;
        const slot = r.readC(), kind = r.readC(), weapon = r.readD();
        let e: CombatEvent;
        if (slot > 17)
            return null;
        if (kind === 1)
            e = {
                kind: 'shot', slot, weapon, origin: [r.readT(), r.readT(), r.readT()], end: [r.readT(), r.readT(), r.readT()]
            };
        else if (kind === 2) {
            const id = r.readD(), phase = r.readC();
            if (phase > 3)
                return null;
            e = {
                kind: 'projectile', slot, weapon, id, phase: phase === 0 ? 'spawn' : phase === 1 ? 'move' : phase === 2 ? 'explode' : 'hide', pos: [r.readT(), r.readT(), r.readT()], vel: [r.readT(), r.readT(), r.readT()]
            };
        }
        else if (kind === 3) {
            const victim = r.readC(), damage = r.readH(), flags = r.readC();
            if (victim > 17 || flags > 3)
                return null;
            e = {
                kind: 'hit', slot, victim, damage, ...(weapon ? { shotSeq: weapon } : {}), head: !!(flags & 1), killed: !!(flags & 2)
            };
        }
        else if (kind === 4)
            e = {
                kind: 'flash', slot, duration: r.readT()
            };
        else
            return null;
        const numbers = e.kind === 'shot' ? [...e.origin, ...e.end] : e.kind === 'projectile' ? [...e.pos, ...e.vel] : e.kind === 'flash' ? [e.duration] : [e.damage];
        return !r.remaining && numbers.every(Number.isFinite) ? e : null;
    }
    catch {
        return null;
    }
}
