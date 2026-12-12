// The character's movement physics, shared by the browser (src/player.ts) and the server's movement simulation
// (server/src/match/moveShadow.ts): one step = one frame of keys + look + dt in, the capsule moved through the Rapier world.
// Moved out of Player.update unchanged except that dt and yaw are rounded to float32 first, so both sides start every step
// from bit-identical numbers (the inputs cross the wire as float32). No three.js, no DOM, no settings: Node loads it as is.
//
// Movement from Character.pef 3.123 (pbConfig.ts): default gait is RUN, Shift walks silently, speed per direction type
// (_GetMoveVelocity 0x7f0db0) x the held weapon's MoveNormal_* %, the exe-2017 accel / jump / fall curves of pbMove.ts.
import type RAPIER from "@dimforge/rapier3d-compat";
import { PB_CAPSULE, PB_CHARA, moveDirType, type MoveNormalPct, type PbCharacter } from "./pbConfig.ts";
import {
  PB_FALL_DAMAGE_MIN_TIME, newAccelState, pbAccelStep, pbCanJump, pbFallK, pbHitSlow, pbJumpRiseY, pbJumpFactor, pbJumpStart,
  type PbAccelState, type PbHitPart, type PbJump,
} from "./pbMove.ts";
import { ACTOR_COLLISION_GROUPS, KCC_GROUND_PUSH, KCC_QUERY, WORLD_ONLY_QUERY, configurePbKcc, slideOffWalls, touchedGround } from "./kcc.ts";

const CHARA: PbCharacter = PB_CHARA;
const FALL_K = pbFallK(CHARA);

/** the keys of one frame (already false when the move is disabled: menu open, round not live) */
export interface MoveKeys {
  forward: boolean; back: boolean; left: boolean; right: boolean;
  /** Shift: silent walk */
  walk: boolean;
  /** LCtrl held */
  crouch: boolean;
  /** jump pressed this frame (an edge, not held) */
  jump: boolean;
}

export interface MoveCmd {
  dt: number;
  /** view yaw (radians, three.js convention: forward = (-sin, 0, -cos)) */
  yaw: number;
  keys: MoveKeys;
  /** WASD / jump / crouch enabled this frame */
  move: boolean;
  /** C4 install / uninstall hold: forced crouch, no move / jump (Cmd_Install 0x78ade0, Cmd_Uninstall 0x78ee00) */
  hold: boolean;
  /** the held weapon's MoveNormal_* % (WeaponSystem: pbLive.moveNormal), zoomed, recently fired */
  moveNormal: MoveNormalPct | null;
  aiming: boolean;
  firing: boolean;
}

/** Designation (title) battle effects, family sums over the 3 title slots (src/gameplay/titleFx.ts): see Player.titleMove */
export interface TitleMove { move: number; jump: number; accel: number; fall: number }

export class MoveSim {
  readonly body: RAPIER.RigidBody;
  readonly collider: RAPIER.Collider;
  readonly controller: RAPIER.KinematicCharacterController;
  private readonly world: RAPIER.World;
  private readonly R: typeof RAPIER;

  readonly vel = { x: 0, y: 0, z: 0 };
  grounded = false;
  crouching = false;
  silent = false;
  private skipMove = false;
  titleMove: TitleMove = { move: 0, jump: 0, accel: 0, fall: 0 };
  private accelChara: PbCharacter = CHARA;
  private takeoffY = 0; // feet Y at the apex / last ground point (MoveContext +0x18c, fall height reference 0x7f0ec0)
  private accel: PbAccelState = newAccelState();
  /** maxSpeed (MoveContext +0x180): ProcessAccel stops refreshing it in the air */
  private maxSpeed = 0;
  /** time since landing (chara +0x578): JumpDelay gate and JumpPenalty tiers */
  private sinceLanding = 0;
  /** time since standing up (ActionControl +0x2c): crouch-jump window */
  private sinceStandUp = Infinity;
  /** active jump rise, null when not rising (MoveContext state 3) */
  private jump: PbJump | null = null;
  private jumpT = 0;
  private jumpY0 = 0;
  /** fall timer (+0x19c) and the previous drop (+0x198) */
  private fallT = 0;
  private fallPrev = 0;
  /** hit slowdown (+0x184 timer, +0x188 rate) */
  private slowLeft = 0;
  private slowRate = 1;

  constructor(world: RAPIER.World, R: typeof RAPIER, centre: { x: number; y: number; z: number }) {
    this.world = world;
    this.R = R;
    this.body = world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(centre.x, centre.y, centre.z));
    this.collider = world.createCollider(R.ColliderDesc.capsule(PB_CAPSULE.halfHeightStand, PB_CAPSULE.radius).setCollisionGroups(ACTOR_COLLISION_GROUPS), this.body);
    this.controller = world.createCharacterController(0.02);
    configurePbKcc(this.controller, PB_CAPSULE);
  }

  /** leaves the world (the server drops a slot's simulation) */
  dispose(): void {
    this.world.removeCharacterController(this.controller);
    this.world.removeRigidBody(this.body);
  }

  halfHeight(): number {
    return this.crouching ? PB_CAPSULE.halfHeightCrouch : PB_CAPSULE.halfHeightStand;
  }

  /** feet of the current (or, after a step, the next kinematic) position */
  feet(next = false): { x: number; y: number; z: number } {
    const t = next ? this.body.nextTranslation() : this.body.translation();
    return { x: t.x, y: t.y - this.halfHeight() - PB_CAPSULE.radius, z: t.z };
  }

  /** respawn / reset (0x53e31d, 0x540c98 zero the landing timer; OnReset 0x7ee0a0 clears the move context) */
  teleportFeet(x: number, y: number, z: number): void {
    if (this.crouching) {
      this.crouching = false;
      this.collider.setHalfHeight(PB_CAPSULE.halfHeightStand);
    }
    const c = y + PB_CAPSULE.halfHeightStand + PB_CAPSULE.radius + 0.05;
    this.body.setTranslation({ x, y: c, z }, true);
    this.body.setNextKinematicTranslation({ x, y: c, z });
    this.vel.x = this.vel.y = this.vel.z = 0;
    this.accel = newAccelState();
    this.jump = null;
    this.fallT = this.fallPrev = 0;
    this.sinceLanding = 0;
    this.sinceStandUp = Infinity;
    this.slowLeft = 0;
    this.takeoffY = y;
    this.skipMove = true;
  }

  setCollisionEnabled(on: boolean): void {
    this.collider.setEnabled(on);
  }

  private headroomFor(dh: number): boolean {
    const t = this.body.translation();
    const top = t.y + this.halfHeight() + PB_CAPSULE.radius;
    const ray = new this.R.Ray({ x: t.x, y: top - 0.02, z: t.z }, { x: 0, y: 1, z: 0 });
    return !this.world.castRay(ray, dh * 2 + 0.05, true, undefined, WORLD_ONLY_QUERY);
  }

  /**
   * One frame. Returns the fall height (m, |takeoff.y - landing.y|) on the frame the character touches down, else 0. The
   * new position is the body's next kinematic translation (the world steps it, or the caller reads feet(true)).
   */
  step(cmd: MoveCmd): number {
    const dt = Math.fround(cmd.dt);
    const yaw = Math.fround(cmd.yaw);
    const k = cmd.keys;
    const pos = this.body.translation();
    const dh = PB_CAPSULE.halfHeightStand - PB_CAPSULE.halfHeightCrouch;

    // Crouch toggles resize the capsule and shift its centre so the feet stay put.
    const wantCrouch = cmd.hold || (cmd.move && k.crouch);
    this.sinceLanding += dt;
    this.sinceStandUp += dt;
    if (wantCrouch !== this.crouching && (wantCrouch || this.headroomFor(dh))) {
      if (!wantCrouch) this.sinceStandUp = 0; // stand-up 0xa0a250 stores the game time (ActionControl +0x2c)
      this.crouching = wantCrouch;
      this.collider.setHalfHeight(this.halfHeight());
      // Standing up always keeps the feet; crouching mid-air keeps the head (legs tuck up).
      const shift = wantCrouch ? (this.grounded ? -dh : 0) : dh;
      this.body.setNextKinematicTranslation({ x: pos.x, y: pos.y + shift, z: pos.z });
      this.skipMove = true;
    }

    let landing = 0;
    if (this.skipMove) {
      this.skipMove = false;
      return landing;
    }
    // three.js cameras look down -Z, so forward at yaw is (-sin, 0, -cos).
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    const rx = -fz, rz = fx;
    let wx = 0, wz = 0;
    let localX = 0, localZ = 0;
    if (cmd.hold || !cmd.move) this.accel = newAccelState();
    if (cmd.move && !cmd.hold) {
      localZ = (k.forward ? 1 : 0) - (k.back ? 1 : 0);
      localX = (k.right ? 1 : 0) - (k.left ? 1 : 0);
      if (k.forward) { wx += fx; wz += fz; }
      if (k.back) { wx -= fx; wz -= fz; }
      if (k.right) { wx += rx; wz += rz; }
      if (k.left) { wx -= rx; wz -= rz; }
    }
    const wl = Math.hypot(wx, wz);
    if (wl > 0) { wx /= wl; wz /= wl; }

    this.silent = cmd.move && k.walk;
    const airborne = !this.grounded || this.jump !== null;
    // ProcessAccel 0x7f3600: maxSpeed from the gait / direction / MoveNormal chain, not refreshed in the air (0x7f3785)
    if (!airborne && wl > 0) this.maxSpeed = this.moveSpeed(localX, localZ, cmd);
    this.slowLeft = Math.max(0, this.slowLeft - dt); // 0x7efda0
    const a = this.accel;
    pbAccelStep(a, wx, wz, this.maxSpeed, dt, airborne, this.accelCharaNow(), this.slowLeft > 0 ? this.slowRate : 1);
    const v = this.vel;
    v.x = a.vx;
    v.z = a.vz;

    // Jump start (OnActionJumpStart 0xa0a670): on the press, on the floor, JumpDelay after the last landing. A crouch jump
    // keeps the crouch.
    const feetNow = pos.y - this.halfHeight() - PB_CAPSULE.radius;
    if (this.grounded && !this.jump && cmd.move && !cmd.hold && k.jump && pbCanJump(this.sinceLanding, CHARA)) {
      this.jump = pbJumpStart(this.sinceLanding, this.crouching, this.sinceStandUp, CHARA);
      // Jump_Ability: (JumpHeight + sum) * f (0xa0a670); the fall K and the rise time stay unscaled. [INFERIDO] the sum also
      // applies to the crouch-jump height (the getter 0xa0ebd0 is not seen split by posture).
      if (this.titleMove.jump !== 0) {
        this.jump.height = Math.max(0, this.jump.height + this.titleMove.jump * pbJumpFactor(this.sinceLanding, CHARA));
      }
      if (this.jump.crouchJump) this.sinceStandUp = Infinity;
      this.jumpT = 0;
      this.jumpY0 = feetNow;
    }
    // Vertical move of this frame (UpdateJumping 0x7ef780): sine rise to the apex, then drop = K t^2
    let dy = 0;
    let apex = false;
    if (this.jump) {
      if (this.jumpT > 0 && this.jumpT + dt > this.jump.halfTime) apex = true;
      else {
        this.jumpT += dt;
        dy = Math.max(0, this.jumpY0 + pbJumpRiseY(this.jump, this.jumpT) - feetNow);
      }
    }
    if (apex) this.toApex(feetNow);
    if (!this.jump) {
      if (this.grounded && !apex) dy = KCC_GROUND_PUSH * dt * 60; // exe -0.1: see KCC_GROUND_PUSH
      else {
        this.fallT += dt;
        const drop = FALL_K * this.fallT * this.fallT;
        dy = this.fallPrev - drop;
        this.fallPrev = drop;
      }
    }
    v.y = dy / dt;

    const wasGrounded = this.grounded;
    const desired = { x: v.x * dt, y: dy, z: v.z * dt };
    this.controller.computeColliderMovement(this.collider, desired, undefined, KCC_QUERY);
    let corrected = this.controller.computedMovement();
    const rising = this.jump !== null && desired.y > 0;
    const onGround = () => this.controller.computedGrounded() || touchedGround(this.controller, PB_CAPSULE.maxSlopeClimbDeg);
    this.grounded = onGround() && !rising;
    if (rising && corrected.y < desired.y * 0.5) this.toApex(feetNow + corrected.y); // bonked the ceiling

    // Descent-only fallback: the exe's -0.1 ground push (`dy` above) is too short to reliably re-touch the next tread on a
    // fast-running descent when enableSnapToGround(0.3) alone misses it, which briefly dropped `grounded` and fired the K t^2
    // fall / fall damage / jump-penalty path on ordinary stairs. Only retried when the primary query (which enableAutostep needs
    // intact to climb) actually lost the ground, re-querying from the same start with the already-resolved x/z but a full
    // step-height search down; only the collision probe widens, `dy`/v.y (the exe-accurate push/fall speed) stay untouched.
    if (!this.grounded && wasGrounded && !this.jump) {
      this.controller.computeColliderMovement(this.collider, { x: corrected.x, y: -PB_CAPSULE.maxStepHeight, z: corrected.z }, undefined, KCC_QUERY);
      if (onGround()) {
        corrected = this.controller.computedMovement();
        this.grounded = true;
      }
    }

    // Kill velocity into walls (not stair edges) so we slide instead of sticking.
    slideOffWalls(this.controller, v, feetNow, PB_CAPSULE.maxStepHeight);
    a.vx = v.x;
    a.vz = v.z;
    const feetY = feetNow + corrected.y;
    if (this.grounded) {
      // landing 0x7ef5e0: fall damage needs more than 0.1 s of fall; the landing handler zeroes chara +0x578
      if (!wasGrounded && this.fallT > PB_FALL_DAMAGE_MIN_TIME) landing = Math.max(1e-3, Math.abs(this.takeoffY - feetY));
      if (!wasGrounded) this.sinceLanding = 0;
      this.takeoffY = feetY; // 0x7ef570 keeps +0x18c at the ground position on every grounded frame
      this.fallT = this.fallPrev = 0;
      v.y = 0;
    }

    this.body.setNextKinematicTranslation({ x: pos.x + corrected.x, y: pos.y + corrected.y, z: pos.z + corrected.z });
    return landing;
  }

  /** Apex (0x7ef570): the rise ends, the fall starts here and the fall height is measured from it. */
  private toApex(feetY: number): void {
    this.jump = null;
    this.takeoffY = feetY;
    this.fallT = this.fallPrev = 0;
  }

  /** CCharaInfo with AccelerationTime + AddSpeed_Ability (0x7fbbc0); the plain CHARA when the sum is 0. */
  private accelCharaNow(): PbCharacter {
    const add = this.titleMove.accel;
    if (add === 0) return CHARA;
    if (this.accelChara.accelerationTime !== CHARA.accelerationTime + add) {
      this.accelChara = { ...CHARA, accelerationTime: CHARA.accelerationTime + add };
    }
    return this.accelChara;
  }

  /** Hit on a body part: SpeedReduction<Part> slowdown (exe-2017 0x7efc80; every value is 0 for the default soldier). */
  onHitPart(part: PbHitPart): void {
    const r = pbHitSlow(part, CHARA);
    if (!r) return;
    this.slowRate = r.rate;
    this.slowLeft = r.time;
  }

  /**
   * Speed for a local input direction, CGameCharaMoveContext::ProcessAccel 0x7f3600-0x7f376c:
   *   v = GetMoveSpeed(RUN|WALK, dirType) x MoveNormal_(crouch ? Sit : Stand)% x (zoomed ? MoveNormal_Zoom%) x (firing ? MoveNormal_Fire%)
   * (WeaponBase::GetMoveSpeed 0x615ea0; factors stack). MoveNormal_Zoom 0 means "no zoom mode" and is skipped.
   * JumpPenaltyRate / JumpPenaltyTime do not slow the run: they only scale the next jump (pbMove.ts pbJumpFactor).
   */
  moveSpeed(localX: number, localZ: number, c: Pick<MoveCmd, "moveNormal" | "aiming" | "firing">): number {
    const table = this.silent ? CHARA.walk : CHARA.run;
    // Move_Ability: GetMoveSpeed + chara[+0xc98] (0x544560), before the weapon MoveNormal % (0x615ea0).
    // [INFERIDO] unit (m/s) and the order with MoveNormal_* (the exe order was not followed call by call).
    let v = table[moveDirType(localX, localZ)] + this.titleMove.move;
    const mn = c.moveNormal;
    if (mn) {
      v *= (this.crouching ? mn.sit : mn.stand) / 100;
      if (c.aiming && mn.zoom > 0) v *= mn.zoom / 100;
      if (c.firing) v *= mn.fire / 100;
    }
    return v;
  }

  // ---- state snapshot (the server's shadow resyncs to the client's state at every check)

  /** every value the next step depends on, in a fixed order (MOVE_STATE_LEN numbers) */
  exportState(): number[] {
    const t = this.body.nextTranslation(), a = this.accel, j = this.jump;
    return [
      t.x, t.y, t.z, this.vel.x, this.vel.y, this.vel.z,
      (this.grounded ? 1 : 0) | (this.crouching ? 2 : 0) | (this.silent ? 4 : 0) | (this.skipMove ? 8 : 0) | (j ? 16 : 0) | (j?.crouchJump ? 32 : 0) | (this.collider.isEnabled() ? 64 : 0),
      this.takeoffY, this.maxSpeed, this.sinceLanding, Number.isFinite(this.sinceStandUp) ? this.sinceStandUp : -1,
      this.jumpT, this.jumpY0, this.fallT, this.fallPrev, this.slowLeft, this.slowRate,
      j?.height ?? 0, j?.halfTime ?? 0,
      ...accelValues(a),
    ];
  }

  importState(s: ArrayLike<number>): void {
    const f = s[6];
    const crouch = (f & 2) !== 0;
    if (crouch !== this.crouching) { this.crouching = crouch; this.collider.setHalfHeight(this.halfHeight()); }
    this.body.setTranslation({ x: s[0], y: s[1], z: s[2] }, true);
    this.body.setNextKinematicTranslation({ x: s[0], y: s[1], z: s[2] });
    this.vel.x = s[3]; this.vel.y = s[4]; this.vel.z = s[5];
    this.grounded = (f & 1) !== 0; this.silent = (f & 4) !== 0; this.skipMove = (f & 8) !== 0;
    this.collider.setEnabled((f & 64) !== 0);
    this.takeoffY = s[7]; this.maxSpeed = s[8]; this.sinceLanding = s[9]; this.sinceStandUp = s[10] < 0 ? Infinity : s[10];
    this.jumpT = s[11]; this.jumpY0 = s[12]; this.fallT = s[13]; this.fallPrev = s[14]; this.slowLeft = s[15]; this.slowRate = s[16];
    this.jump = (f & 16) ? { height: s[17], halfTime: s[18], crouchJump: (f & 32) !== 0 } : null;
    setAccelValues(this.accel, Array.prototype.slice.call(s, 19));
  }
}

/** PbAccelState's numeric fields, in key order (pbMove.ts newAccelState) */
const ACCEL_KEYS = Object.keys(newAccelState()) as (keyof PbAccelState)[];
function accelValues(a: PbAccelState): number[] {
  return ACCEL_KEYS.map((k) => Number(a[k]));
}
function setAccelValues(a: PbAccelState, v: number[]): void {
  ACCEL_KEYS.forEach((k, i) => { (a as unknown as Record<string, number>)[k] = v[i]; });
}
export const MOVE_STATE_LEN = 19 + ACCEL_KEYS.length;

export { CHARA as MOVE_CHARA };
