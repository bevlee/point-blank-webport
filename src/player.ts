import type { MovePrediction } from "./gameplay/movePrediction";
import * as THREE from "three";
import { aimLookScale, getSettings, lookScale } from "./gameplay/settings";
import type RAPIER from "@dimforge/rapier3d-compat";
import {
  PB_CAPSULE, PB_CHARA, PB_CHARA_GLOBAL, PB_FPS_CAMERA, jumpBallistics, moveDirType, pbFallDamage,
  pbLive, type PbCharacter,
} from "./gameplay/pbConfig";
import type { PbHitPart } from "./gameplay/pbMove";
import { PB_NECK, type NeckBob, type NeckTable } from "./gameplay/pbFpsCam.generated";
import { CLIP_STRIDE } from "./game/charAnim";
import type { Input } from "./game/input";
import { held, pressed } from "./game/keymap";
import { MoveSim, type MoveCmd, type TitleMove } from "./gameplay/moveSim";

// The movement physics is src/gameplay/moveSim.ts (shared with the server's movement simulation); this class adds the
// mouse look, recoil, the FPS camera (Neck bob) and fall damage from the fall height (_CalcFallingDamage 0x7f0ec0).
const CHARA: PbCharacter = PB_CHARA;
export const PBMove = {
  /** constant fall acceleration 2K (exe-2017 0x7ef6d0), exported for code that only needs a gravity */
  gravity: jumpBallistics(CHARA).gravity,
};

const DEG = Math.PI / 180;
/** Character.AimingAngleMax / Min (pef-3.123): pitch limit of the view */
const PITCH_MAX = PB_CHARA_GLOBAL.aimingAngleMax * DEG;
const PITCH_MIN = PB_CHARA_GLOBAL.aimingAngleMin * DEG;
/** [RECRIADO] cross-fade between Neck bob curves (the lower-body blend time is not decoded) */
const BOB_FADE = 0.2;
type BobKey = keyof NeckTable["bob"];

/** Linear sample of a looping Neck curve at cycle phase u in [0, 1). */
function bobAt(b: NeckBob, u: number, out: THREE.Vector3, w: number): void {
  const n = b.up.length, f = (((u % 1) + 1) % 1) * n, i = Math.floor(f) % n, j = (i + 1) % n, a = f - Math.floor(f);
  out.x += (b.right[i] + (b.right[j] - b.right[i]) * a) * w;
  out.y += (b.up[i] + (b.up[j] - b.up[i]) * a) * w;
  out.z += (b.fwd[i] + (b.fwd[j] - b.fwd[i]) * a) * w;
}

export interface PlayerTickFlags {
  move: boolean; // WASD / jump / crouch
  look: boolean; // mouse look
  /** C4 install / uninstall hold: Cmd_Install 0x78ade0 / Cmd_Uninstall 0x78ee00 force the crouch (0x80ec80), zero the move vectors
   *  (+0x134 / +0x158 / +0x164), set chara flag +0x524 |= 0xc (blocks crouch toggle 0x78aa80 / 0x78c360 and jump 0x78b100) and the
   *  frame handler 0x78c9e3 drops the move input while state bit 0x17 / 0x18 is set. The mouse look 0xa23e80 is not touched. */
  hold?: boolean;
  aiming?: boolean; // zoomed/ADS: applies the settings' separate aim sensitivity on top of the base one
}

export class Player {
  camera: THREE.PerspectiveCamera;
  /** the movement physics (body, capsule, controller and the move state) */
  readonly sim: MoveSim;
  body: RAPIER.RigidBody;
  controller: RAPIER.KinematicCharacterController;
  collider: RAPIER.Collider;
  /** movement trace hooks (net/moveTrace.ts MoveTraceRecorder, for the server's movement shadow): just before a step, after
   *  it with its command, and just before a teleport / a collision change (the state they change is still the old one) */
  trace: {
    beforeStep(sim: MoveSim): void;
    step(cmd: MoveCmd, sim: MoveSim): void;
    teleport(sim: MoveSim, x: number, y: number, z: number, yaw: number): void;
    collision(sim: MoveSim, on: boolean): void;
  } | null = null;

  prediction: MovePrediction | null = null;
  private readonly world: RAPIER.World;

  /** Commit a KCC step without advancing props, grenades or the rest of the game world. */
  commitMovement(): void {
    this.body.setTranslation(this.body.nextTranslation(), true);
    this.world.propagateModifiedBodyPositionsToColliders();
    this.world.queryPipeline.update(this.world.colliders);
  }

  private input: Input;

  yaw = 0;
  pitch = 0;
  private recoilPitch = 0; // visual kick that recovers

  readonly velocity = new THREE.Vector3();
  /** 0 stand .. 1 crouch, linear over PB_FPS_CAMERA.postureTimeDown / Up */
  private posture = 0;
  private bobPhase: Record<BobKey, number> = { idle: 0, run: 0, walk: 0, sitIdle: 0, sitMove: 0 };
  private bobW: Record<BobKey, number> = { idle: 1, run: 0, walk: 0, sitIdle: 0, sitMove: 0 };
  private _neck = new THREE.Vector3();
  private _off = new THREE.Vector3();
  private _q = new THREE.Quaternion();
  private _e = new THREE.Euler(0, 0, 0, "YXZ");
  /**
   * Designation (title) battle effects, family sums already added over the 3 title slots, signed. move = Move_Ability
   * (chara +0xc98, added to GetMoveSpeed), jump = Jump_Ability (+0xcbc, added to JumpHeight 0xa0ebd0), accel = AddSpeed_Ability
   * (+0xcc0, added to AccelerationTime 0x7fbbc0), fall = FallDown_Damage (+0xcc4, added to the fall-damage min height 0x544720).
   * All 0 = the plain character.
   */
  get titleMove(): TitleMove { return this.sim.titleMove; }
  set titleMove(t: TitleMove) { this.sim.titleMove = t; }

  constructor(
    world: RAPIER.World,
    RAPIER_MOD: typeof RAPIER,
    camera: THREE.PerspectiveCamera,
    spawn: THREE.Vector3,
    input: Input
  ) {
    this.world = world;
    this.camera = camera;
    this.input = input;
    this.sim = new MoveSim(world, RAPIER_MOD, spawn);
    this.body = this.sim.body;
    this.collider = this.sim.collider;
    this.controller = this.sim.controller;
  }

  private halfHeight(): number {
    return this.sim.halfHeight();
  }

  /** Capsule centre (legacy HUD readout). */
  getPosition(): THREE.Vector3 {
    const t = this.body.translation();
    return new THREE.Vector3(t.x, t.y, t.z);
  }

  getFeet(out: THREE.Vector3): THREE.Vector3 {
    const t = this.body.translation();
    return out.set(t.x, t.y - this.halfHeight() - PB_CAPSULE.radius, t.z);
  }

  /**
   * PB FPS camera (CGameCamera_FPS 0x689980): eye = Neck.worldPos + R(yaw, pitch) * FPSCamPos. The Neck comes from the
   * baked lower-body clips (stand / sit height + walk / run bob, src/gameplay/pbFpsCam.generated.ts).
   */
  eyePosition(out: THREE.Vector3, pitch = this.pitch): THREE.Vector3 {
    return this.eyeAt(this.getFeet(out), pitch);
  }

  private eyeAt(feet: THREE.Vector3, pitch: number): THREE.Vector3 {
    const fam = pbLive.fpsFamily, T = PB_NECK[fam];
    // Neck in the character frame: right, up, forward (the table's model space has right = -x, forward = +z)
    const n = this._neck.set(0, 0, 0);
    const s = this.posture;
    n.x = -(T.neckStand[0] + (T.neckSit[0] - T.neckStand[0]) * s);
    n.y = T.neckStand[1] + (T.neckSit[1] - T.neckStand[1]) * s;
    n.z = T.neckStand[2] + (T.neckSit[2] - T.neckStand[2]) * s;
    for (const k of Object.keys(this.bobW) as BobKey[]) if (this.bobW[k] > 1e-3) bobAt(T.bob[k], this.bobPhase[k], n, this.bobW[k]);
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    // three camera: forward (-sin yaw, 0, -cos yaw), right (cos yaw, 0, -sin yaw)
    feet.x += n.x * cy - n.z * sy;
    feet.z += -n.x * sy - n.z * cy;
    feet.y += n.y;
    const c = PB_FPS_CAMERA.fpsCamPos[fam];
    this._q.setFromEuler(this._e.set(pitch, this.yaw, 0, "YXZ"));
    return feet.add(this._off.set(c[0], c[1], c[2]).applyQuaternion(this._q));
  }

  /** Advances the stand/crouch height and the Neck bob cycles. */
  private updateNeck(dt: number): void {
    const P = PB_FPS_CAMERA;
    const want = this.sim.crouching ? 1 : 0;
    if (this.posture < want) this.posture = Math.min(want, this.posture + dt / P.postureTimeDown);
    else if (this.posture > want) this.posture = Math.max(want, this.posture - dt / P.postureTimeUp);
    const speed = Math.hypot(this.velocity.x, this.velocity.z);
    const moving = this.sim.grounded && speed > 0.3;
    const key: BobKey = this.sim.crouching ? (moving ? "sitMove" : "sitIdle") : !moving ? "idle" : this.sim.silent ? "walk" : "run";
    const T = PB_NECK[pbLive.fpsFamily].bob;
    const k = Math.min(1, dt / BOB_FADE);
    for (const b of Object.keys(this.bobW) as BobKey[]) {
      this.bobW[b] += ((b === key ? 1 : 0) - this.bobW[b]) * k;
      // cycles/s: moving curves keep the stance foot at the real speed (charAnim lowerCadence, [RECRIADO] rate rule)
      const dur = T[b].dur, nat = 1 / dur;
      const stride = b === "run" ? CLIP_STRIDE.run.Front : b === "walk" ? CLIP_STRIDE.walk.Front : b === "sitMove" ? CLIP_STRIDE.sit.Front : 0;
      const rate = stride > 0 ? THREE.MathUtils.clamp(speed / stride, nat * 0.4, nat * 2.5) : nat;
      if (this.bobW[b] > 1e-3 || b === key) this.bobPhase[b] = (this.bobPhase[b] + dt * rate) % 1;
    }
  }

  isGrounded(): boolean {
    return this.sim.grounded;
  }
  isCrouching(): boolean {
    return this.sim.crouching;
  }
  /** Shift-walk: no footstep noise for bots to hear. */
  isSilent(): boolean {
    return this.sim.silent || this.sim.crouching;
  }
  speedRatio(): number {
    return Math.hypot(this.velocity.x, this.velocity.z) / CHARA.run.front;
  }

  /** Permanent look delta (recoil from src/weapons via applyLook). */
  addLook(dPitch: number, dYaw: number): void {
    this.pitch = Math.max(PITCH_MIN, Math.min(PITCH_MAX, this.pitch + dPitch));
    this.yaw += dYaw;
  }

  addRecoil(pitch: number, yaw: number): void {
    this.pitch = Math.min(PITCH_MAX, this.pitch + pitch);
    this.yaw += yaw;
    this.recoilPitch += pitch * 0.5;
  }

  teleportFeet(feet: THREE.Vector3, yaw: number): void {
    this.trace?.teleport(this.sim, feet.x, feet.y, feet.z, yaw);
    this.sim.teleportFeet(feet.x, feet.y, feet.z);
    this.velocity.set(0, 0, 0);
    this.yaw = yaw;
    this.pitch = 0;
    this.recoilPitch = 0;
    this.posture = 0;
  }

  setCollisionEnabled(on: boolean): void {
    if (this.sim.collider.isEnabled() !== on) this.trace?.collision(this.sim, on);
    this.sim.setCollisionEnabled(on);
  }

  /** Returns the fall height (m, |takeoff.y - landing.y|) on the frame the player touches down, else 0. */
  update(dt: number, flags: PlayerTickFlags): number {
    const inp = this.input;
    if (flags.look) {
      // lobby Configuração: sensitivity / invert mouse (gameplay/settings.ts; exe formula rad = sens * 0.005 per count)
      const st = getSettings(), k = lookScale(st) * (flags.aiming ? aimLookScale(st) : 1);
      this.yaw -= inp.lookDX * k;
      this.pitch -= inp.lookDY * k * (st.invertMouse ? -1 : 1);
      this.pitch = Math.max(PITCH_MIN, Math.min(PITCH_MAX, this.pitch));
    }
    this.recoilPitch = Math.max(0, this.recoilPitch - dt * 0.25);

    const m = flags.move;
    const cmd: MoveCmd = {
      dt, yaw: this.yaw, move: m, hold: !!flags.hold,
      keys: {
        forward: m && held(inp, "forward"), back: m && held(inp, "back"), left: m && held(inp, "left"), right: m && held(inp, "right"),
        walk: m && held(inp, "walk"), crouch: m && held(inp, "crouch"), jump: m && pressed(inp, "jump"),
      },
      moveNormal: pbLive.moveNormal, aiming: pbLive.aiming, firing: pbLive.firing,
    };
    this.trace?.beforeStep(this.sim);
    const landing = this.prediction ? this.prediction.update(this.sim, dt, cmd, this.pitch) : this.sim.step(cmd);
    this.velocity.set(this.sim.vel.x, this.sim.vel.y, this.sim.vel.z);
    pbLive.walking = this.sim.silent;
    this.trace?.step(cmd, this.sim);

    this.updateNeck(dt);
    return landing;
  }

  /** Fall damage with the Designation FallDown_Damage sum on the min height (0x544720); same as {@link fallDamage} at 0. */
  fallDamage(fallHeight: number): number {
    return fallDamage(fallHeight, this.titleMove.fall);
  }

  /** Hit on a body part: SpeedReduction<Part> slowdown (exe-2017 0x7efc80; every value is 0 for the default soldier). */
  onHitPart(part: PbHitPart): void {
    this.sim.onHitPart(part);
  }

  /** Speed for a local input direction (MoveSim.moveSpeed with the held weapon's live MoveNormal state). */
  moveSpeed(localX: number, localZ: number): number {
    return this.sim.moveSpeed(localX, localZ, pbLive);
  }

  /** Places the first-person camera at the eye (uses the next kinematic position). */
  updateCamera(): void {
    const t = this.body.nextTranslation();
    const feetY = t.y - this.halfHeight() - PB_CAPSULE.radius;
    const pitch = this.pitch + this.recoilPitch * 0.3;
    this.eyeAt(this.camera.position.set(t.x, feetY, t.z), pitch);
    this.camera.rotation.order = "YXZ";
    this.camera.rotation.y = this.yaw;
    this.camera.rotation.x = pitch;
    this.camera.rotation.z = 0;
  }
}

/** Fall damage for a fall height in meters (CGameCharaMoveContext::_CalcFallingDamage 0x7f0ec0). */
export function fallDamage(fallHeight: number, minHeightAdd = 0): number {
  if (minHeightAdd === 0) return pbFallDamage(fallHeight, CHARA.hp);
  // FallDown_Damage: min height = FallDamageMinHeight + sum (0x544720); damage curve as pbFallDamage (0x7f0fc4)
  const g = PB_CHARA_GLOBAL;
  if (!(fallHeight > g.fallDamageMinHeight + minHeightAdd)) return 0;
  return Math.min(CHARA.hp, Math.max(g.fallMinDamage, g.fallMinDamage + Math.trunc(g.fallDamageSlope * fallHeight)));
}
