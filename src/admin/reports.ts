// [RECRIADO] /admin: the player reports, newest first, for moderator / GM accounts (server web/adminReports.ts).
// Signs in through the game's own session (Bevsoft or guest cookie, or a saved local account), so there is no separate admin login.
import { accountApiUrl, openPlayerSession } from "../net/accountApi.ts";
import "./reports.css";

interface Report { id: string; at: string; reporter: string; reported: string; reason: string; details: string }

const root = document.getElementById("admin")!;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", cls = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (text) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

/** One short state line and, where it helps, the next action. */
function state(text: string, action?: { label: string; href: string }): void {
  const box = el("section", "", "state");
  box.append(el("h1", "Reports"), el("p", text));
  if (action) { const a = el("a", action.label, "action"); a.href = action.href; box.append(a); }
  root.replaceChildren(box);
}

const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function table(reports: Report[]): void {
  const head = el("header");
  head.append(el("h1", "Reports"), el("span", `${reports.length} latest`, "count"));
  if (!reports.length) { state("No reports yet."); return; }
  const t = el("table");
  const tr = el("tr");
  for (const h of ["When", "Reported player", "Reason", "Details", "Reported by"]) tr.append(el("th", h));
  t.append(el("thead"), el("tbody"));
  t.tHead!.append(tr);
  for (const r of reports) {
    const row = el("tr");
    const at = new Date(r.at);
    row.append(el("td", Number.isNaN(at.getTime()) ? "" : when.format(at), "when"), el("td", r.reported, "nick"), el("td", r.reason),
      el("td", r.details || "—", r.details ? "" : "none"), el("td", r.reporter));
    t.tBodies[0].append(row);
  }
  root.replaceChildren(head, t);
}

async function load(): Promise<void> {
  state("Loading reports");
  let token: string;
  try {
    const s = await openPlayerSession();
    if (s.kind === "choose-name") { state("Sign in to the game first.", { label: "Open game", href: "/" }); return; }
    token = s.token;
  } catch { state("Could not reach the server.", { label: "Try again", href: location.pathname }); return; }
  const res = await fetch(accountApiUrl("/api/admin/reports"), {
    method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }),
  }).catch(() => null);
  if (!res) { state("Could not reach the server.", { label: "Try again", href: location.pathname }); return; }
  const body = await res.json().catch(() => ({})) as { reports?: Report[]; error?: string };
  if (res.status === 401) { state("Sign in to the game first.", { label: "Open game", href: "/" }); return; }
  if (!res.ok || !body.reports) { state(body.error ?? "Could not load reports."); return; }
  table(body.reports);
}

void load();
