// Run only against a disposable PB database:
// PB_GUEST_TEST_DB=1 PB_DB_URL=postgres://... PB_NO_TCP=1 node --experimental-transform-types --test test/guest.live.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { pool, accountByToken } from "../src/db.ts";
import { config } from "../src/config.ts";
import { startWebServer, ensureAccountSchema } from "../src/web/webServer.ts";
import { openWebSession, guestSecret } from "../src/web/accounts/guest.ts";
import { AuthClient, gameTargetForServer } from "../../src/net/authClient.ts";
import { GameClient } from "../../src/net/gameClient.ts";
import { startAuthServer, accept as acceptAuth } from "../src/auth/authServer.ts";
import { startGameServers, acceptGame } from "../src/game/gameServer.ts";
import { loadStaticData } from "../src/shared/data.ts";
import { loadShop } from "../src/shared/shop.ts";

test("guest entry, durable server progress, account linking and real PB lobby", { skip: process.env.PB_GUEST_TEST_DB !== "1", timeout: 60000 }, async () => {
  assert.equal(config.noTcp, true, "run with PB_NO_TCP=1");
  assert.equal((await pool.query("SELECT current_database() AS name")).rows[0].name, "pb_guest_test", "use the disposable test database");
  await ensureAccountSchema();
  let sharedUser: string | null = null;
  let sharedAvailable = true;
  const authService = http.createServer((req, res) => {
    assert.equal(req.url, "/api/auth/get-session?disableCookieCache=true");
    assert.equal(req.headers.cookie, "better-auth.session_token=fixture");
    if (!sharedAvailable) { res.writeHead(503); res.end(); return; }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(sharedUser ? { session: { userId: sharedUser, expiresAt: "2099-01-01T00:00:00Z" }, user: { id: sharedUser } } : null));
  });
  await new Promise<void>(resolve => authService.listen(0, "127.0.0.1", resolve));
  const authAddress = authService.address();
  assert.ok(authAddress && typeof authAddress === "object");
  config.sharedAuthUrl = `http://127.0.0.1:${authAddress.port}`;
  await loadStaticData(); await loadShop();
  const auth = await startAuthServer();
  const games = await startGameServers();
  const server = await startWebServer({ auth: acceptAuth, game1: sock => acceptGame(1, sock) }, "127.0.0.1", 0);
  const address = server.address(); assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const ids = new Set<string>();
  const post = async (path: string, cookie = "", body: object = {}) => {
    const response = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", cookie, origin: "http://127.0.0.1:8000" }, body: JSON.stringify(body) });
    return { response, body: await response.json() };
  };
  let game: GameClient | undefined;
  let wire: AuthClient | undefined;
  try {
    const before = Number((await pool.query("SELECT count(*) AS n FROM accounts")).rows[0].n);
    const initial = await post("/api/session");
    assert.equal(initial.body.kind, "choose-name");
    assert.equal(Number((await pool.query("SELECT count(*) AS n FROM accounts")).rows[0].n), before);
    const tag = Date.now().toString(36);
    const first = await post("/api/session", "", { name: `Guest${tag}` });
    assert.equal(first.response.status, 200); assert.equal(first.body.kind, "guest");
    const cookie = first.response.headers.get("set-cookie")?.split(";")[0]; assert.ok(cookie);
    assert.match(first.response.headers.get("set-cookie")!, /HttpOnly/);
    assert.equal(first.response.headers.get("cache-control"), "no-store");
    assert.equal(first.response.headers.get("access-control-allow-credentials"), "true");
    ids.add(first.body.playerId);
    const credential = (await pool.query("SELECT guest_secret_hash FROM player_web_identity WHERE owner_id=$1", [first.body.playerId])).rows[0];
    assert.equal(credential.guest_secret_hash.length, 64); assert.notEqual(credential.guest_secret_hash, guestSecret(cookie));

    await pool.query("UPDATE accounts SET experience=1234, gold=4321 WHERE player_id=$1", [first.body.playerId]);
    const resumed = await post("/api/session", cookie);
    assert.equal(resumed.body.playerId, first.body.playerId); assert.equal(resumed.body.kind, "guest");
    assert.equal(resumed.response.headers.get("set-cookie"), null);
    assert.equal(await accountByToken(first.body.token), null, "resuming rotates the wire token");
    const player = await accountByToken(resumed.body.token); assert.equal(String(player?.playerId), first.body.playerId);
    assert.equal(player?.gold, 4321);
    assert.equal((await pool.query("SELECT experience FROM accounts WHERE player_id=$1", [first.body.playerId])).rows[0].experience, 1234);

    const second = await post("/api/session", "", { name: `Other${tag}`, playerId: first.body.playerId, userId: "forged" });
    ids.add(second.body.playerId); assert.notEqual(second.body.playerId, first.body.playerId);
    assert.equal(second.body.kind, "guest", "browser identity fields are ignored");
    const secondCookie = second.response.headers.get("set-cookie")?.split(";")[0]; assert.ok(secondCookie);

    sharedUser = "guest-link-fixture";
    const upgraded = await post("/api/session", cookie + "; better-auth.session_token=fixture");
    assert.equal(upgraded.body.kind, "bevsoft"); assert.equal(upgraded.body.playerId, first.body.playerId);
    assert.match(upgraded.response.headers.get("set-cookie")!, /Max-Age=0/);
    assert.equal((await accountByToken(upgraded.body.token))?.gold, 4321);
    assert.equal((await pool.query("SELECT guest_secret_hash FROM player_web_identity WHERE owner_id=$1", [first.body.playerId])).rows[0].guest_secret_hash, null);
    const signedInElsewhere = await post("/api/session", "better-auth.session_token=fixture");
    assert.equal(signedInElsewhere.body.playerId, first.body.playerId);
    const existingAccount = await post("/api/session", secondCookie + "; better-auth.session_token=fixture");
    assert.equal(existingAccount.body.playerId, first.body.playerId, "existing Bevsoft profile wins without a merge");
    const untouchedGuest = await post("/api/guest", secondCookie);
    assert.equal(untouchedGuest.body.playerId, second.body.playerId, "the other guest is preserved");

    const invalidatedGuest = await openWebSession(guestSecret(cookie), null);
    assert.equal(invalidatedGuest, null, "the retired guest credential cannot access a claimed profile");
    const race = await Promise.all([openWebSession(guestSecret(secondCookie), "concurrent-fixture"), openWebSession(guestSecret(secondCookie), "concurrent-fixture")]);
    assert.ok(race[0]); assert.ok(race[1]);
    assert.equal(race[0].session.playerId, second.body.playerId); assert.equal(race[1].session.playerId, second.body.playerId);
    const names = await Promise.all([post("/api/guest", "", { name: `Race${tag}` }), post("/api/guest", "", { name: `race${tag}` })]);
    assert.deepEqual(names.map(n => n.response.status).sort(), [200, 409]);
    for (const result of names) if (result.response.ok) ids.add(result.body.playerId);
    const rejected = await post("/api/guest", "", { name: "Admin" });
    assert.equal(rejected.response.status, 400);

    const fresh = await post("/api/guest", "", { name: `Fresh${tag}` }); ids.add(fresh.body.playerId);
    const legacy = await post("/api/register", "", { username: `old${Date.now().toString(36)}`, password: "fixture-password" });
    assert.equal(legacy.response.status, 201); ids.add(legacy.body.playerId);
    const local = await post("/api/session", "", { token: legacy.body.token });
    assert.equal(local.body.kind, "local"); assert.equal(local.body.playerId, legacy.body.playerId);
    sharedAvailable = false;
    const localDuringOutage = await post("/api/session", "better-auth.session_token=fixture", { token: legacy.body.token });
    assert.equal(localDuringOutage.body.kind, "local");
    const sharedOutage = await post("/api/session", "better-auth.session_token=fixture");
    assert.equal(sharedOutage.response.status, 503);
    const guestDespiteLocal = await post("/api/guest", fresh.response.headers.get("set-cookie")!.split(";")[0], { token: legacy.body.token });
    assert.equal(guestDespiteLocal.body.kind, "guest"); assert.equal(guestDespiteLocal.body.playerId, fresh.body.playerId);
    sharedAvailable = true;
    wire = new AuthClient(base.replace("http:", "ws:"));
    const login = await wire.connectAndLogin({ token: Uint8Array.from(Buffer.from(guestDespiteLocal.body.token, "base64")), mac: new Uint8Array([2, 3, 4, 5, 6, 7]), width: 1280, height: 720 });
    assert.equal(login.ok, true); assert.equal(String(login.playerId), fresh.body.playerId);
    const meta = await wire.fetchMeta(); assert.ok(meta.inventory); assert.ok(meta.charaInfoRaw);
    const servers = await wire.getServers(); const entry = servers.find(s => s.index === 1); assert.ok(entry);
    await wire.leave(); wire = undefined;
    game = new GameClient(gameTargetForServer(entry), base.replace("http:", "ws:"));
    await game.enter(login.username, login.playerId, entry.index); await game.selectChannel(0); await game.enterLobby();
    await new Promise(resolve => setTimeout(resolve, 1100)); // room-list requests are throttled for 1s after entry
    const rooms = await game.getRoomList(); assert.ok(rooms); assert.ok(Array.isArray(rooms.rooms));
    game.close(); game = undefined;

    await pool.query("UPDATE accounts SET access_level=-1 WHERE player_id=$1", [fresh.body.playerId]);
    const blocked = await post("/api/guest", fresh.response.headers.get("set-cookie")!.split(";")[0]);
    assert.equal(blocked.response.status, 403, "guest resumption preserves the normal account ban");
    const badOrigin = await fetch(base + "/api/session", { method: "POST", headers: { Origin: "https://evil.example" } });
    assert.equal(badOrigin.status, 403);
  } finally {
    game?.close();
    wire?.conn.close();
    await new Promise(resolve => setTimeout(resolve, 100)); // let server-side disconnect writes finish
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    authService.closeAllConnections(); await new Promise<void>(resolve => authService.close(() => resolve()));
    for (const listener of [auth, ...games]) listener.close();
    await pool.query("DELETE FROM account_api_credentials WHERE username IN (SELECT username FROM accounts WHERE player_id=ANY($1::bigint[]))", [[...ids]]);
    await pool.query("DELETE FROM accounts WHERE player_id=ANY($1::bigint[])", [[...ids]]);
    await pool.end();
  }
});
