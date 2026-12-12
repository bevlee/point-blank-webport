import { PacketReader, PacketWriter } from './packet.ts';
export const PROP_STATE = 203;
export interface PropState {
    round: number;
    revision: number;
    broken: number[];
}
/** A cumulative reliable snapshot also restores late joiners and recovers reordering. */
export function encodePropState(s: PropState): Uint8Array {
    const count = s.broken.length ? Math.max(...s.broken) + 1 : 0, bits = new Uint8Array(Math.ceil(count / 8));
    for (const i of s.broken)
        bits[i >> 3] |= 1 << (i & 7);
    return new PacketWriter().writeC(PROP_STATE).writeC(255).writeD(s.round).writeD(s.revision).writeH(count).writeB(bits).toBytes();
}
export function decodePropState(bytes: Uint8Array): PropState | null {
    try {
        const r = new PacketReader(bytes);
        if (r.readC() !== PROP_STATE || r.readC() !== 255)
            return null;
        const round = r.readD(), revision = r.readD(), n = r.readH();
        if (n > 32768 || r.remaining !== Math.ceil(n / 8))
            return null;
        const broken: number[] = [];
        for (let k = 0; k < n; k += 8) {
            const b = r.readC();
            for (let j = 0; j < 8 && k + j < n; j++)
                if (b & (1 << j))
                    broken.push(k + j);
        }
        return {
            round, revision, broken
        };
    }
    catch {
        return null;
    }
}
