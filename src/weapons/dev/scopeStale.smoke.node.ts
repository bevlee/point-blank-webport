// Procedural aiming overlays must clear the previous sight when switching styles.
import assert from "node:assert/strict";
import { ScopeOverlay } from "../scope";

const fills: string[] = [];
const context = {
  fillStyle: "", strokeStyle: "", lineWidth: 1,
  setTransform() {}, clearRect() { fills.length = 0; },
  beginPath() {}, rect() {}, arc() {}, roundRect() {},
  fill() { fills.push(this.fillStyle); }, stroke() {},
  fillRect() { fills.push(this.fillStyle); },
  save() {}, restore() {}, clip() {}, moveTo() {}, lineTo() {},
};
const canvas = { dataset: {}, style: { cssText: "", display: "none" }, width: 0, height: 0, getContext: () => context, remove() {} };
Object.defineProperties(globalThis, {
  document: { value: { createElement: () => canvas, body: { appendChild() {} } } },
  innerWidth: { value: 1920 }, innerHeight: { value: 1080 },
});
const scope = new ScopeOverlay();
scope.setWeapon(105030, "scope"); scope.setVisible(true);
assert.ok(fills.includes("#080a0c"), "sniper draws an opaque outer mask even without exported scope textures");
assert.equal(canvas.style.display, "block");
scope.setWeapon(103037, "red-dot");
assert.ok(!fills.includes("#080a0c"), "red dot removes the previous sniper mask");
assert.ok(fills.includes("#ff514a"), "red dot draws its aiming point");
scope.setWeapon(103004, "clean");
assert.ok(!fills.includes("#ff514a"), "clean zoom removes the previous red dot");
assert.ok(fills.includes("#b9f5fa"), "clean zoom draws its centre point");
scope.setVisible(false);
assert.equal(scope.level, 0);
assert.equal(canvas.style.display, "none");
scope.setVisible(true);
assert.equal(scope.level, 1);
assert.ok(!fills.includes("#080a0c"));
scope.dispose();
console.log("Aiming overlay transitions passed");
