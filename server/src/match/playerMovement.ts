import { ServerProps } from "./serverProps.ts";
import type { PropState } from "../../../src/net/propState.ts";
import type { PhysicsProp } from "../../../src/gameplay/propPhysics.ts";
import { PB_CHARA, PB_CHARA_GLOBAL } from '../../../src/gameplay/pbConfig.ts';
import RAPIER from '@dimforge/rapier3d-compat';
import { MoveSim, type TitleMove } from '../../../src/gameplay/moveSim.ts';
import type { MapGeometry } from '../../../src/host/mapGeometry.ts';
import { MOVE_DT, MOVE_PENDING_MAX, decodeMovementInput, encodeMovementState, idleMovement, movementCommand, type MovementInput, type MovementState } from '../../../src/net/movement.ts';
import { initRapier } from './moveShadow.ts';

export interface MovementLife {
  alive: boolean; running: boolean; hold: boolean; weapon: number; firing?:boolean; canAim?:boolean;
}
interface Seat {
  sim: MoveSim; generation: number; respawn: number; ack: number; yaw: number; pitch: number;
  queue: Map<number, MovementInput>; last: MovementState | null;
}
export interface MovementSpawn { slot: number; respawn: number; team?: number; title: TitleMove }
export interface MovementHost {
  props?(state: PropState): void;
  propExplosion?(p: PhysicsProp, slot: number, weapon: number): void;
  weaponMovement(id: number): MovementState["moveNormal"];
  life(slot: number): MovementLife;
  position(slot: number, feet: [number, number, number], crouching: boolean): void;
  damage(slot: number, amount: number): void;
  beginFrame?(): void;
  send(s: MovementState, bytes: Uint8Array): void;
  failed(error: unknown): void;
}
/** Continuous server-owned state. No method accepts a client position, teleport, speed, title, collision flag or dt. */
export class PlayerMovement {
  private world: RAPIER.World | null = null;
  props: ServerProps | null = null;
  private geo: MapGeometry | null = null;
  private readonly seats = new Map<number, Seat>();
  private readonly waiting = new Map<number, MovementSpawn>();
  private readonly host: MovementHost;
  private generation = 0;
  private tickNumber = 0;
  private previous: number;
  private accumulator = 0;
  private disposed = false;
  readonly ready: Promise<void>;
  constructor(geometry: Promise<MapGeometry | null>, host: MovementHost, now = performance.now()) {
    this.host = host; this.previous = now;
    this.ready = Promise.all([initRapier(), geometry]).then(([, geo]) => {
      if (this.disposed) return;
      if (!geo?.spawns.length) throw new Error('server movement requires collision and spawn points');
      this.geo = geo; this.props = new ServerProps(geo,s=>this.host.props?.(s),(p,slot,weapon)=>this.host.propExplosion?.(p,slot,weapon)); this.world = this.props.world;
      // Fail startup rather than silently fall back to client-owned movement if the server catalog is absent.
      this.host.weaponMovement(0);
      for (const s of this.waiting.values()) this.spawn(s);
      this.waiting.clear();
    }).catch(error => { if (!this.disposed) host.failed(error); });
  }
  spawn(s: MovementSpawn): void {
    if (!this.world || !this.geo) { this.waiting.set(s.slot, s); return; }
    this.remove(s.slot);
    const points = this.geo.movementSpawns.filter(p => p.team === (s.team ?? s.slot % 2));
    const spawn = points[(s.respawn + Math.floor(s.slot / 2)) % points.length];
    if (!spawn) { this.host.failed(new Error(`no server spawn for team ${s.slot % 2}`)); return; }
    const sim = new MoveSim(this.world, RAPIER, { x: 0, y: 0, z: 0 });
    sim.titleMove = { ...s.title };
    sim.teleportFeet(...spawn.feet);
    const seat: Seat = { sim, generation: ++this.generation, respawn: s.respawn, ack: 0, yaw: spawn.yaw, pitch: 0, queue: new Map(), last: null };
    this.seats.set(s.slot, seat);
    this.commit(sim);
    const f = sim.feet(true); this.host.position(s.slot, [f.x, f.y, f.z], sim.crouching);
    const state = this.snapshot(s.slot, seat);
    this.host.beginFrame?.();
    this.send(state);
    sim.collider.setEnabled(false);
  }
  receive(slot: number, bytes: Uint8Array): boolean {
    const b = decodeMovementInput(bytes), seat = this.seats.get(slot);
    if (!b || b.slot !== slot || !seat || b.generation !== seat.generation) return false;
    for (const i of b.inputs) {
      if (i.seq <= seat.ack || i.seq > seat.ack + MOVE_PENDING_MAX || seat.queue.size >= 12) continue;
      if (!seat.queue.has(i.seq)) seat.queue.set(i.seq, i);
    }
    return true;
  }
  /** Monotonic server elapsed time is the only source of simulation ticks. A stalled host never fast-forwards a backlog. */
  advance(now = performance.now()): void {
    this.accumulator += Math.max(0, Math.min(.1, (now - this.previous) / 1000)); this.previous = now;
    while (this.accumulator + 1e-9 >= MOVE_DT) { this.accumulator -= MOVE_DT; this.step(); }
  }
  private step(): void {
    if (!this.world) return;
    this.tickNumber++;
    const frame: MovementState[] | null = this.tickNumber % 3 === 0 ? [] : null;
    for (const [slot, seat] of this.seats) {
      const life = this.host.life(slot);
      const seq = Math.min(...seat.queue.keys());
      const input = seat.queue.get(seq) ?? { ...idleMovement(), yaw: seat.yaw, pitch: seat.pitch };
      if (seq !== Infinity) { seat.queue.delete(seq); seat.ack = seq; seat.yaw = input.yaw; seat.pitch = input.pitch; }
      const sim = seat.sim;
      sim.setCollisionEnabled(true); this.commit(sim);
      if (life.alive) {
        const ownedInput={...input,firing:life.firing??input.firing,aiming:input.aiming&&(life.canAim??true)};
        const landing = sim.step(movementCommand(ownedInput, { active: life.running, hold: life.hold, moveNormal: this.host.weaponMovement(life.weapon) }));
        this.commit(sim);
        if (life.running && landing > PB_CHARA_GLOBAL.fallDamageMinHeight + sim.titleMove.fall) {
          this.host.damage(slot, Math.min(PB_CHARA.hp, Math.max(PB_CHARA_GLOBAL.fallMinDamage, PB_CHARA_GLOBAL.fallMinDamage + Math.trunc(PB_CHARA_GLOBAL.fallDamageSlope * landing))));
        }
        if (life.running && sim.feet(true).y < (this.geo?.bounds.min[1] ?? -1000) - 10) this.host.damage(slot, PB_CHARA.hp);
      } else seat.queue.clear();
      const f = sim.feet(true);
      this.host.position(slot, [f.x, f.y, f.z], seat.sim.crouching);
      frame?.push(this.snapshot(slot, seat));
      sim.collider.setEnabled(false);
    }
    // Every receiver must see the same tick's positions and crouch states.
    if (frame?.length) {
      this.host.beginFrame?.();
      for (const state of frame) this.send(state);
    }
  }
  private commit(sim: MoveSim): void {
    const world = this.world;
    if (!world) return;
    sim.body.setTranslation(sim.body.nextTranslation(), true);
    world.propagateModifiedBodyPositionsToColliders(); world.queryPipeline.update(world.colliders);
  }
  private snapshot(slot: number, seat: Seat): MovementState {
    const life = this.host.life(slot);
    const s: MovementState = { slot, generation: seat.generation, respawn: seat.respawn, tick: this.tickNumber, ack: seat.ack,
      yaw: seat.yaw, pitch: seat.pitch, active: life.alive && life.running, hold: life.hold, state: seat.sim.exportState(), title: { ...seat.sim.titleMove }, moveNormal: this.host.weaponMovement(life.weapon) };
    seat.last = s;
    return s;
  }
  private send(s: MovementState): void {
    this.host.send(s, encodeMovementState(s));
  }
  geometryProps(): PhysicsProp[] { return this.geo?.movementProps.objects ?? []; }
  disconnect(slot: number): void { this.seats.get(slot)?.queue.clear(); }
  state(slot: number): MovementState | null { return this.seats.get(slot)?.last ?? null; }
  remove(slot: number): void { this.waiting.delete(slot); this.seats.get(slot)?.sim.dispose(); this.seats.delete(slot); }
  dispose(): void { this.disposed = true; this.waiting.clear(); this.seats.clear(); this.world?.free(); this.world = null; this.props = null; }
}
