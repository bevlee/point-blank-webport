// [RECRIADO] Admin page data (/admin in the client, src/admin/reports.ts): the reports players sent from the match menu or /denunciar,
// newest first, from base_report_history (game/reports.ts writes it). Only moderator / GM accounts (accounts.access_level >= 50) may read it.
import { pool, accountByToken } from "../db.ts";
import { AccessLevel } from "../shared/account.ts";
import { convertDate } from "../shared/time.ts";
import { AccountApiError } from "./accounts/accounts.ts";

export interface AdminReport {
  id: string;
  /** ISO time the report was stored (minute precision: the table keeps yyMMddHHmm) */
  at: string;
  reporter: string;
  reported: string;
  reason: "chat" | "cheating" | "chat, cheating";
  details: string;
}

const LIMIT = 200;

const reasonOf = (type: number): AdminReport["reason"] =>
  (type & 6) === 6 ? "chat, cheating" : type & 2 ? "cheating" : "chat";

/** The latest reports, for a signed-in moderator / GM. 401 without a session, 403 for a normal account. */
export async function adminReports(token: string): Promise<AdminReport[]> {
  const account = await accountByToken(token);
  if (!account) throw new AccountApiError(401, "Sign in to the game first.");
  if (account.access < AccessLevel.MODERATOR) throw new AccountApiError(403, "This account cannot view reports.");
  const r = await pool.query(
    `SELECT object_id, date, owner_nick, sender_nick, type, message FROM base_report_history ORDER BY object_id DESC LIMIT $1`, [LIMIT]);
  return r.rows.map((x) => ({
    id: String(x.object_id),
    at: convertDate(String(x.date).padStart(10, "0")).toISOString(),
    reporter: x.sender_nick ?? "",
    reported: x.owner_nick ?? "",
    reason: reasonOf(Number(x.type)),
    details: x.message ?? "",
  }));
}
