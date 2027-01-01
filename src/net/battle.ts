import { MotionBuffer, remoteViewDelay } from "./combatTiming.ts";
import {encodeCombatRequest,type CombatAction,type CombatState,type CombatEvent} from "./combat.ts";
import type { PropState } from "./propState.ts";
import type { RemotePose } from './remotePoses.ts';
import type { MovementState } from "./movement";
import { PB_CAPSULE } from "../gameplay/pbConfig.ts";
// NetAdapter (src/game/netAdapter.ts) on top of the PB Match UDP link (matchUdpLink.ts).
//
// Mapping PlayerState <-> PB action events (Server.Match relays them after re-encoding, see
//:
//   pos/yaw/pitch -> PosRotation (Half3 position, u16 angles)      every sendState (throttled 25 Hz)
//   hp            -> HpSync                                         every sendState
//   posture/torso/move/zoom -> ActionState (action u16, value u8, weaponFlag u8), packed in the SAME
//                    bit layout the 2017 client uses (decoded from PointBlank.exe,
//                    UDP_UTIL::BuildCharaInfo_State @0x9b7580 — was previously a "web convention" of
//                    ad hoc bits 0x0001/0x0002 that the real client neither writes nor understands):
//                      action bits 0-1  : posture   (0 stand, 1 crouch; 2-3 reserved)
//                      action bits 2-9  : weaponSlot (equip slot in hand, exe netdata +0x38)
//                      action bit 8    : airborne (jump / fall; web extension: the receiver has no velocity on the wire and vel.y from
//                                         position deltas reads stairs as jumps)
//                      action bit 9    : silencer extension on (weapon slots only use bits 2-4; web extension, not in the original wire)
//                      action bits 10-13: torsoAction (0 idle,1 fire,2 reload,3 change,4 zoom,5 ready = grenade pin out;
//                                         5 is ours [INFERIDO]: the exe's own value for the FireReady upper state is not decoded)
//                      action bit 14    : moving (walk or run)
//                      action bit 15    : running (only meaningful if moving)
//                      value  bits 0-3  : moveDir (8-way, relative to yaw)
//                      value  bits 4-6  : zoomType (I3CHR _ZoomType, 0/2/3)
//                      value  bit 7     : heavy knife attack in the torso "fire" (web extension; old peers read it as a zoomType > 3: ignored)
//                    While dead, value/weaponFlag are repurposed for the kill marker (see below) —
//                    matches the real client, which has no use for movement/torso state on a corpse.
//   weaponSlot    -> ActionState.weaponFlag = slot << 4 (Server.Match WeaponSyncType: Primary 0, Secondary 16, Melee 32,
//                    Explosive 48, Special 64; the .NET server answers with its own WeaponSync record built from the
//                    RESPAWN loadout, EVENTS_ACTION type 6) — used by the receiver only until the sender's own WeaponSync arrives
//   weaponId      -> WeaponSync (D itemId, the weapons.json / ItemStatistics id; sent on change and every 1 s)
//   ThrowEvent    -> SubHead.Grenade record (net index = owner*16 + seq): throw (origin + velocity), C5 trigger, explosion
//   DroppedSyncEvent -> SubHead.DroppedWeapon record (drop index): the owner's position stream of its dropped weapon
//   HitEvent      -> HitData (victim slot, damage = baseDamage*falloff, part HEAD/ALL/limb) with
//                    ObjectType.UserObject: Server.Match relays it untouched and applies NO damage,
//                    so the victim's computeDamage stays authoritative (no server-derived deaths).
//   WeaponDropEvent -> DropWeapon 0x400000 / GetWeaponForClient 0x1000000 (19 B, Server.Match relays them and bumps
//                    its DropCounter into the drop flags; never in the same record as WeaponSync, AllUtils.CheckDataFlags)
//   RadioEvent    -> RadioChat 0x20 (id, area), relayed to every slot; the receiver filters by team (pbRadio.ts)
//   KillEvent     -> victim (sendKill) marks its states with ActionState.value = killer+1 (|0x80 if
//                    headshot) while dead; the KILLER's client sees it and sends BATTLE_DEATH_REQ
//                    over TCP (the server only accepts kills reported by the killer). The Game server
//                    broadcasts BATTLE_DEATH_ACK (score, kill goal), also a fallback for the victim
//                    at match end. Local alive-again -> BATTLE_RESPAWN_REQ.
// Remote states are buffered and exposed interpolated (INTERP_DELAY_MS behind) via onRemoteState,
// fired from an internal 60 Hz ticker, so game code can just set actor transforms.
// Transport: every player connects to the server match over WebSocket.
import type { DroppedSyncEvent, HitEvent, KillEvent, NetAdapter, PlayerState, RadioEvent, ServerHpEvent, ThrowEvent, Vec3, WeaponDropEvent } from "../game/netAdapter.ts";
import { PB_DROP, dropFlags, parseDropFlags } from "../gameplay/pbDrop.ts";
import type { HitZone, Team } from "../game/types.ts";
import { MatchLink, type MatchSession } from "./matchUdpLink.ts";
import { connectMatch } from "./connectMatch.ts";
import { Ev, GrenadeState, type ActionIn, type ActionOut, type WeaponDropInfo } from "./matchUdp.ts";
import type { RoomClient } from "./roomClient.ts";
import { itemName } from "../lobby/state/itemNames.ts";
import { botNameOfSlot } from "../game/botNames.ts";
import { jsonOnce } from "../jsonOnce.ts";

/** min time the victim keeps sending its dead state (hp 0 + kill mark): ~6 packets at 50 ms, survives UDP loss */
const DEATH_HOLD_MS = 300;

/** PB item ids for the web weapon names (ItemsStatistic ids). Unknown names -> 0. */
export const WEAPON_IDS: Record<string, number> = {
  "K-2": 100003001,
  "SG-550": 100003004,
  "MP5K": 200004006,
  "K-5": 601002003,
  "M-7": 702001001,
};
// Killfeed name lookup: WEAPON_IDS above only covers the net-protocol default loadout, not the
// full 743-weapon 2017 shop — fetch the same
// weapons.json PbHud uses so any equippable weapon resolves to its real name instead of raw id.
let weaponNamesById: Map<number, string> | null = null;
let weaponIdsByName: Map<string, number> | null = null;
function loadWeaponNames(): void {
  if (weaponNamesById || typeof fetch !== "function") return;
  weaponNamesById = new Map();
  weaponIdsByName = new Map();
  jsonOnce<{ weapons?: { id: number; name: string }[] }>("/assets/cross/weapons/weapons.json")
    .then((data) => {
      for (const w of data.weapons ?? []) {
        weaponNamesById!.set(w.id, w.name);
        if (!weaponIdsByName!.has(w.name)) weaponIdsByName!.set(w.name, w.id);
      }
    })
    .catch(() => {});
}
/** item id of a hit / kill weapon name (a projectile's name must not fall back to the weapon in hand: a grenade kill
 *  with the knife out would show the knife). WEAPON_IDS first, then weapons.json, then a numeric id as text; 0 = unknown */
export function weaponIdOfName(name: string): number {
  loadWeaponNames();
  return WEAPON_IDS[name] ?? weaponIdsByName?.get(name) ?? (/^\d+$/.test(name) ? Number(name) : 0);
}
/** weaponId of a HitEvent: the hit's own weapon (grenade, C5, the weapon that broke an exploding barrel), else the weapon in hand */
export function hitWeaponId(name: string, inHand: number): number {
  return weaponIdOfName(name) || Math.max(0, inHand);
}
/** weapons.json name, else the item's client / server name (weapons of the 2017 shop missing from weapons.json), else
 *  the id as text (PbHud.addKill still finds the kill icon of a numeric id) */
const weaponName = (id: number) => {
  loadWeaponNames();
  const known = weaponNamesById?.get(id) ?? Object.keys(WEAPON_IDS).find((k) => WEAPON_IDS[k] === id);
  if (known) return known;
  const n = itemName(id);
  return n.source !== "none" ? n.name : String(id);
};

/** 8-way move direction relative to facing (0=fwd, 2=right, 4=back, 6=left), for remoteActor leg anim. */
function moveDirFromVel(vel: [number, number, number], yaw: number): number {
  if (Math.hypot(vel[0], vel[2]) < 1e-3) return 0;
  const worldAngle = Math.atan2(-vel[0], -vel[2]); // three.js forward = (-sin(yaw), 0, -cos(yaw))
  const rel = worldAngle - yaw;
  // yaw grows counter-clockwise, so a move to the RIGHT is a negative rel: index = -rel in 45 degree steps
  const norm = (((-rel) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  return Math.round(norm / (Math.PI / 4)) % 8;
}

export interface RosterEntry {
  slot: number;
  name: string;
  team: Team;
}

export interface BattleNetOptions {
  session: MatchSession;
  roster: RosterEntry[];
  serverUrl?: string;
  sendHz?: number; // default 25
  interpDelayMs?: number; // optional fixed override for tests
  /** TCP room session: enables kill reporting (DEATH_REQ/ACK) and auto RESPAWN_REQ. */
  room?: RoomClient;
}

const POSTURE_MASK = 0x0003;
const WEAPON_SLOT_SHIFT = 2;
/** WeaponSync resend period: a lost datagram (UDP) or a late joiner still gets the weapon in hand */
const WEAPON_RESEND_MS = 1000;
const THROW_STATE = { throw: GrenadeState.Fly, trigger: GrenadeState.Trigger, explode: GrenadeState.Explode } as const;
const THROW_NAME = (st: number): ThrowEvent["state"] | null =>
  st === GrenadeState.Fly ? "throw" : st === GrenadeState.Trigger ? "trigger" : st === GrenadeState.Explode ? "explode" : null;
const POSTURE_CROUCH = 1;
const TORSO_SHIFT = 10;
const TORSO_MASK = 0x0f;
// plant = 6: C4 install hold, defuse = 7: defuse hold (web extension: observer view + the hold sound for the others, not in the original wire)
const TORSO_IDS = { idle: 0, fire: 1, reload: 2, change: 3, zoom: 4, ready: 5, plant: 6, defuse: 7 } as const;
const TORSO_NAMES: (keyof typeof TORSO_IDS)[] = ["idle", "fire", "reload", "change", "zoom", "ready", "plant", "defuse"];
/** web extension: ActionState.value bit 7 while alive = the knife attack in this "fire" is the heavy one (zoomType only uses bits 4-6: 0/2/3) */
const VALUE_HEAVY = 0x80;
const FLAG_AIRBORNE = 0x0100; // web extension (slots only use bits 2-4): the sender is off the ground
const FLAG_SILENCER = 0x0200;
const FLAG_MOVING = 0x4000;
const FLAG_RUNNING = 0x8000;
/** Server-owned AI seat marker. */
const FLAG_BOT = 0x0020;
/** Remove a bot actor when the server stops publishing its seat. */
const BOT_SILENT_MS = 8000;
/** ObjectType.User: the match core applies the damage (server-hosted match) */
const OBJECT_USER = 1;
const OBJECT_USER_OBJECT = 2;
const OBJECT_OBJECT = 3;
/** a prop break rides a HitData of ObjectType.Object whose objectId is PROP_ID_BASE + mapProps index: far above the
 *  MapStructure.xml object ids (< 200), so matchCore's room.getObject() finds nothing and leaves it alone (relayed as is) */
const PROP_ID_BASE = 0x8000;
const PART_HEAD = 14;
/** CharaDeath.HEADSHOT (matchCore.ts) */
const CHARA_DEATH_HEADSHOT = 3;
const ZONE_PART: Record<HitZone, number> = { head: PART_HEAD, torso: 1, limb: 2 };
const PART_ZONE_MASK = 0x1f;
/** HitData.part only ever carries 1/2/14 (web zones) here, so this unused bit rides along for HELMET PROTECTION:
 *  Server.Match relays HitData (ObjectType.UserObject) untouched, so every peer decodes the same popHelmet trigger. */
const PART_HELMET_BIT = 0x20;
const PART_ZONE = (p: number): HitZone => (p === PART_HEAD ? "head" : p === 2 ? "limb" : "torso");
/** HitEvent.zone/helmetBlocked <-> HitData.part (see PART_HELMET_BIT above). */
export const encodeHitPart = (zone: HitZone, helmetBlocked: boolean): number => ZONE_PART[zone] | (helmetBlocked ? PART_HELMET_BIT : 0);
export const decodeHitPart = (part: number): { zone: HitZone; helmetBlocked: boolean } =>
  ({ zone: PART_ZONE(part & PART_ZONE_MASK), helmetBlocked: (part & PART_HELMET_BIT) !== 0 });

/** PlayerState -> the events every state packet carries (ActionState + PosRotation + HpSync); `mark` = the dead-state kill marker */
function packState(s: PlayerState, mark: number): ActionOut {
  const speed = Math.hypot(s.vel[0], s.vel[2]);
  const moving = s.moving ?? speed > 0.15;
  const running = s.running ?? speed > 3.5;
  const torso = TORSO_IDS[s.torsoAction ?? (s.firing ? "fire" : "idle")];
  const wslot = Math.max(0, Math.min(5, s.weaponSlot ?? 0));
  const action =
    (s.crouch ? POSTURE_CROUCH : 0) |
    ((wslot & 7) << WEAPON_SLOT_SHIFT) |
    (s.silencer ? FLAG_SILENCER : 0) |
    (s.airborne ? FLAG_AIRBORNE : 0) |
    ((torso & TORSO_MASK) << TORSO_SHIFT) |
    (moving ? FLAG_MOVING : 0) |
    (moving && running ? FLAG_RUNNING : 0);
  const moveDir = s.moveDir ?? moveDirFromVel(s.vel, s.yaw);
  const value = mark || ((moveDir & 0x0f) | ((s.zoomType ?? 0) & 0x07) << 4 | (s.heavy ? VALUE_HEAVY : 0));
  return {
    actionState: { action, value, weaponFlag: s.alive ? wslot << 4 : 0 },
    posRot: { x: s.pos[0], y: s.pos[1], z: s.pos[2], yaw: s.yaw, pitch: s.pitch, area: 0 },
    hp: Math.max(0, Math.round(s.alive ? s.hp : 0)),
    // BombFlag Start 1 / Defuse 4, site area in the high nibble (matchCore MissionData)
    ...(s.alive && s.mission ? { mission: { time: s.mission.id, bomb: ((s.mission.site & 15) << 4) | (s.mission.defuse ? 4 : 1) } } : {}),
  };
}

/** HitEvents -> HitData records (the hit's own weapon, else the one in hand). `serverApplies(victimSlot)`: the server-hosted
 *  match applies this hit (ObjectType.User, the attacker's computed damage); otherwise it is relayed for the victim to apply. */
function toHitInfos(hits: HitEvent[], inHand: number, serverApplies: (victimSlot: number) => boolean = () => false) {
  return hits.map((h) => {
    const victimSlot = idSlot(h.victimId);
    const server = victimSlot >= 0 && h.dealt !== undefined && serverApplies(victimSlot);
    return {
      start: h.origin ?? h.point, end: h.point,
      victimSlot,
      damage: server ? Math.max(0, Math.min(2047, Math.round(h.dealt!))) : Math.max(1, Math.min(2047, Math.round(h.baseDamage * (h.falloff || 1)))),
      part: encodeHitPart(h.zone, !!h.helmetBlocked),
      objectType: server ? OBJECT_USER : OBJECT_USER_OBJECT,
      weaponId: hitWeaponId(h.weapon, inHand),
    };
  }).filter((h) => h.victimSlot >= 0);
}

interface Snapshot { at: number; s: PlayerState; pose?: RemotePose }

export const slotId = (slot: number) => `slot${slot}`;
export const idSlot = (id: string) => (/^slot(\d+)$/.exec(id) ? Number(id.slice(4)) : -1);

export class PbBattleNet implements NetAdapter {
  readonly mode = "net" as const;
  readonly localId: string;
  readonly link: MatchLink;

  private roster = new Map<number, RosterEntry>();
  private buffers = new Map<number, Snapshot[]>();
  private lastSeen = new Map<number, number>();
  private stateCbs = new Set<(s: PlayerState) => void>();
  private hitCbs = new Set<(e: HitEvent) => void>();
  private killCbs = new Set<(e: KillEvent) => void>();
  private leaveCbs = new Set<(id: string) => void>();
  private pendingHits: HitEvent[] = [];
  private pendingDrops: WeaponDropEvent[] = [];
  private pendingPickups: WeaponDropEvent[] = [];
  private pendingRadio: RadioEvent[] = [];
  /** Destroy: a hit on an enemy objective (server MapStructure object id, damage); rides a HitData of ObjectType.Object */
  private pendingObjectiveHits: { objectId: number; damage: number; point: Vec3; origin?: Vec3 }[] = [];
  private pendingThrows: ThrowEvent[] = [];
  /** latest position per own drop index (coalesced between two sends) */
  private pendingDropped = new Map<number, DroppedSyncEvent>();
  private throwCbs = new Set<(e: ThrowEvent) => void>();
  private droppedCbs = new Set<(e: DroppedSyncEvent) => void>();
  /** weapon in hand per remote slot: from its own WeaponSync (authoritative) / from the server's loadout record */
  private clientWeapon = new Map<number, number>();
  private serverWeapon = new Map<number, number>();
  /** primary weapon of the slot's loadout (RESPAWN 5138 / USER_EQUIPMENT 3667): what a player who joined a running round (the observer)
   * shows until a WeaponSync arrives, instead of the model's default weapon */
  private loadoutWeapon = new Map<number, number>();
  private dropCbs = new Set<(e: WeaponDropEvent) => void>();
  private pickupCbs = new Set<(e: WeaponDropEvent) => void>();
  private radioCbs = new Set<(e: RadioEvent) => void>();
  readonly dropMaxIndex = PB_DROP.serverMaxIndex;
  private lastSend = 0;
  private lastWeapon = "";
    private lastWeaponId = -1;
  private lastWeaponAt = 0;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private sendIntervalMs: number;
  private motionBuffer = new MotionBuffer();
  private fixedDelay?: number;
  private get interpDelayMs(): number { return this.fixedDelay ?? this.motionBuffer.delay; }
  private shotTimes = new Map<number, number>();
  private hitMs?: number;
  private killMs?: number;
  private deathMs?: number;
  private lastDeath = new Map<string, number>();
  private lethalShot = new Map<string, number>();
  deathFrame(id: string): void {
    const now = performance.now();
    this.lastDeath.set(id, now);
    const start = this.lethalShot.get(id);
    if (start !== undefined && now - start < 2000) this.deathMs = Math.round(now - start);
    this.lethalShot.delete(id);
  }
  combatTiming(): string {
    return `buffer ${Math.round(this.interpDelayMs)} ms · hit ${this.hitMs ?? "–"} ms · kill ${this.killMs ?? "–"} ms · death frame ${this.deathMs ?? "–"} ms`;
  }
  private room: RoomClient | null;
  /** puts back the room hooks this battle wrapped (RoomClient outlives the match) */
  private restoreRoomHooks: (() => void) | null = null;
  private deathMark: { killerSlot: number; headshot: boolean } | null = null;
  private wasAlive = true;
  private lastState: PlayerState | null = null;
  private deathHold: { until: number; pos: Vec3 } | null = null;
  /** 18 equip pairs for BATTLE_RESPAWN_REQ (weapons from the respawn weapon change); null = legacy zero body. */
  private respawnEquip: { itemId: number; objectId: number }[] | null = null;
  /** equipped character per slot from RESPAWN 5138 (PlayerState.chara) */
  private charas = new Map<number, number>();
  private equipAskAt = 0;
  private pendingLocalDeath: KillEvent | null = null;
  private localDeathDelivered = false;
  private readonly serverHpCbs = new Set<(e: ServerHpEvent) => void>();
  private reconnecting = false;
  private battleEnded = false;
  private disposed = false;
  private readonly lifetime = new AbortController();

  /** Bot records originate in the server simulation. */
  private botSlots = new Set<number>();
  private reportedBots = new Set<number>();
  private lastHitBy = new Map<number, { by: number; weaponId: number }>();

  constructor(opts: BattleNetOptions) {
    this.link = new MatchLink(opts.session, opts.serverUrl);
    this.localId = slotId(opts.session.slot);
    // the first kill of the match must already find the weapon's name (the fetch used to start on that kill)
    loadWeaponNames();
    for (const r of opts.roster) this.roster.set(r.slot, r);
    this.sendIntervalMs = 1000 / (opts.sendHz ?? 25);
    this.fixedDelay = opts.interpDelayMs;
    this.link.onKillPreview = action => {
      if (action.slot !== this.link.session.slot && !(this.visibilityMask & (1 << action.slot))) return false;
      this.onActions([action]);
      return true;
    };
    this.link.onActions = (actions, _time, skipKill) => this.onActions(actions, skipKill);
    this.room = opts.room ?? null;
    if (this.room) {
      const room = this.room;
      let live = true; // a wrapper left linked under a later layer (Game's watchRespawnEquip, once per room) only passes through once disposed
      const prev = room.onDeath;
      const onDeath: NonNullable<RoomClient["onDeath"]> = (d) => {
        prev?.(d);
        if (!live) return;
        for (const v of d.victims) {
          const event = { killerId: d.killerSlot < 18 ? slotId(d.killerSlot) : null, victimId: slotId(v.slot), weapon: weaponName(d.weaponId), headshot: v.headshot, t: Date.now() };
          if (event.victimId !== this.localId) this.emitKill(event);
          else if (!this.localDeathDelivered) this.pendingLocalDeath = event;
        }
      };
      room.onDeath = onDeath;
      // Game sends the score before ENDBATTLE. Match can close before its richer
      // HP/death packet arrives. A preview alone does not update the victim's HP.
      const flushDeath = () => {
        this.battleEnded = true;
        this.lifetime.abort();
        const event = this.pendingLocalDeath;
        if (!event) return;
        this.pendingLocalDeath = null;
        this.localDeathDelivered = true;
        for (const cb of this.serverHpCbs) cb({ hp: 0, death: { killerId: event.killerId, headshot: event.headshot } });
        if (!this.lastKillAt.has(this.localId)) this.emitKill(event);
      };
      room.beforeBattleEnd = flushDeath;
      const prevAck = room.onRespawnAck;
      const onRespawnAck: NonNullable<RoomClient["onRespawnAck"]> = (a) => {
        prevAck?.(a);
        if (!live) return;
        if (a.chara) this.charas.set(a.slot, a.chara);
        console.info(`[net] equip slot ${a.slot}: chara ${a.chara}, primary ${a.weapons?.primary}`);
        const w = a.weapons?.primary || a.weapons?.secondary || a.weapons?.melee;
        if (w) this.loadoutWeapon.set(a.slot, w);
      };
      room.onRespawnAck = onRespawnAck;
      // only put back what is still ours: a layer chained on top of these keeps its own link
      this.restoreRoomHooks = () => {
        live = false;
        if (room.beforeBattleEnd === flushDeath) room.beforeBattleEnd = null;
        if (room.onDeath === onDeath) room.onDeath = prev;
        if (room.onRespawnAck === onRespawnAck) room.onRespawnAck = prevAck;
      };
    }
  }

  /** Registers on Server.Match (opcode 65 -> 66) and starts the interpolation ticker. */
  async connect(): Promise<void> {
    const t = await connectMatch(this.link.serverUrl, this.link.session, { signal: this.lifetime.signal });
    if (this.disposed) { t.close(); throw new Error("match start cancelled"); }
    this.link.transport = () => t;
    const prevClose = this.link.onClose;
    this.link.onClose = (why) => { prevClose?.(why); this.onLinkClosed(why); };
    this.link.onProtection = mask => { this.protectionMask = mask; };
    this.link.onVisibility = s=>{
      if(s.revision<=this.visibilityRevision)return;this.visibilityRevision=s.revision;
      const old=this.visibilityMask;this.visibilityMask=s.mask;
      for(let i=0;i<18;i++)if((old^s.mask)&(1<<i)){if(!(s.mask&(1<<i))){this.buffers.delete(i);this.movementStates.delete(i);}for(const cb of this.visibilityCbs)cb(slotId(i),!!(s.mask&(1<<i)));}
    };
    this.link.onCombat = s=>{
      const old=this.combatState;if(old&&(s.generation<old.generation||s.generation===old.generation&&s.revision<=old.revision))return;
      if(old?.generation!==s.generation){this.shotTimes.clear();this.combatPending=[];this.combatSeq=s.ack;}
      this.combatPending=this.combatPending.filter(p=>p.seq>s.ack);this.combatSeq=Math.max(this.combatSeq,s.ack);this.combatState=s;
      for(const cb of this.combatCbs)cb(this.projectCombat(s));
    };
    this.link.onCombatEvent = e => {
      if (e.kind === 'hit') {
        if (e.killed) this.confirmDeath(e.victim);
        const start = e.shotSeq && this.shotTimes.get(e.shotSeq);
        if (start !== undefined) {
          this.hitMs = Math.round(performance.now() - start);
          if (e.killed) {
            this.killMs = this.hitMs;
            const id = slotId(e.victim), frame = this.lastDeath.get(id);
            this.deathMs = undefined;
            if (frame !== undefined && frame >= start) this.deathMs = Math.round(frame - start);
            else this.lethalShot.set(id, start);
          }
        }
      }
      for (const cb of this.combatEventCbs) cb(e);
    };
    this.link.onProps = s => {
      const old=this.propState;if(old&&(s.round<old.round||s.round===old.round&&s.revision<=old.revision))return;
      this.propState=s;for(const cb of this.propStateCbs)cb(s);
    };
    this.link.onMovement = s => {
      if(s.slot!==this.link.session.slot&&!(this.visibilityMask&(1<<s.slot)))return;
      if ('sampledAt' in s && s.slot === this.link.session.slot) return;
      const previous = this.movementStates.get(s.slot);
      if (previous && (s.generation < previous.generation || s.generation === previous.generation && s.tick <= previous.tick)) return;
      if (previous && s.generation !== previous.generation) this.deathUntil.delete(s.slot);
      this.movementStates.set(s.slot, s);
      if (s.slot === this.link.session.slot && !('sampledAt' in s)) { this.motionBuffer.sample(performance.now(), previous ? s.tick - previous.tick : 3); for (const cb of this.movementCbs) cb(s); }
      else {
        const flags = s.state[6], crouch = !!(flags & 2), moving = Math.hypot(s.state[3], s.state[5]) > .1;
        const previousAction = this.movementActions.get(s.slot);
        const action = (previousAction?.action ?? 0) & ~(POSTURE_MASK | FLAG_MOVING | FLAG_AIRBORNE | FLAG_RUNNING);
        this.onActions([{ slot: s.slot, flags: Ev.PosRotation | Ev.ActionState, actionState: { action: action | (crouch ? POSTURE_CROUCH : 0) | (moving ? FLAG_MOVING : 0) | (!(flags & 1) ? FLAG_AIRBORNE : 0) | (!(flags & 4) ? FLAG_RUNNING : 0), value: previousAction?.value ?? 0, weaponFlag: previousAction?.weaponFlag ?? 0 }, posRot: { x: s.state[0], y: s.state[1] - (crouch ? PB_CAPSULE.halfHeightCrouch : PB_CAPSULE.halfHeightStand) - PB_CAPSULE.radius, z: s.state[2], yaw: s.yaw, pitch: s.pitch, area: 0 } }]);
      }
    };
    await this.link.open();
    this.ticker = setInterval(() => this.tick(), 1000 / 60);
  }

  /** the match runs on the server (/match): it owns players' HP and kills */
  readonly serverAuthoritative = true;
  onServerHp(cb: (e: ServerHpEvent) => void): () => void { this.serverHpCbs.add(cb); return () => this.serverHpCbs.delete(cb); }


  /** A dropped server link reconnects without moving the match simulation. */
  private onLinkClosed(why: string): void {
    if (this.disposed || this.battleEnded || this.reconnecting || !this.room || why.startsWith("1001")) return; // 1001 = match over
    // A transport EOF can race both the close code and the room result.
    setTimeout(() => {
      if (!this.disposed && !this.battleEnded && !this.reconnecting && !this.link.connected) this.startReconnect(why);
    }, 400);
  }

  /** Server-hosted match: the server is the host, so a dropped link is only ours. Link again with the same ticket; the server
   *  re-arms the slot from its last RESPAWN (serverMatch.ts attach). 4003 (kicked) / 4004 (left the battle) end it for good. */
  private startReconnect(why: string): void {
    if (/^400[345] /.test(why)) { console.warn(`[match] link closed for good: ${why}`); return; }
    this.motionBuffer = new MotionBuffer();
    this.reconnecting = true;this.combatPending=[];this.combatState=null;
    console.warn(`[match] link to the server lost (${why}); reconnecting`);
    const deadline = Date.now() + 60000;
    const attempt = async (): Promise<void> => {
      while (!this.disposed && !this.battleEnded && Date.now() < deadline) {
        try {
          const t = await connectMatch(this.link.serverUrl, this.link.session, { signal: this.lifetime.signal });
          if (this.disposed || this.battleEnded) { t.close(); return; }
          await this.link.reopen(() => t);
          console.warn("[match] back on the server match");
          return;
        } catch (e) {
          console.warn("[match] reconnect attempt failed:", (e as Error).message);
          if (/\(400[345] /.test((e as Error).message)) return;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    };
    attempt().finally(() => { this.reconnecting = false; });
  }

  /** Roster entry; a player who joined after the battle began is not in the start roster: read the live room slot. */
  private rosterEntry(slot: number): RosterEntry | undefined {
    if (this.botSlots.has(slot)) return { slot, name: botNameOfSlot(slot), team: (slot % 2) as Team };
    const known = this.roster.get(slot);
    if (known) return known;
    const s = this.room?.slots[slot];
    if (!s?.nick) return undefined;
    const e: RosterEntry = { slot, name: s.nick, team: (slot % 2) as Team };
    this.roster.set(slot, e);
    return e;
  }

  setRoster(roster: RosterEntry[]): void {
    this.roster.clear();
    for (const r of roster) this.roster.set(r.slot, r);
  }

  /** Called after BATTLE_RESPAWN: header respawn counter must match Slot.SpawnsCount. */
  setRespawnCount(n: number): void {
    this.pendingLocalDeath = null;
    this.localDeathDelivered = false;
    this.lastKillAt.delete(this.localId);
    this.link.respawn = n & 0xff;
  }

  private protectionMask = 0;
  remoteProtected(id: string): boolean {
    return !!(this.protectionMask & this.visibilityMask & (1 << Number(id.slice(4))));
  }
  private visibilityMask=(1<<18)-1;private visibilityRevision=0;
  private visibilityCbs=new Set<(id:string,visible:boolean)=>void>();
  onRemoteVisibility(cb:(id:string,visible:boolean)=>void):()=>void{this.visibilityCbs.add(cb);for(let i=0;i<18;i++)cb(slotId(i),!!(this.visibilityMask&(1<<i)));return()=>this.visibilityCbs.delete(cb);}
  private combatState:CombatState|null=null;
  private combatSeq=0;
  private combatPending:{seq:number;action:CombatAction}[]=[];
  private combatCbs=new Set<(s:CombatState)=>void>();
  private combatEventCbs=new Set<(e:CombatEvent)=>void>();
  onCombat(cb:(s:CombatState)=>void):()=>void{this.combatCbs.add(cb);if(this.combatState)cb(this.projectCombat(this.combatState));return()=>this.combatCbs.delete(cb);}
  onCombatEvent(cb:(e:CombatEvent)=>void):()=>void{this.combatEventCbs.add(cb);return()=>this.combatEventCbs.delete(cb);}
  sendCombat(action:CombatAction):number | undefined{
    const s=this.combatState;if(!s||this.combatPending.length>=128)return;
    const seq=++this.combatSeq;this.combatPending.push({seq,action});
    if (action.kind === 'fire') {
      const now = performance.now();
      const firedAt = this.link.clock.stamp(now);
      action = { kind: 'fire', yaw: action.yaw, pitch: action.pitch, heavy: action.heavy };
      if (firedAt !== undefined) {
        action.firedAt = firedAt;
        action.bufferMs = Math.max(20, Math.min(120, Math.round(this.interpDelayMs)));
      }
      this.shotTimes.set(seq, now);
      if (this.shotTimes.size > 128) this.shotTimes.delete(this.shotTimes.keys().next().value!);
    }
    this.link.sendRaw(encodeCombatRequest({slot:this.link.session.slot,generation:s.generation,seq,action}),true);
    return seq;
  }
  private projectCombat(s:CombatState):CombatState{
    const out={...s,items:s.items.map(i=>({...i}))};
    for(const p of this.combatPending){const a=p.action;if(a.kind==='switch')out.weapon=a.weapon;else if(a.kind==='reload')out.reloading=true;else if(a.kind==='fire'||a.kind==='throw'){const i=out.items.find(i=>i.weapon===out.weapon);if(i)i.ammo=Math.max(0,i.ammo-1);}}
    return out;
  }
  private propState: PropState | null = null;
  private propStateCbs = new Set<(state:PropState)=>void>();
  onProps(cb:(state:PropState)=>void):()=>void {this.propStateCbs.add(cb);if(this.propState)cb(this.propState);return()=>this.propStateCbs.delete(cb);}
  private movementCbs = new Set<(state: MovementState) => void>();
  private movementStates = new Map<number, MovementState | RemotePose>();
  private movementActions = new Map<number, NonNullable<ActionIn["actionState"]>>();
  onMovement(cb: (state: MovementState) => void): () => void {
    this.movementCbs.add(cb);
    const s = this.movementStates.get(this.link.session.slot); if (s && !('sampledAt' in s)) cb(s);
    return () => this.movementCbs.delete(cb);
  }
  sendMovement(bytes: Uint8Array): void { this.link.sendRaw(bytes); }

  sendState(s: PlayerState): void {
    const now = Date.now();
    // Instant respawn (coupon) flips alive back before any dead packet went out, so the killer never sees the death
    // mark (no kill report, no headshot banner). Keep sending the corpse state for DEATH_HOLD_MS after the death.
    if (this.deathHold && now < this.deathHold.until) s = { ...s, alive: false, hp: 0, pos: this.deathHold.pos };
    else this.deathHold = null;
    this.lastState = s;
    const events = this.pendingHits.length || this.pendingDrops.length || this.pendingPickups.length || this.pendingRadio.length
      || this.pendingObjectiveHits.length || this.pendingThrows.length || this.pendingDropped.size;
    if (now - this.lastSend < this.sendIntervalMs && !events) return;
    this.lastSend = now;
    if (s.alive && !this.wasAlive) this.onLocalRespawn();
    this.wasAlive = s.alive;
    const mark = !s.alive && this.deathMark ? ((this.deathMark.killerSlot + 1) & 0x7f) | (this.deathMark.headshot ? 0x80 : 0) : 0;
    const a = packState(s, mark);
    // one drop / pick-up / radio per record; a drop or pick-up record carries no WeaponSync (CheckDataFlags)
    const drop = this.pendingDrops.shift();
    const pickup = drop ? undefined : this.pendingPickups.shift();
    if (drop) a.drop = toDropInfo(drop, dropFlags(drop.slot, drop.death));
    if (pickup) a.pickup = toDropInfo(pickup, dropFlags(pickup.slot, false, pickup.idx));
    const radio = this.pendingRadio.shift();
    if (radio) a.radio = { id: radio.id, area: radio.area };
    const weaponId = s.weaponId ?? WEAPON_IDS[s.weapon] ?? 0;
    this.lastWeapon = s.weapon;
    if (!drop && !pickup && weaponId && (weaponId !== this.lastWeaponId || now - this.lastWeaponAt >= WEAPON_RESEND_MS)) {
      this.lastWeaponId = weaponId;
      this.lastWeaponAt = now;
      a.weapon = { weaponId };
    }
    if (this.pendingThrows.length) {
      a.grenades = this.pendingThrows.splice(0, 8).map((t) => ({
        idx: t.idx,
        g: { state: THROW_STATE[t.state], owner: this.link.session.slot, weaponId: t.weaponId, pos: t.pos, vel: t.vel },
      }));
    }
    if (this.pendingDropped.size) {
      a.dropped = [...this.pendingDropped.values()].slice(0, 8).map((d) => ({
        idx: d.idx,
        d: { pos: d.pos, ammo: d.ammo, extra: d.extra, reserve: d.reserve, resting: d.resting, flags: dropFlags(d.slot, d.death, d.idx),
          weaponId: d.weaponId, owner: this.link.session.slot },
      }));
      for (const d of a.dropped) this.pendingDropped.delete(d.idx);
    }
    if (this.pendingHits.length) {
      // The server applies hits on human and AI seats.
      a.hits = toHitInfos(this.pendingHits.splice(0), this.lastWeaponId, () => true);
      // the kill is reported when the victim's death mark arrives, maybe after a weapon swap: keep the weapon of the hit
      for (const h of a.hits) {
        this.lastHitBy.set(h.victimSlot, { by: this.link.session.slot, weaponId: h.weaponId });
      }
    }
    if (this.pendingObjectiveHits.length) {
      // the host's matchCore applies it to the object (sabotageDestroy -> 5166 -> 5167 bars); no death, no hit marker
      const objs = this.pendingObjectiveHits.splice(0, 16).map((h) => ({
        start: h.origin ?? h.point, end: h.point, victimSlot: h.objectId, damage: h.damage, part: 1, objectType: OBJECT_OBJECT,
        weaponId: Math.max(0, this.lastWeaponId),
      }));
      a.hits = [...(a.hits ?? []), ...objs];
    }
    this.link.send(a);
  }

  /** movement trace batches (net/moveTrace.ts) for the server's movement shadow */
  sendMoveTrace(bytes: Uint8Array): void {
    this.link.sendRaw(bytes);
  }

  sendObjectiveHit(objectId: number, damage: number, point: Vec3, origin?: Vec3): void {
    if(this.combatState)return;
    this.pendingObjectiveHits.push({ objectId, damage: Math.max(1, Math.min(2047, Math.round(damage))), point, origin });
  }

  sendHit(e: HitEvent): void {
    if(!this.combatState)this.pendingHits.push(e);
  }

  sendDrop(e: WeaponDropEvent): void {
    this.pendingDrops.push(e);
  }
  sendPickup(e: WeaponDropEvent): void {
    this.pendingPickups.push(e);
  }
  sendRadio(e: RadioEvent): void {
    this.pendingRadio.push(e);
  }
  sendThrow(e: ThrowEvent): void {
    if(!this.combatState)this.pendingThrows.push(e);
  }
  sendDropped(e: DroppedSyncEvent): void {
    if(this.combatState)return;
    this.pendingDropped.set(e.idx, e);
  }
  onRemoteThrow(cb: (e: ThrowEvent) => void): () => void { this.throwCbs.add(cb); return () => this.throwCbs.delete(cb); }
  onRemoteDropped(cb: (e: DroppedSyncEvent) => void): () => void { this.droppedCbs.add(cb); return () => this.droppedCbs.delete(cb); }
  onRemoteDrop(cb: (e: WeaponDropEvent) => void): () => void { this.dropCbs.add(cb); return () => this.dropCbs.delete(cb); }
  onRemotePickup(cb: (e: WeaponDropEvent) => void): () => void { this.pickupCbs.add(cb); return () => this.pickupCbs.delete(cb); }
  onRemoteRadio(cb: (e: RadioEvent) => void): () => void { this.radioCbs.add(cb); return () => this.radioCbs.delete(cb); }

  sendKill(e: KillEvent): void {
    if (e.victimId !== this.localId) return; // only the victim reports (see header)
    const killer = e.killerId ? idSlot(e.killerId) : -1;
    const mySlot = this.link.session.slot;
    if (killer < 0 || killer === mySlot) {
      this.room?.reportWorldDeath(weaponIdOfName(e.weapon)); // suicide: killer == victim
      return;
    }
    this.deathMark = { killerSlot: killer, headshot: e.headshot };
    this.deathHold = { until: Date.now() + DEATH_HOLD_MS, pos: this.lastState?.pos ?? [0, 0, 0] };
  }

  get weaponsFlag(): number | undefined {
    return this.room?.room?.weaponsFlag;
  }

  get stage(): number | undefined {
    return this.room?.room?.stage;
  }

  get watchRule(): number | undefined {
    return this.room?.room?.opts?.watchRuleFlag;
  }

  /** Weapons [primary, secondary, melee, throw, special] sent in the next RESPAWN_REQ (pairs 0..4). */
  setRespawnWeapons(weapons: { itemId: number; objectId: number }[], base?: { itemId: number; objectId: number }[]): void {
    const equip = Array.from({ length: 18 }, (_, i) => ({ ...(base?.[i] ?? { itemId: 0, objectId: 0 }) }));
    weapons.slice(0, 5).forEach((w, i) => (equip[i] = { itemId: w.itemId, objectId: w.objectId }));
    this.respawnEquip = equip;
  }

  private onLocalRespawn(): void {
    this.deathMark = null;
    this.room?.respawn(undefined, this.respawnEquip ?? undefined).then((n) => this.setRespawnCount(n)).catch((err) => console.warn("[battle] respawn", err));
  }

  onRemoteState(cb: (s: PlayerState) => void): () => void { this.stateCbs.add(cb); return () => this.stateCbs.delete(cb); }
  onRemoteHit(cb: (e: HitEvent) => void): () => void { this.hitCbs.add(cb); return () => this.hitCbs.delete(cb); }
  onRemoteKill(cb: (e: KillEvent) => void): () => void { this.killCbs.add(cb); return () => this.killCbs.delete(cb); }
  onRemoteLeave(cb: (id: string) => void): () => void { this.leaveCbs.add(cb); return () => this.leaveCbs.delete(cb); }

  // The kill can beat an older position/HP packet across transports. Discard pre-kill
  // samples and briefly reject stale HP. A new spawn generation takes precedence.
  private deathUntil = new Map<number, number>();
  private confirmDeath(slot: number): void {
    if (slot === this.link.session.slot) return;
    const buf = this.buffers.get(slot);
    const last = buf?.at(-1);
    if (buf && last?.s.alive) {
      buf.length = 0;
      buf.push({ at: Date.now(), s: { ...last.s, alive: false, hp: 0 } });
    }
    this.deathUntil.set(slot, Date.now() + 500);
  }

  /** last kill emitted per victim (ms): the same death arrives twice, see emitKill */
  private lastKillAt = new Map<string, number>();
  private missingImpact = new Set<string>();
  private impactCbs = new Set<(e: KillEvent) => void>();
  onLateImpact(cb: (e: KillEvent) => void): () => void {
    this.impactCbs.add(cb);
    return () => this.impactCbs.delete(cb);
  }

  /**
   * One kill to the game. The same death reaches us twice: the UDP death record (EVENTS_ACTION) and the Game server's
   * BATTLE_DEATH_ACK over TCP. Both used to be emitted, so every kill counted twice (the no-death streak jumped by 2:
   * Chain Killer on the 2nd-3rd kill, never Triple Kill; doubled kill-feed lines). A victim's death is emitted once
   * per 1.5 s window, far shorter than any respawn.
   */
  emitKill(e: KillEvent): void {
    const now = Date.now(), last = this.lastKillAt.get(e.victimId) ?? -Infinity;
    if (now - last < 1500) {
      // The room ACK may beat the richer match packet. Never score a second kill.
      if (e.impact && this.missingImpact.delete(e.victimId)) {
        for (const cb of this.impactCbs) cb(e);
      }
      return;
    }
    if (e.impact) this.missingImpact.delete(e.victimId);
    else this.missingImpact.add(e.victimId);
    this.lastKillAt.set(e.victimId, now);
    this.confirmDeath(Number(e.victimId.slice(4)));
    for (const cb of this.killCbs) cb(e);
  }

  /** Latest raw (non-interpolated) state per remote slot — handy for tests/debug. */
  latest(slot: number): PlayerState | undefined {
    const b = this.buffers.get(slot);
    return b?.[b.length - 1]?.s;
  }

  dispose(): void {
    this.disposed = true;
    this.lifetime.abort();
    this.restoreRoomHooks?.();
    this.restoreRoomHooks = null;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.link.close();
    this.visibilityCbs.clear();
    this.combatCbs.clear();this.combatEventCbs.clear();
    this.propStateCbs.clear();
    this.movementCbs.clear(); this.movementStates.clear(); this.movementActions.clear();
    this.stateCbs.clear();
    this.hitCbs.clear();
    this.serverHpCbs.clear();
    this.killCbs.clear();
    this.impactCbs.clear();
    this.missingImpact.clear();
    this.leaveCbs.clear();
    this.dropCbs.clear();
    this.pickupCbs.clear();
    this.radioCbs.clear();
    this.throwCbs.clear();
    this.droppedCbs.clear();
  }

  // ------------------------------------------------------------------ incoming

  private onActions(actions: ActionIn[], skipKill = false): void {
    const now = Date.now();
    const me = this.link.session.slot;
    for (const a of actions) {
      if(!a.dropped&&!a.grenade&&a.slot<18&&a.slot!==this.link.session.slot&&!(this.visibilityMask&(1<<a.slot)))continue;
      const movement = this.movementStates.get(a.slot);
      if (a.actionState) {
        this.movementActions.set(a.slot, a.actionState);
        if (movement) {
          const flags = movement.state[6], moving = Math.hypot(movement.state[3], movement.state[5]) > .1;
          a.actionState = { ...a.actionState, action: (a.actionState.action & ~(POSTURE_MASK | FLAG_MOVING | FLAG_AIRBORNE | FLAG_RUNNING))
            | (flags & 2 ? POSTURE_CROUCH : 0) | (moving ? FLAG_MOVING : 0) | (!(flags & 1) ? FLAG_AIRBORNE : 0) | (!(flags & 4) ? FLAG_RUNNING : 0) };
        }
      }
      if (a.posRot && movement) {
        const crouch = !!(movement.state[6] & 2);
        a.posRot = { x: movement.state[0], y: movement.state[1] - (crouch ? PB_CAPSULE.halfHeightCrouch : PB_CAPSULE.halfHeightStand) - PB_CAPSULE.radius, z: movement.state[2], yaw: movement.yaw, pitch: movement.pitch, area: a.posRot.area };
      }
      if (a.grenade || a.dropped) {
        this.objectRecord(a);
        continue;
      }
      if (a.actionState && a.slot !== me) {
        if (a.actionState.action & FLAG_BOT) this.botSlots.add(a.slot);
        else if (this.botSlots.delete(a.slot)) {
          this.buffers.delete(a.slot);
          this.reportedBots.delete(a.slot);
          this.roster.delete(a.slot);
        }
      }
      if (a.slot !== me && a.weaponId) {
        // the server's own WeaponSync (EVENTS_ACTION type 6: this flag alone, built from the RESPAWN loadout) is only a
        // fallback: the player's WeaponSync carries what is really in hand (picked-up weapons, skins)
        if (a.flags === Ev.WeaponSync) this.serverWeapon.set(a.slot, a.weaponId);
        else this.clientWeapon.set(a.slot, a.weaponId);
      }
      // the server-hosted match's HP sync of our own slot (EVENTS_ACTION type 2): the authoritative HP, and the death at 0
      if (a.slot === me && a.hp !== undefined && (a.flags === Ev.HpSync || a.flags === (Ev.HpSync | Ev.GetWeaponForHost))) {
        const k = a.death?.killerSlot;
        const ev: ServerHpEvent = { hp: a.hp, ...(a.death ? { impact: a.death, death: { killerId: k === undefined || k >= 18 ? null : slotId(k), headshot: a.death.deathType === CHARA_DEATH_HEADSHOT } } : {}) };
        if (ev.hp === 0 && ev.death) {
          this.pendingLocalDeath = null;
          this.localDeathDelivered = true;
        }
        for (const cb of this.serverHpCbs) cb(ev);
      }
      if (a.slot === me && !a.death && !a.hits) continue;
      if (a.death && !skipKill) {
        const killer = a.death.killerSlot;
        this.emitKill({ killerId: killer === 255 ? null : slotId(killer), victimId: slotId(a.slot), weapon: a.death.weaponId ? weaponName(a.death.weaponId) : "", impact: a.death, headshot: a.death.hitPart === PART_HEAD || a.death.deathType === CHARA_DEATH_HEADSHOT, t: now });
      }
      if (a.hits) {
        for (const h of a.hits) {
          if (h.objectType === OBJECT_OBJECT) {

            continue;
          }
          const { zone, helmetBlocked } = decodeHitPart(h.part);
          this.lastHitBy.set(h.victimSlot, { by: a.slot, weaponId: h.weaponId });
          const e: HitEvent = {
            attackerId: slotId(a.slot), victimId: slotId(h.victimSlot), weapon: weaponName(h.weaponId),
            zone, baseDamage: h.damage, helmetPenetrate: 0, falloff: 1,
            point: h.end as Vec3, t: now, helmetBlocked,
          };
          for (const cb of this.hitCbs) cb(e);
        }
      }
      if (a.slot !== this.link.session.slot) this.dropsAndRadio(a);
      if (a.posRot && now < (this.deathUntil.get(a.slot) ?? 0) && a.hp !== 0) a.hp = 0;
      if (a.slot !== this.link.session.slot && a.posRot && a.hp !== undefined) this.checkKillMark(a);
      if (!a.posRot || a.slot === this.link.session.slot) continue;
      const prev = this.latest(a.slot);
      const r = this.rosterEntry(a.slot);
      const act = a.actionState?.action ?? 0;
      const hp = a.hp ?? prev?.hp ?? 100;
      if (!hp && prev?.alive) this.deathUntil.set(a.slot, now + 500);
      const alive = hp > 0;
      const torso = TORSO_NAMES[(act >> TORSO_SHIFT) & TORSO_MASK] ?? "idle";
      const moving = (act & FLAG_MOVING) !== 0;
      const running = (act & FLAG_RUNNING) !== 0;
      // value/weaponFlag are the kill marker while dead (checkKillMark); only meaningful when alive.
      const value = a.actionState?.value ?? 0;
      const heldId = this.clientWeapon.get(a.slot) ?? this.serverWeapon.get(a.slot) ?? this.loadoutWeapon.get(a.slot);
      const s: PlayerState = {
        id: slotId(a.slot),
        name: r?.name ?? `slot ${a.slot}`,
        team: r?.team ?? ((a.slot % 2) as Team),
        pos: [a.posRot.x, a.posRot.y, a.posRot.z],
        vel: [0, 0, 0],
        yaw: a.posRot.yaw,
        pitch: a.posRot.pitch,
        crouch: (act & POSTURE_MASK) === POSTURE_CROUCH,
        firing: torso === "fire",
        torsoAction: torso,
        silencer: alive ? (act & FLAG_SILENCER) !== 0 : false,
        airborne: alive && (act & FLAG_AIRBORNE) !== 0,
        moving,
        running,
        moveDir: alive ? value & 0x0f : prev?.moveDir ?? 0,
        zoomType: alive ? (value >> 4) & 0x07 : prev?.zoomType ?? 0,
        heavy: alive && torso === "fire" && (value & VALUE_HEAVY) !== 0,
        hp,
        alive,
        weapon: heldId !== undefined ? weaponName(heldId) : prev?.weapon ?? "",
        weaponId: heldId ?? prev?.weaponId,
        weaponSlot: alive && a.actionState ? (a.actionState.weaponFlag >> 4) & 7 : prev?.weaponSlot,
        t: now,
        chara: this.charas.get(a.slot),
        ...(this.botSlots.has(a.slot) ? { bot: true } : {}),
      };
      if (prev) {
        const dt = Math.max(1, s.t - prev.t) / 1000;
        s.vel = [(s.pos[0] - prev.pos[0]) / dt, (s.pos[1] - prev.pos[1]) / dt, (s.pos[2] - prev.pos[2]) / dt];
      }
      // a slot that (re)appears: its 5138 may be older than this occupant (left and came back with another character /
      // equipment) or never reached us, so ask the server for what the slot wears now (3666 -> 3667 -> onRespawnAck)
      if (!this.buffers.has(a.slot) && !s.bot) this.room?.requestEquip?.(a.slot);
      const buf = this.buffers.get(a.slot) ?? [];
      // Interpolate motion within a life only. Never blend through death or respawn.
      if (prev && prev.alive !== alive) buf.length = 0;
      if (movement && 'sampledAt' in movement) {
        // Weapon and HP messages reuse the last pose. They must not reset its age.
        const last = buf.at(-1);
        s.vel = [movement.state[3], movement.state[4], movement.state[5]];
        if (last?.pose === movement) last.s = s;
        else {
          if (last?.pose?.generation !== movement.generation) buf.length = 0;
          const stamp = this.link.clock.stamp(performance.now());
          const age = stamp === undefined ? 0 : Math.max(0, (stamp - movement.sampledAt) | 0);
          // A refreshed clock estimate can shift relative to the preceding sample.
          const at = Math.max(buf.at(-1)?.at ?? -Infinity, now - age);
          buf.push({ at, s, pose: movement });
        }
      } else buf.push({ at: now, s });
      while (buf.length > 32) buf.shift();
      this.buffers.set(a.slot, buf);
      this.lastSeen.set(a.slot, now);
    }
  }

  /** SubHead.Grenade / DroppedWeapon record of another player (the owner is in the body, the record slot is the object index). */
  private objectRecord(a: ActionIn): void {
    const me = this.link.session.slot;
    if (a.grenade) {
      const g = a.grenade;
      const state = THROW_NAME(g.state);
      if (g.owner === me || !state) return;
      const e: ThrowEvent = { actorId: slotId(g.owner), idx: a.slot, state, weaponId: g.weaponId, pos: g.pos, vel: g.vel };
      for (const cb of this.throwCbs) cb(e);
    } else if (a.dropped) {
      const d = a.dropped;
      if (d.owner === me && !this.combatState) return;
      const f = parseDropFlags(d.flags);
      const e: DroppedSyncEvent = { actorId: slotId(d.owner), idx: a.slot, weaponId: d.weaponId, slot: f.slot, death: f.death,
        ammo: d.ammo, extra: d.extra, reserve: d.reserve, pos: d.pos, resting: d.resting };
      for (const cb of this.droppedCbs) cb(e);
    }
  }

  private dropsAndRadio(a: ActionIn): void {
    const id = slotId(a.slot);
    if (a.radio) for (const cb of this.radioCbs) cb({ actorId: id, id: a.radio.id, area: a.radio.area });
    const last = this.latest(a.slot);
    const pos = a.posRot ? ([a.posRot.x, a.posRot.y, a.posRot.z] as Vec3) : last?.pos;
    const yaw = a.posRot?.yaw ?? last?.yaw;
    if (a.drop) for (const cb of this.dropCbs) cb(fromDropInfo(id, a.drop, pos, yaw));
    if (a.pickup) for (const cb of this.pickupCbs) cb(fromDropInfo(id, a.pickup, pos, yaw));
  }

  /** Bot deaths are represented by marks; human kills arrive from the server. */
  private checkKillMark(a: ActionIn): void {
    if (a.hp! > 0) {
      this.reportedBots.delete(a.slot);
      return;
    }
    const v = a.actionState?.value ?? 0;
    if (!v) return;
    const killer = (v & 0x7f) - 1;
    // A repeated bot death snapshot supplements the authoritative death event for late receivers.
    if (this.botSlots.has(a.slot) || this.botSlots.has(killer)) { this.botKillMark(a.slot, killer, v); return; }

  }

  /** A dead-state record with a kill mark where the victim or the killer is an AI slot: one kill event per life of the victim. */
  private botKillMark(victim: number, killer: number, v: number): void {
    if (this.reportedBots.has(victim)) return;
    this.reportedBots.add(victim);
    const noKiller = killer < 0 || killer >= 18;
    const lh = this.lastHitBy.get(victim);
    const w = lh && lh.by === killer ? lh.weaponId : (this.clientWeapon.get(killer) ?? this.serverWeapon.get(killer) ?? 0);
    this.emitKill({
      killerId: noKiller ? null : slotId(killer), victimId: slotId(victim),
      weapon: noKiller ? "Queda" : w ? weaponName(w) : "", headshot: (v & 0x80) !== 0, t: Date.now(),
    });
  }

  private tick(): void {
    const now = Date.now();
    const renderAt = now - this.interpDelayMs;
    // Mirror the server's one-snapshot buffer and total rewind ceiling.
    const poseAt = now - remoteViewDelay(this.link.clock.rtt(performance.now()), this.interpDelayMs);
    // a player whose character we still do not know (5138 missed): ask again, every 3 s
    if (now - this.equipAskAt >= 3000) {
      this.equipAskAt = now;
      for (const slot of this.buffers.keys()) if (!this.charas.has(slot) && !this.botSlots.has(slot)) this.room?.requestEquip?.(slot);
    }
    for (const [slot, buf] of this.buffers) {
      if(!(this.visibilityMask&(1<<slot)))continue;
      // A remote leaves when the server says its slot left the battle (GIVEUPBATTLE / disconnect -> slot info below
      // LOAD). Silence alone is not a leave: a background tab (requestAnimationFrame paused), a hitch or a lost burst
      // used to drop the player after 5 s, and a 1v1 then ended as "no enemy left". Without room info (offline
      // tests) the 5 s silence rule stays.
      // An AI slot has no room seat (state below LOAD all along): it leaves only when its host goes quiet for good.
      const bot = this.botSlots.has(slot);
      const st = this.room?.slots[slot]?.state;
      const serverLeft = !bot && st !== undefined && st < SLOT_LOAD;
      const silent = now - (this.lastSeen.get(slot) ?? 0) > (bot ? BOT_SILENT_MS : 5000);
      if (serverLeft || (silent && (!this.room || bot))) {
        this.deathUntil.delete(slot);
        this.buffers.delete(slot);
        this.lastSeen.delete(slot);
        for (const cb of this.leaveCbs) cb(slotId(slot));
        continue;
      }
      if (!buf.length) continue;
      const s = interpolate(buf, buf.at(-1)?.pose ? poseAt : renderAt);
      for (const cb of this.stateCbs) cb(s);
    }
  }
}

/** roomClient.ts slotStateName: 14 LOAD .. 19 BATTLE = in the match */
const SLOT_LOAD = 14;

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
function lerpAngle(a: number, b: number, t: number): number {
  let d = (b - a) % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d < -Math.PI) d += 2 * Math.PI;
  return a + d * t;
}

/** Linear interpolation between the two snapshots around `at`; short extrapolation (<=150 ms) past the last. */
export function interpolate(buf: Snapshot[], at: number): PlayerState {
  let i = buf.length - 1;
  while (i > 0 && buf[i - 1].at > at) i--;
  const b = buf[i];
  const a = i > 0 ? buf[i - 1] : b;
  if (a === b || at >= b.at) {
    const ex = Math.min(150, Math.max(0, at - b.at)) / 1000;
    if (!ex || !b.s.alive || a.s.alive !== b.s.alive) return b.s;
    let v = b.s.vel;
    // Queued snapshots can arrive in the same millisecond. Their last pair's
    // apparent velocity would fling the player across the map during the next gap.
    // Use a wider sample only for bursts, preserving the server's interpolation delay.
    if (!b.pose && a !== b && b.at - a.at < 16) {
      let j = i - 1;
      while (j > 0 && b.at - buf[j].at < 50 && buf[j - 1].s.alive === b.s.alive) j--;
      const start = buf[j];
      const dt = (b.at - start.at) / 1000;
      if (dt < 0.016 || dt > 0.25) return b.s;
      v = [(b.s.pos[0] - start.s.pos[0]) / dt, (b.s.pos[1] - start.s.pos[1]) / dt, (b.s.pos[2] - start.s.pos[2]) / dt];
    }
    return { ...b.s, pos: [b.s.pos[0] + v[0] * ex, b.s.pos[1] + v[1] * ex, b.s.pos[2] + v[2] * ex] };
  }
  const t = Math.min(1, Math.max(0, (at - a.at) / Math.max(1, b.at - a.at)));
  return {
    ...b.s,
    pos: [lerp(a.s.pos[0], b.s.pos[0], t), lerp(a.s.pos[1], b.s.pos[1], t), lerp(a.s.pos[2], b.s.pos[2], t)],
    yaw: lerpAngle(a.s.yaw, b.s.yaw, t),
    pitch: lerp(a.s.pitch, b.s.pitch, t),
  };
}

function toDropInfo(e: WeaponDropEvent, flags: number): WeaponDropInfo {
  return { ammo: e.ammo, extra: e.extra, reserve: e.reserve, flags, weaponId: e.weaponId };
}
function fromDropInfo(actorId: string, d: WeaponDropInfo, pos?: Vec3, yaw?: number): WeaponDropEvent {
  const f = parseDropFlags(d.flags);
  return { actorId, weaponId: d.weaponId, slot: f.slot, death: f.death, idx: f.idx, ammo: d.ammo, extra: d.extra, reserve: d.reserve, pos, yaw };
}
