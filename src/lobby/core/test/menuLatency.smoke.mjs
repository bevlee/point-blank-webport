// node --experimental-transform-types src/lobby/core/test/menuLatency.smoke.mjs
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import "../../../../scripts/dev/lib/nodeTs.mjs";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (url.endsWith(".json")) return next(url, { ...context, importAttributes: { type: "json" } });
    return next(url, context);
  },
});

const { installNodeEnv } = await import("../../../game/dev/navLevel.node.ts");
installNodeEnv();
globalThis.location = window.location;
document.head = { appendChild() {} };
document.createElement = () => ({ style: {}, canPlayType: () => "" });
const { Lobby2017 } = await import("../controller.ts");

const localFetch = fetch;
const urls = [];
let release;
const delayed = new Promise(resolve => { release = resolve; });
globalThis.fetch = async url => {
  urls.push(url);
  await delayed;
  return localFetch(url);
};

const ctl = Object.create(Lobby2017.prototype);
let logins = 0, joins = 0, catalogues = 0, polls = 0, updates = 0, reply;
Object.assign(ctl, {
  deps: { username: "test" }, say() {}, draw() {}, battleLoading() {},
  async loginAuth() { logins++; },
  async connectLobby() { joins++; },
  server: { index: 1 }, channelId: 0, page: "lobby", pollGen: 0, nextRoomListAt: 0,
  session: {
    notifyScreen() {}, shop: { status: "idle", offers: [] },
    async loadShop() { catalogues++; this.shop.status = "loading"; },
    lobby: { applyPage() { updates++; } },
  },
  game: {
    conn: { isOpen: true },
    getRoomList() { polls++; return new Promise(resolve => { reply = resolve; }); },
  },
});

const started = ctl.start();
assert.equal(logins, 1, "authentication starts before the asset downloads finish");
assert.equal(joins, 0);
release();
await started;
assert.equal(joins, 1);
const { jsonOnce } = await import("../../../jsonOnce.ts");
await jsonOnce("/assets/ui/cross/icons/index.json");
assert.equal(urls.filter(u => u.endsWith("/icons/index.json")).length, 1, "HUD reuses lobby icon data");
ctl.page = "lobby";
ctl.warmShop(ctl.session);
assert.equal(catalogues, 1);
assert.ok(!urls.includes("/assets/config/character.json"));
ctl.openMenu("shop");
assert.equal(catalogues, 1, "shop joins the pending preload");
ctl.session.shop.status = "ready";
ctl.closeMenu();
assert.equal(polls, 1, "return refreshes immediately once the throttle has elapsed");
ctl.openMenu("shop");
ctl.closeMenu();
assert.equal(polls, 1, "a pending room list request is shared across menu changes");
assert.equal(catalogues, 1);
assert.equal(urls.filter(u => u.endsWith("/character.json")).length, 0);
reply({});
await new Promise(resolve => setImmediate(resolve));
assert.equal(updates, 1, "only the current polling generation applies the response");
ctl.openMenu("inventory");
ctl.closeMenu();
assert.equal(polls, 1, "rapid re-entry respects the server cooldown");
ctl.stopPolling();
console.log("PASS startup overlap, catalogue reuse without legacy character data, immediate and throttled refresh");

const schedule = globalThis.setTimeout;
try {
  const waits = [];
  globalThis.setTimeout = (callback, ms) => { waits.push(ms); queueMicrotask(callback); };
  ctl.lastAuthAt = performance.now() - 20000;
  await ctl.reconnect(null);
  await ctl.reconnect(null, true);
  assert.deepEqual(waits, [500, 5500], "planned channel changes skip elapsed throttle time, lost connections keep backoff");
  ctl.lastAuthAt = performance.now();
  await ctl.reconnect(null);
  assert.ok(waits[2] > 5000, "a recent login keeps the server throttle");
} finally {
  globalThis.setTimeout = schedule;
}
console.log("PASS planned and unexpected reconnect timing");

const { keepImage } = await import("../../ui/assets.ts");
let decodes = 0;
globalThis.Image = class {
  async decode() {
    decodes++;
    if (decodes === 1) throw new Error("temporary image failure");
  }
};
const image = "/assets/ui/test.png";
const pending = keepImage(image);
assert.equal(keepImage(image), pending, "concurrent consumers share the same decode");
await pending;
const retry = keepImage(image);
assert.notEqual(retry, pending);
await retry;
assert.equal(keepImage(image), retry);
assert.equal(decodes, 2);
console.log("PASS shared image decode and retry");

ctl.page = "lobby";
ctl.busy = false;
ctl.loadingRooms = true;
ctl.specialWar("modeBots", "Training");
assert.ok(ctl.create, "Bot match opens settings while room list is loading");
assert.deepEqual([ctl.create.botCount, ctl.create.botAllies, ctl.create.aiLevel], [3, 2, 1]);
let sent;
ctl.roomScreen = { room: { room: { name: "Training" }, ai: { count: 3, allies: 2, level: 1 },
  changeRoomInfo(options) { sent = options.ai; } } };
Object.assign(ctl.create, { edit: true, botCount: 6, botAllies: 4, aiLevel: 9 });
ctl.applyRoomSettings(ctl.create);
assert.deepEqual(sent, { count: 6, allies: 4, level: 9 });
console.log("PASS bot room defaults and settings update");
