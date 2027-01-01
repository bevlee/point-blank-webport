/** One in-flight write per peer, plus the latest snapshot for each slot.
 * Replacing a Map value keeps its position, so hot slots cannot starve others. */
export class MovementQueue {
  private readonly pending = new Map<number, Uint8Array>();
  private bytesPerTick = Infinity;
  private writing = false;
  private stopped = false;
  private readonly write: (wire: Uint8Array) => Promise<void>;
  private readonly failed: () => void;

  constructor(write: (wire: Uint8Array) => Promise<void>, failed: () => void) {
    this.write = write;
    this.failed = failed;
  }

  // Reserve half the estimated QUIC send rate for reliable events and other traffic.
  // Movement publishes every 50 ms. Only pace peers whose snapshots exceed that budget.
  setSendRate(bitsPerSecond: number): void {
    this.bytesPerTick = Number.isFinite(bitsPerSecond) && bitsPerSecond > 0
      ? bitsPerSecond / 8 / 20 / 2 : Infinity;
  }

  send(slot: number, wire: Uint8Array): void {
    if (this.stopped) return;
    this.pending.set(slot, wire);
    if (!this.writing) void this.drain();
  }

  stop(): void {
    this.stopped = true;
    this.pending.clear();
  }

  private async drain(): Promise<void> {
    this.writing = true;
    try {
      let sent = 0;
      while (this.pending.size) {
        const [slot, wire] = this.pending.entries().next().value!;
        if (sent && sent + wire.length > this.bytesPerTick) {
          await new Promise(resolve => setTimeout(resolve, 50));
          sent = 0;
          continue;
        }
        sent += wire.length;
        this.pending.delete(slot);
        await this.write(wire);
      }
    } catch {
      this.stop();
      this.failed();
    } finally {
      this.writing = false;
    }
  }
}
