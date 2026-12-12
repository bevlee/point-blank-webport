import type { WallTerrain } from '../../../src/weapons/penetration.ts';
import { claimPropPanes } from "../../../src/gameplay/propPhysics.ts";
// [RECRIADO] Stage 1 of server-owned movement: the server runs every player's movement steps (src/gameplay/moveSim.ts, the
// same code as the browser) from the browser's own trace (src/net/moveTrace.ts) and measures how far its result lands from
// the browser's. Nothing it computes is used yet: the numbers say whether the two agree well enough to let the server's
// position count (stage 2), and what the simulation costs.
//
// The physics world uses every collision.glb shape, grouped into the same trimeshes as the browser (realLevel.ts).  Props (crates, cars, breakable windows: mapProps.ts) are not in it yet, and players pass through each other online
// (remote actors have no capsule), so a batch that touches a prop is expected to disagree: the log names where.
//   PB_MOVE_SHADOW=1   opt in (off by default; traces never affect authority)
import RAPIER from "@dimforge/rapier3d-compat";
import { MoveSim } from "../../../src/gameplay/moveSim.ts";
import { decodeMoveTrace, type MoveTrace } from "../../../src/net/moveTrace.ts";
import type { MapGeometry } from "../../../src/host/mapGeometry.ts";
import { GLASS_SHAPE, mergeShapeGroups, shapeGroupKeyOf } from "../../../src/mapColliderGroups.ts";

/**
 * The browser's static physics world (realLevel.ts): the solid shapes merged per surface + terrain (mapCollision.ts), then the
 * breakable window / board shapes (GLASS_SHAPE) merged the same way. [RECRIADO gap] the browser hands the panes inside a
 * breakable window's box to that prop (mapProps.ts claimPanes), with per-prop collision ownership.
 */
export interface BulletSurface {
  terrain: WallTerrain | null;
  parts: { start: number; end: number; id: number; walk: boolean }[];
}
export function movementWorld(geo: Pick<MapGeometry, "shapes" | "surfaces"> & Partial<Pick<MapGeometry, "movementProps">>, own: (owners: number[], collider: RAPIER.Collider) => void = () => {}, surface: (collider: RAPIER.Collider, data: BulletSurface) => void = () => {}): RAPIER.World {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const shapes = geo.shapes.map((s, index) => ({ name: s.name, index, vertices: s.vertices, indices: s.indices }));
  const key = (s: { name: string; index: number }) => shapeGroupKeyOf(geo.surfaces, s.name, s.index);
  for (const set of [shapes.filter((s) => !GLASS_SHAPE.test(s.name)), shapes.filter((s) => GLASS_SHAPE.test(s.name))]) {
    for (const g of mergeShapeGroups(set, key)) {
      try {
        const boxes = (geo.movementProps?.boxes ?? []).filter(b => b.owner !== undefined && geo.movementProps?.objects.some(p => p.index === b.owner && p.breakable && !p.objective));
        const claimed = GLASS_SHAPE.test(set[0]?.name ?? '') ? claimPropPanes(g.vertices,g.indices,boxes) : {rest:g.indices,panes:[]};
        const t = geo.surfaces?.terrain?.[g.members[0].index];
        const terrain = t ? {type:t[0],thickness:t[1]} : null;
        if(claimed.rest.length) {
          const c = world.createCollider(RAPIER.ColliderDesc.trimesh(g.vertices, claimed.rest), world.createRigidBody(RAPIER.RigidBodyDesc.fixed()));
          surface(c,{terrain,parts:claimed.rest===g.indices?g.ranges.map(r=>({start:r.start,end:r.end,id:r.member.index,walk:/(^WR_|TH_)/i.test(r.member.name)})):[]});
        }
        for(const p of claimed.panes) {
          const c=world.createCollider(RAPIER.ColliderDesc.trimesh(g.vertices,p.indices));
          own(p.owners,c);surface(c,{terrain,parts:[]});
        }
      }
      catch { /* degenerate: the browser's build skips it too (mapCollision.ts) */ }
    }
  }
  for (const b of geo.movementProps?.boxes ?? []) {
    const [x,y,z,w] = b.rotation;
    const c=world.createCollider(RAPIER.ColliderDesc.cuboid(...b.half).setTranslation(...b.center).setRotation({x,y,z,w}));
    if(b.owner!==undefined)own([b.owner],c);
  }
  for (const s of geo.movementProps?.shapes ?? []) {
    const c=world.createCollider(RAPIER.ColliderDesc.trimesh(s.vertices,s.indices));if(s.owner!==undefined)own([s.owner],c);
  }
  world.step();
  return world;
}

/** disagreement buckets (m, centre position after the batch) */
const BUCKETS = [0.001, 0.01, 0.1, 0.5] as const;
/** a batch this far off is logged on its own (per slot, at most every DETAIL_EVERY_MS) */
const DETAIL_M = 0.25, DETAIL_EVERY_MS = 10000;
/** the summary line, per match */
const SUMMARY_EVERY_MS = 60000;

let rapierReady: Promise<void> | null = null;
export function initRapier(): Promise<void> {
  return (rapierReady ??= RAPIER.init());
}

export interface ShadowStats {
  batches: number;
  frames: number;
  /** batches per BUCKETS bound (<= 1 mm, <= 1 cm, <= 10 cm, <= 50 cm) and beyond */
  buckets: number[];
  worst: number;
  worstSlot: number;
  sumErr: number;
  /** batches whose grounded / crouch state ended differently */
  stateMismatch: number;
  /** simulation time (ms) */
  cpuMs: number;
  /** traces dropped: not ready, malformed, another slot's, failed replay, or over the work allowance */
  dropped: number;
}
const emptyStats = (): ShadowStats => ({ batches: 0, frames: 0, buckets: BUCKETS.map(() => 0).concat(0), worst: 0, worstSlot: -1, sumErr: 0, stateMismatch: 0, cpuMs: 0, dropped: 0 });

export class MoveShadow {
  private world: RAPIER.World | null = null;
  private readonly sims = new Map<number, MoveSim>();
  private readonly detailAt = new Map<number, number>();
  private readonly traceBudget = new Map<number, { tokens: number; at: number }>();
  private readonly now: () => number;
  /** since the match opened / since the last summary line */
  readonly total = emptyStats();
  private window = emptyStats();
  private windowAt = Date.now();
  private readonly log: (l: string) => void;
  private disposed = false;

  constructor(geometry: Promise<MapGeometry | null>, log: (l: string) => void, now: () => number = () => performance.now()) {
    this.log = log;
    this.now = now;
    void Promise.all([initRapier(), geometry]).then(([, geo]) => {
      if (this.disposed) return;
      if (!geo) { log("move shadow: no map collision, off"); return; }
      const t0 = performance.now();
      const world = movementWorld(geo);
      const n = world.colliders.len();
      this.world = world;
      log(`move shadow: ${geo.name} world of ${n} shapes in ${(performance.now() - t0).toFixed(0)} ms`);
    }).catch((e: unknown) => log(`move shadow: off (${e instanceof Error ? e.message : String(e)})`));
  }

  get ready(): boolean { return this.world !== null; }

  /** one trace datagram of `slot`'s link */
  handle(slot: number, bytes: Uint8Array): void {
    const world = this.world;
    const t = world ? decodeMoveTrace(bytes) : null;
    if (!world || !t || t.slot !== slot) { this.total.dropped++; this.window.dropped++; return; }
    // Normal traces arrive about ten times a second. Bound diagnostic work independently of gameplay traffic.
    const now = this.now();
    const budget = this.traceBudget.get(slot) ?? { tokens: 20, at: now };
    budget.tokens = Math.min(20, budget.tokens + Math.max(0, now - budget.at) * 0.02);
    budget.at = now;
    this.traceBudget.set(slot, budget);
    if (budget.tokens < 1) { this.total.dropped++; this.window.dropped++; return; }
    budget.tokens--;
    const t0 = performance.now();
    let r: ReturnType<MoveShadow["replay"]>;
    try {
      r = this.replay(world, t);
      if (!Number.isFinite(r.err)) throw new Error("non-finite replay result");
    } catch {
      const sim = this.sims.get(slot);
      if (sim) { sim.dispose(); this.sims.delete(slot); }
      this.total.dropped++; this.window.dropped++;
      return;
    }
    const ms = performance.now() - t0;
    for (const s of [this.total, this.window]) {
      s.batches++;
      s.frames += r.frames;
      s.cpuMs += ms;
      s.sumErr += r.err;
      const b = BUCKETS.findIndex((x) => r.err <= x);
      s.buckets[b < 0 ? BUCKETS.length : b]++;
      if (r.err > s.worst) { s.worst = r.err; s.worstSlot = slot; }
      if (r.stateDiff) s.stateMismatch++;
    }
    if (r.err > DETAIL_M) {
      const now = Date.now();
      if (now - (this.detailAt.get(slot) ?? 0) >= DETAIL_EVERY_MS) {
        this.detailAt.set(slot, now);
        const f = (v: number[]) => `(${v.slice(0, 3).map((n) => n.toFixed(2)).join(", ")})`;
        this.log(`move shadow: slot ${slot} batch ${t.seq} off by ${r.err.toFixed(2)} m after ${r.frames} frames: from ${f(t.start)} the browser reached ${f(t.end)}, the server ${f(r.state)}${r.teleports ? `, ${r.teleports} teleport(s)` : ""}`);
      }
    }
    if (Date.now() - this.windowAt >= SUMMARY_EVERY_MS) this.summary();
  }

  /** the batch from the browser's start state; the disagreement of the end state */
  private replay(world: RAPIER.World, t: MoveTrace): { err: number; stateDiff: boolean; frames: number; teleports: number; state: number[] } {
    let sim = this.sims.get(t.slot);
    if (!sim) { sim = new MoveSim(world, RAPIER, { x: t.start[0], y: t.start[1], z: t.start[2] }); this.sims.set(t.slot, sim); }
    sim.titleMove = { ...t.titleMove };
    sim.importState(t.start);
    try {
      world.step(); // the capsule starts where the browser's did
      let frames = 0, teleports = 0;
      for (const e of t.entries) {
        if (e.kind === "frame") { world.timestep = e.cmd.dt; sim.step(e.cmd); frames++; }
        else if (e.kind === "teleport") { sim.teleportFeet(e.x, e.y, e.z); teleports++; }
        else sim.setCollisionEnabled(e.on);
        world.step(); // the browser steps its world once a frame
      }
      const state = sim.exportState();
      const err = Math.hypot(state[0] - t.end[0], state[1] - t.end[1], state[2] - t.end[2]);
      const stateDiff = ((state[6] ^ t.end[6]) & 3) !== 0;
      return { err, stateDiff, frames, teleports, state };
    } finally {
      // Each browser has only its own movement capsule. Park replay capsules outside queries between batches.
      sim.collider.setEnabled(false);
    }
  }

  /** a slot left: its capsule goes */
  remove(slot: number): void {
    this.traceBudget.delete(slot);
    this.detailAt.delete(slot);
    const sim = this.sims.get(slot);
    if (sim) { sim.dispose(); this.sims.delete(slot); }
  }

  summary(final = false): void {
    const s = final ? this.total : this.window;
    if (s.batches > 0 || s.dropped > 0) {
      const pct = (n: number) => `${((n / Math.max(1, s.batches)) * 100).toFixed(1)}%`;
      const elapsed = final ? 0 : (Date.now() - this.windowAt) / 1000;
      this.log(`move shadow${final ? " (match)" : ""}: ${s.batches} batches / ${s.frames} frames; within 1 mm ${pct(s.buckets[0])}, 1 cm ${pct(s.buckets[0] + s.buckets[1])}, ` +
        `10 cm ${pct(s.buckets[0] + s.buckets[1] + s.buckets[2])}, 50 cm ${pct(s.batches - s.buckets[4])}; mean ${(s.sumErr / Math.max(1, s.batches) * 100).toFixed(2)} cm, ` +
        `worst ${s.worst.toFixed(2)} m (slot ${s.worstSlot}); state differs ${pct(s.stateMismatch)}; cpu ${s.cpuMs.toFixed(0)} ms` +
        `${elapsed > 0 ? ` (${(s.cpuMs / elapsed / 10).toFixed(2)}% of a core)` : ""}, ${(s.cpuMs * 1000 / Math.max(1, s.frames)).toFixed(0)} us a frame; dropped ${s.dropped}`);
    }
    if (!final) { this.window = emptyStats(); this.windowAt = Date.now(); }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.summary(true);
    this.sims.clear();
    this.traceBudget.clear();
    this.detailAt.clear();
    this.world?.free();
    this.world = null;
  }
}

export const moveShadowEnabled = () => process.env.PB_MOVE_SHADOW === "1";
