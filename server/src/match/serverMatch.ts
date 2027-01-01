import { ServerDrops } from './serverDrops.ts';
import { MatchVisibility } from "./matchVisibility.ts";
import { encodeVisibility, encodeProtection } from "../../../src/net/visibility.ts";
import { Vector3 } from "three";
import { ServerArsenal } from "./serverArsenal.ts";
import { CombatWeapons } from "./combatWeapons.ts";
import { CombatWorld } from "./combatWorld.ts";
import { CLOCK_OP, clockReply } from "../../../src/net/combatTiming.ts";
import { shotRewind } from "./shotRewind.ts";
import { COMBAT_INPUT,decodeCombatRequest,encodeCombatState,encodeCombatEvent } from "../../../src/net/combat.ts";
import { encodePropState } from "../../../src/net/propState.ts";
import { weaponMovement } from "./movementWeapons.ts";
import { PlayerMovement } from "./playerMovement.ts";
import { readHeader } from "../../../src/net/matchUdp.ts";
import { MOVE_INPUT, type MovementState } from "../../../src/net/movement.ts";
// [web] Dedicated match host: the Server.Match port (src/host/matchCore.ts) runs in the server process, one core per running
// battle, instead of in the room leader's tab. Every player (the leader too) opens one WebSocket:
//   ws://HOST:<web port>/match?room=<uniqueRoomId hex>-<roomSeed hex>&slot=<0..17>
// 1st frame (text) {t:"auth", ticket} (the battle ticket Server.Game mints at PRESTARTBATTLE for that account and slot);
// then binary frames both ways = the Server.Match datagrams MatchLink already speaks. Text frame {t:"close", code, reason}
// from the server = why the link ends (1001 = match over).
// Authority: the core applies player hits (ObjectType.User, MatchCore.simpleDeath), keeps HP and declares deaths. Its "death"
// goes straight to Server.Game (applyCoreDeath in roomHandlers.ts) instead of a client DEATH_REQ.
// AI seats are simulated by serverBots.ts; every browser renders their replicated records.
// [RECRIADO] Not in the original: Server.Match runs over UDP. A WebSocket is TCP, so a lost state packet delays the ones behind it.
import { readFileSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { MatchCore, type GameSyncOut, type MatchData, type RespawnSyncIn } from "../../../src/host/matchCore.ts";
import { readMatchTicket } from "../web/matchTicket.ts";
import { ServerBots, type BotSettings } from "./serverBots.ts";
import { mapGeometry, preloadMapGeometry } from "./mapAssets.ts";
import { MoveShadow, moveShadowEnabled } from "./moveShadow.ts";
import { MOVE_TRACE_OP } from "../../../src/net/moveTrace.ts";

export const matchKey = (uid: number, seed: number) => `${(uid >>> 0).toString(16)}-${(seed >>> 0).toString(16)}`;

const ROOM_RE = /^[0-9a-f]{1,8}-[0-9a-f]{1,8}$/;
const AUTH_MS = 5000;
/** the client caps a datagram at 8096 B (MatchLink) */
const MAX_DGRAM = 8192;
/** datagrams per second per socket: the client sends ~20-60 state packets/s plus events */
const RATE = 400, BURST = 800;
/** [RECRIADO] WebSocket ping every this often: its round trip sizes the core's lag compensation window (MatchCoreOptions.rttOf) */
const RTT_PING_MS = 2000;

let combatCatalog:CombatWeapons|null=null;
let data: MatchData | null = null;
function matchData(): MatchData {
  return (data ??= JSON.parse(readFileSync(new URL("../../../src/host/data/matchData.json", import.meta.url), "utf8")) as MatchData);
}

export const MATCH_DISCONNECT_GRACE_MS = 30_000;

/** what Server.Game tells the match host (set by gameServer.ts) */
export const matchHooks: {
  allow: ((key: string, slot: number, playerId: bigint) => boolean) | null;
  expired: ((key: string, slot: number) => void) | null;
  controls: ((key: string, slot: number, playerId: bigint) => boolean) | null;
  /** the room leader's slot of the battle with this key, -1 = none / no such battle */
  leader: ((key: string) => number) | null;
  /** Match -> Game (SendMatchInfo): deaths, objective bars */
  game: ((key: string, m: GameSyncOut) => void) | null;
} = { allow: null, controls: null, expired: null, leader: null, game: null };

export interface MatchPeerConnection {
  readonly kind: 'websocket' | 'webtransport';
  sendRemote?(state: MovementState): void;
  send(data: Uint8Array, reliable: boolean, death?: boolean): void;
  close(code: number, reason: string): void;
  /** the link's smoothed round trip (ms), undefined = not measured yet / not measurable */
  rttMs?(): number | undefined;
}
export interface MatchPeerLink { receive(data: Uint8Array, staleState?: boolean): void; disconnect(): void }
interface Peer { id: number; connection: MatchPeerConnection; slot: number; tokens: number; last: number }

export interface HostedMatchOptions { barefistOnly: boolean; onMovementError?: () => void; movementRunning?: () => boolean; round?: () => number; swapped?:()=>boolean; tick?: () => void; bots?: BotSettings; onBotSpawn?: (slot: number) => void; onBotError?: () => void }

class HostedMatch {
  readonly bots: ServerBots | null;
  readonly clock: ReturnType<typeof setInterval>;
  readonly core: MatchCore;
  readonly peers = new Map<number, Peer>();
  readonly disconnectTimers = new Map<number, ReturnType<typeof setTimeout>>();
  /** first RESPAWN of each slot this battle: EquipmentSync type 0, then 2 */
  readonly spawned = new Set<number>();
  /** Last genuine respawn; a transport reconnect never creates a new life. */
  readonly lastRespawn = new Map<number, RespawnSyncIn>();
  startTick = 0;
  readonly key: string;
  readonly movement: PlayerMovement;
  combat: ServerArsenal | null = null;
  combatWorld: CombatWorld | null = null;
  drops:ServerDrops|null=null;
  visibility: MatchVisibility | null = null;
  readonly visibleProjectiles=new Map<number,Set<number>>();
  readonly visibilityMasks = new Map<number, { visible: number; protected: number }>();
  private visibilityRevision=0;
  roundNumber = 1;
  private readonly barefistOnly: boolean;
  readonly movementClock: ReturnType<typeof setInterval>;
  /** stage 1 of server-owned movement: replays each browser's movement steps and measures the disagreement (moveShadow.ts) */
  readonly moveShadow: MoveShadow | null;
  constructor(key: string, uid: number, seed: number, opts: HostedMatchOptions, log: (l: string) => void) {
    this.key = key;this.barefistOnly=opts.barefistOnly;this.roundNumber=opts.round?.()??1;
    this.moveShadow = moveShadowEnabled()
      ? new MoveShadow(preloadMapGeometry((seed >>> 20) & 0xfff, (l) => log(`match ${key}: ${l}`)), (l) => log(`match ${key}: ${l}`))
      : null;
    this.core = new MatchCore({
      receivesPvp: peer => !peer.startsWith("bot:"),
      send: (peer, d, reliable, death) => {
        const p = this.peers.get(Number(peer.slice(1)));
        p?.connection.send(d, reliable, death);
      },
      game: (m) => { if(m.t==="sabotage")for(const o of this.core.rooms[0]?.objects??[])if(o.life===0)this.movement?.props?.objective(o.id); this.bots?.onGame(m); matchHooks.game?.(key, m); },
      log: (l) => log(`match ${key}: ${l}`),
      warn: (l) => log(`match ${key}: ${l}`),
      kick: (peer, reason) => queueMicrotask(() => {
        const p = this.peers.get(Number(peer.slice(1)));
        if (p) p.connection.close( 4003, `anti-cheat: ${reason}`);
      }),
    }, {
      visiblePoint:(rx,point)=>this.visibility?.point(rx,point)??false,
      visible:(rx,target)=>this.visibility?.canSee(rx,target)??rx===target,
      serverCombat: true,
      canAct:()=>opts.movementRunning?.()??true,
      dropAmmo:(slot,weapon)=>this.combat?.drop(slot,weapon,performance.now())??null,
      pickupAmmo:(slot,item)=>this.combat?.pickup(slot,item)??false,
      movementPosition: player => player.client?.startsWith('p') ? player.track.last?.p ?? null : undefined,
      data: matchData(),
      ...(opts.barefistOnly ? { config: { barefistOnly: true } } : {}),
      allowRoom: (u, s) => u === uid && s === seed,
      // the hit / movement checks: the map's collision (server/src/match/mapAssets.ts) and each link's round trip
      geometry: (mapId) => mapGeometry(mapId, (l) => log(`match ${key}: ${l}`)),
      rttOf: (peer) => this.peers.get(Number(peer.slice(1)))?.connection.rttMs?.(),
    });
    this.movement = new PlayerMovement(preloadMapGeometry((seed >>> 20) & 0xfff, log), {
      propExplosion: (p,slot,weapon) => this.combatWorld?.propExplosion(p,slot,weapon),
      props: state => { const bytes=encodePropState(state);for(const p of this.peers.values())p.connection.send(bytes,true); },
      weaponMovement,
      life: slot => {
        const p = this.core.rooms[0]?.players[slot];
        return { firing:this.combat?.firing(slot,performance.now())??false,canAim:this.combat?.canAim(slot,performance.now())??false, alive: !!p?.client && !p.dead && this.lastRespawn.has(slot), running: opts.movementRunning?.() ?? true,
          hold: !!p?.c4Time && Date.now() - p.c4Last < 250, weapon: this.combat?.current(slot) || p?.weaponId || p?.equip?.wpnPrimary || p?.equip?.wpnSecondary || p?.equip?.wpnMelee || matchData().defaultLoadout?.primary || 0 };
      },
      damage: (slot, amount) => this.core.movementDamage(slot, amount),
      position: (slot, feet, crouching) => this.core.setMovementPosition(slot, feet, crouching),
      beginFrame: () => this.publishVisibility(),
      send: (s, bytes) => {
        this.armCombat(s.slot, s.generation);
        for (const p of this.peers.values()) {
          const mask = this.visibilityMasks.get(p.id);
          if (!mask || !(mask.visible & (1 << s.slot))) continue;
          if (p.slot !== s.slot && p.connection.sendRemote) p.connection.sendRemote(s);
          else p.connection.send(bytes, false);
        }
      },
      failed: error => { log(`match ${key}: movement unavailable: ${error instanceof Error ? error.message : String(error)}`); queueMicrotask(() => { opts.onMovementError?.(); matchEnd(uid, seed, 'MOVEMENT_UNAVAILABLE'); }); },
    });
    void this.movement.ready.then(() => {
      if(!this.movement.props)return;this.movement.props.reset(this.roundNumber);
      try {
        this.drops=new ServerDrops(this.core,this.movement);
        this.visibility=new MatchVisibility(this.core,this.movement,()=>this.combatWorld);
        this.combatWorld=new CombatWorld(this.core,this.movement,(e,reliable)=>{
          for(const p of this.peers.values()){
            if(e.kind==='hit'||e.kind==='flash'){if(p.slot===e.slot)p.connection.send(encodeCombatEvent(e),true);continue;}
            if(e.kind==='shot'){
              if(p.slot!==e.slot&&this.visibility?.canSee(p.slot,e.slot)){
                const direction=new Vector3(...e.end).sub(new Vector3(...e.origin)).normalize(),short=new Vector3(...e.origin).add(direction);
                const event=this.visibility.point(p.slot,e.end)?e:{...e,end:[short.x,short.y,short.z] satisfies [number,number,number]};
                p.connection.send(encodeCombatEvent(event),reliable);
              }continue;
            }
            const seen=this.visibleProjectiles.get(p.id)??new Set<number>();this.visibleProjectiles.set(p.id,seen);
            const visible=p.slot===e.slot||this.visibility?.point(p.slot,e.pos);
            if(visible&&e.phase!=='hide'){const event=e.phase==='move'&&!seen.has(e.id)?{...e,phase:'spawn' as const}:e;p.connection.send(encodeCombatEvent(event),reliable||event.phase==='spawn');if(e.phase==='explode')seen.delete(e.id);else seen.add(e.id);}
            else if(seen.delete(e.id))p.connection.send(encodeCombatEvent({...e,phase:'hide'}),true);
          }
        },slot=>[...this.peers.values()].find(p=>p.slot===slot)?.connection.rttMs?.()??0);
        this.combat=new ServerArsenal(combatCatalog??=new CombatWeapons(),{
          allowed:slot=>{const p=this.core.rooms[0]?.players[slot];return !!p?.client&&!p.dead&&(opts.movementRunning?.()??true)&&!(p.c4Time&&Date.now()-p.c4Last<250);},
          state:s=>{const b=encodeCombatState(s);for(const p of this.peers.values())if(p.slot===s.slot)p.connection.send(b,true);},
          equipped:(slot,weapon)=>{const p=this.core.rooms[0]?.players[slot];if(p)p.weaponId=weapon;},
          canThrow:slot=>this.combatWorld?.canThrow(slot)??false,
          fire:(...args)=>this.combatWorld?.fire(...args),throw:(...args)=>this.combatWorld?.throw(...args),trigger:slot=>this.combatWorld?.trigger(slot),
        });
        for(const [slot] of this.lastRespawn){const state=this.movement.state(slot);if(state)this.armCombat(slot,state.generation);}
      } catch(error){log(`match ${key}: combat unavailable: ${String(error)}`);opts.onMovementError?.();matchEnd(uid,seed,'COMBAT_UNAVAILABLE');}
    });
    let combatAt=performance.now();
    this.movementClock = setInterval(() => {const now=performance.now();this.movement.advance(now);this.combat?.tick(now);this.combatWorld?.tick(Math.min(.1,Math.max(0,(now-combatAt)/1000)));this.drops?.tick(Math.min(.1,Math.max(0,(now-combatAt)/1000)));combatAt=now;}, 1000 / 60); this.movementClock.unref();
    this.bots = opts.bots ? new ServerBots(this.core, uid, seed, {...opts.bots,visible:(a,b)=>this.visibility?.canSee(a,b)??false}, log, opts.onBotSpawn) : null;
    if (this.bots) void this.bots.start().catch((e: unknown) => {
      log(`match ${key}: server bots failed: ${e instanceof Error ? e.message : String(e)}`);
      opts.onBotError?.();
      matchEnd(uid, seed, 'BOTS_UNAVAILABLE');
    });
    this.clock = setInterval(() => { opts.tick?.();const round=opts.round?.()??1;if(this.roundNumber!==round){this.roundNumber=round;this.combatWorld?.reset();this.movement.props?.reset(round);this.core.roundSync(uid,seed,round,opts.swapped?.()??false);} }, 250); this.clock.unref();
  }
  publishVisibility():void {
    if(!this.visibility)return;
    const masks = new Map<number, number>();
    let protectedSlots = 0;
    const now = Date.now();
    for (const player of this.core.rooms[0]?.players ?? []) {
      if (player?.client && !player.dead && player.protectedUntil > now) protectedSlots |= 1 << player.slot;
    }
    for (const p of this.peers.values()) {
      const visible = this.visibility.frameMask(p.slot, masks);
      const protectedMask = visible & protectedSlots;
      const old = this.visibilityMasks.get(p.id);
      if (old?.visible !== visible)
        p.connection.send(encodeVisibility({revision: ++this.visibilityRevision, mask: visible}), true);
      if (old?.protected !== protectedMask)
        p.connection.send(encodeProtection(protectedMask), true);
      if (old?.visible !== visible || old.protected !== protectedMask)
        this.visibilityMasks.set(p.id, { visible, protected: protectedMask });
    }
  }
  private armCombat(slot:number,generation:number):void {
    const s=this.lastRespawn.get(slot);if(!s||!this.combat)return;
    const w=s.weapons,defaults=matchData().defaultLoadout??{};
    const weapons=this.barefistOnly?[w?.melee??323001,w?.special??0]:[w?.primary||defaults.primary||0,w?.secondary||defaults.secondary||0,w?.melee||defaults.melee||0,w?.explosive||defaults.explosive||0,w?.special??0];
    if(this.core.rooms[0]?.roomType===8 && (s.movementTeam??slot%2)===0)weapons.push(5009001);
    this.combat.spawn(slot,{generation,weapons:weapons.filter(id=>id>0),effects:s.combatEffects??{},title:s.combatTitle??{fireSpeed:0,hitRate:0,dpd:0,range:0}},performance.now());
  }
}

const matches = new Map<string, HostedMatch>();
let nextPeer = 1;

function closeWith(ws: WebSocket, code: number, reason: string): void {
  try { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "close", code, reason })); } catch { /* closing anyway */ }
  ws.close(code === 1001 ? 1000 : code, reason.slice(0, 120));
}

export const matchStats = () => { const peers = [...matches.values()].flatMap(m => [...m.peers.values()]); return { matches: matches.size, peers: peers.length, webtransport: peers.filter(p => p.connection.kind === 'webtransport').length, websocket: peers.filter(p => p.connection.kind === 'websocket').length }; };

// ---------------------------------------------------------------------------------------------- Server.Game -> match

/** a battle abandoned without ENDBATTLE (every player gone, room closed): its core is dropped on the next sweep */
const SWEEP_MS = 30000;
let sweeper: ReturnType<typeof setInterval> | null = null;
function sweep(): void {
  for (const m of [...matches.values()]) {
    if ((matchHooks.leader?.(m.key) ?? 0) >= 0) continue;
    m.bots?.stop();
    m.moveShadow?.dispose();
    m.movement.dispose(); clearInterval(m.movementClock);
    clearInterval(m.clock);
    matches.delete(m.key);
    for (const p of m.peers.values()) p.connection.close( 4004, "NO_MATCH");
  }
}

/** PRESTARTBATTLE of the battle: the core exists before any player links up (respawns may come first) */
export function matchOpen(uid: number, seed: number, opts: HostedMatchOptions, log: (l: string) => void): void {
  sweeper ??= setInterval(sweep, SWEEP_MS);
  sweeper.unref?.();
  const key = matchKey(uid, seed);
  if (!matches.has(key)) {
    matches.set(key, new HostedMatch(key, uid >>> 0, seed >>> 0, opts, log));
    log(`match ${key}: hosted on the server`);
    void preloadMapGeometry((seed >>> 20) & 0xfff, (l) => log(`match ${key}: ${l}`)); // RoomModel seed: map << 20 | rule << 12 | type
  }
}

/** STARTBATTLE: the room's StartTick (only its increase matters to the core) */
export function matchStartTick(uid: number, seed: number): void {
  const m = matches.get(matchKey(uid, seed));
  if (m && !m.startTick) m.startTick = Date.now();
}

/** RESPAWN_ACK of a slot -> RespawnSync */
export function matchRespawn(uid: number, seed: number, s: Omit<RespawnSyncIn, "uniqueRoomId" | "roomSeed" | "startTick" | "type" | "round">): void {
  const m = matches.get(matchKey(uid, seed));
  if (!m) return;
  m.bots?.remove(s.slot);
  m.startTick ||= Date.now();
  const sync: RespawnSyncIn = { ...s, uniqueRoomId: uid >>> 0, roomSeed: seed >>> 0, startTick: m.startTick, type: m.spawned.has(s.slot) ? 2 : 0, round: m.roundNumber };
  m.core.respawnSync(sync);
  m.spawned.add(s.slot);
  m.lastRespawn.set(s.slot, sync);
  m.movement.spawn({ slot: s.slot, respawn: s.respawnCount, team: s.movementTeam, title: s.movementTitle ?? { move: 0, jump: 0, accel: 0, fall: 0 } });
}

function cancelDisconnect(m: HostedMatch, slot: number): void {
  const timer = m.disconnectTimers.get(slot);
  if (timer) clearTimeout(timer);
  m.disconnectTimers.delete(slot);
}

function waitForReconnect(m: HostedMatch, slot: number): void {
  if (m.disconnectTimers.has(slot)) return;
  const timer = setTimeout(() => {
    m.disconnectTimers.delete(slot);
    if (matches.get(m.key) !== m) return;
    if (matchHooks.expired) matchHooks.expired(m.key, slot);
    else matchRemoveSlot(m.core.rooms[0].uniqueRoomId, m.core.rooms[0].roomSeed, slot);
  }, MATCH_DISCONNECT_GRACE_MS);
  timer.unref();
  m.disconnectTimers.set(slot, timer);
}

/** Stop a disconnected Game owner's controls without retiring its damageable avatar. */
export function matchUnlinkSlot(uid: number, seed: number, slot: number): void {
  const m = matches.get(matchKey(uid, seed));
  if (!m) return;
  for (const p of [...m.peers.values()]) if (p.slot === slot) {
    m.peers.delete(p.id); m.visibleProjectiles.delete(p.id); m.visibilityMasks.delete(p.id);
    p.connection.close(4001, "GAME_LINK_LOST");
  }
  m.core.stopPlayerInput(slot);
  m.movement.disconnect(slot);
  waitForReconnect(m, slot);
}

/** Game must not respawn an abandoned character during its reconnect window. */
export const matchAwaitingReconnect = (uid: number, seed: number, slot: number): boolean =>
  matches.get(matchKey(uid, seed))?.disconnectTimers.has(slot) ?? false;

/** Game removed the slot (leave, kick or full session cleanup): retire its avatar and controls. */
export function matchRemoveSlot(uid: number, seed: number, slot: number, code = 4004, reason = "NOT_IN_MATCH"): void {
  const m = matches.get(matchKey(uid, seed));
  if (!m) return;
  for (const p of [...m.peers.values()]) if (p.slot === slot) {m.peers.delete(p.id);m.visibleProjectiles.delete(p.id);m.visibilityMasks.delete(p.id);p.connection.close(code,reason);}
  cancelDisconnect(m, slot);
  const r = m.core.rooms[0];
  if (r) m.core.removePlayerSync(r.uniqueRoomId, r.roomSeed, slot, 1);
  m.spawned.delete(slot);
  m.lastRespawn.delete(slot);
  m.moveShadow?.remove(slot);
  m.movement.remove(slot);m.combat?.remove(slot);
}

/** ENDBATTLE: every link closes with 1001 (match over) and the core goes */
export function matchEnd(uid: number, seed: number, reason = "ENDBATTLE"): void {
  const key = matchKey(uid, seed), m = matches.get(key);
  if (!m) return;
  for (const timer of m.disconnectTimers.values()) clearTimeout(timer);
  m.disconnectTimers.clear();
  m.bots?.stop();
  m.moveShadow?.dispose();
  m.movement.dispose(); clearInterval(m.movementClock);
  clearInterval(m.clock);
  matches.delete(key);
  for (const p of m.peers.values()) p.connection.close( 1001, reason);
}

/** server-authoritative HP of a slot (tests, /health debugging) */
export function matchLife(uid: number, seed: number, slot: number): { life: number; dead: boolean } | null {
  const p = matches.get(matchKey(uid, seed))?.core.rooms[0]?.players.find((x) => x.slot === slot && x.client);
  return p ? { life: p.life, dead: p.dead } : null;
}

/** the enemy that damaged `slot` within SUICIDE_CREDIT_MS (MatchCore.recentAttacker): the kill of a self-inflicted death; null = none */
export function matchRecentAttacker(uid: number, seed: number, slot: number): { slot: number; weaponId: number } | null {
  const m = matches.get(matchKey(uid, seed));
  const room = m?.core.rooms[0], v = room?.players.find((x) => x.slot === slot);
  const a = room && v ? m!.core.recentAttacker(room, v) : null;
  return a ? { slot: a.killer.slot, weaponId: a.weaponId } : null;
}

// ---------------------------------------------------------------------------------------------- /match sockets

/** A bare /match route on `server` (the integration tests; the real front is web/webServer.ts with its origin / IP checks). */
export function listenMatch(server: HttpServer, log: (msg: string) => void = () => {}): () => void {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const url = URL.parse(req.url ?? "/", "http://x");
    if (url?.pathname !== "/match") { socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"); return; }
    wss.handleUpgrade(req, socket, head, (ws) => handleMatch(ws, url, log));
  });
  return () => wss.close();
}

export function handleMatch(ws: WebSocket, url: URL, log: (msg: string) => void): void {
  const key = url.searchParams.get("room") ?? "";
  const slot = Number(url.searchParams.get("slot"));
  ws.on("error", () => ws.close());
  if (!ROOM_RE.test(key) || !Number.isInteger(slot) || slot < 0 || slot > 17) { ws.close(4000, "bad room / slot"); return; }
  const timer = setTimeout(() => ws.close(4005, "NO_TICKET"), AUTH_MS);
  timer.unref?.();
  ws.once("close", () => clearTimeout(timer));
  ws.once("message", (raw: RawData, isBinary: boolean) => {
    clearTimeout(timer);
    let msg: { t?: unknown; ticket?: unknown } | null = null;
    try { msg = isBinary ? null : JSON.parse(String(raw)); } catch { /* refused below */ }
    let rtt: number | undefined;
    const connection: MatchPeerConnection = { kind: 'websocket', send: (data, reliable) => { if (ws.readyState === ws.OPEN && (reliable || ws.bufferedAmount < 16384)) ws.send(data); }, close: (code, reason) => closeWith(ws, code, reason), rttMs: () => rtt };
    const link = admitMatchPeer(key, slot, msg?.t === "auth" ? msg.ticket : null, connection, log);
    if (!link) return;
    ws.send(JSON.stringify({ t: "ready" }));
    // round trip: a WebSocket ping's pong (browsers answer them in the network stack), smoothed
    let pingAt = 0;
    const ping = () => { if (ws.readyState === ws.OPEN) { pingAt = performance.now(); ws.ping(); } };
    const pinger = setInterval(ping, RTT_PING_MS);
    pinger.unref?.();
    ws.on("pong", () => {
      if (!pingAt) return;
      const sample = performance.now() - pingAt;
      pingAt = 0;
      rtt = rtt === undefined ? sample : rtt * 0.75 + sample * 0.25;
    });
    ping();
    ws.on("close", () => clearInterval(pinger));
    ws.on("message", (raw: RawData, isBinary: boolean) => {
      if (!isBinary) return;
      const buf = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
      link.receive(new Uint8Array(buf.buffer, buf.byteOffset, buf.length));
    });
    ws.on("close", () => link.disconnect());
  });
}

/** Shared admission and lifetime for both transports; ticket keys never leave this server process. */
export function admitMatchPeer(key: string, slot: number, ticket: unknown, connection: MatchPeerConnection, log: (msg: string) => void): MatchPeerLink | null {
  if (!ROOM_RE.test(key) || !Number.isInteger(slot) || slot < 0 || slot > 17) { connection.close(4000, "bad room / slot"); return null; }
  const claims = readMatchTicket(ticket);
  if (!claims || claims.key !== key || claims.slot !== slot) { connection.close(4005, "BAD_TICKET"); return null; }
  if (!matchHooks.allow?.(key, slot, claims.playerId)) { connection.close(4004, "NOT_IN_MATCH"); return null; }
  const m = matches.get(key);
  if (!m) { connection.close(4004, "NO_MATCH"); return null; }
  for (const old of [...m.peers.values()]) if (old.slot === slot) {
    m.visibleProjectiles.delete(old.id);m.visibilityMasks.delete(old.id);m.peers.delete(old.id); m.core.stopPlayerInput(slot); m.movement.disconnect(slot); old.connection.close(4001, "replaced");
  }
  const p: Peer = { id: nextPeer++, connection, slot, tokens: BURST, last: Date.now() };
  m.peers.set(p.id, p);
  log(`match ${m.key}: slot ${slot} linked (${m.peers.size} peer(s))`);
  let registered = false;
  return {
    receive(d, staleState = false) {
      if (matches.get(key) !== m || m.peers.get(p.id) !== p) return;
      const now = Date.now(); p.tokens = Math.min(BURST, p.tokens + ((now - p.last) / 1000) * RATE); p.last = now;
      if (--p.tokens < 0) { connection.close(1008, "RATE_LIMITED"); return; }
      if (d.length > MAX_DGRAM) { connection.close(1009, "datagram too big"); return; }
      if (d.length > 1 && d[1] !== slot) return;
      if (d[0] !== 65 && matchHooks.controls && !matchHooks.controls(key, slot, claims.playerId)) return;
      // web-only movement trace (src/net/moveTrace.ts): measured by the shadow, never seen by the core
      if (d[0] === CLOCK_OP) {
        if (registered && d.length === 6) connection.send(clockReply(d, performance.now()), true);
        return;
      }
      if (d[0] === COMBAT_INPUT) {
        const req = registered && decodeCombatRequest(d);
        if (req && req.slot === slot) {
          const at = performance.now(), a = req.action;
          const rewind = a.kind === "fire" ? shotRewind(at, connection.rttMs?.(), a.firedAt, a.bufferMs) : undefined;
          m.combat?.receive(req, at, rewind);
        }
        return;
      }
      if (d[0] === MOVE_INPUT) { if (registered) m.movement.receive(slot, d); return; }
      if (d[0] === MOVE_TRACE_OP) { m.moveShadow?.handle(slot, d); return; }
      if(d.length<17 || readHeader(d).accountId!==Number(claims.playerId&255n))return;
      // Native unregister closes this transport. Only Game's slot removal can remove the avatar.
      if(d[0]===67){m.peers.delete(p.id);m.visibleProjectiles.delete(p.id);m.visibilityMasks.delete(p.id);m.core.stopPlayerInput(slot);m.movement.disconnect(slot);waitForReconnect(m,slot);connection.close(1000,'MATCH_LINK_CLOSED');return;}
      try {
        const existing=m.core.rooms[0]?.players[slot];
        const continuing=d[0]===65 && !!existing?.client && existing.playerIdByUser===Number(claims.playerId&255n) && m.lastRespawn.has(slot);
        m.core.receive(`p${p.id}`, d, staleState);
        if (d[0] === 65 && !registered && m.core.rooms[0]?.players[slot]?.client === `p${p.id}`) {
          registered = true;
          cancelDisconnect(m, slot);
          const last = m.lastRespawn.get(slot);
          if (last && !continuing) m.core.respawnSync({ ...last, type: 2 });
          const player = m.core.rooms[0]?.players[slot];
          if(player)player.weaponId=m.combat?.current(slot)??player.weaponId;
          m.core.syncPlayerLife(slot);
          if(m.movement.props)p.connection.send(encodePropState(m.movement.props.state()),true);
          m.publishVisibility();
          const combat=m.combat?.state(slot);if(combat)p.connection.send(encodeCombatState(combat),true);
        }
      } catch (e) { log(`match ${m.key}: slot ${slot} datagram failed: ${e instanceof Error ? e.message : 'invalid packet'}`); }
    },
    disconnect() {
      if (m.peers.get(p.id) !== p) return;
      m.visibleProjectiles.delete(p.id);m.visibilityMasks.delete(p.id);m.peers.delete(p.id); m.core.stopPlayerInput(slot); m.movement.disconnect(slot);
      waitForReconnect(m, slot);
      log(`match ${m.key}: slot ${slot} unlinked`);
    },
  };
}

/** tests: the core of a battle (null = none) */
export const matchCoreOf = (uid: number, seed: number) => matches.get(matchKey(uid, seed))?.core ?? null;

export function matchIsBot(uid: number, seed: number, slot: number): boolean { return matches.get(matchKey(uid, seed))?.bots?.isBot(slot) ?? false; }

/** Authoritative movement snapshot for local verification. */
export const matchMovementOf = (uid: number, seed: number, slot: number) => matches.get(matchKey(uid, seed))?.movement.state(slot) ?? null;

export function matchBombBlast(uid:number,seed:number,slot:number,pos:[number,number,number]):void {matches.get(matchKey(uid,seed))?.combatWorld?.blast(slot,5009001,new Vector3(...pos),100,10,.01,true,2);}

export const matchCombatOf=(uid:number,seed:number,slot:number)=>matches.get(matchKey(uid,seed))?.combat?.state(slot)??null;
export const matchPropsOf=(uid:number,seed:number)=>matches.get(matchKey(uid,seed))?.movement.props?.state()??null;

export const matchCanSee=(uid:number,seed:number,receiver:number,target:number):boolean=>receiver===target || (matches.get(matchKey(uid,seed))?.visibility?.canSee(receiver,target)??false);
