import { type MoveCmd, type MoveSim } from './moveSim.ts';
import { MOVE_BATCH_MAX, MOVE_DT, MOVE_PENDING_MAX, encodeMovementInput, movementCommand, type MovementInput, type MovementState } from '../net/movement.ts';

/** Local prediction is disposable. Only server snapshots seed state; pending inputs are replayed after their ack. */
export class MovePrediction {
  private snapshot: MovementState | null = null;
  private pending: MovementInput[] = [];
  private seq = 0;
  private accumulator = 0;
  private jump = false;
  private sendTime = 0;
  private dirty: MovementState | null = null;
  corrections = 0;
  lastError = 0;
  private readonly send: (b: Uint8Array) => void;
  private readonly resetLook: ((yaw:number,pitch:number)=>void)|undefined;
  private readonly commit: () => void;
  constructor(send: (b: Uint8Array) => void, commit: () => void, resetLook?: (yaw:number,pitch:number)=>void) { this.send = send; this.commit = commit;this.resetLook=resetLook; }
  receive(s: MovementState): void {
    const previous = this.dirty ?? this.snapshot;
    if (previous && (s.generation < previous.generation || s.generation === previous.generation && s.tick <= previous.tick)) return;
    this.dirty = s;
  }
  update(sim: MoveSim, dt: number, cmd: MoveCmd, pitch: number): number {
    if (this.dirty) {
      const s = this.dirty; this.dirty = null;
      const reset = this.snapshot?.generation !== s.generation;
      if (reset) { this.resetLook?.(s.yaw,s.pitch);cmd={...cmd,yaw:s.yaw};this.pending = []; this.accumulator = 0; this.jump = false; }
      this.pending = this.pending.filter(i => i.seq > s.ack);
      this.seq = Math.max(reset ? 0 : this.seq, s.ack);
      const before = sim.exportState();
      sim.titleMove = s.title;
      sim.importState(s.state); this.commit();
      for (const i of this.pending) { sim.step(movementCommand(i, s)); this.commit(); }
      const after = sim.exportState();
      this.lastError = Math.hypot(before[0]-after[0], before[1]-after[1], before[2]-after[2]);
      if (this.lastError > .01) this.corrections++;
      this.snapshot = s;
    }
    const s = this.snapshot;
    if (!s) return 0;
    this.jump ||= cmd.keys.jump;
    this.accumulator = Math.min(.1, this.accumulator + dt);
    let landing = 0;
    while (this.accumulator + 1e-9 >= MOVE_DT) {
      this.accumulator -= MOVE_DT;
      // During an outage stop predicting after two seconds. Never let memory or replay work grow without bound.
      if (this.pending.length >= MOVE_PENDING_MAX) break;
      const i: MovementInput = { seq: ++this.seq, yaw: Math.fround(cmd.yaw), pitch: Math.fround(pitch), move: cmd.move, aiming: cmd.aiming, firing: cmd.firing, keys: { ...cmd.keys, jump: this.jump } };
      this.jump = false;
      this.pending.push(i);
      landing = Math.max(landing, sim.step(movementCommand(i, s))); this.commit();
    }
    this.sendTime += dt;
    if (this.sendTime >= .05 && this.pending.length) {
      this.sendTime = 0;
      // Repeat unacknowledged inputs. The server deduplicates them and consumes at most one per clock tick.
      this.send(encodeMovementInput({ slot: s.slot, generation: s.generation, inputs: this.pending.slice(-MOVE_BATCH_MAX) }));
    }
    return landing;
  }
  get ready(): boolean { return this.snapshot !== null; }
}
