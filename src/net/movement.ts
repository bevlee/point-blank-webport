import { PacketReader, PacketWriter } from './packet.ts';
import { MOVE_STATE_LEN, type MoveCmd, type MoveKeys, type TitleMove } from '../gameplay/moveSim.ts';

export const MOVE_INPUT = 201, MOVE_STATE = 202;
export const MOVE_DT = 1 / 60;
export const MOVE_PENDING_MAX = 120, MOVE_BATCH_MAX = 12;
export interface MovementInput {
  seq: number; yaw: number; pitch: number; keys: MoveKeys; move: boolean; aiming: boolean; firing: boolean;
}
export interface MovementBatch { slot: number; generation: number; inputs: MovementInput[] }
export interface MovementState {
  slot: number; generation: number; respawn: number; tick: number; ack: number; yaw: number; pitch: number;
  active: boolean; state: number[]; title: TitleMove; moveNormal: MoveCmd['moveNormal']; hold: boolean;
}
const keyNames = ['forward', 'back', 'left', 'right', 'walk', 'crouch', 'jump'] as const;
export function encodeMovementInput(b: MovementBatch): Uint8Array {
  const w = new PacketWriter().writeC(MOVE_INPUT).writeC(b.slot).writeD(b.generation).writeC(b.inputs.length);
  for (const i of b.inputs) {
    let bits = i.move ? 128 : 0;
    keyNames.forEach((k, n) => { if (i.keys[k]) bits |= 1 << n; });
    w.writeD(i.seq).writeT(i.yaw).writeT(i.pitch).writeC(bits).writeC((i.aiming ? 1 : 0) | (i.firing ? 2 : 0));
  }
  return w.toBytes();
}
export function decodeMovementInput(bytes: Uint8Array): MovementBatch | null {
  try {
    const r = new PacketReader(bytes);
    if (r.readC() !== MOVE_INPUT) return null;
    const slot = r.readC(), generation = r.readD(), n = r.readC();
    if (slot > 17 || !generation || !n || n > MOVE_BATCH_MAX) return null;
    const inputs: MovementInput[] = [];
    for (let k = 0; k < n; k++) {
      const seq = r.readD(), yaw = r.readT(), pitch = r.readT(), bits = r.readC(), flags = r.readC();
      if (!seq || seq <= (inputs.at(-1)?.seq ?? 0) || !Number.isFinite(yaw) || Math.abs(yaw) > 1e6 || !Number.isFinite(pitch) || Math.abs(pitch) > Math.PI / 2 || flags > 3) return null;
      inputs.push({ seq, yaw, pitch, move: !!(bits & 128), aiming: !!(flags & 1), firing: !!(flags & 2), keys: {
        forward: !!(bits & 1), back: !!(bits & 2), left: !!(bits & 4), right: !!(bits & 8), walk: !!(bits & 16), crouch: !!(bits & 32), jump: !!(bits & 64),
      } });
    }
    return r.remaining === 0 ? { slot, generation, inputs } : null;
  } catch { return null; }
}
export function encodeMovementState(s: MovementState): Uint8Array {
  const w = new PacketWriter().writeC(MOVE_STATE).writeC(s.slot).writeD(s.generation).writeC(s.respawn).writeD(s.tick).writeD(s.ack).writeT(s.yaw).writeT(s.pitch).writeC((s.active ? 1 : 0) | (s.hold ? 2 : 0));
  for (const v of s.state) w.writeF64(v);
  for (const v of [s.title.move, s.title.jump, s.title.accel, s.title.fall]) w.writeF64(v);
  const m = s.moveNormal;
  w.writeC(m ? 1 : 0);
  if (m) for (const v of [m.stand, m.fire, m.sit, m.zoom, m.scope]) w.writeF64(v);
  return w.toBytes();
}
export function decodeMovementState(bytes: Uint8Array): MovementState | null {
  try {
    const r = new PacketReader(bytes);
    if (r.readC() !== MOVE_STATE) return null;
    const slot = r.readC(), generation = r.readD(), respawn = r.readC(), tick = r.readD(), ack = r.readD(), yaw = r.readT(), pitch = r.readT(), flags = r.readC();
    const state = Array.from({ length: MOVE_STATE_LEN }, () => r.readF64());
    const title = { move: r.readF64(), jump: r.readF64(), accel: r.readF64(), fall: r.readF64() };
    const present = r.readC();
    const moveNormal = present === 1 ? { stand: r.readF64(), fire: r.readF64(), sit: r.readF64(), zoom: r.readF64(), scope: r.readF64() } : null;
    if (slot > 17 || !generation || flags > 3 || present > 1 || r.remaining || ![yaw, pitch, ...state, ...Object.values(title), ...Object.values(moveNormal ?? {})].every(Number.isFinite)) return null;
    return { slot, generation, respawn, tick, ack, yaw, pitch, state, title, moveNormal, active: !!(flags & 1), hold: !!(flags & 2) };
  } catch { return null; }
}
export const idleMovement = (): MovementInput => ({ seq: 0, yaw: 0, pitch: 0, move: false, aiming: false, firing: false, keys: { forward: false, back: false, left: false, right: false, walk: false, crouch: false, jump: false } });
export function movementCommand(i: MovementInput, s: Pick<MovementState, 'active' | 'hold' | 'moveNormal'>): MoveCmd {
  return { dt: MOVE_DT, yaw: i.yaw, keys: i.keys, move: s.active && i.move, hold: s.hold, moveNormal: s.moveNormal, aiming: i.aiming, firing: i.firing };
}
