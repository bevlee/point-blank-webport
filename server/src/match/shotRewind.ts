// History is sampled relative to receipt. Account for both network legs and
// the render buffer. The server owns the budget, even on legacy connections.
export function shotRewind(now: number, measuredRtt: number | undefined, firedAt?: number, bufferMs?: number): number {
  const rtt = Number.isFinite(measuredRtt) ? Math.max(0, Math.min(250, measuredRtt!)) : 0;
  const transit = rtt / 2;
  const age = firedAt === undefined ? NaN : (Math.floor(now) - firedAt) | 0;
  // Accept only plausible clock skew (one simulation tick). A stale, future
  // or missing timestamp cannot buy extra rewind or alter the weapon clock.
  const inbound = age >= 0 && Math.abs(age - transit) <= 17 ? age : transit;
  // Allow at most one 20 Hz snapshot of interpolation. More jitter may be
  // smoothed locally but cannot push server history further back.
  const buffer = bufferMs === undefined ? 28 : Math.min(50, Math.max(20, bufferMs));
  return Math.min(250, inbound + transit + buffer);
}
