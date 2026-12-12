import { movementSpawns } from "../gameplay/spawnPoints";
import * as THREE from "three";
import type { Team } from "./types";
import { jsonOnce } from "../jsonOnce";

export interface SpawnPoint {
  name: string;
  feet: THREE.Vector3;
  yaw: number; // radians, three.js convention
  team: Team;
}

interface RawRespawn {
  name?: string;
  pos: [number, number, number];
  yawDeg?: number;
  floorY?: number;
  team?: number | string;
}

export interface MapMeta {
  spawns: SpawnPoint[];
  bounds: { min: THREE.Vector3; max: THREE.Vector3 } | null;
}

/** Shared team assignment and orientation for server-owned respawns. */
export function assignTeams(raw: RawRespawn[]): SpawnPoint[] {
  return movementSpawns(raw).map((s, i) => ({ name: raw[i].name ?? "", feet: new THREE.Vector3(...s.feet), yaw: s.yaw, team: s.team === 0 ? 0 : 1 }));
}

export async function loadMapMeta(collisionJsonUrl: string, fallbackSpawn: THREE.Vector3): Promise<MapMeta> {
  let spawns: SpawnPoint[] = [];
  let bounds: MapMeta["bounds"] = null;
  try {
    const json = await jsonOnce<{ respawns?: RawRespawn[]; bounds?: { min?: [number, number, number]; max?: [number, number, number] } }>(collisionJsonUrl).catch(() => null);
    if (json) {
      if (Array.isArray(json.respawns) && json.respawns.length) spawns = assignTeams(json.respawns);
      if (json.bounds?.min && json.bounds?.max) {
        bounds = { min: new THREE.Vector3(...json.bounds.min), max: new THREE.Vector3(...json.bounds.max) };
      }
    }
  } catch (err) {
    console.warn("[spawns] collision.json unavailable", err);
  }
  if (!spawns.length) {
    // Test level: two small groups either side of the fallback spawn.
    const base = fallbackSpawn.clone();
    for (let i = 0; i < 8; i++) {
      const team = (i < 4 ? 0 : 1) as Team;
      const side = team === 0 ? -1 : 1;
      spawns.push({
        name: `Fallback${i}`,
        feet: new THREE.Vector3(base.x + side * 8, base.y - 1, base.z + (i % 4) * 2 - 3),
        yaw: team === 0 ? -Math.PI / 2 : Math.PI / 2,
        team,
      });
    }
  }
  return { spawns, bounds };
}
