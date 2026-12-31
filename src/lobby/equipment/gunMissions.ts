import { weaponType } from "./rules.ts";

// IDs are persistent. Use a fresh id when introducing a new reward cycle.
export const gunMissions = [
  { id: "assault-1", type: "rifle", title: "Assault", weapon: "assault rifle", goal: 30, credits: 3000, gun: 103002, name: "AK-47 Ext." },
  { id: "smg-1", type: "smg", title: "SMG", weapon: "SMG", goal: 25, credits: 2500, gun: 104011, name: "P90 Ext." },
  { id: "sniper-1", type: "sniper", title: "Sniper", weapon: "sniper rifle", goal: 15, credits: 3000, gun: 105005, name: "L115A1" },
  { id: "shotgun-1", type: "shotgun", title: "Shotgun", weapon: "shotgun", goal: 20, credits: 2500, gun: 106003, name: "SPAS-15" },
  { id: "sidearm-1", type: "sidearm", title: "Pistols", weapon: "pistol", goal: 10, credits: 2000, gun: 202001, name: "Desert Eagle" },
  { id: "melee-1", type: "melee", title: "Close quarters", weapon: "melee", goal: 5, credits: 2000, gun: 202007, name: "C. Python" },
  { id: "explosive-1", type: "tactical", title: "Demolition", weapon: "explosive", goal: 5, credits: 2000, gun: 103003, name: "M4A1 Ext." },
  { id: "mg-1", type: "machinegun", title: "Heavy precision", weapon: "machine gun", goal: 5, credits: 3000, gun: 110003, name: "RPD", headshots: true },
] as const;
export type GunMission = typeof gunMissions[number];

export function missionForGun(id: number): GunMission | undefined {
  // The shop groups unclassified primaries with rifles. Only class 03 earns assault kills.
  const type = weaponType(id);
  if (type === "rifle" && Math.trunc(id / 1000) !== 103) return;
  // The tactical category also includes the non-explosive special slot.
  if (type === "tactical" && Math.trunc(id / 100000) !== 4) return;
  return gunMissions.find(m => m.type === type);
}

export function missionObjective(m: GunMission): string {
  return "headshots" in m ? "headshot kills" : "kills";
}
