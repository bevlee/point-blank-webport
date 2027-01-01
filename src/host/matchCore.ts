import { dropFlags, PB_DROP } from '../gameplay/pbDrop.ts';
import type { PbItemEffects } from "../weapons/types.ts";
// Server.Match ported to TypeScript, executed by the backend once per running battle.
// It reads and writes the original match datagrams; a connection ID stands in for an IPEndPoint.
//
// Ported 1:1 (C# source in brackets):
//   receive                  MatchManager.OnReceiveData + MatchClient.BeginReceive / ReadPacket
//   decrypt / baseWriteCode  AllUtils.GetDecryptedData / TryDecryptUdp121GameData / BaseWriteCode, Udp121Cipher
//   register / unregister    ProcessUnregister_65 / _67, RoomModel.AddPlayer / RemovePlayer, RoomsManager
//   pvp                      ProcessPVPPacket -> WritePlayerActionData -> Method0 (every UdpGameEvent, same order)
//   ping                     ProcessPingPacket (echo)
//   damage                   DamageManager.SimpleDeath / BoomDeath / SabotageDestroy, AssistManager
//   events                   PROTOCOL_EVENTS_ACTION.GET_CODE (ObjectHitInfo types 1-6: hp, death, objects, weapon)
//   objects                  RoomModel.SyncInfo / RoundResetRoomF1 / S1, ObjectModel anims (MapStructure.xml data)
//   Game -> Match sync       RespawnSync.Load, RemovePlayerSync.Load, MatchRoundSync.Load (fed by the host tab from the
//                            Game server: RESPAWN_ACK 5138 etc.)
//   Match -> Game sync       SendMatchInfo.* (death, bomb, hit marker, sabotage, ping, portal) -> CoreOut.game
// Not in Server.Match: AntiScript on with the web's item table,
// the weapon of a hit / WeaponSync held to the slot's RESPAWN loadout, a fire rate cap, strikes (MatchCore).
// Not ported: the AI/bot paths (opcode 4 PVE, 131/132, WriteBotActionData / Method1, PROTOCOL_BOTS_ACTION): the web
// build uses ordinary internally generated slot records for serverBots.ts; those original AI datagrams are dropped.
import { bitwiseDecrypt, bitwiseEncrypt } from "../net/bitwise.ts";
import { fromHalf, toHalf, decodeActions, encodeDropped } from "../net/matchUdp.ts";
import { PacketWriter } from "../net/packet.ts";
import { BAREFIST_ID } from "../game/respawnSelect.ts";
import { weaponBase } from "../lobby/equipment/variants.ts";
import { BODY, EYE, GROSS_MISS, MOVE_LIMITS, PositionTrack, missOnTrail, rewindWindow, type V3 } from "./lagComp.ts";
import type { MapGeometry } from "./mapGeometry.ts";

// ------------------------------------------------------------------ enums (Server.Match/Data/Enums, Plugin.Core/Enums)

/** UdpGameEvent */
export const Ev = {
  ActionState: 0x100, Animation: 0x2, PosRotation: 0x08000000, SoundPosRotation: 0x00800000, UseObject: 0x4,
  ActionForObjectSync: 0x10, RadioChat: 0x20, WeaponSync: 0x04000000, WeaponRecoil: 0x80, HpSync: 0x8,
  Suicide: 0x00100000, MissionData: 0x800, RetriveDataForClient: 0x1000, SeizeDataForClient: 0x8000,
  DropWeapon: 0x00400000, GetWeaponForClient: 0x01000000, FireData: 0x02000000, CharaFireNHitData: 0x400,
  HitData: 0x00020000, GrenadeHit: 0x10000000, GetWeaponForHost: 0x200, FireDataOnObject: 0x40000000,
  FireNHitDataOnObject: 0x2000, BattleRoyalItem: 0x40, DirectPickUp: 0x4000,
} as const;

/** UdpSubHead */
const Sub = {
  User: 0, Grenade: 1, DroppedWeapon: 2, ObjectStatic: 3, ObjectMove: 4, ObjectAnim: 6, StageInfoChara: 8,
  StageInfoObjectStatic: 9, StageInfoObjectAnim: 12, StageInfoObjectControl: 13,
} as const;

const WeaponSyncType = { Primary: 0, Secondary: 16, Melee: 32, Explosive: 48, Special: 64, Mission: 80, Dual: 128, Ext: 144 } as const;
const ActionFlag = { Unk2048: 2048, Unk4096: 4096 } as const;
const CharaMoves = { HeliInMove: 16, HeliUnknown: 32, HeliLeave: 64, HeliStopped: 128 } as const;
const BombFlag = { Start: 1, Stop: 2, Defuse: 4 } as const;
export const CharaHitPart = { UNK: 0, ALL: 1, HEAD: 14 } as const;
export const CharaDeath = {
  UNK: 0, DEFAULT: 1, BOOM: 2, HEADSHOT: 3, FALLING_DEATH: 4, OBJECT_EXPLOSION: 5, FAST_OBJECT: 6, POISON: 7,
  TRAMPLED: 8, HOWL: 9, MEDICAL_KIT: 10,
} as const;
const HitType = { Normal: 0, HeadshotCritical: 1, HeadshotProtection: 2, HelmetProtection: 3 } as const;
const ObjectType = { Nothing: 0, User: 1, UserObject: 2, Object: 3 } as const;
const RoomCondition = { DeathMatch: 4, Bomb: 8, Destroy: 12, Defense: 20, FreeForAll: 24, Boss: 28 } as const;
const MapRules = { HeadHunter: 32, Chaos: 80 } as const;
const ClassDino = 19;
const Team = { FR: 0, CT: 1, DRAW: 2 } as const;

/** Enum.HasFlag */
const has = (v: number, f: number) => ((v >>> 0) & f) === f;

// ------------------------------------------------------------------ config (server/runtime/Config/Settings.ini)

export interface MatchConfig {
  udpVersion: string;
  /** (a) AllUtils.ValidateHitData / ValidateGrenadeHit: damage and range of every hit against itemStats */
  antiScript: boolean;
  /** (b) a hit's / WeaponSync's weapon must be one the slot's last RespawnSync gave it (or it picked up since) */
  checkLoadout: boolean;
  /** (c) hits of one weapon over its own fire rate (+ FIRE_RATE_SLACK) are dropped */
  fireRateCap: boolean;
  /** (d) [RECRIADO] a server-applied hit (ObjectType.User) must start at the shooter's eye, land on the victim where the
   * shooter could have seen it (lag compensated) and cross no wall the client's bullet could not (map collision) */
  hitGeometry: boolean;
  /** (e) [RECRIADO] a slot's reported position is held to the run speed (clamped before it is stored or relayed) and may not
   * pass through the map's walls */
  moveCheck: boolean;
  /** (f) [RECRIADO] a plant / defuse hold (MissionData) is timed on the server clock only (the C# server also took the packet's
   * own time) and restarts when the slot leaves the site, changes side or stops sending the hold for MISSION_GAP_MS */
  missionServerClock: boolean;
  /** (g) [RECRIADO] a pick-up takes one weapon that lies near the slot (DropWeapon + DroppedWeapon sync), each weapon once */
  pickupCheck: boolean;
  /** (h) [RECRIADO] relayed life values are the match's own; only the slot itself and a watching (dead) receiver get the
   *  number, the others alive (full) / dead (0). A self-inflicted death goes to the last enemy who hit within SUICIDE_CREDIT_MS */
  serverHp: boolean;
  /** (i) [RECRIADO] a throwable is the sender's own explosive, at most THROWS_PER_LIFE a life, and a blast hit (explosive
   *  item) is one of its thrown grenades going off: at its explode record's point, or within GRENADE_REACH of the throw,
   *  one point and one moment per grenade */
  grenadeCheck: boolean;
  /** hard rejections (a) / (b) / (d) / (e) / a record for another slot within STRIKE_WINDOW_MS before the guest is dropped; 0 = never */
  strikeLimit: number;
  useMaxAmmoInDrop: boolean;
  maxDropWpnCount: number;
  useHitMarker: boolean;
  sendPingSync: boolean;
  sendFailMsg: boolean;
  plantDuration: number;
  defuseDuration: number;
  /** Clube da Luta (room stage KNUCKLE_STAGE): a slot's loadout is the bare fist (+ special), nothing else (loadoutOf) */
  barefistOnly?: boolean;
}

/** Settings.ini [Others]/[Internal] as deployed (server/runtime/Config/Settings.ini), except the anti-cheat: the deployed
 * file has AntiScript = False (the PB client was trusted, it had its own anticheat); in the web client
 * is untrusted, so (a)-(c) are on. */
export const DEFAULT_CONFIG: MatchConfig = {
  udpVersion: "-31247.1733",
  antiScript: true,
  checkLoadout: true,
  fireRateCap: true,
  hitGeometry: true,
  moveCheck: true,
  missionServerClock: true,
  pickupCheck: true,
  serverHp: true,
  grenadeCheck: true,
  strikeLimit: 30,
  useMaxAmmoInDrop: false,
  maxDropWpnCount: 25,
  useHitMarker: false,
  sendPingSync: true,
  sendFailMsg: true,
  // Cross exe 0x5845d0 / 0x584600: 5 s / 7 s (3 s / 5 s with the speed kit, see c4SpeedKit); the C# Settings.ini had 5.5 / 7.1
  plantDuration: 5,
  defuseDuration: 7,
};

// ------------------------------------------------------------------ anti-cheat limits (not in Server.Match)

/** pef-2017 Character SWAT_Male Body DamageRate: the highest non-head part rate a web hit carries (PB_CHARA.damageRate) */
const PART_RATE_MAX = 1.2;
/** bullet damage coupon 1600078, +10 % (src/game/loadout.ts BATTLE_COUPONS, [INFERIDO] there) */
const DAMAGE_UP_MAX = 0.1;
const HEADSHOT_MULTIPLIER = 1.5;
/** [RECRIADO] the web balance the shooter's client applies (src/game/damage.ts ZoneMultiplier; src/host/test checks they match):
 * the caps of a server-applied (ObjectType.User) hit, per web part 1 torso / 2 limb */
export const ZONE_MULTIPLIER = { head: HEADSHOT_MULTIPLIER, torso: 1, limb: 0.8 } as const;
/** best three titles' Fire_Speed (DesignationValue.pef: -0.004, -0.003, -0.003 s) and GetFireDelay's floor (0x616020) */
const FIRE_SPEED_TITLE_MAX = 0.01;
const FIRE_DELAY_MIN = 0.06;
/** [RECRIADO] the original never checks the fire rate: 15 % over the item's own, counted over a sliding 1 s window */
const FIRE_RATE_SLACK = 0.15;
const FIRE_WINDOW_MS = 1000;
/** [RECRIADO] strikes older than this are forgotten; one log line per slot and reason every WARN_EVERY_MS */
const STRIKE_WINDOW_MS = 60000;
const WARN_EVERY_MS = 5000;
/** [RECRIADO] a melee hit is measured eye -> contact point, the client's sweep is a shape cast: this much past the item's Range */
const MELEE_RANGE_SLACK = 1;
/** [RECRIADO] a respawn lands within this of a spawn point's feet (m, horizontal / vertical): the client spawns on the point
 *  itself (game.ts pickSpawn), a few state packets of walking later still count */
const SPAWN_REACH = 2.5, SPAWN_REACH_Y = 2.5;
/** [RECRIADO] off any spawn point, a respawn's position may still be this close to where the slot was (m): the packets sent
 *  before the client's own teleport */
const SPAWN_STEP = 3;
/** [RECRIADO] [INFERIDO] a hit on an objective lands within this of its props.json position (m; a tank / generator is a few
 *  metres across, the client sends the centre of its bounds) and its wall test stops this short of the hit point (m) */
const OBJECTIVE_REACH = 8, OBJECTIVE_WALL_TRIM = 3;
/** [RECRIADO] a pick-up's slot is within this of the weapon (m; the client takes it within pbDrop.ts pickupRadius 1 m); a
 *  dropped weapon's sync may move it this far from where it was dropped (m: a throw forward and a fall); drops remembered */
const PICKUP_REACH = 3, DROP_DRIFT = 15, DROPS_KEPT = 64;
/** [RECRIADO] a self-inflicted death this soon after an enemy's hit is that enemy's kill (ms) */
export const SUICIDE_CREDIT_MS = 3000;
/** GrenadeState (matchUdp.ts) */
const GRENADE_FLY = 1, GRENADE_EXPLODE = 2;
/** [RECRIADO] [INFERIDO] a throwable goes off within this of where it was thrown (m: a throw + bounces) and this long after it
 *  (ms: a C5 / mine waits for its trigger); one blast's hits share a point (m) and a moment (ms); throwables remembered */
const GRENADE_REACH = 60, GRENADE_LIFE_MS = 120000, BLAST_MATCH = 1.5, BLAST_WINDOW_MS = 1000, GRENADES_KEPT = 64;
/** [RECRIADO] metres taken off a hit's eye -> point distance before its falloff bound (rounding, the muzzle / camera offset) */
const FALLOFF_DIST_SLACK = 0.5;
/** [RECRIADO] a hold with no MissionData for this long is released (state packets come every ~40 ms) */
const MISSION_GAP_MS = 500;
/** [RECRIADO] float rounding and the eye / muzzle offset for a ranged item's Range (m and fraction) */
const RANGE_SLACK = 0.5, RANGE_SLACK_RATE = 0.02;
/** [RECRIADO] the shooter's own position this far back may hold the eye a shot starts at (ms): the hit rides the next 25 Hz packet */
const SHOOTER_WINDOW_MS = 400;
/** [RECRIADO] the body centre above the feet the wall test of a move runs at (PB_CAPSULE: radius 0.39 + half height 0.325) */
const MOVE_PROBE_Y = 0.7;
/** [RECRIADO] consecutive moves through a wall held back before the position is taken anyway (and struck): a false positive
 * must not freeze an honest player for good */
const WALL_HOLD_MAX = 8;
/** [RECRIADO] a UseObject with a helicopter flag frees the rider's movement this long (it moves with the vehicle) */
const VEHICLE_FREE_MS = 3000;

// ------------------------------------------------------------------ static data (CharaHealth.xml, MapStructure.xml)

export interface AnimData { id: number; duration: number; next: number; otherObj: number; otherAnim: number }
export interface ObjectData { id: number; life: number; animation: number; needSync: boolean; anims?: AnimData[]; effects?: { id: number; life: number }[] }
export interface MapData { objects: ObjectData[]; bombs: [number, number, number][] }
/** One item for the anti-cheat (pb-extract-tools match-data.mjs: ItemStatistics.xml + the pef the web client plays with). */
export interface ItemStat {
  /** ItemStatistics.xml Damage: what Server.Match's ValidateHitData reads */
  damage: number;
  /** highest base a hit of the item carries in the web client (pef Damage / AttackDamageA1..B2); absent = damage */
  damageMax?: number;
  /** max(ItemStatistics Range, pef Range), m */
  range: number;
  /** shortest time between two shots / swings / throws, s (pef FireDelay; a blade's fastest button) */
  fireDelay: number;
  /** most hits one shot lands on one victim (pellets, DualSMG, 2nd blade, blast head + body); absent = 1 */
  hits?: number;
  /** one shot may hit several victims (sniper line, blast): the rate is counted per victim */
  multi?: boolean;
  /** Bomb Mission C4: the room hands it out, never the RESPAWN */
  mission?: boolean;
  /** Extension2: the item the extension key swaps this one for in hand */
  alt?: number;
  /** pef DPD_Rate: distance falloff slope (_CalcDistanceRate 0x540690); absent = none */
  dpdRate?: number;
}
/** pb-extract-tools match-data.mjs output (src/host/data/matchData.json). itemStats / weaponGroup / propBlast / defaultLoadout:
 * the anti-cheat. */
export interface MatchData {
  charaHp: Record<string, number>;
  maps: Record<string, MapData>;
  itemStats?: Record<string, ItemStat>;
  /** item id -> the id its hits may carry instead: the client names a hit's weapon by name (src/net/battle.ts
   * weaponIdOfName: WEAPON_IDS, then the first weapons.json id with that name) */
  weaponGroup?: Record<string, number>;
  /** map id -> damage of its strongest exploding prop (car / drum): the web sends that blast as a hit of the breaker's weapon */
  propBlast?: Record<string, number>;
  /** what WeaponSystem.setLoadout puts in a slot the RESPAWN left at 0; the melee one also replaces a spent Ballistic Knife */
  defaultLoadout?: { primary?: number; secondary?: number; melee?: number; explosive?: number };
}

// ------------------------------------------------------------------ Half3 (SharpDX Half raw bits)

export interface Half3 { x: number; y: number; z: number }
const HALF0: Half3 = { x: 0, y: 0, z: 0 };
const vec = (h: Half3): [number, number, number] => [fromHalf(h.x), fromHalf(h.y), fromHalf(h.z)];
const half3 = (x: number, y: number, z: number): Half3 => ({ x: toHalf(x), y: toHalf(y), z: toHalf(z) });
const halfSub = (a: Half3, b: Half3): Half3 => { const p = vec(a), q = vec(b); return half3(p[0] - q[0], p[1] - q[1], p[2] - q[2]); };
const dist = (a: [number, number, number], b: [number, number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// ------------------------------------------------------------------ SyncClientPacket (reads past the end give 0 / empty)

class SyncReader {
  pos = 0;
  readonly d: Uint8Array;
  private readonly v: DataView;
  constructor(d: Uint8Array) {
    this.d = d;
    this.v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  }
  get remaining(): number { return this.d.length - this.pos; }
  private can(n: number): boolean { return this.remaining >= n; }
  c(): number { return this.can(1) ? this.d[this.pos++] : 0; }
  h(): number { if (!this.can(2)) return 0; const x = this.v.getInt16(this.pos, true); this.pos += 2; return x; }
  uh(): number { if (!this.can(2)) return 0; const x = this.v.getUint16(this.pos, true); this.pos += 2; return x; }
  /** ReadUH(out Exception) */
  uhEx(): number | null { return this.can(2) ? this.uh() : null; }
  d32(): number { if (!this.can(4)) return 0; const x = this.v.getInt32(this.pos, true); this.pos += 4; return x; }
  ud(): number { if (!this.can(4)) return 0; const x = this.v.getUint32(this.pos, true); this.pos += 4; return x; }
  t(): number { if (!this.can(4)) return 0; const x = this.v.getFloat32(this.pos, true); this.pos += 4; return x; }
  b(n: number): Uint8Array { if (n <= 0 || !this.can(n)) return new Uint8Array(0); const x = this.d.slice(this.pos, this.pos + n); this.pos += n; return x; }
  advance(n: number): void { if (n < 0 || !this.can(n)) return; this.pos += n; }
  /** ReadUHV: three raw halves */
  uhv(): Half3 { if (!this.can(6)) return { ...HALF0 }; return { x: this.uh(), y: this.uh(), z: this.uh() }; }
  /** ReadTV: three floats, stored as Half3 (the server keeps them at half precision) */
  tv(): Half3 { if (!this.can(12)) return { ...HALF0 }; return half3(this.t(), this.t(), this.t()); }
}

const writeHV = (w: PacketWriter, h: Half3) => w.writeH(h.x).writeH(h.y).writeH(h.z);
const writeTV = (w: PacketWriter, h: Half3) => { const p = vec(h); return w.writeT(p[0]).writeT(p[1]).writeT(p[2]); };

// ------------------------------------------------------------------ ComDiv / AllUtils helpers

/** ComDiv.GetIdStatics */
export function idStatics(id: number, type: number): number {
  switch (type) {
    case 1: return Math.trunc(id / 100000);
    case 2: return Math.trunc((id % 100000) / 1000);
    case 3: return id % 1000;
    case 4: return Math.trunc((id % 10000000) / 100000);
    case 5: return Math.trunc(id / 1000);
    default: return 0;
  }
}
const hitType = (i: number) => i & 3;
const hitPart = (i: number) => (i >>> 11) & 63;
/** [RECRIADO] the web client's HitData part: 1 / 2 / 14 plus its helmet-pop bit 0x20 (src/net/battle.ts PART_HELMET_BIT) */
const webHitPart = (i: number) => hitPart(i) & 0x1f;
const hitDamageBot = (i: number) => i >>> 20;
const hitDamageNormal = (i: number) => i >>> 21;
const hitHelmet = (i: number) => (i >>> 17) & 7;
const charaDeathOf = (i: number) => i & 15;
const killerIdOf = (i: number) => (i >>> 11) & 511;
const objectTypeOf = (i: number) => (i >>> 10) & 1;
const roomInfo = (uid: number, type: number) => (type === 0 ? uid & 0xfff : type === 1 ? (uid >>> 12) & 0xff : type === 2 ? (uid >>> 20) & 0xfff : 0);
const seedInfo = (seed: number, type: number) => roomInfo(seed, type);
/** AllUtils.ItemClassified: ClassType -> ItemClass (1 primary, 2 secondary, 3 melee, 4 explosive, 5 special, 0 unknown) */
function itemClassified(cls: number): number {
  switch (cls) {
    case 1: case 15: case 23: return 3; // Knife, DualKnife, Knuckle -> Melee
    case 2: case 13: case 14: return 2; // HandGun, CIC, DualHandGun -> Secondary
    case 3: case 4: case 18: case 5: case 6: case 35: case 10: return 1; // Assault, SMG, DualSMG, Sniper, Shotgun, DualShotgun, MG
    case 7: return 4; // ThrowingGrenade -> Explosive
    case 8: return 5; // ThrowingSpecial -> Special
    default: return 0; // Dino and the rest: Unknown
  }
}

// ------------------------------------------------------------------ models

interface AnimModel { id: number; duration: number; nextAnim: number; otherObj: number; otherAnim: number }

class ObjectModel {
  id = 0;
  life = 0;
  animation = 0;
  ultraSync = 0;
  updateId = 1;
  needSync: boolean;
  destroyable = false;
  noInstaSync = false;
  animations: AnimModel[] | null;
  effects: { id: number; life: number }[] = [];
  constructor(needSync: boolean) {
    this.needSync = needSync;
    this.animations = needSync ? [] : null;
  }
  checkDestroyState(life: number): number {
    for (let i = this.effects.length - 1; i > -1; --i) if (this.effects[i].life >= life) return this.effects[i].id;
    return 0;
  }
  getRandomAnimation(core: MatchCore, room: RoomModel, obj: ObjectInfo): number {
    if (this.animations && this.animations.length > 0) {
      const a = this.animations[Math.floor(core.random() * this.animations.length)];
      obj.animation = a;
      obj.useDate = core.now();
      if (a.otherObj > 0) this.getAnim(core, a.otherAnim, 0, 0, room.objects[a.otherObj]);
      return a.id;
    }
    obj.animation = null;
    return 255;
  }
  getAnim(core: MatchCore, animId: number, time: number, duration: number, obj: ObjectInfo | undefined): void {
    if (animId === 255 || !obj || !obj.model || !obj.model.animations || obj.model.animations.length === 0) return;
    for (const a of obj.model.animations) {
      if (a.id === animId) {
        obj.animation = a;
        time -= duration;
        obj.useDate = core.now() - time * 1000;
        break;
      }
    }
  }
}

class ObjectInfo {
  id: number;
  life = 100;
  destroyState = 0;
  animation: AnimModel | null = null;
  /** ms; 0 = DateTime default */
  useDate = 0;
  model: ObjectModel | null = null;
  constructor(id: number) { this.id = id; }
}

interface MapModel { id: number; objects: ObjectModel[]; bombs: { position: Half3; everyWhere: boolean }[] }

interface Equipment { wpnPrimary: number; wpnSecondary: number; wpnMelee: number; wpnExplosive: number; wpnSpecial: number; accessory: number }

export class PlayerModel {
  protectedUntil=0;
  combatEffects:PbItemEffects={};
  helmetDefense=0;

  slot: number;
  team: number;
  life = 100;
  maxLife = 100;
  playerIdByUser = -2;
  playerIdByServer = -1;
  respawnByUser = -2;
  respawnByServer = -1;
  ping = 5;
  latency = 0;
  weaponId = 0;
  accessory = 0;
  extensions = 0;
  plantDuration = 0;
  defuseDuration = 0;
  c4Time = 0;
  position: Half3 = { ...HALF0 };
  /** the IPEndPoint: the peer id this slot registered from */
  client: string | null = null;
  startTime = 0;
  lastPing = 0;
  lastDie = 0;
  c4First = 0;
  /** last MissionData of the running hold (server clock, missionServerClock) */
  c4Last = 0;
  equip: Equipment | null = null;
  /**items the slot may use, from its last full RespawnSync + legal pick-ups; null = no RespawnSync (an AI seat) */
  loadout: Set<number> | null = null;
  /** RespawnSyncIn.titleFx of the last full RespawnSync; null = unknown (no falloff bound) */
  titleFx: { dpd: number; range: number } | null = null;
  /** throwables thrown since the last full RespawnSync (grenadeCheck) */
  throws = 0;
  /** (h) the last enemy hit on this slot (a User hit the match applied): slot (-1 = none), when, with what */
  lastHitBy = -1;
  lastHitAt = 0;
  lastHitWeapon = 0;
  weaponClass = 0;
  /** [RECRIADO] relayed positions + movement budget (lagComp.ts): the hit checks and the speed / wall limits */
  track = new PositionTrack();
  /** consecutive moves held back at a wall (WALL_HOLD_MAX) */
  wallHolds = 0;
  /** until then the slot rides a vehicle: no movement limits */
  vehicleUntil = 0;
  dead = true;
  neverRespawn = true;
  integrity = true;
  immortal = false;
  constructor(slot: number) {
    this.slot = slot;
    this.team = slot % 2;
  }
  compareIp(peer: string | null): boolean { return this.client !== null && peer !== null && this.client === peer; }
  respawnIsValid(): boolean { return this.respawnByServer === this.respawnByUser; }
  accountIdIsValid(): boolean { return this.playerIdByServer === this.playerIdByUser; }
  checkLifeValue(): void { if (this.life > this.maxLife) this.life = this.maxLife; }
  resetAllInfos(cfg: MatchConfig): void {
    this.client = null;
    this.startTime = 0;
    this.playerIdByUser = -2;
    this.playerIdByServer = -1;
    this.integrity = true;
    this.resetBattleInfos(cfg);
  }
  resetBattleInfos(cfg: MatchConfig): void {
    this.respawnByUser = -2;
    this.respawnByServer = -1;
    this.immortal = false;
    this.dead = true;
    this.neverRespawn = true;
    this.weaponId = 0;
    this.accessory = 0;
    this.extensions = 0;
    this.weaponClass = 0;
    this.lastPing = 0;
    this.lastDie = 0;
    this.c4First = 0;
    this.c4Time = 0;
    this.c4Last = 0;
    this.position = { ...HALF0 };
    this.track = new PositionTrack();
    this.wallHolds = 0;
    this.vehicleUntil = 0;
    this.life = 100;
    this.maxLife = 100;
    this.ping = 5;
    this.latency = 0;
    this.plantDuration = cfg.plantDuration;
    this.defuseDuration = cfg.defuseDuration;
  }
  resetLife(): void { this.life = this.maxLife; }
}

class ObjectHitInfo {
  blast = false;
  type: number;
  objSyncId = 0;
  objId = 0;
  objLife = 0;
  killerSlot = 0;
  animId1 = 0;
  animId2 = 0;
  destroyState = 0;
  weaponId = 0;
  accessory = 0;
  extensions = 0;
  specialUse = 0;
  position: Half3 = { ...HALF0 };
  hitPart = 0;
  deathType: number = CharaDeath.DEFAULT;
  constructor(type: number, init?: Partial<ObjectHitInfo>) {
    this.type = type;
    if (init) Object.assign(this, init);
  }
}

interface DeathServerData { player: PlayerModel; deathType: number; assistSlot: number }
interface AssistServerData { roomId: number; killer: number; victim: number; isKiller: boolean; victimDead: boolean; isAssist: boolean }

export class RoomModel {
  players: PlayerModel[] = [];
  objects: ObjectInfo[] = [];
  lastStartTick = 0;
  uniqueRoomId: number;
  roomSeed: number;
  objsSyncRound = 0;
  serverRound = 0;
  sourceToMap = -1;
  serverId = 0;
  roomId = 0;
  channelId = 0;
  lastRound = 0;
  bar1 = 6000;
  bar2 = 6000;
  default1 = 6000;
  default2 = 6000;
  /** cumulative objective damage per slot this round (the server's SlotModel.DamageBar1; 5166 sends it) */
  slotDamage: number[] = new Array(18).fill(0);
  dropCounter = 0;
  botMode = false;
  hasC4 = false;
  isTeamSwap = false;
  mapId = 0;
  rule = 0;
  roomType = 0;
  map: MapModel | null = null;
  bombPosition: Half3 = { ...HALF0 };
  startTime = 0;
  lastObjsSync = 0;
  lastPlayersSync = 0;
  /**groups (weaponGroup) of the items dropped in this room, the only ones a pick-up may add to a loadout */
  dropped = new Set<number>();
  /** [RECRIADO] the weapons lying on the floor this round: who dropped which (group), where it lies (the dropper's position
   *  when dropped, moved by its DroppedWeapon sync within DROP_DRIFT) and whether somebody took it; a pick-up takes one */
  drops: { idx: number; owner: number; group: number; origin: V3; pos: V3; taken: boolean; born?:number; flags?:number; ammo?: {weapon:number;ammo:number;reserve:number} }[] = [];
  /** [RECRIADO] the throwables thrown this round (SubHead.Grenade records): a blast hit must be one of them going off, once */
  grenades: { owner: number; netIdx: number; group: number; at: number; throwPos: V3; explodePos: V3 | null; blastAt: number; blastPos: V3 | null }[] = [];
  /**slots dropped for strikes, refused if they register again */
  kicked = new Set<number>();
  constructor(uid: number, seed: number) {
    this.uniqueRoomId = uid >>> 0;
    this.roomSeed = seed >>> 0;
    for (let i = 0; i < 18; ++i) this.players[i] = new PlayerModel(i);
    for (let i = 0; i < 200; ++i) this.objects[i] = new ObjectInfo(i);
  }
  getPlayer(slot: number): PlayerModel | null { return this.players[slot] ?? null; }
  getActive(slot: number): PlayerModel | null { const p = this.getPlayer(slot); return p && p.client !== null ? p : null; }
  getByPeer(slot: number, peer: string): PlayerModel | null { const p = this.getPlayer(slot); return p && p.compareIp(peer) ? p : null; }
  getObject(id: number): ObjectInfo | null { return this.objects[id] ?? null; }
  objectsIsValid(): boolean { return this.serverRound === this.objsSyncRound; }
  getPlayersCount(): number { return this.players.filter((p) => p.client !== null).length; }
}

// ------------------------------------------------------------------ Match -> Game messages (SendMatchInfo)

export type GameSyncOut =
  | { t: "death"; room: RoomRef; killerSlot: number; objectId: number; weaponId: number; killerPos: [number, number, number];
      deaths: { slot: number; weaponClass: number; deathType: number; pos: [number, number, number]; assistSlot: number }[] }
  | { t: "bomb"; room: RoomRef; type: number; slot: number; bombArea: number; pos: [number, number, number] }
  | { t: "hitMarker"; room: RoomRef; slot: number; deathType: number; hitEnum: number; damage: number }
  | { t: "sabotage"; room: RoomRef; slot: number; bar1: number; bar2: number; ultraSync: number; damage: number; slotDamage: number[] }
  | { t: "ping"; room: RoomRef; slot: number; ping: number; latency: number }
  | { t: "portal"; room: RoomRef; slot: number; portal: number };
export interface RoomRef { roomId: number; channelId: number; serverId: number; uniqueRoomId: number; roomSeed: number }

/** Game -> Match RespawnSync (Server.Game EquipmentSync.SendUDPPlayerSync, opcode 1). */
export interface RespawnSyncIn {
  uniqueRoomId: number;
  roomSeed: number;
  /** Room.StartTick, ms here (only its increase matters: ResyncTick) */
  startTick: number;
  /** 0 first respawn, 2 later ones, 1 the round-start re-sync (RoomModel 2248) */
  type: number;
  round: number;
  slot: number;
  respawnCount: number;
  /** low byte of the account PlayerId; undefined = trust what the slot registered with */
  accountId?: number;
  charaId?: number;
  hpBonus?: number;
  c4SpeedKit?: boolean;
  /** [RECRIADO] web: the equipped titles' DPD_Rate (percent) and Fire_Range (m) sums (src/gameplay/titleFx.ts), for the damage
   * bound of the slot's hits; absent = the most generous (no falloff) */
  titleFx?: { dpd: number; range: number };
  weapons?: { primary: number; secondary: number; melee: number; explosive: number; special: number };
  accessory?: number;
  combatHelmet?: number;
  combatEffects?: PbItemEffects;
  combatTitle?: {fireSpeed:number;hitRate:number;dpd:number;range:number;throwSpeed?:number;bombTime?:number;bombRange?:number};
  movementTeam?: number;
  movementTitle?: { move: number; jump: number; accel: number; fall: number };
}

export interface CoreOut {
  /** Skip recipient-specific PvP encoding for virtual peers that consume room state directly. */
  receivesPvp?(peer: string): boolean;
  /** a datagram for a peer; reliable = carries events a loss would drop for good (hits, deaths, drops, radio, ...) */
  send(peer: string, data: Uint8Array, reliable: boolean, death?: boolean): void;
  game?(m: GameSyncOut): void;
  log?(line: string): void;
  /** anti-cheat rejections (rate limited per slot and reason); falls back to log */
  warn?(line: string): void;
  /** strikeLimit reached: close this peer's link (all network peers are subject to the same limit) */
  kick?(peer: string, reason: string): void;
}

export interface MatchCoreOptions {
  canAct?(slot:number):boolean;
  visible?: (receiver:number,target:number)=>boolean;
  visiblePoint?: (receiver:number,point:V3)=>boolean;
  serverCombat?: boolean;
  dropAmmo?: (slot:number,weapon:number) => {weapon:number;ammo:number;reserve:number}|null;
  pickupAmmo?: (slot:number,item:{weapon:number;ammo:number;reserve:number}) => boolean;
  /** undefined = legacy/bot, null = authority not ready; a network client never supplies feet. */
  movementPosition?: (player: PlayerModel) => V3 | null | undefined;
  config?: Partial<MatchConfig>;
  data?: MatchData;
  now?: () => number;
  random?: () => number;
  /** The one room this core serves (RoomsManager.CreateOrGetRoom refuses the others) */
  allowRoom?: (uniqueRoomId: number, roomSeed: number) => boolean;
  /** the 7 random bytes of Udp121Cipher.EncryptServerToClient (tests: replay a C# datagram) */
  cipherBytes?: () => Uint8Array;
  /** [RECRIADO] the static collision of a map (MapGeometry), null = not loaded (the wall tests are skipped, the rest still run) */
  geometry?: (mapId: number) => MapGeometry | null;
  /** [RECRIADO] the measured round trip of a peer's link (ms), undefined = unknown (the widest rewind window is used) */
  rttOf?: (peer: string) => number | undefined;
}

/** events whose loss the receiver never recovers from: these datagrams go on the reliable channel */
const RELIABLE_EVENTS = Ev.HitData | Ev.GrenadeHit | Ev.Suicide | Ev.DropWeapon | Ev.GetWeaponForClient | Ev.RadioChat
  | Ev.MissionData | Ev.UseObject | Ev.CharaFireNHitData | Ev.GetWeaponForHost | Ev.FireDataOnObject | Ev.FireNHitDataOnObject
  | Ev.SeizeDataForClient | Ev.WeaponSync;

interface PacketModel {
  staleState: boolean;
  data: Uint8Array;
  /** the sender (MatchClient's IPEndPoint) */
  peer: string;
  receiveDate: number;
  opcode: number; slot: number; time: number; round: number; length: number; respawn: number; roundNumber: number;
  accountId: number; unk1: number; unk2: number;
  withEnd: Uint8Array | null;
  withoutEnd: Uint8Array | null;
}

interface ActionModel { length: number; slot: number; subHead: number; flag: number; data: Uint8Array }

// ------------------------------------------------------------------ the core

export class MatchCore {
  readonly cfg: MatchConfig;
  readonly rooms: RoomModel[] = [];
  private readonly assists: AssistServerData[] = [];
  private readonly data: MatchData;
  readonly now: () => number;
  readonly random: () => number;
  private readonly out: CoreOut;
  private readonly allowRoom: (uid: number, seed: number) => boolean;
  private readonly cipherBytes: () => Uint8Array;
  /** RESPAWN syncs for a slot that had not registered yet (see respawnSync) */
  private readonly pendingRespawn = new Map<string, RespawnSyncIn>();
  private readonly geometry: ((mapId: number) => MapGeometry | null) | null;
  private readonly rttOf: ((peer: string) => number | undefined) | null;
  /** (c): accepted hit times per slot + weapon (+ victim for a multi-target weapon) */
  private readonly fireLog = new Map<string, number[]>();
  /** hard rejection times per room + slot */
  private readonly strikes = new Map<string, number[]>();
  private readonly warned = new Map<string, { at: number; n: number }>();
  stats = { rx: 0, tx: 0, relayed: 0, dropped: 0, rejected: 0 };

  constructor(out: CoreOut, opts: MatchCoreOptions = {}) {
    this.movementPosition = opts.movementPosition;
    this.visible = opts.visible;this.visiblePoint=opts.visiblePoint;
    this.serverCombat = !!opts.serverCombat;
    this.canAct = opts.canAct??(()=>true);
    this.dropAmmo = opts.dropAmmo; this.pickupAmmo = opts.pickupAmmo;
    this.out = out;
    this.cfg = { ...DEFAULT_CONFIG, ...opts.config };
    this.data = opts.data ?? { charaHp: {}, maps: {} };
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? Math.random;
    this.allowRoom = opts.allowRoom ?? (() => true);
    this.cipherBytes = opts.cipherBytes ?? (() => crypto.getRandomValues(new Uint8Array(7)));
    this.geometry = opts.geometry ?? null;
    this.rttOf = opts.rttOf ?? null;
  }

  private log(line: string): void { this.out.log?.(line); }
  private duration(ms: number): number { return (this.now() - ms) / 1000; }
  private send(peer: string | null, data: Uint8Array, reliable: boolean, death = false): void {
    if (!peer || data.length === 0) return;
    this.stats.tx++;
    this.out.send(peer, data, reliable, death);
  }
  private ref(room: RoomModel): RoomRef {
    return { roomId: room.roomId, channelId: room.channelId, serverId: room.serverId, uniqueRoomId: room.uniqueRoomId, roomSeed: room.roomSeed };
  }

  // ---------------------------------------------------------------- RoomsManager

  getRoom(uid: number, seed: number): RoomModel | null {
    return this.rooms.find((r) => r.uniqueRoomId === uid >>> 0 && r.roomSeed === seed >>> 0) ?? null;
  }
  private createOrGetRoom(uid: number, seed: number): RoomModel | null {
    const r = this.getRoom(uid, seed);
    if (r) return r;
    if (!this.allowRoom(uid >>> 0, seed >>> 0)) {
      this.log(`register for a room this host does not serve (uid 0x${(uid >>> 0).toString(16)} seed 0x${(seed >>> 0).toString(16)})`);
      return null;
    }
    const room = new RoomModel(uid, seed);
    room.serverId = roomInfo(uid, 2);
    room.channelId = roomInfo(uid, 1);
    room.roomId = roomInfo(uid, 0);
    room.mapId = seedInfo(seed, 2);
    room.roomType = seedInfo(seed, 0);
    room.rule = seedInfo(seed, 1);
    this.rooms.push(room);
    return room;
  }
  private removeRoom(room: RoomModel): void {
    const i = this.rooms.indexOf(room);
    if (i >= 0) this.rooms.splice(i, 1);
  }

  // ---------------------------------------------------------------- BeginReceive / ReadPacket

  /** One datagram from `peer` (MatchManager.OnReceiveData: 22..8096 bytes). */
  receive(peer: string, buf: Uint8Array, staleState = false): void {
    if (buf.length < 22 || buf.length > 8096) return;
    this.stats.rx++;
    const r = new SyncReader(buf);
    const p: PacketModel = {
      data: buf, peer, receiveDate: this.now(), staleState,
      opcode: r.c(), slot: r.c(), time: r.t(), round: r.c(), length: r.uh(), respawn: r.c(), roundNumber: r.c(),
      accountId: r.c(), unk1: r.c(), unk2: r.ud(), withEnd: null, withoutEnd: null,
    };
    if (p.length <= 0 || p.length > buf.length) return;
    this.getDecryptedData(p);
    if (!p.withEnd || !p.withoutEnd) return;
    if (p.withEnd.length < 4) return;
    try {
      const c = new SyncReader(p.withEnd);
      switch (p.opcode) {
        case 3: this.processPvp(peer, c, p, p.withoutEnd.length); break;
        case 65: this.processRegister(peer, c, p); break;
        case 67: this.processUnregister(peer, c, p); break;
        case 97: this.processPing(peer, c, p); break;
        case 4: case 131: case 132: this.stats.dropped++; this.log(`opcode ${p.opcode} (AI / bot mode) is not ported`); break;
        default: this.log(`MATCH Opcode Not Found: [${p.opcode}]`);
      }
    } catch (e) {
      this.log(`ReadPacket Exception: Opcode=${p.opcode} - ${(e as Error).message}`);
    }
  }

  private getDecryptedData(p: PacketModel): void {
    try {
      if (isUdp121Handshake(p)) {
        const w = new PacketWriter(13).writeH(-31247).writeH(1733);
        w.writeB(p.data.subarray(29, 37)).writeC(p.data[37]);
        p.withEnd = w.toBytes();
        p.withoutEnd = new Uint8Array(0);
        return;
      }
      if ((p.opcode === 3 || p.opcode === 4 || p.opcode === 131 || p.opcode === 132) && tryDecryptUdp121(p)) return;
      if (p.data.length >= p.length) {
        const src = bitwiseDecrypt(p.data.slice(17, p.length), (p.length % 6) + 1);
        if (src.length - 9 < 0) throw new Error("Arithmetic operation resulted in an overflow.");
        p.withEnd = src;
        p.withoutEnd = src.slice(0, src.length - 9);
      }
    } catch (e) {
      this.log((e as Error).message);
    }
  }

  // ---------------------------------------------------------------- 65 / 67

  private processRegister(peer: string, c: SyncReader, p: PacketModel): void {
    const version = `${c.h()}.${c.h()}`;
    c.advance(p.withoutEnd!.length - 4);
    const uid = c.ud();
    const seed = c.ud();
    c.c(); // DedicationSlot
    const room = this.createOrGetRoom(uid, seed);
    if (!room) return;
    const existing=room.players[p.slot];
    const continuing=this.serverCombat && !!existing?.client && existing.playerIdByUser===p.accountId;
    const player = this.addPlayer(room, peer, p, version);
    if (!player) return;
    if (!continuing && !player.integrity) player.resetBattleInfos(this.cfg);
    this.send(player.client, PROTOCOL_CONNECT, true);
    this.log(`Player Connected. [${peer}] slot ${p.slot}`);
    const pend = this.pendingRespawn.get(`${room.uniqueRoomId}:${room.roomSeed}:${p.slot}`);
    if (pend) {
      this.pendingRespawn.delete(`${room.uniqueRoomId}:${room.roomSeed}:${p.slot}`);
      this.respawnSync(pend);
    }
  }

  private processUnregister(peer: string, c: SyncReader, p: PacketModel): void {
    const version = `${c.h()}.${c.h()}`;
    c.advance(p.withoutEnd!.length - 4);
    const uid = c.ud();
    const seed = c.ud();
    c.c();
    const room = this.getRoom(uid, seed);
    if (!room) return;
    if (this.removePlayer(room, peer, p.slot, version)) this.log(`Player Disconnected. [${peer}] slot ${p.slot}`);
    if (room.getPlayersCount() === 0) this.removeRoom(room);
  }

  private addPlayer(room: RoomModel, peer: string, p: PacketModel, udp: string): PlayerModel | null {
    if (this.cfg.udpVersion !== udp) {
      this.log(`Wrong UDP Version (${udp}); Player can't be connected into it!`);
      return null;
    }
    const player = room.players[p.slot];
    if (!player) { this.log("Index was outside the bounds of the array."); return null; }
    if (room.kicked.has(p.slot)) { this.log(`slot ${p.slot} was dropped by the anti-cheat: register refused`); return null; }
    if (!player.compareIp(peer)) {
      const continuing=this.serverCombat && player.client!==null && player.playerIdByUser===p.accountId;
      player.client = peer;
      if(!continuing) {
        player.startTime = p.receiveDate;
        player.track.reset(p.receiveDate);
        player.playerIdByUser = p.accountId;
      }
      return player;
    }
    return null;
  }

  private removePlayer(room: RoomModel, peer: string, slot: number, udp: string): boolean {
    if (this.cfg.udpVersion !== udp) return false;
    const player = room.players[slot];
    if (player?.compareIp(peer)) {
      player.resetAllInfos(this.cfg);
      return true;
    }
    return false;
  }

  /** The player's link is gone (a UDP client just goes quiet; here the host knows). Same as its 67. */
  peerClosed(peer: string): void {
    for (const room of [...this.rooms]) {
      for (const pl of room.players) if (pl.client === peer) pl.resetAllInfos(this.cfg);
      if (room.getPlayersCount() === 0) this.removeRoom(room);
    }
  }

  // ---------------------------------------------------------------- 97

  private processPing(peer: string, c: SyncReader, p: PacketModel): void {
    const uid = c.ud();
    c.c();
    const seed = c.ud();
    const room = this.getRoom(uid, seed);
    if (!room) return;
    const player = room.getByPeer(p.slot, peer);
    if (!player) return;
    player.lastPing = p.receiveDate;
    this.send(peer, p.data, false);
    if (this.cfg.sendPingSync) {
      // AllUtils.PingTime is an ICMP ping of the client's address: not possible from a browser; 0 ms -> grade 5
      player.latency = 0;
      player.ping = 5;
      this.out.game?.({ t: "ping", room: this.ref(room), slot: player.slot, ping: player.ping, latency: player.latency });
    }
  }

  // ---------------------------------------------------------------- 3

  private visibleActions(bytes:Uint8Array,receiver:number,sender:number):Uint8Array {
    if(!this.visible)return bytes;
    let senderVisible: boolean | undefined;
    const parts:Uint8Array[]=[];let size=0;
    for(let at=0;at+5<=bytes.length;){const view=new DataView(bytes.buffer,bytes.byteOffset+at,bytes.length-at),n=view.getUint16(0,true),slot=view.getUint16(2,true),sub=bytes[at+4];if(n<5||at+n>bytes.length)break;
      const own=slot===receiver;
      const target = sub === Sub.User && slot < 18 ? slot : sender;
      let allowed = target === receiver || (target === sender
        ? (senderVisible ??= this.visible(receiver, sender))
        : this.visible(receiver, target));
      if(allowed&&!own&&sub===Sub.User){
        const action=decodeActions(bytes.subarray(at,at+n))[0];
        if(action?.hits?.some(h=>h.objectType===ObjectType.User&&!this.visible?.(receiver,h.victimSlot)))allowed=false;
        if(action?.fire&&this.visiblePoint&&!this.visiblePoint(receiver,[action.fire.x,action.fire.y,action.fire.z]))allowed=false;
      }
      if(allowed){const part=bytes.subarray(at,at+n);parts.push(part);size+=n;}at+=n;
    }
    if (size === bytes.length) return bytes;
    const out=new Uint8Array(size);let at=0;for(const p of parts){out.set(p,at);at+=p.length;}return out;
  }

  private processPvp(peer: string, c: SyncReader, p: PacketModel, basicLen: number): void {
    c.advance(basicLen);
    const uid = c.ud();
    const ded = c.c();
    const seed = c.ud();
    const room = this.getRoom(uid, seed);
    if (!room) return;
    const player1 = room.getByPeer(p.slot, peer);
    if (!player1 || player1.playerIdByServer !== p.accountId) { this.stats.dropped++; return; }
    player1.respawnByUser = p.respawn;
    if (room.startTime === 0) { this.stats.dropped++; return; }
    const res = this.writePlayerActionData(p.withoutEnd!, room, p.time, p);
    const encode = (actions: Uint8Array) => this.baseWriteCode(4, actions, room.botMode ? p.slot : 255, this.duration(room.startTime), p.round, p.respawn, p.roundNumber, p.accountId);
    // Reuse the common wire packet only when the receiver's visibility filter
    // kept every record and no private HP values were restored.
    let common: Uint8Array | undefined;
    const codeFor = (rx: PlayerModel): Uint8Array => {
      let actions = res.actions;
      for (const h of res.hp) {
        if (h.slot !== rx.slot && !rx.dead) continue;
        if (actions === res.actions) actions = actions.slice();
        new DataView(actions.buffer, actions.byteOffset, actions.byteLength).setUint16(h.at, h.real, true);
      }
      const filtered = this.visibleActions(actions, rx.slot, p.slot);
      if (filtered === res.actions) return common ??= encode(filtered);
      return encode(filtered);
    };
    const flag1 = !room.botMode && ded !== 255;
    for (const player2 of room.players) {
      const flag2 = player2.slot !== p.slot;
      if (player2.client !== null && player1.accountIdIsValid() && ((ded === 255 && flag2) || (room.botMode && flag2) || flag1)) {
        if (this.out.receivesPvp?.(player2.client) === false) continue;
        this.stats.relayed++;
        this.send(player2.client, codeFor(player2), res.reliable);
      }
    }
  }

  /** WritePlayerActionData: up to 18 records, each re-encoded by Method0; the events (Objs) appended at the end. */
  private writePlayerActionData(data: Uint8Array, room: RoomModel, time: number, packet: PacketModel): { actions: Uint8Array; reliable: boolean; hp: HpPatch[] } {
    const hp: HpPatch[] = [];
    const C = new SyncReader(data);
    let objs: ObjectHitInfo[] = [];
    const S = new PacketWriter(data.length + 64);
    let reliable = false;
    for (let index = 0; index < 18; ++index) {
      try {
        let stop = false;
        const length = C.uhEx();
        if (length === null) break;
        const slot = C.uh();
        const subHead = C.c();
        if (subHead === 255) break;
        S.writeH(length).writeH(slot).writeC(subHead);
        // Hosted clients can report their own presentation/input only. Map object state and dropped-weapon
        // transforms are results, never commands; consume the record without forwarding it.
        if(this.serverCombat && packet.peer.startsWith('p') && subHead!==Sub.User && subHead!==Sub.StageInfoChara && subHead!==Sub.Grenade) {
          C.b(length-5);S.length-=5;continue;
        }
        switch (subHead) {
          case Sub.User:
          case Sub.StageInfoChara: {
            const a: ActionModel = { length, slot, subHead, flag: C.ud(), data: C.b(length - 9) };
            if (slot !== packet.slot) {
              // Every participant speaks only for its own slot, including the room leader.
              S.length -= 5;
              this.reject(room, packet, "record", `a record for slot ${slot}`, true);
              if (a.data.length === 0 && a.length - 9 !== 0) stop = true;
              break;
            }
            // AllUtils.CheckDataFlags
            if (has(a.flag, Ev.WeaponSync) && packet.opcode !== 4 && (a.flag & (Ev.DropWeapon | Ev.GetWeaponForClient)) !== 0) a.flag = (a.flag - Ev.WeaponSync) >>> 0;
            const m = this.method0(a, room, time, packet);
            objs.push(...m.objs);
            if (a.flag & RELIABLE_EVENTS) reliable = true;
            S.length -= 5; // GoBack(5)
            S.writeH(m.out.length + 9).writeH(a.slot).writeC(a.subHead).writeD(a.flag);
            for (const h of m.hp) hp.push({ ...h, at: h.at + S.length });
            S.writeB(m.out);
            if (a.data.length === 0 && a.length - 9 !== 0) stop = true;
            break;
          }
          case Sub.Grenade: { // web: throw / trigger / explode one-shots (matchUdp.ts encodeGrenade)
            const head = C.b(4), boom = C.uh(), weaponId = C.d32(), acc = C.c(), ext = C.c(), at = C.uhv(), vx = C.d32(), vy = C.d32(), vz = C.d32();
            if ((this.serverCombat&&packet.peer.startsWith("p")) || (this.cfg.grenadeCheck && !this.grenadeRecord(room, packet, slot, head[0] ?? 0, head[1] ?? 0, weaponId, vec(at)))) { S.length -= 5; break; }
            S.writeB(head).writeH(boom).writeD(weaponId).writeC(acc).writeC(ext).writeH(at.x).writeH(at.y).writeH(at.z).writeD(vx).writeD(vy).writeD(vz);
            reliable = true; break;
          }
          case Sub.DroppedWeapon: {
            const at = C.uhv();
            S.writeH(at.x).writeH(at.y).writeH(at.z).writeH(C.uh()).writeH(C.uh()).writeH(C.uh()).writeH(C.uh());
            const flags = C.c(), rest = C.b(16);
            S.writeC(flags).writeB(rest);
            this.dropMoved(room, packet.slot, flags & 0x1f, vec(at));
            reliable = true; break;
          }
          case Sub.ObjectStatic: S.writeH(C.uh()).writeH(C.uh()).writeC(C.c()); reliable = true; break;
          case Sub.ObjectMove: S.writeB(C.b(16)); break;
          case Sub.ObjectAnim: S.writeH(C.uh()).writeC(C.c()).writeC(C.c()).writeT(C.t()); reliable = true; break;
          case Sub.StageInfoObjectStatic: S.writeC(C.c()); reliable = true; break;
          case Sub.StageInfoObjectAnim: S.writeC(C.c()).writeH(C.uh()).writeT(C.t()).writeC(C.c()).writeC(C.c()); reliable = true; break;
          case Sub.StageInfoObjectControl: S.writeB(C.b(9)); reliable = true; break;
          default: this.log(`PVP Sub Head: '${subHead}'`);
        }
        if (stop) break;
      } catch (e) {
        this.log(`PVP Action Data - Buffer (Length: ${data.length}): | ${(e as Error).message}`);
        objs = [];
        break;
      }
    }
    if (objs.length > 0) {
      const ev: HpPatch[] = [];
      const code = this.cfg.serverHp ? eventsActionCode(objs, ev, (slot, life) => this.maskedLife(room, slot, life)) : eventsActionCode(objs);
      for (const h of ev) hp.push({ ...h, at: h.at + S.length });
      S.writeB(code);
      // Type 6 is the held-weapon snapshot regenerated from every ActionState, not a one-shot event.
      if (objs.some(object => object.type !== 6)) reliable = true;
    }
    return { actions: S.toBytes(), reliable, hp };
  }

  /** MatchClient.Method0: one User / StageInfoChara record, events in the server's order. Throws where the C# throws. */
  private method0(A: ActionModel, room: RoomModel, time: number, packet: PacketModel): { objs: ObjectHitInfo[]; out: Uint8Array; hp: HpPatch[] } {
    const objs: ObjectHitInfo[] = [];
    if (A.data.length === 0) return { objs, out: new Uint8Array(0), hp: [] };
    const hp: HpPatch[] = [];
    const C = new SyncReader(A.data);
    const S = new PacketWriter(A.data.length + 16);
    let num1 = 0;
    let refusedPickup = false;
    const player = room.getPlayer(A.slot);
    const cfg = this.cfg;

    if (has(A.flag, Ev.ActionState)) {
      num1 += Ev.ActionState;
      const action = C.uh(), value = C.c(), flag = C.c();
      if (!room.botMode && player !== null && player.equip) {
        const equip = player.equip;
        let num2 = 0, num3 = 0, num4 = 0;
        if (has(flag, WeaponSyncType.Primary)) {
          num2 = equip.wpnPrimary;
          const s1 = idStatics(equip.accessory, 1), s2 = idStatics(equip.accessory, 3);
          num3 = s1 === 30 ? s2 & 0xff : num3;
        }
        if (has(flag, WeaponSyncType.Secondary)) num2 = equip.wpnSecondary;
        if (has(flag, WeaponSyncType.Melee)) num2 = equip.wpnMelee;
        if (has(flag, WeaponSyncType.Explosive)) num2 = equip.wpnExplosive;
        if (has(flag, WeaponSyncType.Special)) num2 = equip.wpnSpecial;
        if (has(flag, WeaponSyncType.Mission) && room.roomType === RoomCondition.Bomb) num2 = 5009001;
        if (has(flag, WeaponSyncType.Dual)) {
          num4 = 16;
          if (has(action, ActionFlag.Unk2048)) num2 = equip.wpnPrimary;
          if (has(action, ActionFlag.Unk4096)) num2 = equip.wpnPrimary;
        }
        if (has(flag, WeaponSyncType.Ext)) {
          num4 = 16;
          if (has(action, ActionFlag.Unk2048)) num2 = equip.wpnSecondary;
          if (has(action, ActionFlag.Unk4096)) num2 = equip.wpnSecondary;
        }
        if(this.serverCombat && packet.peer.startsWith("p"))num2=player.weaponId;
        objs.push(new ObjectHitInfo(6, { objId: player.slot, weaponId: num2, accessory: num3, extensions: num4 }));
      }
      S.writeH(action).writeC(value).writeC(flag);
    }
    if (has(A.flag, Ev.Animation)) {
      num1 += Ev.Animation;
      S.writeH(C.uh()).writeH(C.uh()).writeH(C.uh()).writeH(C.uh());
    }
    if (has(A.flag, Ev.PosRotation)) {
      num1 += Ev.PosRotation;
      const camX = C.uh(), camY = C.uh(), area = C.uh(), rz = C.uh(), rx = C.uh(), ry = C.uh();
      if (packet.staleState) A.flag = (A.flag & ~(Ev.PosRotation | Ev.SoundPosRotation)) >>> 0;
      else {
        let hx = rx, hy = ry, hz = rz;
        if (player) {
          // (e): the position everybody else gets (and the hit checks use) is the one the movement limits allow
          const owned = this.movementPosition?.(player);
          if (owned === null) { A.flag = (A.flag & ~(Ev.PosRotation | Ev.SoundPosRotation)) >>> 0; }
          const held = owned === undefined ? this.trackMove(room, player, A.slot === packet.slot, packet, [fromHalf(rx), fromHalf(ry), fromHalf(rz)]) : owned;
          if (held) { hx = toHalf(held[0]); hy = toHalf(held[1]); hz = toHalf(held[2]); }
          if (owned !== null) player.position = { x: hx, y: hy, z: hz };
        }
        if (has(A.flag, Ev.PosRotation)) A.flag = (A.flag | Ev.SoundPosRotation) >>> 0;
        else num1 -= Ev.PosRotation;
        if (has(A.flag, Ev.PosRotation)) S.writeH(camX).writeH(camY).writeH(area).writeH(hz).writeH(hx).writeH(hy);
      }
    }
    if (has(A.flag, Ev.SoundPosRotation)) {
      num1 += Ev.SoundPosRotation;
      S.writeT(time); // ReadInfo(Action, C, Time): the packet time, nothing read
    }
    if (has(A.flag, Ev.UseObject)) {
      num1 += Ev.UseObject;
      const n = C.c();
      const infos: { objectId: number; use: number; spaceFlags: number }[] = [];
      for (let i = 0; i < n; i++) infos.push({ objectId: C.uh(), use: C.c(), spaceFlags: C.c() });
      if(this.serverCombat && packet.peer.startsWith('p'))infos.length=0;
      for (let index = 0; index < infos.length; ++index) {
        const u = infos[index];
        if (!room.botMode && u.objectId !== 0xffff) {
          const oi = room.getObject(u.objectId);
          // (e): a helicopter rider moves with the vehicle, not on foot
          if (player && (u.spaceFlags & (CharaMoves.HeliInMove | CharaMoves.HeliUnknown | CharaMoves.HeliLeave | CharaMoves.HeliStopped))) {
            player.vehicleUntil = packet.receiveDate + VEHICLE_FREE_MS;
          }
          if (oi) {
            let flag = false;
            if (has(u.spaceFlags, CharaMoves.HeliInMove) && oi.useDate === 0) flag = true; // UseDate "0101010000" = never used
            if (has(u.spaceFlags, CharaMoves.HeliStopped)) {
              const anim = oi.animation;
              if (anim && anim.id === 0) oi.model!.getAnim(this, anim.nextAnim, 0, 0, oi);
            }
            if (!flag) {
              objs.push(new ObjectHitInfo(3, {
                objSyncId: 1, objId: oi.id, objLife: oi.life, animId1: 255, animId2: oi.animation ? oi.animation.id : 255,
                specialUse: this.duration(oi.useDate),
              }));
            }
          }
        } else infos.splice(index--, 1);
      }
      S.writeC(infos.length);
      for (const u of infos) S.writeH(u.objectId).writeC(u.use).writeC(u.spaceFlags);
    }
    if (has(A.flag, Ev.ActionForObjectSync)) {
      num1 += Ev.ActionForObjectSync;
      const u1 = C.c(), u2 = C.c();
      if (player) this.syncInfo(room, objs, 1);
      S.writeC(u1).writeC(u2);
    }
    if (has(A.flag, Ev.RadioChat)) {
      num1 += Ev.RadioChat;
      S.writeC(C.c()).writeC(C.c());
    }
    if (has(A.flag, Ev.WeaponSync)) {
      const claimedWeapon = C.d32(), accessory = C.c(), extensions = C.c();
      const weaponId = this.serverCombat && packet.peer.startsWith("p") ? player?.weaponId ?? 0 : claimedWeapon;
      // a weapon the slot does not have is not relayed (the others keep the last valid one); the C4 comes from the room
      if (player && !this.statsOf(weaponId)?.mission && this.loadoutWeapon(room, player, weaponId, packet) === null) {
        A.flag = (A.flag & ~Ev.WeaponSync) >>> 0;
      } else {
        num1 += Ev.WeaponSync;
        if (player) {
          player.weaponId = weaponId;
          player.accessory = accessory;
          player.extensions = extensions;
          player.weaponClass = idStatics(weaponId, 2);
          this.syncInfo(room, objs, 2);
        }
        S.writeD(weaponId).writeC(accessory).writeC(extensions);
      }
    }
    if (has(A.flag, Ev.WeaponRecoil)) {
      num1 += Ev.WeaponRecoil;
      S.writeT(C.t()).writeT(C.t()).writeT(C.t()).writeT(C.t()).writeT(C.t()).writeC(C.c()).writeD(C.d32()).writeC(C.c()).writeC(C.c());
    }
    if (has(A.flag, Ev.HpSync)) {
      num1 += Ev.HpSync;
      const claimed = C.uh();
      // (h) [RECRIADO] the match keeps every slot's life (it applies the hits): that one goes out, never the sender's word, and
      // only the slot itself and a watching receiver see the number; the others learn alive / dead
      if (player && cfg.serverHp) {
        const life = Math.max(0, Math.min(0xffff, player.dead ? 0 : player.life));
        hp.push({ at: S.length, slot: player.slot, real: life });
        S.writeH(this.maskedLife(room, player.slot, life));
      } else S.writeH(claimed);
    }
    if (has(A.flag, Ev.Suicide)) {
      num1 += Ev.Suicide;
      const n = C.c();
      let hits: { playerPos: Half3; weaponId: number; accessory: number; extensions: number; hitInfo: number }[] = [];
      for (let i = 0; i < n; i++) hits.push({ playerPos: C.uhv(), weaponId: C.d32(), accessory: C.c(), extensions: C.c(), hitInfo: C.ud() });
      if(this.serverCombat && packet.peer.startsWith('p'))hits=[];
      const deaths: DeathServerData[] = [];
      if (player) {
        let objectId = -1;
        let weaponId = 0;
        // (h) the enemy who hit this slot last, if it was within SUICIDE_CREDIT_MS: the self-inflicted death is its kill
        const credit = cfg.serverHp ? this.recentAttacker(room, player) : null;
        for (let index = 0; index < hits.length; ++index) {
          const s = hits[index];
          if (!player.dead && player.life > 0) {
            const dmg = hitDamageBot(s.hitInfo);
            const killerId = killerIdOf(s.hitInfo);
            const objectType = objectTypeOf(s.hitInfo);
            const part = (s.hitInfo >>> 4) & 63;
            const death = charaDeathOf(s.hitInfo);
            if (objectType === 1 || objectType === 0) objectId = killerId;
            // (h) [RECRIADO] the record's own killer is the client's word: the match decides (the last enemy hit, else the slot itself)
            if (cfg.serverHp) objectId = credit ? credit.killer.slot : player.slot;
            weaponId = s.weaponId;
            this.simpleDeath(room, deaths, objs, player, player, dmg, weaponId, part, death);
            if (dmg > 0) {
              if (cfg.useHitMarker) this.hitMarker(room, player, death, HitType.Normal, dmg);
              objs.push(new ObjectHitInfo(2, { objId: player.slot, objLife: player.life, hitPart: part, killerSlot: objectId, position: s.playerPos, deathType: death, weaponId }));
            }
          } else hits.splice(index--, 1);
        }
        if (deaths.length > 0) this.deathSync(room, credit?.killer ?? player, objectId, credit?.weaponId ?? weaponId, deaths);
      } else hits = [];
      S.writeC(hits.length);
      for (const s of hits) { writeHV(S, s.playerPos); S.writeD(s.weaponId).writeC(s.accessory).writeC(s.extensions).writeD(s.hitInfo); }
    }
    if (has(A.flag, Ev.MissionData)) {
      num1 += Ev.MissionData;
      const plantTime = C.t();
      let bomb = C.c();
      if(this.serverCombat && packet.peer.startsWith("p"))bomb &= ~2;
      const bombEnum = bomb & 15, bombId = bomb >> 4;
      if (room.map && player && !player.dead && this.canAct(player.slot) && plantTime > 0 && !has(bombEnum, BombFlag.Stop)) {
        const bp = room.map.bombs[bombId] ?? null;
        if (bp) {
          const flag = has(bombEnum, BombFlag.Defuse);
          const target = flag ? room.bombPosition : has(bombEnum, BombFlag.Start) ? bp.position : HALF0;
          const num5 = dist(vec(player.position), vec(target));
          const team = swappedTeam(player, room);
          const strict = cfg.missionServerClock;
          if ((bp.everyWhere || num5 <= 2) && ((team === Team.CT && flag) || (team === Team.FR && !flag))) {
            const now = this.now();
            if (Math.fround(player.c4Time) !== Math.fround(plantTime) || (strict && now - player.c4Last > MISSION_GAP_MS)) {
              player.c4First = now;
              player.c4Time = plantTime;
            }
            player.c4Last = now;
            const duration = this.duration(player.c4First);
            const num6 = flag ? player.defuseDuration : player.plantDuration;
            // (f): only the server's own clock counts; the packet time is the client's word
            if (((!strict && time >= plantTime + num6) || duration >= num6) && ((!room.hasC4 && has(bombEnum, BombFlag.Start)) || (room.hasC4 && flag))) {
              room.hasC4 = !room.hasC4;
              bomb |= 2;
              this.bombSync(room, player, has(bombEnum, BombFlag.Defuse) ? 1 : 0, bombId);
            }
          } else if (strict) player.c4Time = 0; // off the site / wrong side: the hold starts over
        }
      }
      S.writeT(plantTime).writeC(bomb);
    }
    if (has(A.flag, Ev.DropWeapon)) {
      num1 += Ev.DropWeapon;
      const d = readDropInfo(C);
      const stock = player ? this.dropAmmo?.(player.slot,d.weaponId) : null;
      if(stock===null){A.flag=(A.flag&~Ev.DropWeapon)>>>0;num1-=Ev.DropWeapon;}
      else {
      if(stock){d.flags=dropFlags(idStatics(weaponBase(stock.weapon),1)===2?1:0,!!player?.dead);d.ammoPrin=stock.ammo;d.ammoDual=0;d.ammoTotal=stock.reserve;}
      room.dropped.add(this.groupOf(d.weaponId)); // what a pick-up may take
      let counter = 0;
      if (!room.botMode) {
        room.dropCounter = (room.dropCounter + 1) & 0xff;
        if (room.dropCounter > cfg.maxDropWpnCount) room.dropCounter = 0;
        counter = room.dropCounter;
        const equip = player!.equip; // C#: player.Equip before the null check (NullReferenceException)
        if (player && equip) {
          const s = idStatics(d.weaponId, 1);
          if (s === 1) equip.wpnPrimary = 0;
          if (s === 2) equip.wpnSecondary = 0;
        }
      }
      if (player) {
        const at = vec(player.position);
        if(this.serverCombat)for(const prior of room.drops)if(prior.idx===((d.flags+counter)&0x1f))prior.taken=true;
        room.drops.push({ idx: ((d.flags + counter) & 0x1f), owner: player.slot, group: this.groupOf(d.weaponId), origin: at, pos: at, taken: false, born:this.now(), flags:(d.flags+counter)&0xff, ammo: stock ? {weapon:d.weaponId,ammo:stock.ammo,reserve:stock.reserve}:undefined });
        if (room.drops.length > DROPS_KEPT) room.drops.shift();
      }
      writeDropInfo(S, d, cfg, (d.flags + counter) & 0xff);
      }
    }
    if (has(A.flag, Ev.GetWeaponForClient)) {
      num1 += Ev.GetWeaponForClient;
      const d = readDropInfo(C);
      // (g) [RECRIADO] the pick-up takes one weapon of that kind lying within PICKUP_REACH of the slot, once: else it is cut
      // from the relayed record (nobody sees the weapon go, the slot does not get it)
      if (player && this.cfg.pickupCheck && !this.takeDrop(room, player, packet, d)) {
        A.flag = (A.flag & ~Ev.GetWeaponForClient) >>> 0;
        num1 -= Ev.GetWeaponForClient;
        refusedPickup = true;
      }
      // a pick-up adds to the loadout only an item somebody dropped in this room
      else if (player?.loadout && room.dropped.has(this.groupOf(d.weaponId))) this.addToLoadout(player.loadout, d.weaponId);
      if (!room.botMode) {
        const equip = player!.equip;
        if (player && equip && !refusedPickup) {
          const s = idStatics(d.weaponId, 1);
          if (s === 1) equip.wpnPrimary = d.weaponId;
          if (s === 2) equip.wpnSecondary = d.weaponId;
        }
      }
      if (!refusedPickup) writeDropInfo(S, d, cfg, d.flags);
    }
    if (has(A.flag, Ev.FireData)) {
      num1 += Ev.FireData;
      const fire=C.b(16);
      if(this.serverCombat&&packet.peer.startsWith("p")){A.flag=(A.flag&~Ev.FireData)>>>0;num1-=Ev.FireData;}else S.writeB(fire);
    }
    if (has(A.flag, Ev.CharaFireNHitData)) {
      num1 += Ev.CharaFireNHitData;
      const n = C.c();
      const recs: Uint8Array[] = [];
      for (let i = 0; i < n; i++) recs.push(new PacketWriter(18).writeD(C.d32()).writeC(C.c()).writeC(C.c()).writeD(C.ud()).writeH(C.h()).writeH(C.uh()).writeH(C.uh()).writeH(C.uh()).toBytes());
      if(this.serverCombat&&packet.peer.startsWith("p")){A.flag=(A.flag&~Ev.CharaFireNHitData)>>>0;num1-=Ev.CharaFireNHitData;}
      else {S.writeC(recs.length);for(const b of recs)S.writeB(b);}
    }
    if (has(A.flag, Ev.HitData)) {
      num1 += Ev.HitData;
      const n = C.c();
      let hits: HitDataInfo[] = [];
      for (let i = 0; i < n; i++) {
        // the bullet's ends at full precision for the checks (d) (the relay keeps Server.Match's Half3)
        const start = C.remaining >= 12 ? [C.t(), C.t(), C.t()] as V3 : [0, 0, 0] as V3;
        const end = C.remaining >= 12 ? [C.t(), C.t(), C.t()] as V3 : [0, 0, 0] as V3;
        const h: HitDataInfo = {
          startBullet: half3(...start), endBullet: half3(...end), start, end, bulletPos: C.tv(), boomInfo: C.uh(), objectId: C.uh(), hitIndex: C.ud(),
          weaponId: C.d32(), accessory: C.c(), extensions: C.c(), hitEnum: 0, boomPlayers: null, weaponClass: 0,
        };
        h.hitEnum = hitHelmet(h.hitIndex);
        if (h.boomInfo > 0) { h.boomPlayers = []; for (let k = 0; k < 18; ++k) if ((h.boomInfo & (1 << k)) === 1 << k) h.boomPlayers.push(k); }
        h.weaponClass = idStatics(h.weaponId, 2);
        hits.push(h);
      }
      const deaths: DeathServerData[] = [];
      if (player === null) hits = [];
      else {
        let weaponId = 0;
        const propBreak = false;
        for (let index = 0; index < hits.length; ++index) {
          const hit = hits[index];
          // before the helmet skip: the web victim applies every relayed hit itself, a "helmet" one too
          if (!this.screenHit(room, player, packet, hit, propBreak)) { hits.splice(index--, 1); continue; }
          if (hit.hitEnum === HitType.HelmetProtection || hit.hitEnum === HitType.HeadshotProtection) continue;
          let damage = hitDamageNormal(hit.hitIndex);
          const objectId = hit.objectId;
          const part = webHitPart(hit.hitIndex);
          let deathType: number = CharaDeath.DEFAULT;
          weaponId = hit.weaponId;
          const ht = hitType(hit.hitIndex);
          switch (ht) {
            case ObjectType.User: {
              const victim = room.getPlayer(objectId);
              // [RECRIADO] no team damage outside Free For All (the server-hosted web match trusts no client for it)
              const sameTeam = !!victim && victim !== player && room.roomType !== RoomCondition.FreeForAll && swappedTeam(victim, room) === swappedTeam(player, room);
              if (victim && !sameTeam && player.respawnIsValid() && !player.dead && !victim.dead && !victim.immortal && (!this.serverCombat || victim.protectedUntil <= this.now())) {
                if (part === CharaHitPart.HEAD) deathType = CharaDeath.HEADSHOT;
                if (room.roomType === RoomCondition.DeathMatch && room.rule === MapRules.HeadHunter && deathType !== CharaDeath.HEADSHOT) damage = 1;
                else if (room.roomType !== RoomCondition.Boss || deathType !== CharaDeath.HEADSHOT) {
                  if (room.roomType === RoomCondition.DeathMatch && room.rule === MapRules.Chaos) damage = 200;
                } else if ((room.lastRound === 1 && victim.team === Team.FR) || (room.lastRound === 2 && victim.team === Team.CT)) damage = Math.trunc(damage / 10);
                if (damage > 0 && victim !== player) { victim.lastHitBy = player.slot; victim.lastHitAt = this.now(); victim.lastHitWeapon = weaponId; }
                this.simpleDeath(room, deaths, objs, player, victim, damage, weaponId, part, deathType);
                if (damage > 0) {
                  if (cfg.useHitMarker) this.hitMarker(room, player, deathType, hit.hitEnum, damage);
                  objs.push(new ObjectHitInfo(2, { objId: victim.slot, objLife: victim.life, hitPart: part, killerSlot: player.slot, position: halfSub(victim.position, player.position), deathType, weaponId }));
                }
                continue;
              }
              hits.splice(index--, 1);
              continue;
            }
            case ObjectType.UserObject:
              continue;
            case ObjectType.Object: {
              const oi = room.getObject(objectId);
              const model = oi?.model ?? null;
              if (oi && model && model.destroyable) {
                if (oi.life > 0) {
                  oi.life -= damage;
                  if (oi.life <= 0) {
                    oi.life = 0;
                    this.boomDeath(room, player, damage, weaponId, deaths, objs, hit.boomPlayers, CharaHitPart.ALL, CharaDeath.OBJECT_EXPLOSION);
                  }
                  oi.destroyState = model.checkDestroyState(oi.life);
                  this.sabotageDestroy(room, player, model, oi, damage);
                  const duration = this.duration(oi.useDate);
                  if (oi.animation && oi.animation.duration > 0 && duration >= oi.animation.duration) oi.model!.getAnim(this, oi.animation.nextAnim, duration, oi.animation.duration, oi);
                  objs.push(new ObjectHitInfo(model.updateId, {
                    objId: oi.id, objLife: oi.life, killerSlot: A.slot, objSyncId: model.needSync ? 1 : 0, specialUse: duration,
                    animId1: model.animation, animId2: oi.animation ? oi.animation.id : 255, destroyState: oi.destroyState,
                  }));
                }
                continue;
              }
              if (cfg.sendFailMsg && model === null) this.log(`Fire Obj: ${objectId} Map: ${room.mapId} Invalid Object.`);
              continue;
            }
            default:
              this.log(`HitType: (${ht}) Slot: ${A.slot}`);
              continue;
          }
        }
        if (deaths.length > 0) this.deathSync(room, player, 255, weaponId, deaths);
      }
      S.writeC(hits.length);
      for (const h of hits) {
        writeTV(S, h.startBullet); writeTV(S, h.endBullet); writeTV(S, h.bulletPos);
        S.writeH(h.boomInfo).writeH(h.objectId).writeD(h.hitIndex).writeD(h.weaponId).writeC(h.accessory).writeC(h.extensions);
      }
    }
    if (has(A.flag, Ev.GrenadeHit)) {
      num1 += Ev.GrenadeHit;
      const n = C.c();
      let hits: GrenadeHitInfo[] = [];
      for (let i = 0; i < n; i++) {
        const h: GrenadeHitInfo = {
          weaponId: C.d32(), accessory: C.c(), extensions: C.c(), boomInfo: C.uh(), objectId: C.uh(), hitInfo: C.ud(),
          playerPos: C.uhv(), firePos: C.uhv(), hitPos: C.uhv(), grenadesCount: C.uh(), deathType: C.c(), hitEnum: 0, boomPlayers: null, weaponClass: 0,
        };
        h.hitEnum = hitHelmet(h.hitInfo);
        if (h.boomInfo > 0) { h.boomPlayers = []; for (let k = 0; k < 18; ++k) if ((h.boomInfo & (1 << k)) === 1 << k) h.boomPlayers.push(k); }
        h.weaponClass = idStatics(h.weaponId, 2);
        hits.push(h);
      }
      const deaths: DeathServerData[] = [];
      if (player) {
        let num7 = -1;
        let weaponId = 0;
        for (let index = 0; index < hits.length; ++index) {
          const hit = hits[index];
          const v = this.screenGrenadeHit(room, player, packet, hit);
          if (v === null) { hits.splice(index--, 1); continue; }
          let damage = v;
          const objectId = hit.objectId;
          const part = hitPart(hit.hitInfo);
          weaponId = hit.weaponId;
          const ht = hitType(hit.hitInfo);
          switch (ht) {
            case ObjectType.User: {
              ++num7;
              const victim = room.getPlayer(objectId);
              if (damage > 0 && victim && player.respawnIsValid() && !victim.dead && !victim.immortal) {
                const team = num7 % 2 === 0 ? Team.FR : Team.CT;
                if (hit.deathType === CharaDeath.MEDICAL_KIT) {
                  victim.life += damage;
                  victim.checkLifeValue();
                } else if (hit.deathType === CharaDeath.BOOM && hit.weaponClass !== ClassDino && (team === Team.FR || team === Team.CT)) {
                  damage = Math.ceil(damage / 2.7);
                  this.simpleDeath(room, deaths, objs, player, victim, damage, weaponId, part, hit.deathType);
                } else this.simpleDeath(room, deaths, objs, player, victim, damage, weaponId, part, hit.deathType);
                if (damage > 0) {
                  if (cfg.useHitMarker) this.hitMarker(room, player, hit.deathType, hit.hitEnum, damage);
                  objs.push(new ObjectHitInfo(2, { objId: victim.slot, objLife: victim.life, hitPart: part, killerSlot: player.slot, position: halfSub(victim.position, player.position), deathType: hit.deathType, weaponId }));
                }
                continue;
              }
              hits.splice(index--, 1);
              continue;
            }
            case ObjectType.UserObject:
              continue;
            case ObjectType.Object: {
              const oi = room.getObject(objectId);
              const model = oi?.model ?? null;
              if (oi && model && model.destroyable && oi.life > 0) {
                oi.life -= damage;
                if (oi.life <= 0) {
                  oi.life = 0;
                  this.boomDeath(room, player, damage, weaponId, deaths, objs, hit.boomPlayers, CharaHitPart.ALL, CharaDeath.OBJECT_EXPLOSION);
                }
                oi.destroyState = model.checkDestroyState(oi.life);
                this.sabotageDestroy(room, player, model, oi, damage);
                if (damage > 0) {
                  objs.push(new ObjectHitInfo(model.updateId, {
                    objId: oi.id, objLife: oi.life, killerSlot: A.slot, objSyncId: model.needSync ? 1 : 0, animId1: model.animation,
                    animId2: oi.animation ? oi.animation.id : 255, destroyState: oi.destroyState, specialUse: this.duration(oi.useDate),
                  }));
                }
                continue;
              }
              continue;
            }
            default:
              continue;
          }
        }
        if (deaths.length > 0) this.deathSync(room, player, 255, weaponId, deaths);
      } else hits = [];
      S.writeC(hits.length);
      for (const h of hits) {
        S.writeD(h.weaponId).writeC(h.accessory).writeC(h.extensions).writeH(h.boomInfo).writeH(h.objectId).writeD(h.hitInfo);
        writeHV(S, h.playerPos); writeHV(S, h.firePos); writeHV(S, h.hitPos);
        S.writeH(h.grenadesCount).writeC(h.deathType);
      }
    }
    if (has(A.flag, Ev.GetWeaponForHost)) {
      num1 += Ev.GetWeaponForHost;
      S.writeC(C.c()).writeH(C.uh()).writeH(C.uh()).writeH(C.uh()).writeC(C.c()).writeD(C.d32()).writeC(C.c());
    }
    if (has(A.flag, Ev.FireDataOnObject)) {
      num1 += Ev.FireDataOnObject;
      S.writeC(C.c()).writeC(C.c()).writeC(C.c());
    }
    if (has(A.flag, Ev.FireNHitDataOnObject)) {
      num1 += Ev.FireNHitDataOnObject;
      const portal = C.uh();
      if (player && !player.dead && !(this.serverCombat && packet.peer.startsWith('p'))) this.portalPass(room, player, portal);
      S.writeH(portal);
    }
    if (has(A.flag, Ev.SeizeDataForClient)) {
      num1 += Ev.SeizeDataForClient;
      S.writeT(C.t()).writeC(C.c());
    }
    if (num1 >>> 0 !== A.flag >>> 0) this.log(`PVP - Missing Flag Events: '${A.flag >>> 0}' | '${(A.flag - num1) >>> 0}'`);
    return { objs, out: S.toBytes(), hp };
  }

  // ---------------------------------------------------------------- (e) movement

  /**
   * A reported position of `player` (feet, metres). Returns the position to store and relay instead, or null to keep it.
   * `own`: the record is the sender's own slot (the host's AI seats are tracked, not limited). A move through a wall is held
   * at the last position (WALL_HOLD_MAX times, then taken and struck); a move past the run budget is clamped to it.
   */
  private visiblePoint:MatchCoreOptions["visiblePoint"];
  private visible: MatchCoreOptions["visible"];
  private canAct:(slot:number)=>boolean=()=>true;
  private serverCombat = false;
  private dropAmmo: MatchCoreOptions["dropAmmo"];
  private pickupAmmo: MatchCoreOptions["pickupAmmo"];
  private movementPosition: MatchCoreOptions["movementPosition"];

  /** Trusted drop transforms from server physics, filtered at the point rather than the former owner's location. */
  publishDrops(drops:RoomModel['drops'],receiver?:number):void {
    const room=this.rooms[0];if(!room)return;
    for(const rx of room.players) {
      if(!rx.client || receiver!==undefined && rx.slot!==receiver)continue;
      const visible=drops.filter(d=>d.ammo && (!this.visiblePoint || this.visiblePoint(rx.slot,d.pos)));
      for(let i=0;i<visible.length;i+=18) {
        const records=visible.slice(i,i+18).map(d=>encodeDropped(d.idx,{pos:d.pos,ammo:d.taken?0:d.ammo?.ammo??0,extra:0,reserve:d.taken?0:d.ammo?.reserve??0,resting:true,flags:d.flags??0,weaponId:d.ammo?.weapon??0,owner:d.owner}));
        const size=records.reduce((n,r)=>n+r.length,0),actions=new Uint8Array(size);let at=0;for(const r of records){actions.set(r,at);at+=r.length;}
        this.send(rx.client,this.baseWriteCode(4,actions,255,this.duration(room.startTime),room.serverRound,rx.respawnByServer,0,rx.playerIdByServer),true);
      }
    }
  }

  /** Losing control cancels held actions, not the character or its combat state. */
  stopPlayerInput(slot:number):void {
    const player=this.rooms[0]?.players[slot];
    if(player){player.c4Time=0;player.c4First=0;player.c4Last=0;}
  }

  /** A new transport receives current life; reconnecting never runs RespawnSync. */
  syncPlayerLife(slot:number):void {
    const room=this.rooms[0],player=room?.players[slot];if(!room||!player?.client)return;
    const actions=eventsActionCode([new ObjectHitInfo(2,{objId:slot,objLife:player.dead?0:player.life,killerSlot:255,position:half3(0,0,0),deathType:0,weaponId:0})]);
    this.send(player.client,this.baseWriteCode(4,actions,255,this.duration(room.startTime),room.serverRound,player.respawnByServer,0,player.playerIdByServer),true);
  }

  /** Environmental damage comes from the authoritative movement result, including recent-enemy death credit. */
  movementDamage(slot: number, damage: number): void {
    const room = this.rooms[0], player = room?.players[slot];
    if (!room || !player || player.dead || damage <= 0) return;
    const deaths: DeathServerData[] = [], objs: ObjectHitInfo[] = [];
    const credit = this.recentAttacker(room, player), killer = credit?.killer ?? player, weapon = credit?.weaponId ?? 0;
    this.simpleDeath(room, deaths, objs, player, player, damage, weapon, 0, 0);
    objs.push(new ObjectHitInfo(2, { objId: slot, objLife: player.life, hitPart: 0, killerSlot: killer.slot, position: player.position, deathType: 0, weaponId: weapon }));
    if (deaths.length) this.deathSync(room, killer, killer.slot, weapon, deaths);
    for (const rx of room.players) if (rx.client) {
      const code = eventsActionCode(objs, [], (slot, life) => rx.slot === slot || rx.dead ? life : this.maskedLife(room, slot, life));
      this.send(rx.client, this.baseWriteCode(4, code, 255, this.duration(room.startTime), room.serverRound, player.respawnByServer, 0, player.playerIdByServer), true, deaths.length > 0);
    }
  }

  serverHit(attackerSlot:number,victimSlot:number,weapon:number,damage:number,head=false,allowDead=false,friendlyFire=false,impact?: {dir: V3; blast: boolean}):number {
    const room=this.rooms[0],attacker=room?.players[attackerSlot],victim=room?.players[victimSlot];
    if(!room||!attacker||!victim||victim.dead||victim.immortal||victim.protectedUntil>this.now()||(!allowDead&&attacker.dead))return 0;
    if(!friendlyFire&&attacker!==victim&&room.roomType!==RoomCondition.FreeForAll&&swappedTeam(attacker,room)===swappedTeam(victim,room))return 0;
    const before=victim.life;
    damage=Math.max(0,Math.round(damage*(1-(victim.combatEffects.defense??0))));
    let deathType:number=head?CharaDeath.HEADSHOT:CharaDeath.DEFAULT;
    if(room.roomType===RoomCondition.DeathMatch&&room.rule===MapRules.HeadHunter&&!head)damage=1;
    if(room.roomType===RoomCondition.DeathMatch&&room.rule===MapRules.Chaos)damage=200;
    const deaths:DeathServerData[]=[],objs:ObjectHitInfo[]=[];
    if(attacker!==victim){victim.lastHitBy=attacker.slot;victim.lastHitAt=this.now();victim.lastHitWeapon=weapon;}
    this.simpleDeath(room,deaths,objs,attacker,victim,damage,weapon,head?CharaHitPart.HEAD:CharaHitPart.ALL,deathType);
    objs.push(new ObjectHitInfo(2,{objId:victim.slot,objLife:victim.life,hitPart:head?CharaHitPart.HEAD:CharaHitPart.ALL,killerSlot:attacker.slot,position:impact ? half3(...impact.dir) : halfSub(victim.position,attacker.position),blast:impact?.blast ?? false,deathType,weaponId:weapon}));
    if(deaths.length)this.deathSync(room,attacker,255,weapon,deaths);
    this.hitMarker(room,attacker,deathType,HitType.Normal,damage);
    for(const rx of room.players)if(rx.client){const disclosed=(!this.visible||this.visible(rx.slot,attacker.slot))?objs:objs.map(o=>new ObjectHitInfo(o.type,{...o,position:half3(0,0,0)}));const code=eventsActionCode(disclosed,[],(slot,life)=>rx.slot===slot||rx.dead?life:this.maskedLife(room,slot,life));this.send(rx.client,this.baseWriteCode(4,code,255,this.duration(room.startTime),room.serverRound,attacker.respawnByServer,0,attacker.playerIdByServer),true,deaths.length > 0);}
    return before-victim.life;
  }

  serverHeal(slot:number,amount:number):void {
    const room=this.rooms[0],p=room?.players[slot];if(!room||!p||p.dead)return;p.life=Math.min(p.maxLife,p.life+Math.max(0,amount));
    const code=eventsActionCode([new ObjectHitInfo(2,{objId:slot,objLife:p.life})]);this.send(p.client,this.baseWriteCode(4,code,255,this.duration(room.startTime),room.serverRound,p.respawnByServer,0,p.playerIdByServer),true);
  }

  serverObjectHit(slot:number,index:number,damage:number):number|null {
    const room=this.rooms[0],p=room?.players[slot],o=room?.getObject(index),model=o?.model;
    if(!room||!p||p.dead||!o||!model?.destroyable||o.life<=0)return null;
    const team=swappedTeam(p,room),colour=model.ultraSync===1||model.ultraSync===3?0:model.ultraSync===2||model.ultraSync===4?1:null;
    if(colour!==null&&(room.roomType===RoomCondition.Defense?team!==0:colour===team))return null;
    o.life=Math.max(0,o.life-damage);o.destroyState=model.checkDestroyState(o.life);this.sabotageDestroy(room,p,model,o,damage);
    const objs=[new ObjectHitInfo(model.updateId,{objId:o.id,objLife:o.life,killerSlot:slot,objSyncId:model.needSync?1:0,specialUse:this.duration(o.useDate),animId1:model.animation,animId2:o.animation?.id??255,destroyState:o.destroyState})];
    for(const rx of room.players)if(rx.client)this.send(rx.client,this.baseWriteCode(4,eventsActionCode(objs),255,this.duration(room.startTime),room.serverRound,p.respawnByServer,0,p.playerIdByServer),true);
    return o.life;
  }

  setMovementPosition(slot: number, p: V3, crouching?: boolean): void {
    const player = this.rooms[0]?.players[slot];
    if (!player) return;
    player.position = half3(...p);
    player.track.accept(this.now(), p, false);
    if (player.track.last) player.track.last.crouching = crouching;
  }

  private trackMove(room: RoomModel, player: PlayerModel, own: boolean, pk: PacketModel, p: V3): V3 | null {
    const now = pk.receiveDate;
    const track = player.track;
    const checked = this.cfg.moveCheck && own && player.client !== null && !player.dead && now >= player.vehicleUntil;
    const prev = track.last;
    if (checked && prev && now >= track.freeUntil) {
      const geo = this.geometry?.(room.mapId);
      if (geo?.crosses([prev.p[0], prev.p[1] + MOVE_PROBE_Y, prev.p[2]], [p[0], p[1] + MOVE_PROBE_Y, p[2]])) {
        if (++player.wallHolds < WALL_HOLD_MAX) {
          track.hold(now);
          this.reject(room, pk, "move", `slot ${player.slot} moving through a wall, held at its last position`, false);
          return prev.p;
        }
        player.wallHolds = 0;
        this.reject(room, pk, "noclip", `slot ${player.slot} kept moving through a wall (${WALL_HOLD_MAX} updates)`, true);
        track.reset(now, 0, false); // the reported position becomes the anchor: never frozen for good
      } else player.wallHolds = 0;
    }
    if (checked && track.spawnPending && now < track.freeUntil) {
      const spawn = this.spawnCheck(room, player, pk, p);
      if (spawn) { track.accept(now, spawn, false); return spawn; }
      if (now >= track.freeUntil) { track.accept(now, p, false); return null; } // landed on a spawn point: taken as is
    }
    const r = track.accept(now, p, checked);
    if (r.over > 0) {
      this.reject(room, pk, "speed", `slot ${player.slot} moved ${r.over.toFixed(1)} m past its run budget`, r.over > MOVE_LIMITS.teleport);
      return r.p;
    }
    return null;
  }

  /**
   * (e') [RECRIADO] inside a respawn's free window: a position on one of the map's spawn points ends the check; a step within
   * the run budget from where the slot was (the packets before the client's own teleport) passes; any other jump is refused
   * (a strike) and the slot is put on the nearest spawn point instead. Returns that point, or null = take `p`.
   */
  private spawnCheck(room: RoomModel, player: PlayerModel, pk: PacketModel, p: V3): V3 | null {
    const spawns = this.geometry?.(room.mapId)?.spawns;
    const track = player.track;
    if (!spawns?.length) { track.spawnPending = false; return null; }
    let best: V3 = spawns[0], bd = Infinity;
    for (const s of spawns) {
      const h = Math.hypot(p[0] - s[0], p[2] - s[2]), v = Math.abs(p[1] - s[1]);
      // on the point: the teleport the free window was for is done, the run budget holds from here
      if (h <= SPAWN_REACH && v <= SPAWN_REACH_Y) { track.spawnPending = false; track.freeUntil = pk.receiveDate; return null; }
      const d = Math.hypot(h, v);
      if (d < bd) { bd = d; best = s; }
    }
    const ref = track.last ?? track.anchor;
    if (ref && Math.hypot(p[0] - ref.p[0], p[2] - ref.p[2]) <= SPAWN_STEP && Math.abs(p[1] - ref.p[1]) <= SPAWN_REACH_Y) return null;
    this.reject(room, pk, "spawn", `slot ${player.slot} respawned ${bd.toFixed(1)} m from any spawn point, put on the nearest`, true);
    track.spawnPending = false;
    track.freeUntil = pk.receiveDate; // and from it on, the run budget: a second forged packet gets no new window
    return [best[0], best[1], best[2]];
  }

  // ---------------------------------------------------------------- anti-cheat
  // Server.Match trusted the PB client (AntiScript = False). Here every guest's browser is untrusted, so each hit of a record
  // passes (b) loadout -> (a) damage / range -> (c) fire rate before it is relayed or applied; a failing hit is dropped and
  // logged, a hard failure ((a), (b), a record for another slot) is a strike. The leader's own hits pass the same checks.

  /**for one HitData: false = drop it. `propBreak`: the same record breaks a prop (its blast may ride these hits) */
  private screenHit(room: RoomModel, player: PlayerModel, pk: PacketModel, hit: HitDataInfo, propBreak: boolean): boolean {
    if (this.noEffectObject(room, hit.hitIndex, hit.objectId)) return false;
    if(this.serverCombat && pk.peer.startsWith("p"))return false;
    const w = this.loadoutWeapon(room, player, hit.weaponId, pk);
    if (w === null) return false;
    const st = this.statsOf(w);
    const raw = hitDamageNormal(hit.hitIndex);
    if (this.cfg.antiScript) {
      if (!st) return this.reject(room, pk, "stats", `The Item Statistic was not found. Please add: ${hit.weaponId} to config!`, true);
      const blast = propBreak ? this.data.propBlast?.[room.mapId] ?? 0 : 0;
      // DeathMatch Chaos: every player hit is 200 (the User path below replaces the damage), so its raw value is not capped
      const chaos = room.roomType === RoomCondition.DeathMatch && room.rule === MapRules.Chaos && hitType(hit.hitIndex) === ObjectType.User;
      if (!chaos && this.validateHitData(raw, hit, st, w, blast) === null) {
        return this.reject(room, pk, "damage", `hit ${raw} part ${hitPart(hit.hitIndex)} with ${hit.weaponId} on ${hit.objectId}`, true);
      }
      if (!chaos && hitType(hit.hitIndex) === ObjectType.User) {
        // (a') at the hit's distance the item does less than at point blank: more than that is cut to it (no strike: the
        // client's range / title data may differ a little from ours)
        const bound = this.falloffBound(hit, st, w, player);
        if (raw > bound) {
          this.reject(room, pk, "falloff", `hit ${raw} cut to ${bound} at ${dist(hit.start, hit.end).toFixed(1)} m with ${hit.weaponId}`, false);
          hit.hitIndex = ((hit.hitIndex & 0x1fffff) | (bound << 21)) >>> 0;
        }
      }
    }
    if (this.cfg.hitGeometry && hitType(hit.hitIndex) === ObjectType.User && !this.hitGeometryOk(room, player, pk, hit, w, st, propBreak)) return false;
    if (this.cfg.hitGeometry && hitType(hit.hitIndex) === ObjectType.Object && !this.objectHitOk(room, player, pk, hit, w, st)) return false;
    return this.underFireRate(room, player, pk, w, st, hitType(hit.hitIndex) === ObjectType.Object ? `o${hit.objectId}` : `u${hit.objectId}`);
  }

  /**
   * (d) where a server-applied hit happened, against what the server relayed:
   *   - the shot starts at the shooter's eye (its own trail of the last SHOOTER_WINDOW_MS); a blast (explosive item, or a
   *     record that breaks a prop) starts at the blast centre instead, anywhere
   *   - the hit point is on the victim's body where it stood in the shooter's rewind window (its round trip + the client's
   *     interpolation delay, lagComp.ts rewindWindow); a head hit high enough on it
   *   - no wall between the two the client's bullet could not pass (map collision, mapGeometry.ts); a thrown blast is not
   *     tested (the client's grenade reaches through walls: WeaponSystem 0x60e9c0 sphere query)
   * A miss within GROSS_MISS of the tolerance is dropped (lag, animation); beyond it, and every wall, is a strike.
   */
  private hitGeometryOk(room: RoomModel, player: PlayerModel, pk: PacketModel, hit: HitDataInfo, w: number, st: ItemStat | undefined, propBreak: boolean): boolean {
    const victim = room.getPlayer(hit.objectId);
    if (!victim || victim === player) return true; // the User path drops / ignores it
    const now = pk.receiveDate;
    const cls = itemClassified(idStatics(w, 2));
    const thrown = cls === 4;
    const blast = thrown || propBreak;
    const { start, end } = hit;
    if (dist(start, end) < 1e-3) return this.reject(room, pk, "origin", `hit on slot ${victim.slot} carries no bullet origin`, true);
    if (!blast) {
      const own = player.track.trail(now - SHOOTER_WINDOW_MS, now);
      if (own.length === 0) return this.reject(room, pk, "eye", `shot before any position of its own`, false);
      const miss = missOnTrail(own, start, EYE);
      if (miss > 0) return this.reject(room, pk, "eye", `shot starts ${miss.toFixed(1)} m off its own position`, miss > GROSS_MISS);
    }
    // a prop's own blast (the record breaks it) rides the breaker's weapon but is centred on the prop: not a grenade's
    if (thrown && !propBreak && this.cfg.grenadeCheck && !this.blastOf(room, player, pk, w, start)) return false;
    const win = rewindWindow(this.rttOf?.(pk.peer));
    const trail = victim.track.trail(now - win, now);
    if (trail.length === 0) return this.reject(room, pk, "victim", `slot ${victim.slot} had no position in the last ${win} ms`, false);
    const head = webHitPart(hit.hitIndex) === CharaHitPart.HEAD && !blast;
    const vmiss = missOnTrail(trail, end, head ? { ...BODY, low: BODY.headLow } : BODY);
    if (vmiss > 0) {
      return this.reject(room, pk, "victim", `${head ? "head " : ""}hit lands ${vmiss.toFixed(1)} m off slot ${victim.slot} (rewound ${win} ms)`, vmiss > GROSS_MISS);
    }
    if (!thrown) {
      const geo = this.geometry?.(room.mapId);
      const v = geo?.wallsBetween(start, end, st?.range ?? 200, cls === 3);
      if (v?.blocked) return this.reject(room, pk, "wall", `hit on slot ${victim.slot} through ${v.why}`, true);
    }
    return true;
  }

  /**
   * (d) [RECRIADO] a hit on a map object the match keeps (a Destroy / Defence objective): the shot starts at the shooter's eye,
   * lands near the objective (props.json position, when the map has it) and no wall the bullet could not pass stands in the way
   * up to OBJECTIVE_WALL_TRIM before the hit point (the line ends at the prop's centre, inside its own shape). The position and
   * wall misses only drop the hit [INFERIDO: no Destroy map was at hand to measure the honest spread].
   */
  private objectHitOk(room: RoomModel, player: PlayerModel, pk: PacketModel, hit: HitDataInfo, w: number, st: ItemStat | undefined): boolean {
    const now = pk.receiveDate;
    const cls = itemClassified(idStatics(w, 2));
    const { start, end } = hit;
    if (dist(start, end) < 1e-3) return this.reject(room, pk, "origin", `hit on object ${hit.objectId} carries no bullet origin`, true);
    if (cls === 4) return true; // a blast: its centre is anywhere (as on a player)
    const own = player.track.trail(now - SHOOTER_WINDOW_MS, now);
    if (own.length === 0) return this.reject(room, pk, "eye", `shot before any position of its own`, false);
    const miss = missOnTrail(own, start, EYE);
    if (miss > 0) return this.reject(room, pk, "eye", `shot on object ${hit.objectId} starts ${miss.toFixed(1)} m off its own position`, miss > GROSS_MISS);
    const geo = this.geometry?.(room.mapId);
    const at = geo?.objectives.get(hit.objectId);
    if (at && dist(end, at) > OBJECTIVE_REACH) return this.reject(room, pk, "object", `hit lands ${dist(end, at).toFixed(1)} m from object ${hit.objectId}`, false);
    const len = dist(start, end);
    if (geo && len > OBJECTIVE_WALL_TRIM) {
      const k = (len - OBJECTIVE_WALL_TRIM) / len;
      const short: V3 = [start[0] + (end[0] - start[0]) * k, start[1] + (end[1] - start[1]) * k, start[2] + (end[2] - start[2]) * k];
      const v = geo.wallsBetween(start, short, st?.range ?? 200, cls === 3);
      if (v.blocked) return this.reject(room, pk, "wall", `hit on object ${hit.objectId} through ${v.why}`, false);
    }
    return true;
  }

  /**
   * (h) [RECRIADO] who gets the kill when `victim` dies by its own hand (a fall, its own grenade, the world): the last enemy that
   * damaged it, if that was within SUICIDE_CREDIT_MS and the enemy is still in the match; null = a plain suicide.
   */
  recentAttacker(room: RoomModel, victim: PlayerModel, now = this.now()): { killer: PlayerModel; weaponId: number } | null {
    if (victim.lastHitBy < 0 || now - victim.lastHitAt > SUICIDE_CREDIT_MS) return null;
    const killer = room.getPlayer(victim.lastHitBy);
    if (!killer || killer === victim) return null; // dead since or not, it hit last; Game checks the slot is still in the battle
    return { killer, weaponId: victim.lastHitWeapon };
  }

  /** (h) what a receiver that is not `slot` and not watching sees of its life: full while alive, 0 once dead */
  private maskedLife(room: RoomModel, slot: number, life: number): number {
    if (life <= 0) return 0;
    return Math.max(1, Math.min(0xffff, room.getPlayer(slot)?.maxLife ?? 100));
  }

  /** (i) a SubHead.Grenade record of the sender: false = not relayed */
  private grenadeRecord(room: RoomModel, pk: PacketModel, netIdx: number, state: number, owner: number, weaponId: number, p: V3): boolean {
    if (owner !== pk.slot) return this.reject(room, pk, "grenade", `grenade record for slot ${owner}`, true);
    const player = room.getPlayer(pk.slot);
    if (!player) return false;
    const now = pk.receiveDate, st = state & 0x7f;
    const live = room.grenades.find((g) => g.owner === owner && g.netIdx === netIdx);
    if (st === GRENADE_FLY && !live) {
      const w = this.loadoutWeapon(room, player, weaponId, pk);
      if (w === null) return false;
      if (itemClassified(idStatics(w, 2)) !== 4) return this.reject(room, pk, "grenade", `throw of ${weaponId}, not a throwable`, true);
      const max = Math.max(2, Math.ceil((this.statsOf(w)?.hits ?? 2) / 2)) + 1;
      if (++player.throws > max) return this.reject(room, pk, "grenade", `throw ${player.throws} this life (most ${max})`, true);
      room.grenades.push({ owner, netIdx, group: this.groupOf(w), at: now, throwPos: p, explodePos: null, blastAt: 0, blastPos: null });
      if (room.grenades.length > GRENADES_KEPT) room.grenades.shift();
      return true;
    }
    if (!live) return this.reject(room, pk, "grenade", `grenade ${netIdx} state ${st} that was never thrown`, false);
    if (st === GRENADE_FLY) {
      // the index came round again (seq % 16): a new throw
      room.grenades.splice(room.grenades.indexOf(live), 1);
      return this.grenadeRecord(room, pk, netIdx, state, owner, weaponId, p);
    }
    if (st === GRENADE_EXPLODE) {
      if (dist(live.throwPos, p) > GRENADE_REACH) return this.reject(room, pk, "grenade", `grenade ${netIdx} goes off ${dist(live.throwPos, p).toFixed(0)} m from its throw`, false);
      if (live.blastPos && dist(live.blastPos, p) > BLAST_MATCH) this.reject(room, pk, "blast", `grenade ${netIdx} goes off ${dist(live.blastPos, p).toFixed(1)} m from its blast hits`, false);
      live.explodePos ??= p;
    }
    return true;
  }
  /** (i) the grenade of `player` this blast hit (centre `c`) belongs to; null = refused */
  private blastOf(room: RoomModel, player: PlayerModel, pk: PacketModel, w: number, c: V3): RoomModel["grenades"][number] | null {
    const now = pk.receiveDate, group = this.groupOf(w);
    let near = Infinity;
    for (let i = room.grenades.length - 1; i >= 0; i--) {
      const g = room.grenades[i];
      if (g.owner !== player.slot || g.group !== group) continue;
      if (g.blastPos) {
        // the same blast, a moment later (its other victims / head line, the next packet)
        if (now - g.blastAt <= BLAST_WINDOW_MS && dist(g.blastPos, c) <= BLAST_MATCH) return g;
        continue;
      }
      if (now - g.at > GRENADE_LIFE_MS) continue;
      const d = g.explodePos ? dist(g.explodePos, c) : dist(g.throwPos, c);
      if (d <= (g.explodePos ? BLAST_MATCH : GRENADE_REACH)) { g.blastAt = now; g.blastPos = c; return g; }
      near = Math.min(near, d);
    }
    this.reject(room, pk, "blast", Number.isFinite(near) ? `blast ${near.toFixed(1)} m from its grenade` : `blast of ${w} with no grenade of it going off`, !Number.isFinite(near));
    return null;
  }

  /** (g) the weapon a pick-up takes: the one with the pick-up's index if it lies near the slot, else the nearest of the same
   *  kind; none untaken within PICKUP_REACH = refused (logged, no strike: two players reaching for one gun is honest) */
  private takeDrop(room: RoomModel, player: PlayerModel, pk: PacketModel, d: DropInfo): boolean {
    if(player.dead || !this.canAct(player.slot))return false;
    const group = this.groupOf(d.weaponId), at = vec(player.position), idx = d.flags & 0x1f;
    let best: RoomModel["drops"][number] | null = null, bd = Infinity;
    for (const e of room.drops) {
      if (e.taken || e.group !== group) continue;
      const k = dist(e.pos, at) - (e.idx === idx ? 0.01 : 0); // the named one wins a tie
      if (k < bd) { bd = k; best = e; }
    }
    if (!best || bd > (this.serverCombat?PB_DROP.pickupRadius:PICKUP_REACH)) {
      return this.reject(room, pk, "pickup", best ? `pick-up of ${d.weaponId} ${bd.toFixed(1)} m from the nearest one` : `pick-up of ${d.weaponId}: none lies on the floor`, false);
    }
    if(this.serverCombat && best.born!==undefined && (this.now()-best.born>PB_DROP.life*1000 && PB_DROP.timedStageModes.includes(room.roomType>>2) || !best.ammo || best.ammo.ammo+best.ammo.reserve<=0))return false;
    if(this.pickupAmmo){
      if(!best.ammo||!this.pickupAmmo(player.slot,best.ammo))return false;
      d.weaponId=best.ammo.weapon;d.ammoPrin=best.ammo.ammo;d.ammoDual=0;d.ammoTotal=best.ammo.reserve;
    }
    best.taken = true;
    return true;
  }
  /** a DroppedWeapon sync: the weapon rolled / fell to `p` (its owner's client simulates it), within DROP_DRIFT of where it was dropped */
  private dropMoved(room: RoomModel, owner: number, idx: number, p: V3): void {
    for (let i = room.drops.length - 1; i >= 0; i--) {
      const e = room.drops[i];
      if (e.owner !== owner || e.idx !== idx || e.taken) continue;
      if (dist(e.origin, p) <= DROP_DRIFT) e.pos = p;
      return;
    }
  }

  /**for one GrenadeHit (the web client never sends one): the damage to apply, null = drop it */
  private screenGrenadeHit(room: RoomModel, player: PlayerModel, pk: PacketModel, hit: GrenadeHitInfo): number | null {
    if(this.serverCombat && pk.peer.startsWith("p"))return null;
    const w = this.loadoutWeapon(room, player, hit.weaponId, pk);
    if (w === null) return null;
    const v = this.validateGrenadeHit(hitDamageNormal(hit.hitInfo), hit, w);
    if (v === null) { this.reject(room, pk, "damage", `grenade hit ${hitDamageNormal(hit.hitInfo)} with ${hit.weaponId}`, true); return null; }
    const victim = hitType(hit.hitInfo) === ObjectType.Object ? `o${hit.objectId}` : `u${hit.objectId}`;
    return this.underFireRate(room, player, pk, w, this.statsOf(w), victim) ? v : null;
  }

  /** AllUtils.ValidateHitData with antiScript on, for the resolved item `w`. Deviations, each because a web hit
   * would fail the original: the cap is never below the honest maximum, max(pef / blade base) x PART_RATE_MAX x
   * (1 + DAMAGE_UP_MAX) (Cheytac: XML 95, pef 173); a head hit is capped at 1.5x the item damage (unchecked in the original, and
   * not on a map object, which takes the damage as is); a record that breaks a prop may carry its blast (`blast`). */
  private validateHitData(raw: number, hit: HitDataInfo, st: ItemStat, w: number, blast: number): number | null {
    const cls = itemClassified(idStatics(w, 2));
    const num1 = dist(hit.start, hit.end);
    // [RECRIADO] slack: the web hit is measured eye (or blast centre) -> hit point (Server.Match compared the exact Range)
    const range = cls === 3 ? st.range + MELEE_RANGE_SLACK : st.range * (1 + RANGE_SLACK_RATE) + RANGE_SLACK;
    if (cls === 3 || num1 <= range) {
      if (cls === 3 && num1 > range) return null;
      if (hitType(hit.hitIndex) === ObjectType.User) {
        // server-applied: the damage already carries the zone rate (head 1.5 / torso 1 / limb 0.8) and at most the +10 % coupon;
        // +1 for the client's rounding (pbCalcDamage: trunc(x + 0.5))
        const part = webHitPart(hit.hitIndex);
        const rate = part === CharaHitPart.HEAD ? ZONE_MULTIPLIER.head : part === 2 ? ZONE_MULTIPLIER.limb : ZONE_MULTIPLIER.torso;
        if (raw > Math.trunc((st.damageMax ?? st.damage) * rate * (1 + DAMAGE_UP_MAX) + 0.5) + 1) return null;
      } else if (webHitPart(hit.hitIndex) !== CharaHitPart.HEAD || hitType(hit.hitIndex) === ObjectType.Object) {
        const num2 = cls === 3 ? st.damage : st.damage + Math.trunc((st.damage * 30) / 100);
        const honest = Math.trunc((st.damageMax ?? st.damage) * PART_RATE_MAX * (1 + DAMAGE_UP_MAX) + 0.5);
        if (raw > Math.max(num2, honest, blast)) return null;
      } else if (raw > Math.round((st.damageMax ?? st.damage) * HEADSHOT_MULTIPLIER)) return null;
      return raw;
    }
    return null;
  }

  /**
   * [RECRIADO] the most a server-applied hit of `w` can honestly do at its distance (eye -> hit point, checked by (d)):
   * WeaponSystem pbHitDamage = pbCalcDamage(base x zone rate, distanceRate) with the shooter's titles (DPD_Rate percent on the
   * slope, Fire_Range on the range), the best base the item has, the +10 % coupon and the client's rounding (+1).
   */
  private falloffBound(hit: HitDataInfo, st: ItemStat, w: number, player: PlayerModel): number {
    const part = webHitPart(hit.hitIndex);
    const rate = part === CharaHitPart.HEAD ? ZONE_MULTIPLIER.head : part === 2 ? ZONE_MULTIPLIER.limb : ZONE_MULTIPLIER.torso;
    const base = (st.damageMax ?? st.damage) * rate * (1 + DAMAGE_UP_MAX);
    const fx = player.titleFx;
    const cls = itemClassified(idStatics(w, 2));
    let dr = 1;
    if (fx && st.dpdRate && cls !== 3 && cls !== 4 && st.range > 0) {
      const range = st.range + Math.max(0, fx.range);
      const k = Math.min(Math.max(0, dist(hit.start, hit.end) - FALLOFF_DIST_SLACK) / range, 1);
      dr = 1 - k * Math.min(1, Math.max(0, st.dpdRate * (1 + 0.01 * fx.dpd)));
    }
    return Math.trunc(Math.max(1, base * dr + 0.5)) + 1;
  }

  /** AllUtils.ValidateGrenadeHit, for the resolved item `w` */
  private validateGrenadeHit(raw: number, hit: GrenadeHitInfo, w: number): number | null {
    if (!this.cfg.antiScript) return raw * 2;
    const st = this.statsOf(w);
    if (!st) { this.log(`The Item Statistic was not found. Please add: ${hit.weaponId} to config!`); return null; }
    if (itemClassified(idStatics(w, 2)) === 4) {
      if (dist(vec(hit.firePos), vec(hit.hitPos)) > st.range || raw > st.damage) return null;
    }
    return raw * 2;
  }

  /** a hit on an object Server.Match has no model for (the web's prop breaks, PROP_ID_BASE): it changes nothing here */
  private noEffectObject(room: RoomModel, hitIndex: number, objectId: number): boolean {
    return hitType(hitIndex) === ObjectType.Object && !room.getObject(objectId)?.model;
  }

  private groupOf(id: number): number { return this.data.weaponGroup?.[id] ?? id; }
  /** itemStats of an item, or of its name group's first id (a legacy WEAPON_IDS id, battle.ts); a variant (skin) has
   * its base gun's stats (src/lobby/equipment/variants.ts) */
  private statsOf(id: number): ItemStat | undefined {
    const s = this.data.itemStats, g = this.groupOf(id);
    return s?.[weaponBase(id)] ?? s?.[weaponBase(g)] ?? s?.[id] ?? s?.[g];
  }
  private addToLoadout(lo: Set<number>, id: number): void {
    if (id <= 0) return;
    lo.add(id);
    const alt = this.statsOf(id)?.alt;
    if (alt) lo.add(alt);
  }

  /**the slot's own item a hit / WeaponSync names (the client names it by name: a same-name id of the item is
   * that item), or null = not one the slot has (a strike). A seat that never had a RespawnSync (AI) has no loadout. */
  private loadoutWeapon(room: RoomModel, player: PlayerModel, id: number, pk: PacketModel): number | null {
    const lo = player.loadout;
    if (!this.cfg.checkLoadout || !lo || lo.has(id)) return id;
    const g = this.groupOf(id);
    for (const w of lo) if (this.groupOf(w) === g) return w;
    this.reject(room, pk, "loadout", `weapon ${id} is not in slot ${player.slot}'s loadout [${[...lo].join(", ")}]`, true);
    return null;
  }

  /**at most FIRE_RATE_SLACK over hits x 1 / fireDelay (title Fire_Speed and GetFireDelay's floor included) per
   * FIRE_WINDOW_MS, + one shot of jitter; per victim for a multi-target item, per weapon otherwise. Not a strike: network
   * jitter can bunch honest hits. */
  private underFireRate(room: RoomModel, player: PlayerModel, pk: PacketModel, w: number, st: ItemStat | undefined, victim: string): boolean {
    if (!this.cfg.fireRateCap || !st) return true;
    const hits = st.hits ?? 1;
    const delay = Math.max(FIRE_DELAY_MIN, st.fireDelay - FIRE_SPEED_TITLE_MAX);
    const limit = Math.floor((hits * (FIRE_WINDOW_MS / 1000) / delay) * (1 + FIRE_RATE_SLACK)) + hits;
    const key = `${room.uniqueRoomId}:${player.slot}:${this.groupOf(w)}${st.multi || victim[0] === "o" ? `:${victim}` : ""}`;
    const now = pk.receiveDate;
    const log = (this.fireLog.get(key) ?? []).filter((t) => now - t < FIRE_WINDOW_MS);
    if (log.length >= limit) {
      this.fireLog.set(key, log);
      this.reject(room, pk, "rate", `slot ${player.slot} over ${limit} hits / ${FIRE_WINDOW_MS} ms with ${w}`, false);
      return false;
    }
    log.push(now);
    this.fireLog.set(key, log);
    if (this.fireLog.size > 4096) for (const [k, v] of this.fireLog) if (now - v[v.length - 1] >= FIRE_WINDOW_MS) this.fireLog.delete(k);
    return true;
  }

  /** a rejected datagram part: a rate-limited log line, and for a hard one a strike on the sender's slot; strikeLimit
   * strikes within STRIKE_WINDOW_MS drop that guest (never the host's own link) and its slot may not register again.
   * Always false (the caller's). */
  private reject(room: RoomModel, pk: PacketModel, kind: string, detail: string, hard: boolean): false {
    this.stats.rejected++;
    const now = pk.receiveDate;
    const wk = `${pk.slot}:${kind}`;
    const w = this.warned.get(wk);
    if (!w || now - w.at >= WARN_EVERY_MS) {
      this.warned.set(wk, { at: now, n: 0 });
      const line = `[anti-cheat] slot ${pk.slot}: ${detail}${w?.n ? ` (+${w.n} more since the last line)` : ""}`;
      if (this.out.warn) this.out.warn(line); else this.log(line);
    } else w.n++;
    if (!hard || this.cfg.strikeLimit <= 0 || room.kicked.has(pk.slot)) return false;
    const sk = `${room.uniqueRoomId}:${pk.slot}`;
    const list = (this.strikes.get(sk) ?? []).filter((t) => now - t < STRIKE_WINDOW_MS);
    list.push(now);
    this.strikes.set(sk, list);
    if (list.length >= this.cfg.strikeLimit) {
      room.kicked.add(pk.slot);
      this.strikes.delete(sk);
      const why = `${list.length} anti-cheat strikes in ${STRIKE_WINDOW_MS / 1000} s (last: ${kind})`;
      this.log(`slot ${pk.slot} dropped: ${why}`);
      this.out.kick?.(pk.peer, why);
    }
    return false;
  }

  // ---------------------------------------------------------------- RoomModel.SyncInfo

  private syncInfo(room: RoomModel, objs: ObjectHitInfo[], type: number): void {
    if (room.botMode || !room.objectsIsValid()) return;
    const d1 = this.duration(room.lastObjsSync);
    const d2 = this.duration(room.lastPlayersSync);
    if (d1 >= 0.5 && (type & 1) === 1) {
      room.lastObjsSync = this.now();
      for (const oi of room.objects) {
        const model = oi.model;
        if (model && ((model.destroyable && oi.life !== model.life) || model.needSync)) {
          const d3 = this.duration(oi.useDate);
          const anim = oi.animation;
          if (anim && anim.duration > 0 && d3 >= anim.duration) model.getAnim(this, anim.nextAnim, d3, anim.duration, oi);
          objs.push(new ObjectHitInfo(model.updateId, {
            objSyncId: model.needSync ? 1 : 0, animId1: model.animation, animId2: oi.animation ? oi.animation.id : 255,
            destroyState: oi.destroyState, objId: model.id, objLife: oi.life, specialUse: d3,
          }));
        }
      }
    }
    if (d2 < 0.5 || (type & 2) !== 2) return;
    room.lastPlayersSync = this.now();
    for (const p of room.players) {
      if (!p.immortal && (p.maxLife !== p.life || p.dead)) objs.push(new ObjectHitInfo(4, { objId: p.slot, objLife: p.life }));
    }
  }

  // ---------------------------------------------------------------- DamageManager / AssistManager

  private simpleDeath(room: RoomModel, deaths: DeathServerData[], objs: ObjectHitInfo[], killer: PlayerModel, victim: PlayerModel, damage: number, weaponId: number, part: number, deathType: number): void {
    victim.life -= damage;
    if (victim.life <= 0) {
      victim.life = 0;
      victim.dead = true;
      victim.lastDie = this.now();
    }
    this.addAssist(room, victim, killer, victim.life);
    if (victim.life > 0) {
      victim.dead = false;
      objs.push(new ObjectHitInfo(5, { objId: victim.slot, killerSlot: killer.slot, deathType, objLife: victim.life, hitPart: part }));
    } else this.kill(room, deaths, victim, killer, deathType);
  }

  /** DamageManager.StaticMethod0 */
  private kill(room: RoomModel, deaths: DeathServerData[], victim: PlayerModel, killer: PlayerModel, deathType: number): void {
    victim.life = 0;
    victim.dead = true;
    victim.lastDie = this.now();
    const assist = this.getAssist(victim.slot, room.roomId);
    const d: DeathServerData = { player: victim, deathType, assistSlot: assist ? (assist.isAssist ? assist.killer : killer.slot) : killer.slot };
    this.removeAssist(assist);
    deaths.push(d);
  }

  private boomDeath(room: RoomModel, killer: PlayerModel, damage: number, weaponId: number, deaths: DeathServerData[], objs: ObjectHitInfo[], boomPlayers: number[] | null, part: number, deathType: number): void {
    if (!boomPlayers || boomPlayers.length === 0) return;
    for (const b of boomPlayers) {
      const p = room.getPlayer(b);
      if (p && !p.dead) {
        this.kill(room, deaths, p, killer, deathType);
        if (damage > 0) {
          if (this.cfg.useHitMarker) this.hitMarker(room, killer, deathType, HitType.Normal, damage);
          objs.push(new ObjectHitInfo(2, { objId: p.slot, objLife: p.life, hitPart: part, killerSlot: killer.slot, position: halfSub(p.position, killer.position), deathType, weaponId }));
        }
      }
    }
  }

  private sabotageDestroy(room: RoomModel, player: PlayerModel, model: ObjectModel, oi: ObjectInfo, damage: number): void {
    if (model.ultraSync <= 0 || (room.roomType !== RoomCondition.Destroy && room.roomType !== RoomCondition.Defense)) return;
    if (model.ultraSync === 1 || model.ultraSync === 3) room.bar1 = oi.life;
    else if (model.ultraSync === 2 || model.ultraSync === 4) room.bar2 = oi.life;
    if (player.slot >= 0 && player.slot < 18) room.slotDamage[player.slot] += damage;
    this.out.game?.({ t: "sabotage", room: this.ref(room), slot: player.slot, bar1: room.bar1, bar2: room.bar2, ultraSync: model.ultraSync === 4 ? 2 : 1, damage, slotDamage: [...room.slotDamage] });
  }

  /** DamageManager.StaticMethod2 */
  private addAssist(room: RoomModel, victim: PlayerModel, killer: PlayerModel, life: number): void {
    const a: AssistServerData = { roomId: room.roomId, killer: killer.slot, victim: victim.slot, isKiller: life <= 0, victimDead: life <= 0, isAssist: life > 0 };
    if (a.killer === a.victim) return;
    this.assists.push(a);
  }
  private getAssist(victim: number, roomId: number): AssistServerData | null {
    return this.assists.find((a) => a.victim === victim && a.roomId === roomId) ?? null;
  }
  private removeAssist(a: AssistServerData | null): boolean {
    const i = a ? this.assists.indexOf(a) : -1;
    if (i < 0) return false;
    this.assists.splice(i, 1);
    return true;
  }

  // ---------------------------------------------------------------- SendMatchInfo (Match -> Game)

  private deathSync(room: RoomModel, killer: PlayerModel, objectId: number, weaponId: number, deaths: DeathServerData[]): void {
    this.out.game?.({
      t: "death", room: this.ref(room), killerSlot: killer.slot, objectId: objectId & 0xff, weaponId, killerPos: vec(killer.position),
      deaths: deaths.map((d) => ({ slot: d.player.slot, weaponClass: idStatics(weaponId, 2) & 0xff, deathType: d.deathType, pos: vec(d.player.position), assistSlot: d.assistSlot & 0xff })),
    });
  }
  private bombSync(room: RoomModel, player: PlayerModel, type: number, bombArea: number): void {
    if (type === 0) room.bombPosition = { ...player.position };
    this.out.game?.({ t: "bomb", room: this.ref(room), type, slot: player.slot, bombArea, pos: vec(player.position) });
  }
  private hitMarker(room: RoomModel, player: PlayerModel, deathType: number, hitEnum: number, damage: number): void {
    this.out.game?.({ t: "hitMarker", room: this.ref(room), slot: player.slot, deathType, hitEnum, damage });
  }
  private portalPass(room: RoomModel, player: PlayerModel, portal: number): void {
    if (room.roomType !== RoomCondition.Boss) return;
    player.life = player.maxLife;
    this.out.game?.({ t: "portal", room: this.ref(room), slot: player.slot, portal: portal & 0xff });
  }

  // ---------------------------------------------------------------- Game -> Match sync

  /** RespawnSync.Load (Game -> Match opcode 1). */
  respawnSync(s: RespawnSyncIn): void {
    const room = this.getRoom(s.uniqueRoomId, s.roomSeed);
    if (!room) return;
    this.resyncTick(room, s.startTick, s.roomSeed);
    const player = room.getActive(s.slot);
    const accountId = s.accountId ?? player?.playerIdByUser;
    if (!player || player.playerIdByUser !== accountId) {
      // Server.Match drops it (the slot registers before its first RESPAWN there). A respawn from Game may beat
      // the player's match link: keep the last one and apply it on register.
      if (!player) this.pendingRespawn.set(`${room.uniqueRoomId}:${room.roomSeed}:${s.slot}`, s);
      return;
    }
    player.playerIdByServer = accountId;
    player.respawnByServer = s.respawnCount;
    player.integrity = false;
    player.dead = false;
    player.combatEffects=s.combatEffects??{};player.helmetDefense=s.combatHelmet??0;player.protectedUntil=this.now()+4000+(s.combatEffects?.invincibleExtra??0)*1000;
    // (e): the respawn teleports the slot; its old trail is not where it is now
    player.track.reset(this.now());
    player.wallHolds = 0;
    if (s.round > room.serverRound) room.serverRound = s.round;
    const full = s.type === 0 || s.type === 2;
    if (full) {
      const existing = this.getAssist(player.slot, room.roomId);
      if (existing && this.removeAssist(existing)) {
        for (const a of this.assists.filter((x) => x.victim === player.slot && x.roomId === room.roomId)) this.removeAssist(a);
      }
      const w = s.weapons ?? { primary: 0, secondary: 0, melee: 0, explosive: 0, special: 0 };
      player.plantDuration = this.cfg.plantDuration;
      player.defuseDuration = this.cfg.defuseDuration;
      player.equip = { wpnPrimary: w.primary, wpnSecondary: w.secondary, wpnMelee: w.melee, wpnExplosive: w.explosive, wpnSpecial: w.special, accessory: s.accessory ?? 0 };
      player.loadout = this.loadoutOf(player.equip);
      player.titleFx = s.titleFx ?? null;
      player.throws = 0;
      player.lastHitBy = -1;
      if (s.c4SpeedKit) {
        // Cross exe 0x5845d0 / 0x584600: the kit takes 2 s off both (plant 5 -> 3, defuse 7 -> 5; C# server: -50 % / -25 %)
        player.plantDuration -= 2;
        player.defuseDuration -= 2;
      }
      if (!room.botMode) {
        if (room.sourceToMap === -1) this.roundResetRoomF1(room, s.round);
        else this.roundResetRoomS1(room, s.round);
      }
      const charaId = s.charaId ?? 0;
      if (charaId === -1) player.immortal = true;
      else {
        player.immortal = false;
        player.maxLife = Math.round((this.data.charaHp?.[s.charaId??0]??100)*(1+(s.combatEffects?.hpUp??0)));
        player.resetLife();
      }
    }
    if (room.botMode || s.type === 2 || !room.objectsIsValid()) return;
    const objs: ObjectHitInfo[] = [];
    for (const oi of room.objects) {
      const model = oi.model;
      if (model && ((s.type !== 2 && model.destroyable && oi.life !== model.life) || model.needSync)) {
        objs.push(new ObjectHitInfo(3, {
          objSyncId: model.needSync ? 1 : 0, animId1: model.animation, animId2: oi.animation ? oi.animation.id : 255,
          destroyState: oi.destroyState, objId: model.id, objLife: oi.life, specialUse: this.duration(oi.useDate),
        }));
      }
    }
    for (const o of room.players) {
      if (o.slot !== s.slot && o.accountIdIsValid() && !o.immortal && o.startTime !== 0 && (o.maxLife !== o.life || o.dead)) {
        objs.push(new ObjectHitInfo(4, { objId: o.slot, objLife: o.life }));
      }
    }
    if (objs.length > 0) {
      const code = this.baseWriteCode(4, eventsActionCode(objs), 255, this.duration(room.startTime), s.round, s.respawnCount, 0, accountId ?? 0);
      this.send(player.client, code, true);
    }
  }

  /**the RESPAWN's items, their Dual swaps, the client's default for a slot left at 0 (WeaponSystem.setLoadout)
   * and the default knife (a spent Ballistic Knife becomes it) */
  private loadoutOf(e: Equipment): Set<number> {
    // Clube da Luta: the fist and the special slot only (no default knife / primary added below)
    if (this.cfg.barefistOnly) return new Set([BAREFIST_ID, e.wpnSpecial].filter((id) => id > 0));
    const d = this.data.defaultLoadout ?? {};
    const lo = new Set<number>();
    for (const [id, def] of [[e.wpnPrimary, d.primary], [e.wpnSecondary, d.secondary], [e.wpnMelee, d.melee], [e.wpnExplosive, d.explosive], [e.wpnSpecial, 0]] as const) {
      this.addToLoadout(lo, id > 0 ? id : def ?? 0);
    }
    this.addToLoadout(lo, d.melee ?? 0);
    return lo;
  }

  /** RemovePlayerSync.Load (opcode 2): type 0 drops the room, otherwise the slot. */
  removePlayerSync(uid: number, seed: number, slot: number, type: number): void {
    const room = this.getRoom(uid, seed);
    if (!room) return;
    if (type === 0) this.removeRoom(room);
    else room.getPlayer(slot)?.resetAllInfos(this.cfg);
  }

  /** MatchRoundSync.Load (opcode 3). */
  roundSync(uid: number, seed: number, round: number, teamSwap: boolean): void {
    const room = this.getRoom(uid, seed);
    if (!room) return;
    room.serverRound = round;
    room.isTeamSwap = teamSwap;
    for (const p of room.players) p.track.reset(this.now());
  }

  private resyncTick(room: RoomModel, startTick: number, seed: number): void {
    if (startTick <= room.lastStartTick) return;
    room.startTime = startTick;
    if (room.lastStartTick > 0) this.resetRoomInfo(room, seed);
    room.lastStartTick = startTick;
  }

  private resetRoomInfo(room: RoomModel, seed: number): void {
    for (let i = 0; i < 200; ++i) room.objects[i] = new ObjectInfo(i);
    room.mapId = seedInfo(seed, 2);
    room.roomType = seedInfo(seed, 0);
    room.rule = seedInfo(seed, 1);
    room.sourceToMap = -1;
    room.map = null;
    room.lastRound = 0;
    room.dropCounter = 0;
    room.drops = [];
    room.grenades = [];
    room.botMode = false;
    room.hasC4 = false;
    room.isTeamSwap = false;
    room.serverRound = 0;
    room.objsSyncRound = 0;
    room.lastObjsSync = 0;
    room.lastPlayersSync = 0;
    room.bombPosition = { ...HALF0 };
    room.dropped.clear();
  }

  private roundResetRoomF1(room: RoomModel, round: number): boolean {
    if (room.lastRound === round) return false;
    const now = this.now();
    room.lastRound = round;
    room.hasC4 = false;
    room.bombPosition = { ...HALF0 };
    room.dropCounter = 0;
    room.drops = [];
    room.grenades = [];
    room.objsSyncRound = 0;
    room.sourceToMap = room.mapId;
    if (!room.botMode) {
      for (const p of room.players) p.life = p.maxLife;
      room.lastPlayersSync = now;
      room.map = this.getMap(room.mapId);
      for (const om of room.map?.objects ?? []) {
        if (om.id < 0 || om.id >= room.objects.length) { this.log(`RoundResetRoomF1: object Id ${om.id} out of range on Map ${room.mapId}; skipping.`); continue; }
        const oi = room.objects[om.id];
        oi.life = om.life;
        if (om.noInstaSync) {
          oi.animation = { id: 0, duration: 0, nextAnim: 1, otherObj: 0, otherAnim: 0 };
          oi.useDate = now;
        } else om.getRandomAnimation(this, room, oi);
        oi.model = om;
        oi.destroyState = 0;
        // MapStructureXML.SetObjectives
        if (om.ultraSync === 1 || om.ultraSync === 3) { room.bar1 = om.life; room.default1 = room.bar1; }
        else if (om.ultraSync === 2 || om.ultraSync === 4) { room.bar2 = om.life; room.default2 = room.bar2; }
      }
      room.lastObjsSync = now;
      room.objsSyncRound = round;
    }
    return true;
  }

  private roundResetRoomS1(room: RoomModel, round: number): boolean {
    if (room.lastRound === round) return false;
    room.lastRound = round;
    room.slotDamage.fill(0); // RoundRestart: SlotModel.DamageBar1/2 = 0
    room.hasC4 = false;
    room.dropCounter = 0;
    room.drops = [];
    room.grenades = [];
    room.bombPosition = { ...HALF0 };
    if (!room.botMode) {
      for (const p of room.players) p.life = p.maxLife;
      const now = this.now();
      room.lastPlayersSync = now;
      for (const oi of room.objects) {
        const model = oi.model;
        if (!model) continue;
        oi.life = model.life;
        if (!model.noInstaSync) model.getRandomAnimation(this, room, oi);
        else {
          oi.animation = { id: 0, duration: 0, nextAnim: 1, otherObj: 0, otherAnim: 0 };
          oi.useDate = now;
        }
        oi.destroyState = 0;
      }
      room.lastObjsSync = now;
      room.objsSyncRound = round;
      if (room.roomType === RoomCondition.Destroy || room.roomType === RoomCondition.Defense) {
        room.bar1 = room.default1;
        room.bar2 = room.default2;
      }
    }
    return true;
  }

  private readonly maps = new Map<number, MapModel | null>();
  /** MapStructureXML.GetMapId (models built once per map, like the XML load) */
  private getMap(id: number): MapModel | null {
    if (this.maps.has(id)) return this.maps.get(id)!;
    const d = this.data.maps[id];
    let m: MapModel | null = null;
    if (d) {
      m = {
        id,
        bombs: d.bombs.map(([x, y, z]) => ({ position: half3(x, y, z), everyWhere: x === 0 && y === 0 && z === 0 })),
        objects: d.objects.map((o) => {
          const om = new ObjectModel(o.needSync);
          om.id = o.id;
          om.life = o.life;
          om.animation = o.animation;
          if (om.life > -1) om.destroyable = true;
          if (om.animation > 255) {
            om.ultraSync = om.animation === 256 ? 1 : om.animation === 257 ? 2 : om.animation === 258 ? 3 : om.animation === 259 ? 4 : 0;
            om.animation = 255;
          }
          for (const a of o.anims ?? []) {
            if (a.id === 0) om.noInstaSync = true;
            if (a.id !== 255) om.updateId = 3;
            if (!om.animations) throw new Error(`MapStructure: object ${o.id} of map ${id} has anims but NeedSync=false`);
            om.animations.push({ id: a.id, duration: a.duration, nextAnim: a.next, otherObj: a.otherObj, otherAnim: a.otherAnim });
          }
          om.effects = (o.effects ?? []).map((e) => ({ ...e }));
          return om;
        }),
      };
    }
    this.maps.set(id, m);
    return m;
  }

  // ---------------------------------------------------------------- AllUtils.BaseWriteCode

  baseWriteCode(opcode: number, actions: Uint8Array, slot: number, time: number, round: number, respawn: number, roundNumber: number, accountId: number): Uint8Array {
    if (actions.length === 0) return new Uint8Array(0);
    const key1 = new Uint8Array(new Float32Array([time]).buffer);
    const { blob, key2 } = udp121EncryptS2C(actions, key1, this.cipherBytes());
    const length = 25 + blob.length;
    const enc = bitwiseEncrypt(blob, (length % 6) + 1);
    return new PacketWriter(length).writeC(opcode).writeC(slot).writeT(time).writeC(round).writeH(length).writeC(respawn)
      .writeC(roundNumber).writeC(accountId).writeC(0).writeD(key2).writeD(0).writeD(0).writeB(enc).toBytes();
  }
}

interface HitDataInfo {
  startBullet: Half3; endBullet: Half3;
  /** startBullet / endBullet as sent (floats): the web client's shot origin (eye or blast centre) and hit point */
  start: V3; end: V3;
  bulletPos: Half3; boomInfo: number; objectId: number; hitIndex: number;
  weaponId: number; accessory: number; extensions: number; hitEnum: number; boomPlayers: number[] | null; weaponClass: number;
}
interface GrenadeHitInfo {
  weaponId: number; accessory: number; extensions: number; boomInfo: number; objectId: number; hitInfo: number;
  playerPos: Half3; firePos: Half3; hitPos: Half3; grenadesCount: number; deathType: number; hitEnum: number;
  boomPlayers: number[] | null; weaponClass: number;
}

interface DropInfo { ammoPrin: number; ammoDual: number; ammoTotal: number; unk1: number; unk2: number; unk3: number; flags: number; weaponId: number; accessory: number; extensions: number }
function readDropInfo(C: SyncReader): DropInfo {
  return { ammoPrin: C.uh(), ammoDual: C.uh(), ammoTotal: C.uh(), unk1: C.uh(), unk2: C.uh(), unk3: C.uh(), flags: C.c(), weaponId: C.d32(), accessory: C.c(), extensions: C.c() };
}
function writeDropInfo(S: PacketWriter, d: DropInfo, cfg: MatchConfig, flags: number): void {
  if (cfg.useMaxAmmoInDrop) S.writeH(0xffff).writeH(d.ammoDual).writeH(10000);
  else S.writeH(d.ammoPrin).writeH(d.ammoDual).writeH(d.ammoTotal);
  S.writeH(d.unk1).writeH(d.unk2).writeH(d.unk3).writeC(flags).writeD(d.weaponId).writeC(d.accessory).writeC(d.extensions);
}

function swappedTeam(p: PlayerModel, room: RoomModel): number {
  return room.isTeamSwap ? (p.team === Team.FR ? Team.CT : Team.FR) : p.team;
}

/** (h) a life value in a relayed datagram: `at` = byte offset of its H, written masked (alive / dead only); the slot itself
 *  and a receiver that watches (dead, spectating) get `real` patched in (MatchCore.relayFor) */
interface HpPatch { at: number; slot: number; real: number }

/** PROTOCOL_EVENTS_ACTION.GET_CODE */
function eventsActionCode(objs: ObjectHitInfo[], hp?: HpPatch[], masked?: (slot: number, life: number) => number): Uint8Array {
  const w = new PacketWriter(objs.length * 16);
  for (const o of objs) {
    if (o.type !== 1) {
      if (o.type === 2) {
        let len = 11;
        let ev = Ev.HpSync as number;
        if (o.objLife === 0) { len += 13; ev |= Ev.GetWeaponForHost; }
        w.writeH(len).writeH(o.objId).writeC(0).writeD(ev);
        if (hp && masked) hp.push({ at: w.length, slot: o.objId, real: o.objLife });
        w.writeH(hp && masked ? masked(o.objId, o.objLife) : o.objLife);
        if (has(ev, Ev.GetWeaponForHost)) {
          w.writeC(o.deathType).writeC(o.killerSlot);
          writeHV(w, o.position);
          // Reserved death word. Old clients skip it. No change to packet length.
          w.writeD(o.weaponId | (o.blast ? 0x80000000 : 0)).writeC(o.hitPart);
        }
      } else if (o.type === 3) {
        if (o.objSyncId !== 0) w.writeH(14).writeH(o.objId).writeC(12).writeC(o.destroyState).writeH(o.objLife).writeT(o.specialUse).writeC(o.animId1).writeC(o.animId2);
        else w.writeH(8).writeH(o.objId).writeC(9).writeH(1).writeC(o.objLife === 0 ? 1 : 0);
      } else if (o.type === 4) {
        w.writeH(11).writeH(o.objId).writeC(8).writeD(8).writeH(o.objLife);
      } else if (o.type === 5) {
        w.writeH(12).writeH(o.objId).writeC(0).writeD(0x40000000).writeC(o.deathType * 16).writeC(o.hitPart).writeC(o.killerSlot);
      } else if (o.type === 6) {
        w.writeH(15).writeH(o.objId).writeC(0).writeD(0x04000000).writeD(o.weaponId).writeC(o.accessory).writeC(o.extensions);
      }
    } else if (o.objSyncId !== 0) {
      w.writeH(13).writeH(o.objId).writeC(6).writeH(o.objLife).writeC(o.animId1).writeC(o.animId2).writeT(o.specialUse);
    } else {
      w.writeH(10).writeH(o.objId).writeC(3).writeH(6).writeH(o.objLife).writeC(o.killerSlot);
    }
  }
  return w.toBytes();
}

/** PROTOCOL_CONNECT.GET_CODE */
const PROTOCOL_CONNECT = new PacketWriter(14).writeC(66).writeC(0).writeT(0).writeC(0).writeH(14).writeD(0).writeC(8).toBytes();

// ------------------------------------------------------------------ 121 framing + Udp121Cipher (server side)

const u32 = (d: Uint8Array, o: number) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;

function isUdp121Handshake(p: PacketModel): boolean {
  return (p.opcode === 65 || p.opcode === 67) && p.length === 38 && p.data.length >= 38
    && u32(p.data, 17) === 0x34282e8c && u32(p.data, 21) === 0x2b3c3014 && u32(p.data, 25) === 0x000705e4;
}

function tryDecryptUdp121(p: PacketModel): boolean {
  if (p.data.length < p.length || p.length < 38) return false;
  const regionLen = p.length - 25;
  if (regionLen < 13) return false;
  const unrot = bitwiseDecrypt(p.data.slice(25, 25 + regionLen), (p.length % 6) + 1);
  const blobLen = regionLen - 9;
  if (!(blobLen >= 4 && unrot[0] < 32 && unrot[1] < 32 && unrot[3] >= 2 && unrot[3] <= 9)) return false; // LooksLikeBlob
  const plain = udp121DecryptC2S(unrot, blobLen, p.data.slice(2, 6), p.data.slice(13, 17));
  if (!plain) return false;
  const withEnd = new Uint8Array(plain.length + 9);
  withEnd.set(plain);
  withEnd.set(unrot.subarray(blobLen, blobLen + 9), plain.length);
  p.withEnd = withEnd;
  p.withoutEnd = plain;
  return true;
}

/** Udp121Cipher.Tap */
function tap(buf: Uint8Array, a3: number): number {
  const len = buf.length;
  const v4 = Math.floor(a3 / 8) % len;
  const v5 = a3 & 7;
  if (v5 === 0) return buf[v4];
  return ((buf[(v4 + 1) % len] >> (8 - v5)) + ((buf[v4] & (0xff >> v5)) << v5)) & 0xff;
}

/** Udp121Cipher.Decrypt (client -> server blob) */
export function udp121DecryptC2S(blob: Uint8Array, length: number, key1: Uint8Array, key2: Uint8Array): Uint8Array | null {
  if (length < 4 || length > blob.length) return null;
  const [iv1, iv2, mix, padlen] = blob;
  const ctlen = length - 4 - padlen;
  if (ctlen < 0) return null;
  const k1 = key1.slice(), k2 = key2.slice();
  const idx1 = ((mix & 0xf) + iv1) & 0xff;
  const idx2 = ((mix >> 4) + iv2) & 0xff;
  let fb = 0;
  let jit = 0;
  const plain = new Uint8Array(ctlen);
  for (let i = 0; i < ctlen; i++) {
    fb = (fb ^ tap(k1, (idx1 + jit) >>> 0) ^ tap(k2, (idx2 + jit) >>> 0)) & 0xff;
    const c = blob[4 + i];
    plain[i] = fb ^ c;
    jit = (jit + fb + 8) >>> 0;
    for (let j = 0; j < k1.length; j += 2) k1[j] ^= c;
    for (let j = 1; j < k2.length; j += 2) k2[j] ^= c;
  }
  return plain;
}

/** Udp121Cipher.EncryptServerToClient */
export function udp121EncryptS2C(plain: Uint8Array, key1: Uint8Array, random: Uint8Array = crypto.getRandomValues(new Uint8Array(7))): { blob: Uint8Array; key2: number } {
  const key2 = u32(random, 0);
  const k1 = key1.slice();
  const k2 = random.slice(0, 4);
  const iv1 = random[4] & 31, iv2 = random[5] & 31, mix = random[6];
  const padLength = ((2 - plain.length) & 7) + 2;
  const blob = new Uint8Array(4 + plain.length + padLength);
  blob[0] = iv1; blob[1] = iv2; blob[2] = mix; blob[3] = padLength;
  const index1 = (iv1 + (mix >> 4)) & 0xff;
  const index2 = (iv2 + (mix & 15)) & 0xff;
  let feedback = 0;
  let jitter = 0;
  for (let i = 0; i < plain.length + padLength; i++) {
    feedback = (feedback ^ tap(k1, (index1 + jitter) >>> 0) ^ tap(k2, (index2 + jitter) >>> 0)) & 0xff;
    const cipher = feedback ^ (i < plain.length ? plain[i] : padLength);
    blob[4 + i] = cipher;
    jitter = (jitter + feedback + 14) >>> 0;
    k1[0] ^= cipher; k1[2] ^= cipher;
    k2[1] ^= cipher; k2[3] ^= cipher;
  }
  return { blob, key2 };
}
