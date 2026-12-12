import { z } from "zod";
import { loadMovementProps } from "./movementProps.ts";
import { movementSpawns } from "../../../src/gameplay/spawnPoints.ts";
// [RECRIADO] The map collision the match core's hit and movement checks read (src/host/mapGeometry.ts): the same
// collision.glb + surfaces.json the client loads, from the exported asset folder.
//   PB_ASSETS_DIR   the folder that holds maps/index.json (default: <repo>/public/assets, the dev export)
// A map without its files (or no folder at all) has no geometry: the wall and spawn tests are skipped for it, logged once; the
// speed, eye and victim position checks still run. collision.json's respawns are the spawn points a respawn must land on.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MapGeometry, applyTerrain, parseCollisionGlb } from "../../../src/host/mapGeometry.ts";

/** maps kept parsed (a map is ~2 MB of triangles + BVH); the least recently asked for goes first */
const KEEP = 12;
const spawnMetadata = z.object({ respawns: z.array(z.object({
  name: z.string().optional(), pos: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
  floorY: z.number().finite().optional(), yawDeg: z.number().finite().optional(), team: z.union([z.string(), z.number().int()]).optional(),
})) });

interface Entry { geo: MapGeometry | null; loading: Promise<MapGeometry | null> | null; used: number }
const cache = new Map<number, Entry>();
let index: Promise<Map<number, string>> | null = null;
let override: ((mapId: number) => MapGeometry | null) | null = null;

export function assetsDir(): string {
  const env = process.env.PB_ASSETS_DIR;
  return env ? path.resolve(env) : fileURLToPath(new URL("../../../public/assets", import.meta.url));
}

/** tests: a fixed source (null = the asset folder again) */
export function setMapGeometrySource(fn: ((mapId: number) => MapGeometry | null) | null): void {
  override = fn;
}

function mapIndex(log: (l: string) => void): Promise<Map<number, string>> {
  return (index ??= (async () => {
    const file = path.join(assetsDir(), "maps", "index.json");
    const out = new Map<number, string>();
    if (!existsSync(file)) { log(`map geometry: no ${file}; wall checks are off`); return out; }
    try {
      const list = JSON.parse(await readFile(file, "utf8")) as { id: string; mapId?: number }[];
      for (const m of list) if (typeof m.mapId === "number" && typeof m.id === "string" && /^[\w-]+$/.test(m.id)) out.set(m.mapId, m.id);
    } catch (e) {
      log(`map geometry: ${file} unreadable (${e instanceof Error ? e.message : e}); wall checks are off`);
    }
    return out;
  })());
}

async function load(mapId: number, log: (l: string) => void): Promise<MapGeometry | null> {
  const name = (await mapIndex(log)).get(mapId);
  if (!name) { log(`map geometry: map ${mapId} is not in maps/index.json; wall checks are off for it`); return null; }
  const dir = path.join(assetsDir(), "maps", name);
  try {
    const t0 = performance.now();
    const [glb, surfaces, collision, props] = await Promise.all([
      readFile(path.join(dir, "collision.glb")),
      readFile(path.join(dir, "surfaces.json"), "utf8").then((s) => JSON.parse(s) as NonNullable<MapGeometry["surfaces"]>).catch(() => null),
      readFile(path.join(dir, "collision.json"), "utf8").then((s) => spawnMetadata.parse(JSON.parse(s))).catch(() => null),
      readFile(path.join(dir, "props.json"), "utf8").then((s) => JSON.parse(s) as { props?: { pos?: number[]; objective?: string; net?: { index?: number } }[] }).catch(() => null),
    ]);
    const geo = new MapGeometry(mapId, name, applyTerrain(parseCollisionGlb(new Uint8Array(glb.buffer, glb.byteOffset, glb.byteLength)), surfaces as { terrain?: [number, number][] } | null));
    geo.surfaces = surfaces;
    geo.movementProps = await loadMovementProps(assetsDir(), name);
    geo.movementSpawns = movementSpawns((collision?.respawns ?? []).filter(r => r.pos?.length >= 3 && r.pos.every(Number.isFinite)));
    // the respawn feet the client spawns on (src/game/spawns.ts loadMapMeta: pos with floorY)
    for (const r of collision?.respawns ?? []) {
      const q = r.pos;
      if (Array.isArray(q) && q.length >= 3 && q.every((n) => Number.isFinite(n))) geo.spawns.push([q[0], Number.isFinite(r.floorY) ? r.floorY! : q[1], q[2]]);
    }
    // the Destroy / Defence objectives (serverBots.ts reads the same): a hit on one must land near it
    for (const p of props?.props ?? []) {
      const q = p.pos, i = p.net?.index;
      if (p.objective && typeof i === "number" && Array.isArray(q) && q.length >= 3 && q.every((n) => Number.isFinite(n))) geo.objectives.set(i, [q[0], q[1], q[2]]);
    }
    log(`map geometry: ${name} (map ${mapId}) ${geo.triangles} triangles, ${geo.spawns.length} spawn points, ${geo.objectives.size} objectives in ${(performance.now() - t0).toFixed(0)} ms${surfaces ? "" : ", no surfaces.json (every wall counts as penetrable)"}${geo.spawns.length ? "" : ", no respawns (spawn check off)"}`);
    return geo;
  } catch (e) {
    log(`map geometry: ${name} (map ${mapId}) failed to load (${e instanceof Error ? e.message : e}); wall checks are off for it`);
    return null;
  }
}

/** Starts loading a map's geometry (a battle opens on it). */
export function preloadMapGeometry(mapId: number, log: (l: string) => void): Promise<MapGeometry | null> {
  if (override) return Promise.resolve(override(mapId));
  let e = cache.get(mapId);
  if (!e) {
    e = { geo: null, loading: null, used: Date.now() };
    const entry = e;
    entry.loading = load(mapId, log).then((g) => { entry.geo = g; entry.loading = null; return g; });
    cache.set(mapId, entry);
    if (cache.size > KEEP) {
      const oldest = [...cache.entries()].filter(([, v]) => !v.loading).sort((a, b) => a[1].used - b[1].used)[0];
      if (oldest && oldest[0] !== mapId) cache.delete(oldest[0]);
    }
  }
  e.used = Date.now();
  return e.loading ?? Promise.resolve(e.geo);
}

/** The geometry of a map if it is loaded (null while it loads or when it has none); asking starts the load. */
export function mapGeometry(mapId: number, log: (l: string) => void): MapGeometry | null {
  if (override) return override(mapId);
  const e = cache.get(mapId);
  if (!e) { void preloadMapGeometry(mapId, log); return null; }
  e.used = Date.now();
  return e.geo;
}
