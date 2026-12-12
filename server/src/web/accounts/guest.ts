import { createHash, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../../db.ts";
import { AccountApiError, type LoginResult } from "./accounts.ts";
import { generateToken, storedToken } from "./token.ts";
import { isNicknameConflict } from "./validation.ts";

export const GUEST_COOKIE = "pb.guest";
export type GuestCookie = { kind: "keep" } | { kind: "clear" } | { kind: "set"; secret: string };
export interface WebSession extends LoginResult { kind: "guest" | "bevsoft" }
interface Player { player_id: string; nickname: string }

export async function ensureGuestSchema(): Promise<void> {
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS accounts_nickname_unique
    ON accounts (lower(btrim(nickname))) WHERE btrim(nickname) <> ''`);
  await pool.query(`CREATE TABLE IF NOT EXISTS player_web_identity (
    owner_id bigint PRIMARY KEY REFERENCES accounts(player_id) ON DELETE CASCADE,
    guest_secret_hash text UNIQUE,
    bevsoft_user_id text UNIQUE,
    CONSTRAINT one_web_identity CHECK (num_nonnulls(guest_secret_hash, bevsoft_user_id) = 1)
  )`);
}

const secretHash = (secret: string) => createHash("sha256").update(secret).digest("hex");

export function guestSecret(cookie: string): string | null {
  const value = cookie.split(";").map(p => p.trim()).find(p => p.startsWith(GUEST_COOKIE + "="))?.slice(GUEST_COOKIE.length + 1);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

export function guestCookie(value: GuestCookie, secure: boolean): string | null {
  if (value.kind === "keep") return null;
  const secret = value.kind === "set" ? value.secret : "";
  const age = value.kind === "set" ? 365 * 24 * 60 * 60 : 0;
  return `${GUEST_COOKIE}=${secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`;
}

async function createPlayer(client: PoolClient, nickname: string): Promise<Player> {
  const username = "p" + randomBytes(8).toString("hex").slice(0, 15);
  const inserted = await client.query<Player>(`INSERT INTO accounts (username, password, email, nickname, access_level)
    VALUES ($1, $2, $3, $4, 0) RETURNING player_id, nickname`, [username, generateToken().slice(0, 12), `${username}@webclient.local`, nickname]);
  return inserted.rows[0];
}

/** Guest and Bevsoft players use the same accounts primary key and all existing game/profile handlers. */
export async function openWebSession(secret: string | null, userId: string | null, name?: string): Promise<{ session: WebSession; cookie: GuestCookie } | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialize one Bevsoft identity across tabs before deciding whether to claim a guest or create a profile.
    if (userId) await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [userId]);
    let player: Player | undefined;
    let cookie: GuestCookie = { kind: "keep" };
    if (userId) {
      player = (await client.query<Player>(`SELECT a.player_id, a.nickname FROM accounts a
        JOIN player_web_identity i ON i.owner_id=a.player_id WHERE i.bevsoft_user_id=$1 FOR UPDATE OF a, i`, [userId])).rows[0];
    }
    if (!player && secret) {
      player = (await client.query<Player>(`SELECT a.player_id, a.nickname FROM accounts a
        JOIN player_web_identity i ON i.owner_id=a.player_id WHERE i.guest_secret_hash=$1 FOR UPDATE OF a, i`, [secretHash(secret)])).rows[0];
      if (player && userId) {
        await client.query("UPDATE player_web_identity SET guest_secret_hash=NULL, bevsoft_user_id=$1 WHERE owner_id=$2", [userId, player.player_id]);
        cookie = { kind: "clear" };
      }
    }
    if (!player) {
      if (!name) { await client.query("COMMIT"); return null; }
      player = await createPlayer(client, name);
      if (userId) {
        await client.query("INSERT INTO player_web_identity (owner_id, bevsoft_user_id) VALUES ($1, $2)", [player.player_id, userId]);
        cookie = { kind: "clear" };
      } else {
        const key = randomBytes(32).toString("base64url");
        await client.query("INSERT INTO player_web_identity (owner_id, guest_secret_hash) VALUES ($1, $2)", [player.player_id, secretHash(key)]);
        cookie = { kind: "set", secret: key };
      }
    }
    const banned = await client.query(`SELECT 1 FROM accounts WHERE player_id=$1 AND (access_level=-1
      OR EXISTS (SELECT 1 FROM base_auto_ban WHERE owner_id=$1)
      OR EXISTS (SELECT 1 FROM base_ban_history WHERE owner_id=$1 AND type <> 'MUTE'))`, [player.player_id]);
    if (banned.rowCount) throw new AccountApiError(403, "This player is banned");
    const token = generateToken();
    await client.query("UPDATE accounts SET token=$1 WHERE player_id=$2", [storedToken(token), player.player_id]);
    await client.query("COMMIT");
    return { session: { token, playerId: String(player.player_id), nickname: player.nickname, kind: userId ? "bevsoft" : "guest" }, cookie };
  } catch (error) {
    await client.query("ROLLBACK");
    if (isNicknameConflict(error)) throw new AccountApiError(409, "That name is taken. Try another.");
    throw error;
  } finally { client.release(); }
}
