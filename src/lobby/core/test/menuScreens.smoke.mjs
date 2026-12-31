// Run with npm run test:menus. Check DOM reuse directly so timings can vary by machine.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { Window } from "happy-dom";
import "../../../../scripts/dev/lib/nodeTs.mjs";

registerHooks({
  load(url, context, next) {
    if (url.endsWith("/screensCross/preview.ts")) return {
      format: "module", source: "export class CrossPreview { paint() {} } export function prefetchModels() {}", shortCircuit: true,
    };
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (url.endsWith(".json")) return next(url, { ...context, importAttributes: { type: "json" } });
    return next(url, context);
  },
});
const { installNodeEnv } = await import("../../../game/dev/navLevel.node.ts");
installNodeEnv();
const win = new Window({ url: "http://localhost/", settings: {
  disableCSSFileLoading: true, disableJavaScriptFileLoading: true, disableJavaScriptEvaluation: true,
} });
for (const name of ["window", "document", "location", "HTMLElement", "HTMLButtonElement", "Image", "IntersectionObserver"]) globalThis[name] = win[name];
const { EquipmentPage } = await import("../../screensCross/pages/equipment.ts");
const { MatchRooms } = await import("../../screensCross/pages/matchRooms.ts");
const { ReadyRoomPage } = await import("../../screensCross/pages/readyRoom.ts");
const { loadMapIndex } = await import("../../../config.ts");
const { loadIconIndex } = await import("../../screens/icons.ts");
await Promise.all([loadMapIndex(), loadIconIndex()]);

const player = {
  state: { inventory: new Map(), profile: { gold: 123456, rankHigh: 120 } },
  teamCharas: () => ({ red: 0, blue: 0 }), equipPairs: () => [], items: () => [], weaponLoadout: () => ({}),
};
const offers = Array.from({ length: 100 }, (_, i) => ({ itemId: 103001 + i, options: [{ priceGold: 1234, goodId: i }] }));
const ctl = { page: "shop", menu: { team: 0 }, session: { shop: { offers, status: "ready" } }, player, draw() {} };
const ctx = { ctl, layer: document.body };
const shop = new EquipmentPage(ctx);
const rooms = [1, 2, 3].map(roomId => ({
  roomId, name: "Room " + roomId, state: 1, players: 1, slots: 8, slotCount: 8, mapId: 1, roomType: 4, weaponsFlag: 511,
}));
const lobby = new MatchRooms(ctl, () => rooms, () => "Deathmatch");
document.body.append(lobby.root);
await new Promise(resolve => setImmediate(resolve));
const originalObserver = globalThis.IntersectionObserver;
let intersect;
globalThis.IntersectionObserver = class {
  constructor(callback) { intersect = target => callback([{ target, isIntersecting: true }]); }
  observe() {}
  unobserve() {}
  disconnect() {}
};
shop.paint();
globalThis.IntersectionObserver = originalObserver;
const rows = [...shop.body.querySelectorAll(".eq-row")];
assert(rows.length > 12);
assert.equal(shop.body.querySelectorAll(".eq-row .eq-art").length, 10);
intersect(rows[11]);
assert.ok(rows[11].querySelector(".eq-price"));
rows[12].focus();
assert.ok(rows[12].querySelector(".eq-art"));
player.state.profile.gold = 0;
shop.paint();
assert.equal(shop.body.querySelector(".eq-row"), rows[0]);
assert.equal(shop.body.querySelector(".eq-action").disabled, true);
player.state.profile.gold = 123456;
const start = performance.now();
for (let i = 1; i <= 40; i++) {
  rows[i % rows.length].click();
  shop.paint();
}
console.log(rows.length, "shop rows, ms per selection", ((performance.now() - start) / 40).toFixed(2));
assert.equal(shop.body.querySelector(".eq-row"), rows[0]);
assert.equal(shop.body.querySelector('.eq-row[aria-pressed=true]'), rows[40 % rows.length]);
for (const page of ["inventory", "lobby", "shop"]) { ctl.page = page; shop.paint(); }
assert.equal(shop.body.querySelector(".eq-row"), rows[0]);
offers[0].options[0].priceGold = 100;
shop.paint();
assert.match(shop.body.querySelector(".eq-price").textContent, /100/);
const refreshed = shop.body.querySelector(".eq-row");
ctl.session = { ...ctl.session };
shop.paint();
assert.notEqual(shop.body.querySelector(".eq-row"), refreshed);

const owned = offers.map(({itemId}, objectId) => ({itemId, objectId: objectId + 1}));
const kit = { primary: owned[0].itemId, secondary: 0, melee: 0, grenade: 0, special: 0 };
const { initialLoadouts } = await import("../../equipment/loadouts.ts");
let kitReads = 0;
ctl.loadouts = { status: "ready", data: initialLoadouts(kit), kit() { kitReads++; return kit; } };
player.items = () => owned;
ctl.page = "inventory";
shop.paint();
assert.equal(kitReads, 1, "one kit resolution for all inventory rows, details and slots");
assert.equal(shop.body.querySelector(".eq-row .eq-badge").textContent, "Assigned");
const firstOwned = shop.body.querySelector(".eq-row");
ctl.session.shop.status = "loading";
shop.paint();
assert.equal(shop.body.querySelector(".eq-row"), firstOwned, "shop events leave the inventory intact");
ctl.session.shop.status = "ready";
delete ctl.loadouts;
player.items = () => [];
ctl.page = "lobby";
lobby.paint();
const buttons = [...lobby.root.querySelectorAll(".match-row")];
buttons[1].click();
ctl.page = "shop";
lobby.paint();
ctl.page = "lobby";
rooms[0].players++;
lobby.paint();
assert.equal(lobby.root.querySelector('.match-row[aria-pressed=true]'), buttons[1]);
assert(!buttons[0].isConnected);
rooms.reverse();
rooms.pop();
lobby.paint();
assert.deepEqual([...lobby.root.querySelectorAll(".match-row")].map(b => b.dataset.roomId), ["3", "2"]);
assert.equal(lobby.root.querySelector(".match-row"), buttons[2]);
rooms.length = 0;
lobby.paint();
assert(lobby.root.querySelector(".match-empty"));

const messages = [];
const room = { room: { name: "Test", mapId: 1, slotCount: 8 }, slots: [{ nick: "Me", state: 2 }], mySlot: 0, leaderSlot: 0, isLeader: true };
Object.assign(ctl, { page: "room", roomScreen: { room, countdown: {} }, chatTab: "all", chatRows: () => messages });
const ready = new ReadyRoomPage(ctx, {});
ready.paint();
const input = document.querySelector(".ready-chat input");
input.value = "draft";
input.focus();
input.setSelectionRange(1, 3);
const team = document.querySelector(".ready-teams");
messages.push({ text: "Hello" });
ready.paint();
assert.equal(document.querySelector(".ready-teams"), team);
assert.equal(document.querySelector(".ready-chat-lines").textContent, "Hello");
room.slots.push({ nick: "New player", state: 2 });
ready.paint();
assert.match(document.querySelector(".ready-teams").textContent, /New player/);
assert.equal(document.activeElement, input);
assert.equal(input.selectionStart, 1);
assert.equal(input.value, "draft");
ctl.roomScreen.room = { ...room };
ready.paint();
assert.equal(input.value, "");
console.log("PASS equipment selection, session changes, lobby updates, room chat and focus");

const savedFetch = globalThis.fetch;
ctl.deps = { token: new Uint8Array([1, 2, 3]) };
let reads = 0;
globalThis.fetch = async (url, options) => {
  if (!url.endsWith("/api/missions/read")) return savedFetch(url, options);
  assert.deepEqual(JSON.parse(options.body), { token: "AQID" });
  return ++reads === 1 ? new Response("", { status: 503 })
    : Response.json({ progress: { "assault-1": 24, "smg-1": 25, "sniper-1": 9, "shotgun-1": 4 } });
};
const missions = [...document.querySelectorAll(".eq-ready-room button")].find(b => b.textContent === "Missions");
missions.click();
await new Promise(resolve => setImmediate(resolve));
const dialog = document.querySelector(".pb-gun-missions");
assert(dialog.open);
const retry = dialog.querySelector("footer button");
assert.equal(retry.hidden, false);
retry.click();
await new Promise(resolve => setImmediate(resolve));
assert.equal(reads, 2);
assert.equal(dialog.querySelectorAll("article").length, 8);
assert.equal(dialog.querySelector(".gm-complete h3").textContent, "SMG");
assert.equal(dialog.querySelector("header span").textContent, "1 / 8 complete");
assert.equal(dialog.querySelector("progress").value, 24);
assert.equal(dialog.querySelectorAll(".gm-art>div").length, 8);
dialog.querySelector("header button").click();
assert(!dialog.open);
for (const page of ["shop", "inventory"]) {
  ctl.page = page;
  shop.paint();
  const entry = [...document.querySelectorAll(".eq-nav button")].find(b => b.textContent === "Missions");
  entry.click();
  await new Promise(resolve => setImmediate(resolve));
  const active = document.querySelector("dialog.pb-gun-missions[open]");
  assert.equal(active.querySelectorAll("article").length, 8);
  active.close();
  assert.equal(ctl.page, page);
}
assert.equal(reads, 4);
globalThis.fetch = savedFetch;
console.log("PASS mission progress, retry, reward status and close");

// Delay optional layouts and mock the expensive window constructors independently.
const { CrossPages } = await import("../../screensCross/pages/index.ts");
const { CommunityPage } = await import("../../screensCross/pages/community.ts");
const { ClanPage } = await import("../../screensCross/pages/clan.ts");
const { ProfilePage } = await import("../../screensCross/pages/profile.ts");
const { LobbyScreenCross } = await import("../../screensCross/app.ts");
const { ClassicOptionWindow } = await import("../../../game/classicOptionWindow.ts");
const { stepper, difficultyPicker, botDifficultyName } = await import("../../../ui/fieldControls.ts");
const levels = [];
const picker = difficultyPicker(level => { levels.push(level); picker.update(level, false); });
picker.update(1, false);
const choices = [...picker.row.querySelectorAll("button")];
assert.deepEqual(choices.map(b => b.textContent), ["Easy", "Medium", "Hard"]);
for (const choice of choices) {
  choice.click();
  assert.equal(picker.row.querySelector('[aria-pressed="true"]'), choice);
  assert.equal(botDifficultyName(levels.at(-1)), choice.textContent);
}
picker.update(9, true);
assert.equal(picker.row.querySelector('[aria-pressed="true"]'), null);
assert.equal(botDifficultyName(9), "Custom · 9/10");
choices[0].click();
assert.deepEqual(levels, [1, 4, 7]);
const count = stepper("Allies", 0, 7, String, value => count.update(value, false));
const [minus, plus] = count.row.querySelectorAll("button");
assert(minus.disabled);
plus.click();
assert.equal(count.row.querySelector("span").textContent, "1");
count.update(7, false);
assert(plus.disabled);
minus.click();
assert.equal(count.row.querySelector("span").textContent, "6");
count.update(3, true);
assert(minus.disabled && plus.disabled);
console.log("PASS stepper limits, decrement, increment and busy state");
const frames = [], built = [];
globalThis.requestAnimationFrame = fn => frames.push(fn);
const tick = () => new Promise(resolve => setImmediate(resolve));
let release, attempts = 0, opens = 0;
const popup = new Promise(resolve => { release = resolve; });
const originalFetch = globalThis.fetch;
globalThis.fetch = async url => {
  if (url.endsWith("UI_Project_Popup.json")) await popup;
  if (url.endsWith("UI_Project_Profile.json") && !attempts++) return new Response("", { status: 503 });
  if (url.includes("UI_Project_")) return Response.json({});
  return originalFetch(url);
};
for (const Page of [CommunityPage, ProfilePage, ClanPage]) {
  Page.create = async () => { built.push(Page); return { paint() {}, openWindow() { opens++; } }; };
}
const menu = { page: "lobby", menu: {}, draw: () => pages.paint() };
const pages = new CrossPages(document.body, undefined, menu);
pages.openCommunity();
assert.match(pages.status.textContent, /Loading community/);
release();
await tick();
assert.equal(opens, 1);
assert.deepEqual(built, [CommunityPage]);
menu.page = "profile";
pages.paint();
assert.match(pages.status.textContent, /Retry/);
pages.status.click();
await tick();
assert.equal(attempts, 2);
assert(pages.status.hidden);
assert.deepEqual(built, [CommunityPage, ProfilePage]);
frames.shift()();
await tick();
assert.deepEqual(built, [CommunityPage, ProfilePage, ClanPage]);
let creations = 0, optionOpens = 0;
ClassicOptionWindow.create = async () => {
  creations++;
  await tick();
  return { open() { optionOpens++; } };
};
const app = Object.assign(Object.create(LobbyScreenCross.prototype), { ctl: menu });
await Promise.all([app.openOptions(), app.openOptions()]);
assert.equal(creations, 1);
assert.equal(optionOpens, 1);
console.log("PASS queued community click, failed profile retry, deferred clan and concurrent options");
await win.happyDOM.close();
