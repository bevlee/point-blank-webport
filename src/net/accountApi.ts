// The account API lives in the same process as the PB WebSocket endpoints (server/src/web), port 8090.
// Production build: VITE_API_URL = the server's https origin (Cloud Run), the page itself being
// on another origin (Firebase Hosting), which the server's CORS list has to allow.
import { backendOrigin } from "./serviceUrl.ts";
/** import.meta.env is undefined outside Vite (the Node tests) */
const API_URL = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_API_URL;

export interface AccountApiResult {
  token: string; // base64 of the raw token bytes the game server expects
  playerId: string;
  nickname: string;
}

export interface PlayerIdentity extends AccountApiResult {
  kind: "guest" | "bevsoft" | "local";
  auth: { login: string; signup: string } | null;
}
export type PlayerSessionResult = PlayerIdentity | { kind: "choose-name"; auth: PlayerIdentity["auth"] };

export async function openPlayerSession(options: { guestOnly?: boolean; name?: string } = {}): Promise<PlayerSessionResult> {
  const { guestOnly = false, name } = options;
  const res = await fetch(accountApiUrl(guestOnly ? "/api/guest" : "/api/session"), {
    method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: guestOnly ? undefined : loadSession()?.token, name }),
  });
  const body: unknown = await res.json();
  if (!res.ok) {
    throw new AccountApiError(res.status, body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : "Could not open your player profile");
  }
  if (!body || typeof body !== "object" || !("kind" in body) || !("auth" in body)) {
    throw new Error("Invalid player session");
  }
  let auth: PlayerIdentity["auth"] = null;
  if (body.auth !== null) {
    if (!body.auth || typeof body.auth !== "object" || !("login" in body.auth) || typeof body.auth.login !== "string" || !("signup" in body.auth) || typeof body.auth.signup !== "string") throw new Error("Invalid account links");
    auth = { login: body.auth.login, signup: body.auth.signup };
  }
  if (body.kind === "choose-name") return { kind: "choose-name", auth };
  if (!("token" in body) || typeof body.token !== "string" || !("playerId" in body) || typeof body.playerId !== "string"
      || !("nickname" in body) || typeof body.nickname !== "string" || (body.kind !== "guest" && body.kind !== "bevsoft" && body.kind !== "local")) throw new Error("Invalid player session");
  if (body.kind !== "local") clearSession();
  return { token: body.token, playerId: body.playerId, nickname: body.nickname, kind: body.kind, auth };
}

export class AccountApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function accountApiUrl(path: string): string {
  return `${(API_URL || backendOrigin()).replace(/\/+$/, "")}${path}`;
}

async function postCredentials(path: string, username: string, password: string): Promise<AccountApiResult> {
  const res = await fetch(accountApiUrl(path), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });

  const body = await res.json().catch(() => ({}) as { error?: string });
  if (!res.ok) {
    throw new AccountApiError(res.status, (body as { error?: string }).error ?? `request failed (${res.status})`);
  }
  return body as AccountApiResult;
}

export function registerAccount(username: string, password: string): Promise<AccountApiResult> {
  return postCredentials("/api/register", username, password);
}

export function loginAccount(username: string, password: string): Promise<AccountApiResult> {
  return postCredentials("/api/login", username, password);
}

const SESSION_KEY = "pb.session";

/** Dev convenience: keep the last login (base64 token + nickname) in sessionStorage for auto-login. */
export function saveSession(res: AccountApiResult): void {
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(res)); } catch { /* storage blocked */ }
}

export function loadSession(): AccountApiResult | null {
  try {
    const r = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null");
    return r && typeof r.token === "string" && typeof r.nickname === "string" ? (r as AccountApiResult) : null;
  } catch { return null; }
}

export function clearSession(): void {
  try { sessionStorage.removeItem(SESSION_KEY); } catch { /* storage blocked */ }
}

/** Decode the API's base64 token string into the raw bytes the server expects on the wire. */
export function tokenToBytes(base64Token: string): Uint8Array {
  const binary = atob(base64Token);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
