// Which map shapes share one Rapier trimesh (mapCollision.ts buildStaticColliders): the browser's and the server's movement
// simulation (server/src/match/moveShadow.ts) must build the same colliders, because Rapier's character controller does not
// land in the same place on one merged trimesh as on its parts. Pure: no three.js, no Rapier.

export interface GroupShape { name: string; index: number; vertices: Float32Array; indices: Uint32Array }
/** surfaces.json: surface code per shape index / name, [terrain type, thickness] per shape index */
export interface ShapeSurfaces { byIndex?: string[]; byName?: Record<string, string>; terrain?: ([number, number] | null)[] }

/** the shapes the level loader keeps apart from the static set (breakable windows / boards: realLevel.ts loadCollisionSet) */
export const GLASS_SHAPE = /^(TH_|GLASS)/i;

/** effects.ts surfaceForShape: by index, then by name, "Cm" when unknown or without a table */
export function shapeSurface(t: ShapeSurfaces | null, name: string, index: number): string {
  if (!t) return "Cm";
  return t.byIndex?.[index] || t.byName?.[name] || "Cm";
}
/** effects.ts shapeGroupKey: same surface code and same terrain entry */
export function shapeGroupKeyOf(t: ShapeSurfaces | null, name: string, index: number): string {
  return `${shapeSurface(t, name, index)}|${JSON.stringify(t?.terrain?.[index] ?? null)}`;
}

export interface ShapeGroup<S extends GroupShape> {
  members: S[];
  vertices: Float32Array;
  indices: Uint32Array;
  /** triangle ranges [start, end) of each member in the merged trimesh */
  ranges: { start: number; end: number; member: S }[];
}

/** groups in first-seen key order, members in shape order (the order the colliders are created in) */
export function mergeShapeGroups<S extends GroupShape>(shapes: S[], key: (s: S) => string): ShapeGroup<S>[] {
  const groups = new Map<string, S[]>();
  for (const s of shapes) {
    const k = key(s);
    const g = groups.get(k);
    if (g) g.push(s);
    else groups.set(k, [s]);
  }
  const out: ShapeGroup<S>[] = [];
  for (const members of groups.values()) {
    let nv = 0, ni = 0;
    for (const s of members) { nv += s.vertices.length; ni += s.indices.length; }
    const vertices = new Float32Array(nv);
    const indices = new Uint32Array(ni);
    const ranges: ShapeGroup<S>["ranges"] = [];
    let vo = 0, io = 0;
    for (const s of members) {
      vertices.set(s.vertices, vo);
      const base = vo / 3;
      for (let i = 0; i < s.indices.length; i++) indices[io + i] = s.indices[i] + base;
      ranges.push({ start: io / 3, end: (io + s.indices.length) / 3, member: s });
      vo += s.vertices.length;
      io += s.indices.length;
    }
    out.push({ members, vertices, indices, ranges });
  }
  return out;
}
