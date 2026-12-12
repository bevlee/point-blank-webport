import type { MapGeometry, Vec3 } from '../../../src/host/mapGeometry.ts';

/** The same PBNV v2 graph used by the browser, without rendering or physics dependencies. */
export class BotNavigation {
  readonly points: Vec3[] = [];
  readonly edges: number[][] = [];
  constructor(bytes: Uint8Array) {
    const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 80 || d.getUint32(0, true) !== 0x564e4250 || d.getUint32(4, true) !== 2) throw new Error('Invalid bot navigation header');
    const n = d.getUint32(8, true), count = d.getUint32(12, true);
    const py = Math.ceil((80 + 4 * n) / 8) * 8, offsets = py + n * 8, neighbors = offsets + (n + 1) * 4;
    if (!n || bytes.length !== neighbors + count * 4) throw new Error('Invalid bot navigation length');
    const spacing = d.getFloat64(24, true), x = d.getFloat64(32, true), z = d.getFloat64(48, true);
    for (let i = 0; i < n; i++) {
      const p: Vec3 = [x + spacing * d.getUint16(80 + 2 * i, true), d.getFloat64(py + i * 8, true), z + spacing * d.getUint16(80 + n * 2 + i * 2, true)];
      if (!p.every(Number.isFinite)) throw new Error('Invalid navigation point');
      this.points.push(p); this.edges.push([]);
    }
    for (let i = 0; i < n; i++) {
      const a = d.getUint32(offsets + i * 4, true), b = d.getUint32(offsets + (i + 1) * 4, true);
      if (a > b || b > count) throw new Error('Invalid navigation edge range');
      for (let j = a; j < b; j++) {
        const k = d.getUint32(neighbors + j * 4, true);
        if (k >= n) throw new Error('Invalid navigation edge');
        this.edges[i].push(k); this.edges[k].push(i);
      }
    }
  }
  nearest(p: Vec3): number {
    let best = 0, distance = Infinity;
    this.points.forEach((q, i) => { const d = distanceSquared(p, q); if (d < distance) { best = i; distance = d; } });
    return best;
  }
  route(from: Vec3, to: Vec3): Vec3[] {
    const start = this.nearest(from), goal = this.nearest(to), queue = [start];
    const previous = new Int32Array(this.points.length).fill(-1); previous[start] = start;
    for (let head = 0; head < queue.length && previous[goal] < 0; head++) {
      for (const n of this.edges[queue[head]]) if (previous[n] < 0) { previous[n] = queue[head]; queue.push(n); }
    }
    if (previous[goal] < 0) return [];
    const path: Vec3[] = [];
    for (let n = goal; n !== start; n = previous[n]) path.push(this.points[n]);
    path.push(this.points[start]);
    return path.reverse();
  }
}
export const distanceSquared = (a: Vec3, b: Vec3): number => (a[0]-b[0])**2 + (a[1]-b[1])**2 + (a[2]-b[2])**2;
export const raised = (p: Vec3, y: number): Vec3 => [p[0], p[1] + y, p[2]];
export function visible(geometry: MapGeometry, a: Vec3, b: Vec3): boolean { return !geometry.crosses(raised(a, 1.6), raised(b, 1.2)); }
