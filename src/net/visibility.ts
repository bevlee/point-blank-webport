import { PacketReader, PacketWriter } from './packet.ts';
export const VISIBILITY_STATE = 207;
export interface VisibilityState {
    revision: number;
    mask: number;
}
export function encodeVisibility(s: VisibilityState): Uint8Array { return new PacketWriter().writeC(VISIBILITY_STATE).writeC(255).writeD(s.revision).writeD(s.mask).toBytes(); }
export function decodeVisibility(bytes: Uint8Array): VisibilityState | null { try {
    const r = new PacketReader(bytes);
    if (r.readC() !== VISIBILITY_STATE || r.readC() !== 255)
        return null;
    const revision = r.readD(), mask = r.readD();
    return !r.remaining && mask < 1 << 18 ? { revision, mask } : null;
}
catch {
    return null;
} }
