import { test } from "node:test";
import assert from "node:assert/strict";
import { sharedUserId, sharedAuthLinks, authServiceUrl } from "../src/web/accounts/sharedAuth.ts";
import { guestSecret, guestCookie } from "../src/web/accounts/guest.ts";

const active = { session: { userId: "verified-user", expiresAt: "2099-01-01T00:00:00Z" }, user: { id: "verified-user" } };

test("Bevsoft identity comes from a verified shared session; only auth cookies are forwarded", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(String(url), "https://auth.example/api/auth/get-session?disableCookieCache=true");
    assert.deepEqual(init?.headers, { cookie: "__Secure-better-auth.session_token=signed", accept: "application/json" });
    assert.equal(init?.redirect, "error");
    return Response.json(active);
  };
  assert.equal(await sharedUserId("https://auth.example", "pb.guest=private; __Secure-better-auth.session_token=signed; unrelated=no", "better-auth", fetcher), "verified-user");
  assert.equal(await sharedUserId("https://auth.example", "pb.guest=private", "better-auth", fetcher), null);
  assert.equal(calls, 1);
});

test("invalid, expired, mismatched and unavailable shared sessions never authenticate", async () => {
  const reply = (body: unknown): typeof fetch => async () => Response.json(body);
  const cookie = "better-auth.session_token=signed";
  assert.equal(await sharedUserId("https://auth.example", cookie, "better-auth", reply(null)), null);
  assert.equal(await sharedUserId("https://auth.example", cookie, "better-auth", reply({ ...active, session: { userId: "verified-user", expiresAt: "2000-01-01T00:00:00Z" } })), null);
  await assert.rejects(sharedUserId("https://auth.example", cookie, "better-auth", reply({ ...active, user: { id: "attacker" } })), /Invalid Bevsoft/);
  await assert.rejects(sharedUserId("https://auth.example", cookie, "better-auth", reply({ user: { id: "attacker" } })));
  await assert.rejects(sharedUserId("https://auth.example", cookie, "better-auth", async () => new Response("unavailable", { status: 503 })), /unavailable/);
  assert.throws(() => authServiceUrl("http://remote.example"), /HTTPS/);
});

test("account links return to PB and the guest credential is a host-only HttpOnly cookie", () => {
  const links = sharedAuthLinks("https://auth.example/api/auth", "https://pb.example/");
  assert.equal(links.signup, "https://auth.example/signup?callbackURL=https%3A%2F%2Fpb.example%2F");
  const key = "a".repeat(43);
  assert.equal(guestSecret(`other=x; pb.guest=${key}`), key);
  assert.equal(guestSecret("pb.guest=client-chosen-player-id"), null);
  const header = guestCookie({ kind: "set", secret: key }, true)!;
  assert.match(header, /HttpOnly; SameSite=Lax; Max-Age=31536000; Secure$/);
  assert.doesNotMatch(header, /Domain=/);
  assert.match(guestCookie({ kind: "clear" }, false)!, /Max-Age=0$/);
  assert.equal(guestCookie({ kind: "keep" }, true), null);
});
