// Signed battle admission for /match, plus Auth-to-Game enter tickets.
// A battle ticket binds a room, slot and account. Both ticket types expire and use a random per-process MAC key.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const secret = randomBytes(32);

export const MATCH_TICKET_TTL_MS = 3 * 3600 * 1000;
/** [RECRIADO] one login's Game hand-offs (server changes included); prod relogs every 60 min anyway (Cloud Run WS cap, reconnect) */
export const ENTER_TICKET_TTL_MS = 12 * 3600 * 1000;

const mac = (body: string) => createHmac("sha256", secret).update(body).digest();

function mint(claims: string, ttlMs: number, now: number): string {
  const body = Buffer.from(`${claims}.${Math.floor((now + ttlMs) / 1000)}`).toString("base64url");
  return `${body}.${mac(body).toString("base64url")}`;
}

/** The decoded body when the MAC is ours, else null (expiry is checked by the caller's pattern). */
function open(ticket: unknown): string | null {
  if (typeof ticket !== "string" || ticket.length > 256) return null;
  const [body, sig, extra] = ticket.split(".");
  if (!body || !sig || extra !== undefined) return null;
  const want = mac(body), got = Buffer.from(sig, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  return Buffer.from(body, "base64url").toString();
}

export function mintMatchTicket(key: string, slot: number, playerId: bigint, ttlMs = MATCH_TICKET_TTL_MS, now = Date.now()): string {
  return mint(`${key}.${slot}.${playerId}`, ttlMs, now);
}

export interface MatchTicket { key: string; slot: number; playerId: bigint; exp: number }

/** The ticket's claims when its MAC is ours and it has not expired, else null. */
export function readMatchTicket(ticket: unknown, now = Date.now()): MatchTicket | null {
  const m = /^([0-9a-f]{1,8}-[0-9a-f]{1,8})\.(\d{1,2})\.(\d{1,20})\.(\d{1,12})$/.exec(open(ticket) ?? "");
  if (!m) return null;
  const exp = Number(m[4]) * 1000;
  return exp > now ? { key: m[1], slot: Number(m[2]), playerId: BigInt(m[3]), exp } : null;
}

export function mintEnterTicket(playerId: bigint, ttlMs = ENTER_TICKET_TTL_MS, now = Date.now()): string {
  return mint(`enter.${playerId}`, ttlMs, now);
}

/** The playerId an unexpired enter ticket of ours names, else null. */
export function readEnterTicket(ticket: unknown, now = Date.now()): bigint | null {
  const m = /^enter\.(\d{1,20})\.(\d{1,12})$/.exec(open(ticket) ?? "");
  return m && Number(m[2]) * 1000 > now ? BigInt(m[1]) : null;
}
