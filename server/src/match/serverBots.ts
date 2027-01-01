import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fromHalf, toHalf } from '../../../src/net/matchUdp.ts';
import { z } from 'zod';
import { buildGameData, buildHandshake, encodeUserAction, type ActionOut } from '../../../src/net/matchUdp.ts';
import type { GameSyncOut, MatchCore } from '../../../src/host/matchCore.ts';
import type { MapGeometry, Vec3 } from '../../../src/host/mapGeometry.ts';
import { assetsDir, preloadMapGeometry } from './mapAssets.ts';
import { BotNavigation, distanceSquared, raised, visible } from './botNavigation.ts';

const vector = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const metadata = z.object({ respawns: z.array(z.object({ pos: vector, floorY: z.number().optional(), team: z.union([z.string(), z.number()]).optional() })).min(2) });
const aiSchema = z.record(z.string(), z.array(z.object({ hp: z.number(), pre: z.number(), resp: z.number(), dev: z.number(), rng: z.number() })));
export interface BotBattleState { running: boolean; round: number; swapped: boolean; occupied: number[]; bomb?: { pos: [number, number, number]; site: number } | null }
export interface BotSettings { visible?:(slot:number,target:number)=>boolean; count: number; allies: number; level: number; team: number; state(): BotBattleState }
interface Seat {
  slot: number; pos: Vec3; yaw: number; respawn: number; fireAt: number; reviveAt: number;
  path: Vec3[]; repathAt: number; ammo: number; hp: number; reaction: number; respawnDelay: number; range: number; deviation: number;
  target: number; burst: number; mark: number; holdAt: number;
}
// Skill affects the entire engagement, including point-blank shots. The old
// distance-only error converged to perfect accuracy at every level.
export function botAim(level: number, range: number, deviation: number) {
  const skill = (Math.min(10, Math.max(1, level)) - 1) / 9;
  return {
    reaction: 1.15 - 0.95 * skill,
    accuracy: (0.28 + 0.60 * skill) * Math.max(0.25, 1 - range * (0.009 + deviation / 5400)),
    shots: 3 + Math.floor(skill * 6),
    pause: 850 - 630 * skill,
  };
}

const WEAPON = 103004;
const peer = (slot: number) => `bot:${slot}`;

/** Each AI seat is an internal match participant. No network connection can submit its records. */
export class ServerBots {
  readonly seats = new Map<number, Seat>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private last = 0;
  private round = -1;
  private spawns: Vec3[][] = [[], []];
  private spawnRadius = 10;
  private geometry: MapGeometry | null = null;
  private nav: BotNavigation | null = null;
  private objectives: { pos: Vec3; id: number; side: number }[] = [];
  readonly core: MatchCore;
  readonly uid: number;
  readonly seed: number;
  readonly settings: BotSettings;
  readonly log: (line: string) => void;
  readonly onSpawn: (slot: number) => void;
  constructor(core: MatchCore, uid: number, seed: number, settings: BotSettings,
    log: (line: string) => void, onSpawn: (slot: number) => void = () => {}) {
    this.core = core; this.uid = uid; this.seed = seed; this.settings = settings; this.log = log; this.onSpawn = onSpawn;
  }

  async start(): Promise<void> {
    try {
      const geometry = await preloadMapGeometry((this.seed >>> 20) & 0xfff, this.log);
      if (!geometry) throw new Error('map collision unavailable');
      const dir = path.join(assetsDir(), 'maps', geometry.name);
      const [metaBytes, navBytes, aiBytes] = await Promise.all([readFile(path.join(dir, 'collision.json'), 'utf8'), readFile(path.join(dir, 'navgraph.bin')), readFile(new URL('../../../src/game/data/aiCharacter.json', import.meta.url), 'utf8')]);
      const meta = metadata.parse(JSON.parse(metaBytes));
      const props = z.object({ props: z.array(z.object({ pos: vector, objective: z.enum(['red','blue']).optional(), net: z.object({ index: z.number() }).optional() })) }).parse(JSON.parse(await readFile(path.join(dir,'props.json'),'utf8').catch(() => '{"props":[]}')));
      this.objectives = props.props.flatMap(p => p.objective && p.net ? [{ pos: p.pos, id: p.net.index, side: p.objective === 'red' ? 0 : 1 }] : []);
      this.nav = new BotNavigation(navBytes); this.geometry = geometry;
      // Same farthest-pair clustering as assignTeams in game/spawns.ts for maps without team labels.
      const points: Vec3[] = meta.respawns.map(s => [s.pos[0], s.floorY ?? s.pos[1], s.pos[2]]);
      let a = points[0], b = points.reduce((best, p) => distanceSquared(p, a) > distanceSquared(best, a) ? p : best, a);
      a = points.reduce((best, p) => distanceSquared(p, b) > distanceSquared(best, b) ? p : best, b);
      let teams = points.map(() => 0);
      for (let k = 0; k < 5; k++) {
        teams = points.map(p => distanceSquared(p, a) <= distanceSquared(p, b) ? 0 : 1);
        const mean = (t: number): Vec3 => { const ps = points.filter((_, i) => teams[i] === t); return ps.length ? [ps.reduce((n,p)=>n+p[0],0)/ps.length, ps.reduce((n,p)=>n+p[1],0)/ps.length, ps.reduce((n,p)=>n+p[2],0)/ps.length] : (t ? b : a); };
        a = mean(0); b = mean(1);
      }
      points.forEach((p, i) => { const t = meta.respawns[i].team; const team = t === undefined ? teams[i] : (String(t).toLowerCase().startsWith('b') || t === 1 || t === '1' ? 1 : 0); this.spawns[team].push(p); });
      if (this.spawns.some(s => !s.length)) throw new Error('map has no spawn for a team');
      // Scale down the exclusion zone for very small arenas.
      for (const red of this.spawns[0]) for (const blue of this.spawns[1])
        this.spawnRadius = Math.min(this.spawnRadius, Math.sqrt(distanceSquared(red, blue)) / 4);
      const rows = aiSchema.parse(JSON.parse(aiBytes))[String(Math.max(1, Math.min(10, this.settings.level)))];
      if (!rows?.length) throw new Error('AI level unavailable');
      if (this.stopped) return;
      const taken = new Set(this.settings.state().occupied);
      const teamsWanted = [...Array.from({length: Math.min(8, this.settings.count)}, () => 1-this.settings.team), ...Array.from({length: Math.min(7, this.settings.allies)}, () => this.settings.team)];
      for (const team of teamsWanted) {
        let slot = 15; while (slot >= 0 && (slot % 2 !== team || taken.has(slot))) slot--;
        if (slot < 0) continue;
        taken.add(slot); const ai = rows[slot % rows.length];
        this.seats.set(slot, { slot, pos: this.spawns[team][0], yaw: 0, respawn: 0, fireAt: 0, reviveAt: 0, path: [], repathAt: 0, ammo: 30, hp: ai.hp, reaction: Math.max(ai.pre, botAim(this.settings.level, 0, ai.dev).reaction), respawnDelay: ai.resp, range: Math.min(140, Math.max(3, ai.rng)), deviation: ai.dev, target: -1, burst: 0, mark: 0, holdAt: 0 });
      }
      this.last = this.core.now();
      this.timer = setInterval(() => this.tick(this.core.now()), 40); this.timer.unref();
      this.log(`server bots: ${this.seats.size} seats, level ${this.settings.level}`);
    } catch (e) { this.stop(); throw e; }
  }
  stop(): void { this.stopped = true; if (this.timer) clearInterval(this.timer); this.timer = null; }
  isBot(slot: number): boolean { return this.seats.has(slot); }
  remove(slot: number): void { if (!this.seats.delete(slot)) return; this.core.peerClosed(peer(slot)); }
  onGame(m: GameSyncOut): void {
    if (m.t !== 'death') return;
    for (const d of m.deaths) { const s = this.seats.get(d.slot); if (s) { s.mark = ((m.killerSlot + 1) & 127) | (d.deathType === 3 ? 128 : 0); s.reviveAt = this.core.now() + s.respawnDelay * 1000; } }
  }
  private spawn(s: Seat, now: number): void {
    const key = { uniqueRoomId: this.uid, roomSeed: this.seed };
    const room = this.core.getRoom(this.uid, this.seed);
    if (!room?.players[s.slot].client) this.core.receive(peer(s.slot), buildHandshake(65, s.slot, 200+s.slot, key));
    s.holdAt = 0; s.respawn = (s.respawn+1)&255; s.mark = 0; s.ammo = 30; s.target = -1; s.burst = 0; s.path = []; s.fireAt = now + 2000;
    const spawns = this.spawns[s.slot % 2]; s.pos = spawns[Math.floor(this.core.random() * spawns.length)];
    s.pos = [fromHalf(toHalf(s.pos[0])),fromHalf(toHalf(s.pos[1])),fromHalf(toHalf(s.pos[2]))];
    this.core.respawnSync({ ...key, slot: s.slot, accountId: 200+s.slot, startTick: room?.startTime || now, type: 2, round: Math.max(1, this.round), respawnCount: s.respawn, weapons: { primary: WEAPON, secondary: 0, melee: 702001, explosive: 0, special: 0 } });
    const player = this.core.getRoom(this.uid, this.seed)?.players[s.slot];
    if (player) { player.maxLife = player.life = s.hp; }
    this.onSpawn(s.slot);
  }
  tick(now: number): void {
    if (this.stopped || !this.nav || !this.geometry) return;
    const geometry = this.geometry;
    const state = this.settings.state();
    const dt = Math.max(0, Math.min(.1, (now-this.last)/1000)); this.last = now;
    for (const slot of state.occupied) this.remove(slot);
    if (!state.running) return;
    const newRound = state.round !== this.round;
    this.round = state.round;
    if (newRound) this.core.roundSync(this.uid, this.seed, state.round, state.swapped);
    // Limit simultaneous attackers on beginner settings so a whole squad
    // cannot fire its first volley at the same player on the same tick.
    const focused = new Map<number, number>();
    const focusLimit = this.settings.level <= 2 ? 1 : this.settings.level <= 4 ? 2 : Infinity;
    for (const s of this.seats.values()) {
      const room = this.core.getRoom(this.uid, this.seed);
      if (!room) continue;
      let p = room.players[s.slot];
      if (newRound || !p.client) { this.spawn(s, now); p = room.players[s.slot]; }
      if (p.dead && now >= s.reviveAt && [4, 24].includes(this.seed & 0xfff)) { this.spawn(s, now); p = room.players[s.slot]; }
      const actionState = { action: 0x20, value: p.dead ? s.mark : 0, weaponFlag: 0 };
      const action: ActionOut = { actionState, hp: Math.max(0, p.life), weapon: { weaponId: WEAPON } };
      if (!p.dead) {
        if (state.bomb !== undefined) {
          room.hasC4 = !!state.bomb;
          if (state.bomb) room.bombPosition = {x:toHalf(state.bomb.pos[0]),y:toHalf(state.bomb.pos[1]),z:toHalf(state.bomb.pos[2])};
        }
        let destination: Vec3 | undefined;
        let mission: { pos: Vec3; area: number; defuse: boolean } | undefined;
        const type = this.seed & 0xfff;
        const team = state.swapped ? 1-p.team : p.team;
        if (type === 8) {
          const candidate = [...this.seats.values()].find(b => !room.players[b.slot].dead && (state.bomb ? b.slot%2 !== (state.swapped ? 1 : 0) : b.slot%2 === (state.swapped ? 1 : 0)));
          if (candidate === s) {
            if (state.bomb) mission = {pos:state.bomb.pos,area:state.bomb.site,defuse:true};
            else { const site = room.map?.bombs[0]; if (site) mission = {pos:[fromHalf(site.position.x),fromHalf(site.position.y),fromHalf(site.position.z)],area:0,defuse:false}; }
            destination = mission?.pos;
          }
        }
        const objective = (type === 12 || type === 20) ? this.objectives.find(o => room.objects[o.id]?.life > 0 && (type === 20 ? team === 0 : o.side !== team)) : undefined;
        if (objective) destination = objective.pos;
        const enemySpawns = this.spawns[1 - s.slot % 2];
        const nearSpawn = (pos: Vec3) => type === 4 && enemySpawns.some(sp => distanceSquared(sp, pos) < this.spawnRadius ** 2);
        const targets = room.players.flatMap(v => {
          const last = v.track.last;
          return v.slot !== s.slot && !v.dead && !v.immortal && v.protectedUntil <= now && (focused.get(v.slot) ?? 0) < focusLimit && v.client && last && (type === 24 || v.team !== p.team) ? [{player:v,pos:last.p}] : [];
        });
        targets.sort((a,b) => distanceSquared(s.pos,a.pos)-distanceSquared(s.pos,b.pos));
        const target = nearSpawn(s.pos) ? undefined : targets.find(v => distanceSquared(s.pos,v.pos) <= s.range**2 && visible(geometry,s.pos,v.pos) && (this.settings.visible?.(s.slot,v.player.slot)??true));
        if (s.ammo === 0) {
          if (now >= s.fireAt) s.ammo = 30;
          else actionState.action |= 2<<10;
        }
        if (target) {
          focused.set(target.player.slot, (focused.get(target.player.slot) ?? 0) + 1);
          s.holdAt = 0;
          const t = target.pos, dx = t[0]-s.pos[0], dz=t[2]-s.pos[2]; s.yaw = Math.atan2(-dx,-dz);
          if (s.target !== target.player.slot) { s.target = target.player.slot; s.burst = 0; s.path = []; s.fireAt = Math.max(s.fireAt, now+s.reaction*1000); }
          if (now >= s.fireAt && now >= p.protectedUntil && s.ammo > 0) {
            const aim = botAim(this.settings.level, Math.sqrt(distanceSquared(s.pos,t)), s.deviation);
            s.fireAt = now + 110;
            if (++s.burst >= aim.shots) { s.burst = 0; s.fireAt += aim.pause; }
            s.ammo--;
            actionState.action |= 1 << 10;
            action.fire = {effect:0,part:1,index:s.slot,weaponId:WEAPON,x:t[0],y:t[1]+1.2,z:t[2]};
            // Aim error is server-generated; a miss produces a shot without a hit record.
            if (this.core.random() > 1 - aim.accuracy) action.hits = [{ start: [...raised(s.pos,1.6)], end: [...raised(t,1.2)], victimSlot: target.player.slot, damage: 27, part: 1, objectType: 1, weaponId: WEAPON }];
            if (s.ammo <= 0) { s.ammo = 0; s.fireAt = now+2500; }
          }
        } else {
          s.target = -1;
          let holding = false;
          if (mission && Math.sqrt(distanceSquared(s.pos,mission.pos)) <= 1.9) {
            holding = true;
            s.holdAt ||= Math.max(1,now-room.startTime);
            action.mission = {time:s.holdAt/1000,bomb:(mission.area<<4)|(mission.defuse ? 4 : 1)};
            actionState.action |= (mission.defuse ? 7 : 6)<<10;
          } else s.holdAt = 0;
          if (objective && Math.sqrt(distanceSquared(s.pos,objective.pos)) < 40 && visible(this.geometry,s.pos,objective.pos) && now >= s.fireAt) {
            s.fireAt = now+110; s.ammo--;
            if (s.ammo <= 0) {s.ammo=0;s.fireAt=now+2500;}
            action.hits = [{start:[...raised(s.pos,1.6)],end:[...objective.pos],victimSlot:objective.id,damage:27,part:1,objectType:3,weaponId:WEAPON}];
            actionState.action |= 1<<10;
            holding = true;
          }
          if (!holding && (now >= s.repathAt || !s.path.length)) {
            // Patrol midfield when no active opponent can be pursued. Never use
            // an enemy spawn as a goal or follow a stale route into the spawn.
            const own = this.spawns[s.slot % 2];
            const a = own[s.slot % own.length], b = enemySpawns[Math.floor(this.core.random() * enemySpawns.length)];
            const patrol: Vec3 = [a[0]*.45+b[0]*.55, a[1]*.45+b[1]*.55, a[2]*.45+b[2]*.55];
            const goal = destination ?? targets.find(v => !nearSpawn(v.pos))?.pos ?? patrol;
            s.path = this.nav.route(s.pos,goal); s.repathAt = now+1500;
          }
          const next = holding ? undefined : s.path[0];
          if (next) {
            const len = Math.sqrt(distanceSquared(s.pos,next)), step = Math.min(len,dt*4.8);
            const planned: Vec3 = len < .01 ? next : [s.pos[0]+(next[0]-s.pos[0])*step/len,s.pos[1]+(next[1]-s.pos[1])*step/len,s.pos[2]+(next[2]-s.pos[2])*step/len];
            const pos: Vec3 = [fromHalf(toHalf(planned[0])),fromHalf(toHalf(planned[1])),fromHalf(toHalf(planned[2]))];
            if (nearSpawn(pos) && !nearSpawn(s.pos)) { s.path = []; }
            else if (!this.geometry.crosses(raised(s.pos,.7),raised(pos,.7))) { s.yaw = Math.atan2(s.pos[0]-pos[0],s.pos[2]-pos[2]); s.pos = pos; actionState.action |= 0x4000; }
            else s.path = [];
            if (len <= step+.05) s.path.shift();
          }
        }
      }
      action.posRot = { x:s.pos[0],y:s.pos[1],z:s.pos[2],yaw:s.yaw,pitch:0,area:0 };
      this.core.receive(peer(s.slot),buildGameData({slot:s.slot,accountId:200+s.slot,time:(now-room.startTime)/1000,round:state.round,roundNumber:state.round,respawn:s.respawn,unk1:0},encodeUserAction(s.slot,action),{uniqueRoomId:this.uid,roomSeed:this.seed}));
      const accepted = p.track.last;
      if (accepted) s.pos = accepted.p;
    }
  }
}
