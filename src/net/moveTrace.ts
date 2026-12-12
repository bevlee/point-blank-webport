// [RECRIADO] Movement trace (web only, not in the original protocol): the browser's movement steps, sent on the match link so
// the server can run the same steps (src/gameplay/moveSim.ts) and measure where the two disagree (server/src/match/
// moveShadow.ts). Stage 1 of server-owned movement: the server only measures, the browser's position still counts.
//
// One datagram = one batch of consecutive frames (~100 ms), self-contained: the full move state before the first frame, the
// frames (keys, look, dt), what changed the state between frames (teleport, collision on / off, the weapon's MoveNormal), and
// the full move state after the last frame. The server starts every batch from the browser's own state, so its numbers are
// the disagreement of 100 ms of simulation, never an error carried over.
//
//   C op (MOVE_TRACE) | C slot | H seq | 4 F64 titleMove (move jump accel fall) | MOVE_STATE_LEN F64 start state
//   (the state is float64: the browser keeps its timers / velocities in doubles, float32 would start the replay off by mm)
//   entries: C kind
//     1 frame       C keys (forward back left right walk crouch jump move) | C flags (hold aiming firing) | T dt | T yaw
//     2 moveNormal  C present | 5 F64 (stand fire sit zoom scope)
//     3 teleport    3 T feet | T yaw
//     4 collision   C on
//     0 end         MOVE_STATE_LEN F64 end state
import { PacketReader, PacketWriter } from "./packet.ts";
import { MOVE_STATE_LEN, type MoveCmd, type MoveSim, type TitleMove } from "../gameplay/moveSim.ts";
import type { MoveNormalPct } from "../gameplay/pbConfig.ts";

export const MOVE_TRACE_OP = 200;
/** Limits on diagnostic work from an untrusted link. */
export const MOVE_TRACE_MAX_FRAMES = 40;
const MAX_ENTRIES = 128;
const MAX_BYTES = 8192;
/** a batch is sent after this long or this many frames, whichever comes first */
const BATCH_MS = 100, BATCH_FRAMES = MOVE_TRACE_MAX_FRAMES;

export type TraceEntry =
  | { kind: "frame"; cmd: MoveCmd }
  | { kind: "teleport"; x: number; y: number; z: number; yaw: number }
  | { kind: "collision"; on: boolean };

export interface MoveTrace {
  slot: number;
  seq: number;
  titleMove: TitleMove;
  start: number[];
  entries: TraceEntry[];
  end: number[];
}

const KEY_BITS = ["forward", "back", "left", "right", "walk", "crouch", "jump"] as const;

export function encodeMoveTrace(t: MoveTrace): Uint8Array {
  const w = new PacketWriter(64 + MOVE_STATE_LEN * 16 + t.entries.length * 12);
  w.writeC(MOVE_TRACE_OP).writeC(t.slot & 0xff).writeH(t.seq & 0xffff);
  w.writeF64(t.titleMove.move).writeF64(t.titleMove.jump).writeF64(t.titleMove.accel).writeF64(t.titleMove.fall);
  for (let i = 0; i < MOVE_STATE_LEN; i++) w.writeF64(t.start[i] ?? 0);
  let mn: MoveNormalPct | null | undefined;
  for (const e of t.entries) {
    if (e.kind === "frame") {
      const c = e.cmd;
      if (c.moveNormal !== mn) {
        mn = c.moveNormal;
        w.writeC(2).writeC(mn ? 1 : 0);
        for (const v of mn ? [mn.stand, mn.fire, mn.sit, mn.zoom, mn.scope] : [0, 0, 0, 0, 0]) w.writeF64(v);
      }
      let keys = 0;
      KEY_BITS.forEach((k, i) => { if (c.keys[k]) keys |= 1 << i; });
      if (c.move) keys |= 0x80;
      w.writeC(1).writeC(keys).writeC((c.hold ? 1 : 0) | (c.aiming ? 2 : 0) | (c.firing ? 4 : 0)).writeT(c.dt).writeT(c.yaw);
    } else if (e.kind === "teleport") w.writeC(3).writeT(e.x).writeT(e.y).writeT(e.z).writeT(e.yaw);
    else w.writeC(4).writeC(e.on ? 1 : 0);
  }
  w.writeC(0);
  for (let i = 0; i < MOVE_STATE_LEN; i++) w.writeF64(t.end[i] ?? 0);
  return w.toBytes();
}

/** null = not a well-formed trace */
export function decodeMoveTrace(b: Uint8Array): MoveTrace | null {
  try {
    if (b.length > MAX_BYTES) return null;
    const r = new PacketReader(b);
    if (r.readC() !== MOVE_TRACE_OP) return null;
    const slot = r.readC(), seq = r.readH();
    if (slot > 17) return null;
    const titleMove = { move: r.readF64(), jump: r.readF64(), accel: r.readF64(), fall: r.readF64() };
    if (!Object.values(titleMove).every(Number.isFinite)) return null;
    const start: number[] = [];
    for (let i = 0; i < MOVE_STATE_LEN; i++) start.push(r.readF64());
    const entries: TraceEntry[] = [];
    let mn: MoveNormalPct | null = null;
    let terminated = false, frames = 0;
    for (let guard = 0; guard <= MAX_ENTRIES; guard++) {
      const kind = r.readC();
      if (kind === 0) { terminated = true; break; }
      if (guard === MAX_ENTRIES) return null;
      if (kind === 1) {
        const keys = r.readC(), flags = r.readC(), dt = r.readT(), yaw = r.readT();
        if (!Number.isFinite(dt) || dt <= 0 || dt > 0.1 || !Number.isFinite(yaw) || flags > 7 || ++frames > MOVE_TRACE_MAX_FRAMES) return null;
        const k = {
          forward: !!(keys & 1), back: !!(keys & 2), left: !!(keys & 4), right: !!(keys & 8),
          walk: !!(keys & 16), crouch: !!(keys & 32), jump: !!(keys & 64),
        };
        entries.push({ kind: "frame", cmd: { dt, yaw, keys: k, move: (keys & 0x80) !== 0, hold: (flags & 1) !== 0, aiming: (flags & 2) !== 0, firing: (flags & 4) !== 0, moveNormal: mn } });
      } else if (kind === 2) {
        const present = r.readC(), v = [r.readF64(), r.readF64(), r.readF64(), r.readF64(), r.readF64()];
        if (present > 1 || v.some(n => !Number.isFinite(n) || n < 0 || n > 1000)) return null;
        mn = present ? { stand: v[0], fire: v[1], sit: v[2], zoom: v[3], scope: v[4] } : null;
      } else if (kind === 3) {
        const x = r.readT(), y = r.readT(), z = r.readT(), yaw = r.readT();
        if (![x, y, z, yaw].every(Number.isFinite)) return null;
        entries.push({ kind: "teleport", x, y, z, yaw });
      } else if (kind === 4) {
        const enabled = r.readC();
        if (enabled > 1) return null;
        entries.push({ kind: "collision", on: enabled === 1 });
      }
      else return null;
    }
    if (!terminated) return null;
    const end: number[] = [];
    for (let i = 0; i < MOVE_STATE_LEN; i++) end.push(r.readF64());
    if (r.remaining !== 0) return null;
    if (start.some((n) => !Number.isFinite(n)) || end.some((n) => !Number.isFinite(n))) return null;
    return { slot, seq, titleMove, start, entries, end };
  } catch {
    return null;
  }
}

/**
 * The browser side: Player.onBeforeStep / onStep / onTeleport / setCollisionEnabled feed it, it hands finished batches to
 * `send`. The state at a batch's start is taken just before its first frame, so a change between batches is always inside.
 */
export class MoveTraceRecorder {
  private readonly send: (bytes: Uint8Array) => void;
  private readonly slot: number;
  private seq = 0;
  private start: number[] | null = null;
  private entries: TraceEntry[] = [];
  private frames = 0;
  private openedAt = 0;
  private sim: MoveSim | null = null;

  constructor(slot: number, send: (bytes: Uint8Array) => void) {
    this.slot = slot;
    this.send = send;
  }

  /** before a step (or a teleport / collision change): opens the batch with the state as it is now */
  private open(sim: MoveSim): void {
    if (this.start) return;
    this.sim = sim;
    this.start = sim.exportState();
    this.openedAt = Date.now();
  }
  beforeStep(sim: MoveSim): void { this.open(sim); }
  step(cmd: MoveCmd, sim: MoveSim): void {
    this.open(sim);
    this.entries.push({ kind: "frame", cmd: { ...cmd, keys: { ...cmd.keys } } });
    if (++this.frames >= BATCH_FRAMES || Date.now() - this.openedAt >= BATCH_MS) this.flush();
  }
  /** called before the sim is teleported (the batch then carries the teleport) */
  teleport(sim: MoveSim, x: number, y: number, z: number, yaw: number): void {
    this.open(sim);
    this.entries.push({ kind: "teleport", x, y, z, yaw });
  }
  collision(sim: MoveSim, on: boolean): void {
    this.open(sim);
    this.entries.push({ kind: "collision", on });
  }
  /** every frame: a batch left open (the player died and stopped stepping) goes out on time */
  tick(): void {
    if (this.start && Date.now() - this.openedAt >= BATCH_MS) this.flush();
  }
  /** sends the open batch (a death ends the steps: the batch so far goes out) */
  flush(): void {
    const sim = this.sim;
    if (!this.start || !sim || this.entries.length === 0) { this.start = null; this.entries = []; this.frames = 0; return; }
    this.send(encodeMoveTrace({ slot: this.slot, seq: this.seq++, titleMove: { ...sim.titleMove }, start: this.start, entries: this.entries, end: sim.exportState() }));
    this.start = null;
    this.entries = [];
    this.frames = 0;
  }
}
