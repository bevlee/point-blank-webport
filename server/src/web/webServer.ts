// The one HTTP/WebSocket front of the TS servers (port 8090):
//   ws://HOST:PORT/tcp?target=auth|game1|game2|game3  -> 1 WebSocket = 1 PB session, straight into Auth/Game (no TCP hop)
//   ws://HOST:PORT/match?room=&slot=                  -> the server-hosted match (../match/serverMatch.ts)
//   GET  /health                                      -> JSON with live session counts
//   POST /api/register, POST /api/login               -> account HTTP API (bcrypt + Postgres, ./accounts)
import http from "node:http";
import { accountLoadouts } from "./loadouts.ts";
import { adminReports } from "./adminReports.ts";
import type net from "node:net";
import { WebSocketServer } from "ws";
import { config } from "../config.ts";
import { pool, accountByToken, isBanned } from "../db.ts";
import { ensureGunMissions, readGunMissions } from "../game/gunMissions.ts";
import { handleMatch, matchStats } from "../match/serverMatch.ts";
import { credentialsSchema, sessionSchema } from "./accounts/validation.ts";
import { registerAccount, loginAccount, resumeLocalAccount, AccountApiError } from "./accounts/accounts.ts";
import { isRateLimited } from "./accounts/rateLimit.ts";
import { WsSocket } from "./wsSocket.ts";
import { IpCap } from "./guard.ts";
import { ensureGuestSchema, guestSecret, guestCookie, openWebSession } from "./accounts/guest.ts";
import { sharedUserId, sharedAuthLinks } from "./accounts/sharedAuth.ts";

/** target name ("auth", "game1".."game3") -> session acceptor of that server */
export type Acceptors = Record<string, (sock: net.Socket) => void>;

const log = (msg: string) => console.log(`${new Date().toISOString()} [web] ${msg}`);
const live = { tcp: 0 };

// Own table, does not touch the server's accounts schema. Holds the real password hash for the web account flow;
// accounts.password stays a throwaway value since the game server only authenticates by token.
export async function ensureAccountSchema(): Promise<void> {
  await ensureGuestSchema();
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_player_items_owner_object
    ON player_items (owner_id, object_id)`);
  await ensureGunMissions();
  await pool.query(`CREATE TABLE IF NOT EXISTS player_loadouts (
    owner_id bigint PRIMARY KEY REFERENCES accounts(player_id) ON DELETE CASCADE,
    data jsonb NOT NULL
  )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS account_api_credentials (
      username varchar(16) PRIMARY KEY,
      password_hash text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

// An explicit production allowlist replaces loopback development origins.
const API_ALLOWED_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):800[01]$/;
export const isAllowedOrigin = (origin: string, extra: readonly string[] = config.webOrigins): boolean =>
  extra.length ? extra.includes(origin) : API_ALLOWED_ORIGIN_RE.test(origin);

/** Client IP: the socket peer, or with PB_TRUST_PROXY the last X-Forwarded-For entry (the hop Cloud Run itself saw;
 * earlier entries are whatever the caller sent). Feeds the per-IP cap, the /api rate limit and the Auth throttle. */
export function clientIp(req: http.IncomingMessage, trustProxy = config.trustProxy): string {
  const xff = req.headers["x-forwarded-for"];
  const last = trustProxy ? (Array.isArray(xff) ? xff.join(",") : xff ?? "").split(",").map((x) => x.trim()).filter(Boolean).pop() : undefined;
  return last ?? req.socket.remoteAddress ?? "";
}

function setApiCors(req: http.IncomingMessage, res: http.ServerResponse): void {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
    size += (chunk as Buffer).length;
    if (size > 1024) throw new AccountApiError(413, "body too large");
  }
  const raw = Buffer.concat(chunks).toString("utf8") || "{}";
  try {
    return JSON.parse(raw);
  } catch {
    throw new AccountApiError(400, "invalid JSON body");
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
  const ip = clientIp(req) || "unknown";
  res.setHeader("Cache-Control", "no-store");
  try {
    if (req.method === "POST" && (pathname === "/api/session" || pathname === "/api/guest")) {
      if (isRateLimited(`session:${ip}`, 30)) throw new AccountApiError(429, "too many requests, slow down");
      const body = sessionSchema.parse(await readJsonBody(req));
      const cookie = req.headers.cookie ?? "";
      let userId: string | null = null;
      let sharedUnavailable = false;
      if (pathname === "/api/session" && config.sharedAuthUrl) {
        try { userId = await sharedUserId(config.sharedAuthUrl, cookie, config.sharedAuthCookiePrefix); }
        catch { sharedUnavailable = true; }
      }
      const origin = req.headers.origin ?? config.webOrigins[0] ?? "http://127.0.0.1:8000";
      const auth = config.sharedAuthUrl ? sharedAuthLinks(config.sharedAuthUrl, origin + "/") : null;
      if (!userId && body.token && pathname === "/api/session") {
        const local = await resumeLocalAccount(body.token);
        if (local) { sendJson(res, 200, { ...local, kind: "local", auth }); return; }
      }
      if (sharedUnavailable) throw new AccountApiError(503, "Could not reach Bevsoft. Retry or continue as a guest.");
      const opened = await openWebSession(guestSecret(cookie), userId, body.name);
      if (!opened) { sendJson(res, 200, { kind: "choose-name", auth }); return; }
      const header = guestCookie(opened.cookie, origin.startsWith("https:"));
      if (header) res.setHeader("Set-Cookie", header);
      sendJson(res, 200, { ...opened.session, auth });
      return;
    }
    if (req.method === "POST" && pathname === "/api/register") {
      if (isRateLimited(`register:${ip}`)) throw new AccountApiError(429, "too many requests, slow down");
      const body = credentialsSchema.parse(await readJsonBody(req));
      sendJson(res, 201, await registerAccount(body.username, body.password));
      return;
    }
    if (req.method === "POST" && pathname === "/api/login") {
      if (isRateLimited(`login:${ip}`)) throw new AccountApiError(429, "too many requests, slow down");
      const body = credentialsSchema.parse(await readJsonBody(req));
      sendJson(res, 200, await loginAccount(body.username, body.password));
      return;
    }
    if (req.method === "POST" && pathname === "/api/missions/read") {
      if (isRateLimited(`missions:${ip}`, 120)) throw new AccountApiError(429, "Too many requests");
      const body = await readJsonBody(req);
      if (!body || typeof body !== "object" || !("token" in body) || typeof body.token !== "string" || body.token.length > 128) throw new AccountApiError(400, "Invalid session");
      const account = await accountByToken(body.token);
      if (!account || await isBanned(account)) throw new AccountApiError(401, "Session expired");
      sendJson(res, 200, { progress: await readGunMissions(account.playerId) });
      return;
    }
    if (req.method === "POST" && (pathname === "/api/loadouts" || pathname === "/api/loadouts/read")) {
      if (isRateLimited(`loadouts:${ip}`, 120)) throw new AccountApiError(429, "too many requests, slow down");
      const body = await readJsonBody(req);
      if (!body || typeof body !== "object" || !("token" in body) || typeof body.token !== "string" || body.token.length > 128) throw new AccountApiError(400, "Invalid session");
      if (pathname === "/api/loadouts" && !("loadouts" in body)) throw new AccountApiError(400, "Missing loadouts");
      sendJson(res, 200, { loadouts: await accountLoadouts(body.token, pathname === "/api/loadouts" && "loadouts" in body ? body.loadouts : undefined) });
      return;
    }
    if (req.method === "POST" && pathname === "/api/admin/reports") {
      if (isRateLimited(`admin:${ip}`, 60)) throw new AccountApiError(429, "too many requests, slow down");
      const body = await readJsonBody(req);
      if (!body || typeof body !== "object" || !("token" in body) || typeof body.token !== "string" || body.token.length > 128) throw new AccountApiError(401, "Sign in to the game first.");
      sendJson(res, 200, { reports: await adminReports(body.token) });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  } catch (err) {
    if (err instanceof AccountApiError) {
      sendJson(res, err.status, { error: err.message });
      return;
    }
    if (err && typeof err === "object" && "issues" in err) {
      const issues = err.issues;
      const first = Array.isArray(issues) ? issues[0] : null;
      sendJson(res, 400, { error: first && typeof first.message === "string" ? first.message : "validation failed" });
      return;
    }
    console.error(err);
    sendJson(res, 500, { error: "internal error" });
  }
}

export async function startWebServer(acceptors: Acceptors, host = config.webHost, port = config.webPort): Promise<http.Server> {
  const httpServer = http.createServer((req, res) => {
    const url = URL.parse(req.url ?? "/", "http://x");
    if (!url) { res.writeHead(400); res.end("invalid request target"); return; }
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({ ok: true, targets: Object.keys(acceptors), live, match: matchStats() }));
      return;
    }
    if (url.pathname === "/ready") {
      // [RECRIADO] Keep liveness independent of Postgres, but do not advertise a usable account server without it.
      void pool.query("SELECT 1").then(
        () => sendJson(res, 200, { ok: true }),
        () => sendJson(res, 503, { ok: false, error: "database unavailable" }),
      );
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      if (req.headers.origin && !isAllowedOrigin(req.headers.origin)) { sendJson(res, 403, { error: "origin not allowed" }); return; }
      setApiCors(req, res);
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      void handleApi(req, res, url.pathname);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not Found\n");
  });

  // maxPayload: a PB frame / match datagram is far below 64 KiB (ws defaults to 100 MiB)
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
  const ipCap = new IpCap(config.webMaxConnPerIp);
  httpServer.on("upgrade", (req, socket, head) => {
    const refuse = (line = "404 Not Found") => { socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`); };
    const url = URL.parse(req.url ?? "/", "http://x");
    if (!url) { refuse("400 Bad Request"); return; }
    const target = url.searchParams.get("target") ?? "";
    const ip = clientIp(req);
    const known = url.pathname === "/match" || (url.pathname === "/tcp" && acceptors[target]);
    if (!known) { refuse(); return; }
    // Browser origins must be allowed; tools without Origin still require protocol authentication.
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin)) { log(`ws origin refused: ${origin}`); refuse("403 Forbidden"); return; }
    if (!ipCap.acquire(ip)) { log(`too many connections from ${ip}`); refuse("429 Too Many Requests"); return; }
    socket.once("close", () => ipCap.release(ip));
    if (url.pathname === "/match") {
      wss.handleUpgrade(req, socket, head, (ws) => handleMatch(ws, url, log));
    } else if (url.pathname === "/tcp" && acceptors[target]) {
      const accept = acceptors[target];
      wss.handleUpgrade(req, socket, head, (ws) => {
        live.tcp++;
        const sock = new WsSocket(ws, ip);
        sock.on("close", () => live.tcp--);
        accept(sock as unknown as net.Socket);
      });
    } else {
      refuse();
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => resolve());
  });
  log(`listening on ${host}:${port} (tcp targets: ${Object.keys(acceptors).join(", ")})`);
  return httpServer;
}
