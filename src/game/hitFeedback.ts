// A trigger pull can produce multiple pellets and several authoritative damage
// events. Coalesce the cosmetics only. Each damage event still reaches scoring.
export class HitFeedback {
  private shots = new Map<number, { melee: boolean; predicted: Set<string>; confirmed: Set<string> }>();
  private generation?: number;

  beginLife(generation: number): void {
    if (generation === this.generation) return;
    this.generation = generation;
    this.shots.clear();
  }

  sent(seq: number, melee: boolean, predicted: Set<string>): void {
    this.shots.set(seq, { melee, predicted, confirmed: new Set() });
    if (this.shots.size > 128) this.shots.delete(this.shots.keys().next().value!);
  }

  confirm(seq: number | undefined, victim: string) {
    const shot = seq === undefined ? undefined : this.shots.get(seq);
    // A single knife input may schedule multiple distinct strikes.
    const first = !!shot?.melee || !shot?.confirmed.has(victim);
    shot?.confirmed.add(victim);
    return { first, flinch: first && !shot?.predicted.has(victim), melee: shot?.melee ?? false };
  }
}
