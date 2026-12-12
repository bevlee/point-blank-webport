import type { MovementProps } from "../gameplay/propPhysics.ts";
import type { ServerSpawn } from "../gameplay/spawnPoints.ts";
// [RECRIADO] Server-side map geometry for the match core's hit checks: the map's static collision (collision.glb, the same file
// the client builds its Rapier world from, realLevel.ts loadCollisionSet) as plain triangles in a BVH, and the bullet wall
// rule of the client (src/weapons/penetration.ts) evaluated along a segment. No three.js and no Rapier: the server parses the
// GLB itself and runs the segment test in plain TypeScript.
//
// What the server leaves out, so it never blocks a shot the client allows:
//   - GLASS_* and TH_* shapes (breakable panes / boards: they leave the client's world with their prop, which the server does
//     not track) and WR_* wire shapes (one-sided for bullets, effects.ts hitSide)
//   - props (doors, crates, cars): not in collision.glb at all
//   - the random BulletWeight roll of a penetrable wall: any penetrable wall lets the bullet through
import { penetrableTerrain } from "../weapons/penetration.ts";

/** shapes the server ignores (see above) */
const SKIP_SHAPE = /^(TH_|GLASS|WR_)/i;
/** a leaf holds at most this many triangles */
const LEAF = 8;
/** hits this close to either end of a segment are ignored: an eye pressed against a wall, a hit point on a body that touches one */
export const END_TRIM = 0.12;
/** two hits of the same shape closer than this along the ray are one wall (its front and back faces) */
const WALL_GAP = 1.5;

export type Vec3 = readonly [number, number, number];

export interface GeometryShape {
  name: string;
  /** world-space positions, 3 per vertex */
  vertices: Float32Array;
  /** 3 per triangle */
  indices: Uint32Array;
  /** I3_TERRAIN_TYPE from surfaces.json `terrain[index][0]`; undefined = unknown (treated as penetrable) */
  terrain?: number;
}

export interface SegmentHit { t: number; shape: number }
export interface WallVerdict { blocked: boolean; walls: number; why?: string }

/** One map's static collision, ready for segment queries. */
export class MapGeometry {
  readonly mapId: number;
  readonly name: string;
  readonly shapeNames: string[];
  /** every collision.glb shape, the skipped ones (TH_ / GLASS / WR_) too: the movement simulation walks on all of them,
   *  as the browser's physics world does (realLevel.ts) */
  readonly shapes: GeometryShape[];
  /** the map's surfaces.json (null = none): the movement world groups its shapes by it, as the browser does */
  surfaces: { byIndex?: string[]; byName?: Record<string, string>; terrain?: ([number, number] | null)[] } | null = null;
  /** the map's respawn feet (collision.json respawns, the points the client spawns on); empty = unknown (no spawn check) */
  spawns: [number, number, number][] = [];
  movementSpawns: ServerSpawn[] = [];
  movementProps: MovementProps = { boxes: [], shapes: [], objects: [] };
  /** objective props by their server object id (props.json `net.index`): position; empty = unknown (no position check) */
  objectives = new Map<number, [number, number, number]>();
  /** 9 floats per triangle */
  private readonly tri: Float32Array;
  private readonly triShape: Uint32Array;
  private readonly penetrable: Uint8Array;
  /** BVH: 6 floats of bounds per node; children / leaf ranges in `node` */
  private readonly box: Float32Array;
  /** per node: [left, right] for an inner node, [-(start + 1), count] for a leaf */
  private readonly node: Int32Array;
  private nodeCount = 0;
  readonly bounds: { min: [number, number, number]; max: [number, number, number] };
  readonly triangles: number;

  constructor(mapId: number, name: string, shapes: GeometryShape[]) {
    this.mapId = mapId;
    this.name = name;
    this.shapes = shapes;
    this.shapeNames = shapes.map((s) => s.name);
    let n = 0;
    for (const s of shapes) if (!SKIP_SHAPE.test(s.name)) n += Math.floor(s.indices.length / 3);
    this.triangles = n;
    this.tri = new Float32Array(n * 9);
    this.triShape = new Uint32Array(n);
    this.penetrable = new Uint8Array(shapes.length);
    let k = 0;
    shapes.forEach((s, si) => {
      this.penetrable[si] = s.terrain === undefined || penetrableTerrain(s.terrain) ? 1 : 0;
      if (SKIP_SHAPE.test(s.name)) return;
      const v = s.vertices, ix = s.indices;
      for (let i = 0; i + 2 < ix.length; i += 3, k++) {
        for (let c = 0; c < 3; c++) {
          const o = ix[i + c] * 3;
          this.tri[k * 9 + c * 3] = v[o]; this.tri[k * 9 + c * 3 + 1] = v[o + 1]; this.tri[k * 9 + c * 3 + 2] = v[o + 2];
        }
        this.triShape[k] = si;
      }
    });
    // ---- BVH (median split on the longest centroid axis)
    const order = new Uint32Array(n);
    const cen = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      order[i] = i;
      for (let c = 0; c < 3; c++) cen[i * 3 + c] = (this.tri[i * 9 + c] + this.tri[i * 9 + 3 + c] + this.tri[i * 9 + 6 + c]) / 3;
    }
    const maxNodes = 2 * n + 1; // a binary tree over n leaves at most
    this.box = new Float32Array(maxNodes * 6);
    this.node = new Int32Array(maxNodes * 2);
    if (n > 0) this.build(order, cen, 0, n);
    // re-order the triangles to the leaf order so a leaf is one contiguous range
    const tri2 = new Float32Array(this.tri.length), shape2 = new Uint32Array(n);
    for (let i = 0; i < n; i++) { tri2.set(this.tri.subarray(order[i] * 9, order[i] * 9 + 9), i * 9); shape2[i] = this.triShape[order[i]]; }
    this.tri.set(tri2); this.triShape.set(shape2);
    this.bounds = n > 0
      ? { min: [this.box[0], this.box[1], this.box[2]], max: [this.box[3], this.box[4], this.box[5]] }
      : { min: [0, 0, 0], max: [0, 0, 0] };
  }

  private build(order: Uint32Array, cen: Float32Array, start: number, end: number): number {
    const id = this.nodeCount++;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
    for (let i = start; i < end; i++) {
      const t = order[i] * 9;
      for (let v = 0; v < 9; v += 3) {
        const x = this.tri[t + v], y = this.tri[t + v + 1], z = this.tri[t + v + 2];
        if (x < x0) x0 = x; if (y < y0) y0 = y; if (z < z0) z0 = z;
        if (x > x1) x1 = x; if (y > y1) y1 = y; if (z > z1) z1 = z;
      }
      const c = order[i] * 3, cx = cen[c], cy = cen[c + 1], cz = cen[c + 2];
      if (cx < cx0) cx0 = cx; if (cy < cy0) cy0 = cy; if (cz < cz0) cz0 = cz;
      if (cx > cx1) cx1 = cx; if (cy > cy1) cy1 = cy; if (cz > cz1) cz1 = cz;
    }
    this.box.set([x0, y0, z0, x1, y1, z1], id * 6);
    const count = end - start;
    const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
    if (count <= LEAF || Math.max(ex, ey, ez) <= 1e-6) {
      this.node[id * 2] = -(start + 1);
      this.node[id * 2 + 1] = count;
      return id;
    }
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    const part = order.subarray(start, end);
    const sorted = Array.from(part).sort((a, b) => cen[a * 3 + axis] - cen[b * 3 + axis]);
    part.set(sorted);
    const mid = start + (count >> 1);
    const left = this.build(order, cen, start, mid);
    const right = this.build(order, cen, mid, end);
    this.node[id * 2] = left;
    this.node[id * 2 + 1] = right;
    return id;
  }

  /** Every triangle the segment a -> b crosses (both faces count), sorted by t in [0, 1]. */
  segmentHits(a: Vec3, b: Vec3): SegmentHit[] {
    const out: SegmentHit[] = [];
    if (this.triangles === 0) return out;
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
    const stack: number[] = [0];
    while (stack.length) {
      const id = stack.pop()!;
      const o = id * 6;
      // slab test of the segment against the node box
      let t0 = 0, t1 = 1;
      for (let c = 0; c < 3; c++) {
        const s = c === 0 ? a[0] : c === 1 ? a[1] : a[2];
        const inv = c === 0 ? ix : c === 1 ? iy : iz;
        const lo = this.box[o + c], hi = this.box[o + 3 + c];
        if (!Number.isFinite(inv)) { if (s < lo || s > hi) { t0 = 2; break; } continue; }
        let ta = (lo - s) * inv, tb = (hi - s) * inv;
        if (ta > tb) { const q = ta; ta = tb; tb = q; }
        if (ta > t0) t0 = ta;
        if (tb < t1) t1 = tb;
        if (t0 > t1) break;
      }
      if (t0 > t1) continue;
      const l = this.node[id * 2], r = this.node[id * 2 + 1];
      if (l >= 0) { stack.push(l, r); continue; }
      const start = -l - 1;
      for (let i = start; i < start + r; i++) {
        const t = segTri(this.tri, i * 9, a, dx, dy, dz);
        if (t !== null) out.push({ t, shape: this.triShape[i] });
      }
    }
    out.sort((p, q) => p.t - q.t);
    return out;
  }

  /** Does the segment cross any wall face (no end trim): a body centre moving through the map's static walls. */
  crosses(a: Vec3, b: Vec3): boolean {
    return this.segmentHits(a, b).length > 0;
  }

  /**
   * Can a bullet go from `from` to `to`? The client's rule (penetration.ts, exe-2017 0x6094f0 / 0x6097b4): one wall at most,
   * of a penetrable terrain type; after it, a second wall stops the bullet only when it is nearer than half the range left.
   * `range`: the weapon range (m). `noPenetration`: melee / blast, any wall stops it.
   */
  wallsBetween(from: Vec3, to: Vec3, range: number, noPenetration: boolean): WallVerdict {
    const len = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
    if (len <= 2 * END_TRIM) return { blocked: false, walls: 0 };
    const hits = this.segmentHits(from, to).filter((h) => h.t * len > END_TRIM && h.t * len < len - END_TRIM);
    // hits -> walls: consecutive hits of one shape within WALL_GAP are one wall
    const walls: { entry: number; exit: number; shape: number }[] = [];
    for (const h of hits) {
      const d = h.t * len, w = walls[walls.length - 1];
      if (w && w.shape === h.shape && d - w.exit <= WALL_GAP) w.exit = d;
      else walls.push({ entry: d, exit: d, shape: h.shape });
    }
    if (walls.length === 0) return { blocked: false, walls: 0 };
    const first = walls[0];
    const name = this.shapeNames[first.shape] ?? `#${first.shape}`;
    if (noPenetration) return { blocked: true, walls: walls.length, why: `${name} at ${first.entry.toFixed(1)} m` };
    if (!this.penetrable[first.shape]) return { blocked: true, walls: walls.length, why: `solid ${name} at ${first.entry.toFixed(1)} m` };
    const second = walls[1];
    if (second && (range - first.entry) * 0.5 > second.entry - first.entry) {
      return { blocked: true, walls: walls.length, why: `${name} then ${this.shapeNames[second.shape] ?? `#${second.shape}`} at ${second.entry.toFixed(1)} m` };
    }
    return { blocked: false, walls: walls.length };
  }
}

/** segment a + t*d (t in [0, 1]) against triangle `o` of `tri`, both faces (Moller-Trumbore); null = no hit */
function segTri(tri: Float32Array, o: number, a: Vec3, dx: number, dy: number, dz: number): number | null {
  const ax = tri[o], ay = tri[o + 1], az = tri[o + 2];
  const e1x = tri[o + 3] - ax, e1y = tri[o + 4] - ay, e1z = tri[o + 5] - az;
  const e2x = tri[o + 6] - ax, e2y = tri[o + 7] - ay, e2z = tri[o + 8] - az;
  const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  const sx = a[0] - ax, sy = a[1] - ay, sz = a[2] - az;
  const u = (sx * px + sy * py + sz * pz) * inv;
  if (u < 0 || u > 1) return null;
  const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * inv;
  if (v < 0 || u + v > 1) return null;
  const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
  return t >= 0 && t <= 1 ? t : null;
}

// ------------------------------------------------------------------ collision.glb (glTF 2.0 binary) without three.js

type Mat4 = number[];
const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** column-major a * b */
function mul(a: Mat4, b: Mat4): Mat4 {
  const o = new Array<number>(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
  return o;
}
interface GltfNode { name?: string; mesh?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }
function localMatrix(n: GltfNode): Mat4 {
  if (n.matrix) return n.matrix.slice();
  const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale ?? [1, 1, 1];
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  return [
    (1 - 2 * (yy + zz)) * sx, 2 * (xy + wz) * sx, 2 * (xz - wy) * sx, 0,
    2 * (xy - wz) * sy, (1 - 2 * (xx + zz)) * sy, 2 * (yz + wx) * sy, 0,
    2 * (xz + wy) * sz, 2 * (yz - wx) * sz, (1 - 2 * (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

/**
 * The shapes of a collision.glb in the order the client numbers them (realLevel.ts loadCollisionSet: three.js traverse order,
 * one shape per mesh primitive = collision.json shapes[] = surfaces.json byIndex / terrain), in world space.
 */
export function parseCollisionGlb(buf: Uint8Array): GeometryShape[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.byteLength < 20 || dv.getUint32(0, true) !== 0x46546c67) throw new Error("not a GLB");
  let off = 12, json: any = null, bin: Uint8Array | null = null;
  while (off + 8 <= buf.byteLength) {
    const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
    const chunk = buf.subarray(off + 8, off + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk));
    else if (type === 0x004e4942) bin = chunk;
    off += 8 + len;
  }
  if (!json || !bin) throw new Error("GLB without JSON / BIN chunk");
  const binary = bin;
  const accessor = (i: number): { data: Float32Array | Uint32Array; comps: number } => {
    const a = json.accessors[i], view = json.bufferViews[a.bufferView ?? 0];
    const comps = a.type === "VEC3" ? 3 : a.type === "SCALAR" ? 1 : a.type === "VEC2" ? 2 : 4;
    const size = a.componentType === 5126 || a.componentType === 5125 ? 4 : a.componentType === 5123 ? 2 : 1;
    const stride = view.byteStride ?? comps * size;
    const base = (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
    const bdv = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
    const out = a.componentType === 5126 ? new Float32Array(a.count * comps) : new Uint32Array(a.count * comps);
    for (let e = 0; e < a.count; e++) for (let c = 0; c < comps; c++) {
      const p = base + e * stride + c * size;
      out[e * comps + c] = a.componentType === 5126 ? bdv.getFloat32(p, true) : a.componentType === 5125 ? bdv.getUint32(p, true)
        : a.componentType === 5123 ? bdv.getUint16(p, true) : bdv.getUint8(p);
    }
    return { data: out, comps };
  };
  const shapes: GeometryShape[] = [];
  const nodes: GltfNode[] = json.nodes ?? [];
  const visit = (ni: number, parent: Mat4) => {
    const n = nodes[ni];
    const world = mul(parent, localMatrix(n));
    if (n.mesh !== undefined) {
      for (const prim of json.meshes[n.mesh].primitives ?? []) {
        if ((prim.mode ?? 4) !== 4 || prim.attributes?.POSITION === undefined) continue;
        const pos = accessor(prim.attributes.POSITION).data;
        const count = pos.length / 3;
        const vertices = new Float32Array(pos.length);
        for (let i = 0; i < count; i++) {
          const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
          vertices[i * 3] = world[0] * x + world[4] * y + world[8] * z + world[12];
          vertices[i * 3 + 1] = world[1] * x + world[5] * y + world[9] * z + world[13];
          vertices[i * 3 + 2] = world[2] * x + world[6] * y + world[10] * z + world[14];
        }
        const indices = prim.indices !== undefined ? Uint32Array.from(accessor(prim.indices).data) : Uint32Array.from({ length: count }, (_, i) => i);
        shapes.push({ name: n.name ?? "", vertices, indices });
      }
    }
    for (const c of n.children ?? []) visit(c, world);
  };
  const scene = json.scenes?.[json.scene ?? 0];
  for (const ni of scene?.nodes ?? nodes.map((_, i) => i)) visit(ni, IDENTITY);
  return shapes;
}

/** surfaces.json `terrain` ([type, thickness] per shape index) onto the parsed shapes */
export function applyTerrain(shapes: GeometryShape[], surfaces: { terrain?: [number, number][] } | null): GeometryShape[] {
  const t = surfaces?.terrain;
  if (t) shapes.forEach((s, i) => { if (t[i]) s.terrain = t[i][0]; });
  return shapes;
}
