// node --experimental-transform-types src/game/pbHud/dev/medals.smoke.mjs
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { MatchMedals } from "../medals.ts";
import { initStreak, onDeath, onKill } from "../killmarks.ts";

const win = new Window();
globalThis.window = win;
globalThis.document = win.document;
const root = document.body, medals = new MatchMedals(root), streak = initStreak();
const track = root.querySelector(".medal-track"), record = root.querySelector(".medal-record");
const earn = (event = {}, effects = true) => {
  const { marks } = onKill(streak, { headshot: false, melee: false, multi: false, mass: false, victimStreak: 0, isRevenge: false, ...event });
  return medals.award(marks[0].id, effects);
};
let flight, fade, cancelled = 0;
win.HTMLElement.prototype.animate = function (frames, options) {
  if (this.classList.contains("medal-title")) {
    fade = { frames, options, node: this, cancelled: false };
    const current = fade;
    return { cancel() { current.cancelled = true; } };
  }
  flight = { frames, options, node: this };
  flight.cancel = () => { cancelled++; };
  return flight;
};
win.HTMLElement.prototype.getBoundingClientRect = function () {
  return this === root ? { left: 10, top: 20, width: 1200, height: 800 }
    : { left: 1140, top: 350, width: 32, height: 32 };
};
assert.equal(earn(), false);
earn(); earn(); earn();
assert.equal(track.dataset.layout, "column");
assert.equal(track.childElementCount, 3);
assert.equal(flight.node, track.lastChild);
assert.equal(fade.node.textContent, "Kill streak");
assert.equal(fade.node.style.top, "224px");
assert.equal(fade.options.duration, flight.options.duration);
assert.equal(fade.frames[2].opacity, 1);
assert.equal(fade.frames.at(-1).opacity, 0);
assert(!track.contains(fade.node));
function checkRise() {
  assert.equal(flight.frames[0].transform, "translate(-546px,-154px) scale(1.796875)");
  assert.equal(flight.frames[1].transform, "translate(-546px,-174px) scale(2.875)");
  assert.equal(flight.frames[2].transform, flight.frames[1].transform);
}
checkRise();
assert.equal(flight.frames.at(-1).transform, "translate(0,0) scale(1)");
assert.equal(flight.options.duration, 950);
medals.award("chainKiller", true);
const count = flight.node.querySelector(".medal-number");
assert(count.hidden);
assert.equal(fade.node.textContent, "Kill streak");
const stale = flight;
medals.award("chainKiller", true);
stale.onfinish();
assert(count.hidden);
flight.onfinish();
assert(!count.hidden);
assert.equal(count.textContent, "3");
medals.award("chainKiller", true);
assert(count.hidden);
medals.update(false, "row", false, 78);
assert(!count.hidden);
assert(cancelled > 0 && fade.cancelled);
assert.equal(track.dataset.layout, "row");
assert.equal(track.childElementCount, 3);
onDeath(streak);
medals.resetLife(false);
assert.equal(track.childElementCount, 0);
medals.award("massKill", true);
assert.equal(track.childElementCount, 0, "posthumous kills only affect match totals");
medals.resetLife(true);
earn({ isRevenge: true });
assert.equal(fade.node.textContent, "Revenge");
checkRise();
earn({ headshot: true }); earn({ headshot: true });
assert(track.querySelector('[aria-label="Deadeye"]').classList.contains("elite"));
earn({ melee: true }); earn({ melee: true });
earn({ multi: true }); earn({ multi: true, mass: true });
earn({ victimStreak: 5 });
assert.equal(record.querySelectorAll(".medal-count").length, 10);
assert.equal(new Set([...record.querySelectorAll(".medal-icon")].map(el => el.style.getPropertyValue("--glyph"))).size, 9);
medals.update(true, "column", false, 78);
assert.equal(record.hidden, false);
assert.equal(track.hidden, true);
medals.update(false, "row", false, 78);
assert(!track.hidden && record.hidden);
const slots = track.childElementCount;
const previous = flight;
medals.award("headshot", false);
assert.equal(flight, previous);
assert.equal(track.childElementCount, slots);
assert.equal(track.querySelector('[aria-label="Headshot"]').parentElement.textContent, "2");
medals.resetLife(true);
assert.equal(track.childElementCount, 0);
assert.equal(record.querySelector('[aria-label="Headshot"]').parentElement.textContent, "2");
assert.equal(medals.award("missionStart", true), false);
medals.resetMatch();
assert.equal(record.childElementCount, 0);
await win.happyDOM.close();
console.log("PASS medal slots, flight, layouts, posthumous kills, respawn, totals and effects");
