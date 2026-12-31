// The server publishes movement every third simulation tick (20 Hz).
export class MotionBuffer {
  delay = 50;
  private last = 0;
  private jitter = 0;
  private burst = 0;
  sample(now: number): void {
    const gap = now - this.last;
    this.last = now;
    if (gap <= 0 || gap > 1000) return;
    const variation = Math.min(100, Math.abs(gap - 50));
    this.jitter += (variation - this.jitter) * 0.12;
    this.burst = Math.max(variation, this.burst * .92);
    const target = Math.min(120, 28 + 2 * this.jitter + .65 * this.burst);
    // Slew instead of stepping the actor clock backwards on a late packet.
    this.delay += Math.max(-1, Math.min(gap * .15, target - this.delay));
  }
}
