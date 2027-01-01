// [RECRIADO] Not in Server.Match (it trusted the PB client). The server-hosted web match keeps, per slot:
//   - the positions it relayed, with the time it relayed them (PositionTrack.history): what every other client drew, a little
//     later. A hit is checked against where the victim was in the window the shooter could have seen (lag compensation).
//   - a movement budget (PositionTrack.accept): how far the slot may move since its last accepted position. A reported position
//     past the budget is clamped toward the last accepted one before it is stored or relayed, so a speed hack or a teleport
//     moves the slot no faster than an honest run for everybody else and for the hit checks.
// Units: metres, ms. Positions are the character's feet (game.ts sendState: me.feet()).

export type V3 = [number, number, number];

/** web character speeds (pbConfig.ts PB_CHARA run.front 6.5 m/s) + title / item Move_Ability and a margin [INFERIDO] */
export const MOVE_LIMITS = {
  /** horizontal m/s */
  horizontal: 8.5,
  /** upward m/s (stairs, ladders, the jump's rise) */
  up: 7,
  /** downward m/s (a fall: 40 m/s is a ~80 m drop) */
  down: 40,
  /** distance a slot may bank while it stands still or its packets bunch up (m) */
  burstHorizontal: 2.5,
  burstUp: 1.5,
  burstDown: 6,
  /** a single update more than this over the budget is a teleport (a strike), not network bunching */
  teleport: 6,
};

/** how long the position history reaches back (ms): the longest rewind + margin */
const HISTORY_MS = 1500;
const HISTORY_MAX = 96;

/** victim body around its feet: horizontal reach (arms, weapon, animation lean) and height span, plus net slack */
export const BODY = {
  /** horizontal distance from the feet axis a body hit point may be (m) */
  reach: 1.35,
  /** lowest / highest point above the feet a hit may land (m) */
  low: -0.4,
  high: 2.3,
  /** a head hit at least this far above the feet (a crouching head is ~1.0 m) */
  headLow: 0.75,
};
/** shooter eye around its feet: eye height (stand 1.6 / crouch ~1.0) and the muzzle / camera offset */
export const EYE = { reach: 1.2, low: 0.2, high: 2.4 };
/** more than this beyond the tolerance is no rounding or lag: a strike */
export const GROSS_MISS = 4;

export interface Sample { at: number; p: V3; crouching?: boolean }

export class PositionTrack {
  history: Sample[] = [];
  /** last accepted position and when */
  last: Sample | null = null;
  /** banked movement budget (m) */
  private bankH = MOVE_LIMITS.burstHorizontal;
  private bankUp = MOVE_LIMITS.burstUp;
  private bankDown = MOVE_LIMITS.burstDown;
  /** until then any position is taken as is (respawn, round start, a moving vehicle) */
  freeUntil = 0;
  /** a respawn / round start whose spawn point was not seen yet: inside the free window the slot may only move within its
   *  budget from `anchor` or jump onto a spawn point (matchCore trackMove) */
  spawnPending = false;
  /** the last accepted position before the reset (where the slot died / stood) */
  anchor: Sample | null = null;

  /** a respawn / round reset / fresh link: the next position may be anywhere (a spawn point when `spawn`), the old trail is gone */
  reset(now: number, freeMs = 2000, spawn = true): void {
    this.anchor = this.last ?? this.anchor;
    this.history = [];
    this.last = null;
    this.freeUntil = now + freeMs;
    this.spawnPending = spawn;
    this.refill();
  }

  private refill(): void {
    this.bankH = MOVE_LIMITS.burstHorizontal;
    this.bankUp = MOVE_LIMITS.burstUp;
    this.bankDown = MOVE_LIMITS.burstDown;
  }

  /**
   * A reported position at `now`. Returns the position to store / relay (the reported one, or clamped to the budget) and
   * how far over the budget it was (0 = honest).
   */
  accept(now: number, p: V3, checked: boolean): { p: V3; over: number } {
    const prev = this.last;
    if (!prev || !checked || now < this.freeUntil) {
      // a jump inside the free window (the respawn teleport): the trail before it is not where the slot was
      if (prev && Math.hypot(p[0] - prev.p[0], p[1] - prev.p[1], p[2] - prev.p[2]) > MOVE_LIMITS.burstHorizontal) this.history = [];
      this.refill();
      this.push(now, p);
      return { p, over: 0 };
    }
    const dt = Math.max(0, Math.min(1, (now - prev.at) / 1000));
    this.bankH = Math.min(MOVE_LIMITS.burstHorizontal + MOVE_LIMITS.horizontal * dt, this.bankH + MOVE_LIMITS.horizontal * dt);
    this.bankUp = Math.min(MOVE_LIMITS.burstUp + MOVE_LIMITS.up * dt, this.bankUp + MOVE_LIMITS.up * dt);
    this.bankDown = Math.min(MOVE_LIMITS.burstDown + MOVE_LIMITS.down * dt, this.bankDown + MOVE_LIMITS.down * dt);
    const dx = p[0] - prev.p[0], dz = p[2] - prev.p[2], dy = p[1] - prev.p[1];
    const h = Math.hypot(dx, dz);
    let over = 0;
    let out: V3 = p;
    let nx = p[0], nz = p[2], ny = p[1];
    if (h > this.bankH) {
      over = Math.max(over, h - this.bankH);
      const k = this.bankH / h;
      nx = prev.p[0] + dx * k; nz = prev.p[2] + dz * k;
      this.bankH = 0;
    } else this.bankH -= h;
    if (dy > this.bankUp) {
      over = Math.max(over, dy - this.bankUp);
      ny = prev.p[1] + this.bankUp;
      this.bankUp = 0;
    } else if (dy > 0) this.bankUp -= dy;
    if (-dy > this.bankDown) {
      over = Math.max(over, -dy - this.bankDown);
      ny = prev.p[1] - this.bankDown;
      this.bankDown = 0;
    } else if (dy < 0) this.bankDown += dy;
    if (over > 0) out = [nx, ny, nz];
    this.push(now, out);
    return { p: out, over };
  }

  /** keep the last accepted position (a move refused outright, e.g. through a wall) but refresh its time */
  hold(now: number): void {
    if (this.last) this.push(now, this.last.p);
  }

  private push(at: number, p: V3): void {
    const s = { at, p: [p[0], p[1], p[2]] as V3 };
    this.last = s;
    this.history.push(s);
    while (this.history.length > HISTORY_MAX || (this.history.length > 2 && at - this.history[0].at > HISTORY_MS)) this.history.shift();
  }

  /**
   * The trail between `from` and `to` (ms) as segments: each pair of consecutive samples that overlaps the window, the one
   * before the window included (it was still drawn), the last position held to `to`.
   */
  trail(from: number, to: number): [V3, V3][] {
    const h = this.history;
    if (h.length === 0) return [];
    const segs: [V3, V3][] = [];
    for (let i = 0; i < h.length; i++) {
      const a = h[i], b = h[i + 1];
      if (b ? b.at < from : false) continue;
      if (a.at > to) break;
      segs.push([a.p, b && b.at <= to ? b.p : a.p]);
    }
    if (segs.length === 0) { const l = h[h.length - 1]; if (l.at <= to) segs.push([l.p, l.p]); }
    return segs;
  }
}

/** closest point of segment a-b to q in the horizontal plane (x, z): [horizontal distance, the segment point's y] */
function closestH(a: V3, b: V3, q: V3): [number, number] {
  const dx = b[0] - a[0], dz = b[2] - a[2];
  const len2 = dx * dx + dz * dz;
  let t = len2 > 1e-9 ? ((q[0] - a[0]) * dx + (q[2] - a[2]) * dz) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const x = a[0] + dx * t, z = a[2] + dz * t, y = a[1] + (b[1] - a[1]) * t;
  return [Math.hypot(q[0] - x, q[2] - z), y];
}

/**
 * How far `q` is outside a body volume around the trail (0 = inside): horizontal `reach` around the feet axis, height
 * `low`..`high` above the feet. The best point of the trail counts.
 */
export function missOnTrail(segs: [V3, V3][], q: V3, vol: { reach: number; low: number; high: number }): number {
  let best = Infinity;
  for (const [a, b] of segs) {
    // a vertical move inside one segment: test both ends' heights as well as the closest point's
    const [h, y] = closestH(a, b, q);
    const lowY = Math.min(y, a[1], b[1]), highY = Math.max(y, a[1], b[1]);
    const rise = q[1] - highY, sink = q[1] - lowY;
    const vMiss = sink < vol.low ? vol.low - sink : rise > vol.high ? rise - vol.high : 0;
    const hMiss = Math.max(0, h - vol.reach);
    const miss = Math.hypot(hMiss, vMiss);
    if (miss < best) best = miss;
    if (best === 0) break;
  }
  return best;
}

/** network rewind window of a hit (ms): the shooter's round trip + the client's interpolation delay + its send interval */
export function rewindWindow(rttMs: number | undefined): number {
  const INTERP = 100; // battle.ts interpDelayMs default
  const SEND = 60; // 25 Hz state packets (40 ms) + a frame
  const SLACK = 120;
  const rtt = rttMs === undefined || !Number.isFinite(rttMs) ? 300 : Math.max(0, rttMs);
  return Math.max(250, Math.min(800, rtt + INTERP + SEND + SLACK));
}
