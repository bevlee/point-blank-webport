import type RAPIER from "@dimforge/rapier3d-compat";
import { registerColliderGroup, registerColliderShape, shapeGroupKey } from "./weapons/effects";
import { mergeShapeGroups } from "./mapColliderGroups";

/** one collision.glb mesh (= collision.json shapes[i]) in world space */
export interface StaticShape {
  name: string;
  index: number;
  vertices: Float32Array;
  indices: Uint32Array;
  /** one-sided walk for bullets; default by name (WALK) */
  walk?: boolean;
}

/** walk shapes (WR_ wires, ND_TH_ boards): bullets cross them one-sided (effects.ts hitSide) */
const WALK = /(^WR_|TH_)/i;

/**
 * Merges the map shapes that share a surface code + terrain entry (surfaces.json) into one fixed trimesh each.
 * A collider per shape made Rapier's `step` / KCC / raycasts pay per collider (328 in provence); the geometry is the same.
 * Bullet rules still see per-shape data: each merged collider registers its triangle ranges (effects.ts registerColliderGroup),
 * so surface / terrain / one-sided walk / "same wall" resolve per original shape. Needs the surface table loaded.
 * Returns the colliders built.
 */
export function buildStaticColliders(world: RAPIER.World, R: typeof RAPIER, shapes: StaticShape[]): RAPIER.Collider[] {
  const out: RAPIER.Collider[] = [];
  for (const g of mergeShapeGroups(shapes, (s) => shapeGroupKey(s.name, s.index))) {
    const ranges = g.ranges.map((r) => ({ start: r.start, end: r.end, index: r.member.index, walk: r.member.walk ?? WALK.test(r.member.name) }));
    try {
      const c = world.createCollider(R.ColliderDesc.trimesh(g.vertices, g.indices), world.createRigidBody(R.RigidBodyDesc.fixed()));
      registerColliderShape(c.handle, g.members[0].name, g.members[0].index);
      registerColliderGroup(c.handle, g.indices.length / 3, ranges);
      out.push(c);
    } catch (err) {
      console.warn("Failed to build merged trimesh collider for", g.members[0].name, err);
    }
  }
  return out;
}
