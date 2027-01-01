import { PacketReader, PacketWriter } from './packet.ts';
import type { MovementState } from './movement.ts';

// Only the owning player needs the full simulation checkpoint for reconciliation.
// Even 17 remote poses fit in one datagram (719 bytes before sequencing).
export const REMOTE_POSES = 210;
const POSE_BYTES = 42, HEADER_BYTES = 5;
export const MAX_REMOTE_POSES_BYTES = HEADER_BYTES + 17 * POSE_BYTES;
export type RemotePose = Pick<MovementState, 'slot' | 'generation' | 'tick' | 'yaw' | 'pitch' | 'state'> & { sampledAt: number };

export function encodeRemotePoses(states: readonly MovementState[], now: number): Uint8Array {
  const w = new PacketWriter(HEADER_BYTES + states.length * POSE_BYTES).writeC(REMOTE_POSES).writeD(now);
  for (const s of states) {
    w.writeC(s.slot).writeD(s.generation).writeD(s.tick).writeT(s.yaw).writeT(s.pitch);
    for (let i = 0; i < 6; ++i) w.writeT(s.state[i]);
    w.writeC(s.state[6]);
  }
  return w.toBytes();
}

export function decodeRemotePoses(bytes: Uint8Array): RemotePose[] {
  if (bytes.length <= HEADER_BYTES || bytes.length > MAX_REMOTE_POSES_BYTES || (bytes.length - HEADER_BYTES) % POSE_BYTES) return [];
  const r = new PacketReader(bytes);
  if (r.readC() !== REMOTE_POSES) return [];
  const sampledAt = r.readD(), poses: RemotePose[] = [];
  while (r.remaining) {
    const slot = r.readC(), generation = r.readD(), tick = r.readD(), yaw = r.readT(), pitch = r.readT();
    const state = Array.from({ length: 6 }, () => r.readT());
    state.push(r.readC());
    if (slot > 17 || !generation || !Number.isFinite(yaw) || !Number.isFinite(pitch) || !state.every(Number.isFinite)) return [];
    poses.push({ slot, generation, tick, yaw, pitch, state, sampledAt });
  }
  return poses;
}
