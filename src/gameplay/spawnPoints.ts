export interface RawSpawn {
  name?: string; pos: readonly number[]; floorY?: number; yawDeg?: number; team?: number | string;
}
export interface ServerSpawn { feet: [number, number, number]; yaw: number; team: number }
/** The map's explicit teams, or the same farthest-pair clustering used by browser spawns. */
export function movementSpawns(raw: RawSpawn[]): ServerSpawn[] {
  const points = raw.map(r => ({ feet: [r.pos[0], r.floorY ?? r.pos[1], r.pos[2]] satisfies [number, number, number],
    yaw: /_generated$/.test(r.name ?? '') ? -(r.yawDeg ?? 0) * Math.PI / 180 : (r.yawDeg ?? 0) * Math.PI / 180 + Math.PI,
    team: r.team === undefined ? -1 : typeof r.team === 'number' ? r.team % 2 : /^(r|0)/i.test(r.team) ? 0 : /^(b|1)/i.test(r.team) ? 1 : -1 }));
  if (points.every(p => p.team >= 0)) return points;
  const distance = (a: number[], b: number[]) => (a[0]-b[0])**2 + (a[1]-b[1])**2 + (a[2]-b[2])**2;
  if (points.length >= 2) {
    let a = points[0].feet;
    let b = points.reduce((best, p) => distance(p.feet,a) > distance(best,a) ? p.feet : best, a);
    a = points.reduce((best, p) => distance(p.feet,b) > distance(best,b) ? p.feet : best, b);
    for (let n = 0; n < 5; n++) {
      const ca: [number,number,number] = [0,0,0], cb: [number,number,number] = [0,0,0]; let na = 0, nb = 0;
      for (const p of points) {
        p.team = distance(p.feet,a) <= distance(p.feet,b) ? 0 : 1;
        const c = p.team === 0 ? ca : cb; if (p.team === 0) na++; else nb++;
        for (let i = 0; i < 3; i++) c[i] += p.feet[i];
      }
      if (!na || !nb) break;
      a = [ca[0]/na,ca[1]/na,ca[2]/na]; b = [cb[0]/nb,cb[1]/nb,cb[2]/nb];
    }
    if (points.some(p => p.team === 0) && points.some(p => p.team === 1)) return points;
  }
  points.forEach((p,i) => { p.team = i % 2; }); return points;
}
