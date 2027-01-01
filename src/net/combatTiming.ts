// The server publishes movement every third simulation tick (20 Hz).
export class MotionBuffer {
  delay = 50;
  private last = 0;
  private jitter = 0;
  private burst = 0;
  sample(now: number, ticks = 3): void {
    const gap = now - this.last;
    this.last = now;
    if (gap <= 0 || gap > 1000) return;
    // Lost snapshots widen the tick gap too. Measure arrival jitter relative
    // to the actual simulation interval instead of counting loss as delay.
    const variation = Math.min(100, Math.abs(gap - ticks * 1000 / 60));
    this.jitter += (variation - this.jitter) * 0.12;
    this.burst = Math.max(variation, this.burst * .92);
    const target = Math.min(120, 28 + 2 * this.jitter + .65 * this.burst);
    // Slew instead of stepping the actor clock backwards on a late packet.
    this.delay += Math.max(-1, Math.min(gap * .15, target - this.delay));
  }
}

// Only a server that answers the short probe understands timestamped fire.
// Older servers ignore packets shorter than the native match header.
export const CLOCK_OP = 209;
export function clockReply(probe: Uint8Array, now: number): Uint8Array {
  const reply = new Uint8Array(10);
  reply.set(probe);
  new DataView(reply.buffer).setUint32(6, now, true);
  return reply;
}

/** Estimate monotonic server milliseconds at the midpoint of the least delayed
 * recent round trip. Unsigned subtraction handles the 49-day wire rollover. */
export class ShotClock {
  private pending?: number;
  private samples: { at: number; rtt: number; offset: number }[] = [];

  probe(slot: number, now: number): Uint8Array {
    const bytes = Uint8Array.of(CLOCK_OP, slot, 0, 0, 0, 0);
    this.pending = Math.floor(now);
    new DataView(bytes.buffer).setUint32(2, now, true);
    return bytes;
  }

  accept(bytes: Uint8Array, slot: number, now: number): void {
    if (bytes.length !== 10 || bytes[0] !== CLOCK_OP || bytes[1] !== slot || this.pending === undefined) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(2, true) !== (this.pending >>> 0)) return;
    const rtt = now - this.pending;
    this.pending = undefined;
    if (rtt < 0 || rtt > 1000) return;
    this.samples = this.samples.filter(s => now - s.at < 12000).slice(-3);
    this.samples.push({ at: now, rtt, offset: view.getUint32(6, true) + rtt / 2 - now });
  }

  private best(now: number) {
    let best: (typeof this.samples)[number] | undefined;
    for (const s of this.samples) if (now - s.at < 12000 && (!best || s.rtt < best.rtt)) best = s;
    return best;
  }

  rtt(now: number): number | undefined { return this.best(now)?.rtt; }

  stamp(now: number): number | undefined {
    const best = this.best(now);
    return best && (Math.round(now + best.offset) >>> 0);
  }
}

// Display the instant that will be tested at receipt, after the outbound half-trip.
export function remoteViewDelay(rtt: number | undefined, buffer: number): number {
  if (rtt === undefined) return 28;
  const transit = Math.min(125, Math.max(0, rtt / 2));
  return Math.min(250 - transit, transit + Math.min(50, Math.max(20, buffer)));
}
