// node --experimental-transform-types src/game/dev/lateDeath.smoke.mjs
import "../../../scripts/dev/lib/nodeTs.mjs";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { installNodeEnv } from "./navLevel.node.ts";
import { CharAnimator } from "../charAnim.ts";

registerHooks({ load(url, ctx, next) {
  if (url.endsWith(".json")) return next(url, { ...ctx, importAttributes: { type: "json" } });
  return next(url, ctx);
}});
const nativeFetch = globalThis.fetch;
installNodeEnv();
globalThis.location = window.location;
const { RemoteActor } = await import("../remoteActor.ts");
const live = { team: 0, name: "Test", hp: 100, alive: true, pos: [1, 2, 3], yaw: 0, crouch: false, weapon: "" };
const dead = { ...live, alive: false, hp: 0, pos: [10, 2, 3] };
const scene = new THREE.Scene();
const actor = new RemoteActor("test", live, scene);
const frame = () => actor.update(1 / 60);
frame();
actor.setNetworkVisible(false);
actor.alive = false;
actor.setNetworkVisible(true);
frame();
assert.equal(actor.visual.root.visible, false);
actor.apply(dead);
frame();
assert.equal(actor.visual.root.visible, true);
assert.equal(actor.visual.root.position.x, 10);
assert(actor.visual.body.rotation.x < -1.4);
actor.apply(live);
frame();
assert.equal(actor.visual.body.rotation.x, 0);
actor.apply(dead);
frame();
assert(Math.abs(actor.visual.body.rotation.x) < 0.1, "witnessed death starts at the beginning");
const joined = new RemoteActor("late", dead, scene);
joined.update(1 / 60);
assert(joined.visual.body.rotation.x < -1.4);
console.log("PASS hidden death, first dead snapshot, respawn and witnessed death");

// Use the real skeleton and animation tracks without loading materials or textures.
const bytes = readFileSync("public/assets/chars/swat_male/model.glb");
const end = 20 + bytes.readUInt32LE(12);
const gltf = JSON.parse(bytes.subarray(20, end));
for (const node of gltf.nodes) { delete node.mesh; delete node.skin; }
gltf.buffers[0].uri = "data:application/octet-stream;base64," + bytes.subarray(end + 8).toString("base64");
globalThis.fetch = nativeFetch;
globalThis.ProgressEvent ??= class {};
const { scene: rig, animations } = await new GLTFLoader().parseAsync(JSON.stringify(gltf), "");
const deaths = animations.filter(c => /Death/.test(c.name));
assert(deaths.length > 0);
for (const clip of deaths) {
  const anim = new CharAnimator(rig, [clip]);
  const dir = clip.name.match(/Death(Front|Back|Left|Right)/)[1];
  const cause = clip.name.endsWith("B") ? "blast" : clip.name.endsWith("H") ? "head" : "body";
  assert.equal(anim.die(dir, clip.name.startsWith("Sit"), cause), clip.name);
  anim.finishDeath();
  const pose = () => {
    rig.updateMatrixWorld(true);
    const values = [];
    rig.traverse(n => values.push(...n.matrixWorld.elements));
    return values;
  };
  const settled = pose();
  anim.update(0.2, {});
  assert.deepEqual(pose(), settled);
  anim.respawn();
  anim.die(dir, clip.name.startsWith("Sit"), cause);
  anim.update(clip.duration + 0.1, {});
  assert.deepEqual(pose(), settled, clip.name);
  anim.respawn();
}
console.log("PASS", deaths.length, "late poses match the completed death animations");

const enemy = new RemoteActor("enemy", live, scene);
let flinches = 0;
enemy.playHurt = () => flinches++;
enemy.reactToHit(undefined, true);
assert.equal(flinches, 1);
assert.equal(enemy.hp, 100);
assert.equal(enemy.alive, true);
enemy.apply(dead);
enemy.protectTime = 2;
enemy.apply(live);
enemy.reactToHit(undefined, true);
assert.equal(flinches, 1, "no predicted reaction while protected");
enemy.reactToHit(undefined, false);
assert.equal(flinches, 2, "confirmed damage overrides predicted protection");
enemy.apply(dead);
enemy.setNetworkVisible(false);
enemy.setNetworkVisible(true);
enemy.serverProtected = () => false;
enemy.apply(live);
assert(enemy.reactToHit(undefined, true), "reveal after a hidden respawn must not grant protection");
enemy.serverProtected = () => true;
assert(!enemy.reactToHit(undefined, true), "server protection suppresses predicted flinch");
enemy.dispose();
console.log("PASS cosmetic hit prediction and confirmed fallback");

const testRig = new THREE.Group();
const joint = new THREE.Bone();
joint.name = "Joint";
testRig.add(joint);
const track = new THREE.QuaternionKeyframeTrack("Joint.quaternion", [0, 1], [0,0,0,1, 0,0,0,1]);
const transition = new CharAnimator(testRig, [new THREE.AnimationClip("death", 1, [track])]);
joint.rotation.x = 1;
transition.hurt();
transition.die();
transition.update(.025, {});
assert(Math.abs(joint.rotation.x - .5) < .001);
transition.update(.026, {});
assert(Math.abs(joint.rotation.x) < .001);
assert.equal(transition.impactPose.length, 0);
console.log("PASS immediate death clock and 50 ms impact blend");

const full = new CharAnimator(rig, animations);
const idle = { vel: new THREE.Vector3(), yaw: 0, pitch: 0, crouch: false, grounded: true };
const pos = (model, name) => model.getObjectByName(name).getWorldPosition(new THREE.Vector3());
let maxLift = 0;
for (const dir of ["Front", "Back", "Left", "Right"]) {
  for (const cause of ["body","head","blast"]) for (const crouch of [true, false]) {
    full.update(.1, { ...idle, crouch });
    const clip = full.die(dir, crouch, cause);
    assert.equal(clip.endsWith("B"), cause === "blast");
    full.update(0, {});
    const y = name => pos(rig, name).y;
    const start = y("Pelvis"), feet = ["R_Foot","L_Foot"].map(y);
    let peak = 0, lift = 0;
    for (let i = 1; i <= 120; i++) {
      full.update(1/60, {});
      peak = Math.max(peak, y("Pelvis") - start);
      lift = Math.max(lift, y("R_Foot") - feet[0], y("L_Foot") - feet[1]);
      if (!crouch && cause !== "blast" && i === 15) assert(y("Pelvis") < .56, "knees buckle in 250ms");
      if (!crouch && cause === "head" && i === 6) assert(y("Pelvis") < start - .13);
    }
    if (cause === "blast") assert(peak > 1);
    else {
      maxLift = Math.max(lift, maxLift);
      assert(lift < .16 && peak < .10, dir + cause + " foot lift " + lift + " pelvis rise " + peak);
      assert(y("Head") < .2);
    }
    full.respawn();
  }
}
console.log("PASS collapse and blast motion, max non-blast foot lift", maxLift.toFixed(3));
const baseline = rig.clone();
const control = new CharAnimator(baseline, animations);
const subject = new CharAnimator(rig, animations);
for (const anim of [control, subject]) { anim.update(.02, idle); anim.fire(); }
const action = subject.oneShot;
assert(action);
subject.hurt("FrontLeft");
assert.equal(subject.oneShot, action);
const start = subject.hitAt;
let peakHand = 0;
for (let i = 1; i <= 27; i++) {
  subject.update(.01, idle);
  control.update(.01, idle);
  const delta = pos(rig, "R_Hand").distanceTo(pos(baseline, "R_Hand"));
  peakHand = Math.max(peakHand, delta);
  if (i === 27) assert(delta < .001);
}
assert(peakHand > .03 && peakHand < .07, "weapon hand displacement " + peakHand);
subject.hurt("Back");
assert.notEqual(subject.hitAt, start);
const burst = subject.hitAt;
subject.hurt("Back");
assert.equal(subject.hitAt, burst);
subject.update(.10, idle);
const before = subject.hitPulse();
subject.hurt("Back");
assert.equal(subject.hitPulse(), before);
subject.update(.04, idle);
assert(subject.hitPulse() > .99 && subject.hitPulse() <= 1);
console.log("PASS firing, burst reinforcement and 260ms flinch, peak hand displacement", peakHand.toFixed(3));

const manifest = JSON.parse(readFileSync("public/assets/chars/index.json", "utf8"));
const parents = model => new Map(model.nodes.flatMap(n => (n.children ?? []).map(i => [model.nodes[i].name, n.name])));
const required = new Set(gltf.animations.flatMap(a => a.channels.map(c => gltf.nodes[c.target.node].name)));
const baseParents = parents(gltf);
let compatible = 0;
for (const entry of manifest.chars) {
  if (entry.clipsFrom !== "swat_female" || manifest.chars.some(c => c.name === entry.clipsFrom)) continue;
  const data = readFileSync("public/assets/chars/" + entry.model);
  const skin = JSON.parse(data.subarray(20, 20 + data.readUInt32LE(12)));
  const parent = parents(skin);
  for (const name of required) assert.equal(parent.get(name), baseParents.get(name), entry.name + " / " + name);
  compatible++;
}
console.log("PASS", compatible, "fallback skins share", required.size, "animated joint bindings");
