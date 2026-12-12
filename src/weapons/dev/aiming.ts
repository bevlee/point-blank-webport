import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import { WeaponSystem, WeaponInputTracker } from "../index";
import { buildRealLevel } from "../../realLevel";
import { configurePbRenderer } from "../../render/pbLighting";
import { setCompressedTextureSupport } from "../../render/compressedTex";

// The real map and weapon runtime, with mouse input that does not require pointer lock.
await RAPIER.init();
const scene = new THREE.Scene();
const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
setCompressedTextureSupport(renderer);
document.body.appendChild(renderer.domElement);
const level = await buildRealLevel(world, RAPIER, true);
scene.add(level.visualGroup);
configurePbRenderer(renderer, scene);
const camera = new THREE.PerspectiveCamera(75, innerWidth / innerHeight, 0.05, 500);
camera.position.copy(level.spawn).add(new THREE.Vector3(0, 0.6, 0));
camera.rotation.y = Math.PI;
scene.add(camera);
const weapons = new WeaponSystem({ scene, camera, world, RAPIER, resolveTarget: () => null, loadout: { primary: 103004, secondary: 202022, melee: 301001 } });
await weapons.ready;
const input = new WeaponInputTracker(renderer.domElement, false);
const status = document.querySelector("#status");
for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-id]")) {
  button.onclick = () => weapons.equip(Number(button.dataset.id));
}
let cancelZoom = false;
window.addEventListener("keydown", e => { if (e.code === "Escape") cancelZoom = true; });
window.addEventListener("resize", () => {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
});
const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  weapons.update(Math.min(clock.getDelta(), 0.05), { ...input.sample({ grounded: true, speed: 0 }), cancelZoom });
  cancelZoom = false;
  renderer.render(scene, camera);
  const h = weapons.getHudState();
  if (status) status.textContent = `${h.name} · ${h.ammo}/${h.reserve} · FOV ${h.fov.toFixed(1)} · ${h.reloading ? "reloading" : h.aiming ? "aiming" : "hip"}`;
});
window.addEventListener("pagehide", () => { renderer.setAnimationLoop(null); input.dispose(); weapons.dispose(); renderer.dispose(); world.free(); });
