import { weaponFxInfo } from "./sights";
import type { WeaponDef } from "./types";

export type AimStyle = "clean" | "red-dot" | "scope";

/** Presentation is independent of the imported weapon's aiming pose and scope artwork. */
export function aimStyle(def: WeaponDef): AimStyle {
  if (def.family === "SR") return "scope";
  const extension = weaponFxInfo(def.id)?.ext ?? def.params.ext?.type ?? "";
  if (/^(scope|3dscope)$/i.test(extension)) return "scope";
  return /dotsight/i.test(extension) ? "red-dot" : "clean";
}

export function magnifiedFov(baseFov: number, magnification: number): number {
  return 2 * Math.atan(Math.tan(baseFov * Math.PI / 360) / magnification) * 180 / Math.PI;
}
