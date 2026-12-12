import * as THREE from "three";
export const GRENADE = {
  gravity: 10,
  floorK: 0.1,
  wallK: 0.11,
  bounceBase: 0.165,
  backOff: 0.05,
  stopSpeed: 0.15,
  armSpeed: 0.2,
  boundSoundSpeed: 0.5,
  maxSegment: 15,
  spinDegPerSec: 360,
} as const;

/**
 * WeaponMedicalKit collision (0x669540, own vf 0x2d4 instead of the grenade's 0x62fc60): the kit lands where it hits (speed 0, no
 * roll, 0x669f81) when the surface test passes: for the terrain types 13 / 19 / 20 / 3 / 29 (STEEL_THIN, RUBBER, CLOTH, GROUND,
 * 0x669d2c..0x669d57) dot(normal, up) must be > 0.1 (0x669d7e), every other terrain counts as 1.0 (0x669d0a) so it lands on walls too.
 * A failed test bounces it like a grenade (wall branch 0x66a014, same 0.11 / 0.165 formula). The exe also bounces when the path
 * flown (+0xa5e4) reaches the weapon info's vf 0xa8 value (core +0x44, field not named) [INFERIDO: not ported].
 */
const KIT_TERRAIN_NORMAL = new Set([13, 19, 20, 3, 29]);
export const KIT_LAND_MIN_UP = 0.1;
/** landed kit rests this far off the surface along its normal (0x669dde: hit + n * 0.03) */
export const KIT_LAND_LIFT = 0.03;
export function kitLands(terrainType: number | undefined, normalY: number): boolean {
  return (terrainType !== undefined && KIT_TERRAIN_NORMAL.has(terrainType) ? normalY : 1) > KIT_LAND_MIN_UP;
}

/** the thrown object is (nearly) still: speed < 0.2, bomb-state flag 2 (grenade 0x630889 / Cross 0x62a2bc, C5 Cross
 *  0x63f9ce); a C5 stuck to a wall has speed 0. The grenade fuse only runs while this holds. */
export const grenadeArmed = (g: { resting:boolean; stuck:boolean; speed:number }): boolean =>
  g.resting || g.stuck || g.speed < GRENADE.armSpeed;

/** position on a segment (pure) */
export function grenadeSegmentPos(p0: THREE.Vector3, dir: THREE.Vector3, speed: number, t: number, out = new THREE.Vector3()): THREE.Vector3 {
  return out.copy(p0).addScaledVector(dir, speed * t).setY(p0.y + dir.y * speed * t - 0.5 * GRENADE.gravity * t * t);
}

/** bounce response of 0x62fc60 (pure): new segment start / direction / speed */
export function grenadeBounce(prev: THREE.Vector3, hit: THREE.Vector3, n: THREE.Vector3, dir: THREE.Vector3, speed: number):
  { p0: THREE.Vector3; dir: THREE.Vector3; speed: number; floor: boolean } {
  const c = hit.clone().sub(prev);
  if (c.lengthSq() < 1e-12) c.copy(dir);
  c.normalize();
  const r = c.clone().addScaledVector(n, -2 * c.dot(n)).normalize();
  const d = r.dot(dir);
  const floor = n.y > 0.5;
  const s = speed * ((floor ? GRENADE.floorK : GRENADE.wallK) * (d + 1) + GRENADE.bounceBase);
  const p0 = hit.clone().addScaledVector(c, -GRENADE.backOff).addScaledVector(n, GRENADE.backOff);
  return { p0, dir: r, speed: s, floor };
}

