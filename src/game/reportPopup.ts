// In-battle popups: report a player and send a bug report (the GM panel, gmPanel.ts, shares the shell).
//   report   3850 report (net/chatClient.ts); the match menu asks 3852 first so a used-up daily limit shows on its Report button
//   bug      9001 (net/bugReport.ts)
// [RECRIADO] layout: the original scenes (BattlePopup_UserReport) are a fixed 16-radio grid with Korean captions and clipped texts,
// unusable in practice, so these are plain DOM dialogs in the match menu's palette (olive panels, gold primary action, matchMenu.css).
// The pointer is freed while one is open (Game checks `isOpen` so the ESC menu does not open for it); closing asks for the lock back.
import { lockPointer } from "../lockPointer.ts";
import { loadStrings, tOr } from "../lobby/ui/i18n.ts";
import { ERR_REPORT_NO_TICKET, type ChatClient } from "../net/chatClient.ts";
import { FONTS, UI_BASE } from "../lobby/ui/assets.ts";
import { withKey } from "../lobby/equipment/kitView.ts";
import type { Input } from "./input.ts";
import "./matchMenu.css";

/** `rank` = patente (the GM panel draws its icon next to the nick) */
export interface PlayerRef { slot: number; nick: string; rank?: number }

const CSS = `
.pbm-ov{position:fixed;inset:0;z-index:56;display:none;align-items:center;justify-content:center;background:#080d09b8;
  font:13px/1.4 'Segoe UI',Tahoma,sans-serif;color:#eceee0;user-select:none;padding:14px;box-sizing:border-box}
.pbm{width:min(480px,100%);max-height:100%;display:flex;flex-direction:column;background:#1b2317;border:1px solid #465039;border-radius:4px;
  box-shadow:0 10px 40px rgba(0,0,0,.6)}
.pbm-h{padding:18px 18px 4px;font-size:20px;font-weight:750;flex:none}
.pbm-b{padding:8px 18px 4px;overflow:auto;display:flex;flex-direction:column;gap:12px}
.pbm-sec{display:flex;flex-direction:column;gap:6px}
.pbm-l{display:flex;align-items:center;gap:7px;color:#a6aa96;font-size:11px;font-weight:600;letter-spacing:.1em;text-transform:uppercase}
.pbm-l small{margin-left:auto;font-weight:normal;letter-spacing:0}
.pbm-list{display:grid;grid-template-columns:1fr 1fr;gap:8px;max-height:210px;overflow:auto;padding:2px}
.pbm-p{display:flex;align-items:center;gap:8px;min-height:36px;padding:0 12px;cursor:pointer;background:#283020;border:1px solid #465039;border-radius:3px;
  min-width:0;box-sizing:border-box;color:#eceee0;font:inherit;text-align:left}
.pbm-p:hover{border-color:#6a7656}
.pbm-p.on{border-color:#e5b841;box-shadow:inset 0 0 0 1px #e5b841}
.pbm-p:focus-visible,.pbm-btn:focus-visible{outline:2px solid #e5b841;outline-offset:3px}
.pbm-p i{width:4px;height:16px;flex:none;background:var(--tc,#888);border-radius:2px}
.pbm-p span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pbm-p.wide{grid-column:1/-1}
.pbm-seg{display:flex;gap:8px}
.pbm-seg .pbm-p{flex:1;justify-content:center}
.pbm-in{width:100%;box-sizing:border-box;background:#14180f;border:1px solid #465039;border-radius:3px;color:#eceee0;padding:9px 10px;outline:0;
  font:13px 'Segoe UI',Tahoma,sans-serif;user-select:text}
.pbm-in:focus{border-color:#e5b841}
textarea.pbm-in{resize:none;height:170px;line-height:1.4}
.pbm-chk{display:flex;align-items:center;gap:9px;cursor:pointer}
.pbm-chk b{width:16px;height:16px;border:1px solid #465039;border-radius:2px;background:#14180f;display:flex;align-items:center;justify-content:center;color:transparent;font-size:12px}
.pbm-chk.on b{border-color:#e5b841;color:#e5b841}
.pbm-n{color:#a6aa96;font-size:12px;line-height:1.45;font-weight:normal}
.pbm-s{min-height:16px;font-size:12px;color:#efb19b}
.pbm-s:empty{display:none}
.pbm-s.ok{color:#b9d58a}
.pbm-f{display:flex;gap:8px;justify-content:flex-end;padding:12px 18px 18px;flex:none}
.pbm-btn{min-width:110px;min-height:36px;padding:0 14px;display:flex;align-items:center;justify-content:center;gap:10px;cursor:pointer;color:#eceee0;
  font:13px 'Segoe UI',Tahoma,sans-serif;border:1px solid #465039;border-radius:3px;background:#283020}
.pbm-btn:hover{border-color:#6a7656}
.pbm-btn.primary{background:linear-gradient(#edc95b,#d9ae35);color:#1b2312;border-color:#9c7c27;font-weight:700}
.pbm-btn.off,.pbm-btn:disabled{opacity:.5;cursor:default}
`;

let cssDone = false;
function injectCss(): void {
  if (cssDone) return;
  cssDone = true;
  const s = document.createElement("style");
  s.textContent = CSS;
  document.head.appendChild(s);
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** Patente cell of the Cross client (SetRankImage 0x801aa0, screensCross/crossMap.ts LEVEL_ICON): 24 px cells, 10 per row, rank = cell index */
const RANK_CELL = 24, RANK_PER_ROW = 10;

/** a 20x20 box showing the patente icon (player chips of the GM popup): cell `rank` of Cross interface_level_icon */
export function rankIcon(rank: number): HTMLElement {
  const box = el("div");
  const x = (rank % RANK_PER_ROW) * RANK_CELL, y = Math.floor(rank / RANK_PER_ROW) * RANK_CELL;
  box.style.cssText = `width:20px;height:20px;flex:none;position:relative;background:url(${UI_BASE}/cross/atlas/interface_level_icon.png) -${x}px -${y}px no-repeat`;
  box.title = `Rank ${rank}`;
  return box;
}

/** FR (slot parity 0) / CT (parity 1) marker colours, as the scoreboard digits */
const teamColor = (slot: number) => (slot % 2 === 0 ? "rgb(255,120,100)" : "rgb(110,180,255)");

/** Shared shell: overlay, panel, header, Escape, pointer handling. Content is built with textContent only. */
export abstract class Modal {
  protected ov: HTMLElement;
  protected body = el("div", "pbm-b");
  protected foot = el("div", "pbm-f");
  protected status = el("div", "pbm-s");
  private head = el("span");
  private openFlag = false;
  protected abort = new AbortController();

  constructor(host: HTMLElement, protected input: Input | null, title: string) {
    injectCss();
    this.ov = el("div", "pbm-ov");
    const panel = el("div", "pbm");
    const h = el("div", "pbm-h");
    this.head.textContent = title;
    h.append(this.head);
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", title);
    panel.append(h, this.body, this.foot);
    this.ov.appendChild(panel);
    host.appendChild(this.ov);
    // clicks must not reach main.ts' body click (it would lock the pointer with the popup still open)
    this.ov.addEventListener("click", (e) => e.stopPropagation());
    this.ov.addEventListener("keydown", (e) => e.stopPropagation()); // typing must not reach the game keys
    window.addEventListener("keydown", (e) => {
      if (this.openFlag && e.code === "Escape") { e.preventDefault(); e.stopPropagation(); this.close(); }
    }, { signal: this.abort.signal, capture: true });
  }

  protected title(t: string): void { this.head.textContent = t; }

  protected section(label: string, ...children: (HTMLElement | null)[]): HTMLElement {
    const s = el("div", "pbm-sec");
    const l = el("div", "pbm-l");
    l.appendChild(el("span", "", label));
    s.appendChild(l);
    for (const c of children) if (c) s.appendChild(c);
    this.body.appendChild(s);
    return s;
  }

  /** footer button; the primary one is gold. `key` = shortcut cap (label, aria name) */
  protected button(label: string, secondary: boolean, onClick: () => void, key?: [string, string]): HTMLButtonElement {
    const b = el("button", `pbm-btn${secondary ? "" : " primary"}`, label);
    b.type = "button";
    if (key) withKey(b, key[0], key[1]);
    b.addEventListener("click", () => { if (!b.classList.contains("off")) onClick(); });
    this.foot.appendChild(b);
    return b;
  }

  protected say(text: string, ok = false): void {
    this.status.textContent = text;
    this.status.classList.toggle("ok", ok);
  }

  get isOpen(): boolean { return this.openFlag; }

  protected show(): void {
    this.openFlag = true;
    this.ov.style.display = "flex";
    this.input?.setChatOpen(true);
    if (document.pointerLockElement) document.exitPointerLock();
  }

  close(): void {
    if (!this.openFlag) return;
    this.openFlag = false;
    this.ov.style.display = "none";
    this.input?.setChatOpen(false);
    lockPointer().catch(() => { /* no user gesture: the blocker click re-locks */ });
  }

  dispose(): void {
    this.abort.abort();
    if (this.openFlag) this.input?.setChatOpen(false);
    this.ov.remove();
  }
}

export interface ReportDeps {
  host: HTMLElement;
  input: Input;
  roster: () => PlayerRef[];
  mySlot: () => number;
  chat: ChatClient;
}

const DETAIL_MAX = 50;

/** Report a player: who, why, optional details. The server stores it for the admin page (server reports.ts). */
export class ReportPopup extends Modal {
  private pick = -1;
  private kind: 0 | 1 = 0; // 0 chat, 1 cheating (wire: server reports.ts kindsOfWire)
  private busy = false;
  private list = el("div", "pbm-list");
  private seg: HTMLElement[] = [];
  private detail = el("input", "pbm-in");
  private count = el("small");
  private submitBtn!: HTMLButtonElement;

  private constructor(private d: ReportDeps) {
    super(d.host, d.input, "Report player");
    this.section("Player", this.list);
    const seg = el("div", "pbm-seg");
    for (const [label, k] of [["Chat / misconduct", 0], ["Cheating", 1]] as const) {
      const b = el("button", "pbm-p", label);
      b.type = "button";
      b.addEventListener("click", () => { this.kind = k; this.paintKind(); });
      this.seg.push(b);
      seg.appendChild(b);
    }
    this.section("Reason", seg);
    this.detail.type = "text"; this.detail.maxLength = DETAIL_MAX; this.detail.autocomplete = "off"; this.detail.spellcheck = false;
    this.detail.placeholder = "Optional: what happened?";
    this.detail.addEventListener("input", () => { this.count.textContent = `${this.detail.value.length}/${DETAIL_MAX}`; });
    const s = this.section("Details", this.detail);
    s.querySelector(".pbm-l")!.appendChild(this.count);
    this.body.appendChild(el("div", "pbm-n", "False reports can restrict your account."));
    this.body.appendChild(this.status);
    this.button(tOr("STR_TBL_BATTLEGUI_CANCEL_TEXT", "Cancel"), true, () => this.close(), ["Esc", "Escape"]);
    this.submitBtn = this.button("Report", false, () => void this.submit(), ["Enter", "Enter"]);
    // Enter = Report from anywhere in the dialog (player / reason buttons included); only a focused footer button keeps its own Enter
    this.ov.addEventListener("keydown", (e) => { if (e.key === "Enter" && !(e.target instanceof HTMLElement && e.target.closest(".pbm-f"))) { e.preventDefault(); void this.submit(); } });
  }

  static async create(d: ReportDeps): Promise<ReportPopup> {
    await loadStrings().catch(() => {});
    return new ReportPopup(d);
  }

  /** `preselect` = slot to pick (/denunciar <nick> names one) */
  open(preselect = -1): void {
    this.busy = false;
    this.kind = 0;
    this.paintKind();
    this.detail.value = ""; this.count.textContent = `0/${DETAIL_MAX}`;
    this.say("");
    const me = this.d.mySlot();
    const roster = this.d.roster().filter((p) => p.slot !== me && p.slot >= 0 && p.slot < 16).sort((a, b) => a.slot - b.slot);
    this.list.textContent = "";
    this.pick = -1;
    for (const p of roster) this.list.appendChild(this.chip(p.slot, p.nick, teamColor(p.slot)));
    if (!roster.length) this.list.appendChild(el("div", "pbm-n wide", "No other players in the match."));
    if (preselect >= 0 && roster.some((p) => p.slot === preselect)) this.pick = preselect;
    else if (roster.length === 1) this.pick = roster[0].slot;
    this.paintPick();
    this.show();
    (this.list.querySelector<HTMLElement>(".pbm-p.on") ?? this.list.querySelector<HTMLElement>(".pbm-p"))?.focus({ preventScroll: true });
  }

  private chip(slot: number, label: string, color: string): HTMLElement {
    const c = el("button", "pbm-p");
    c.type = "button";
    c.dataset.slot = String(slot);
    c.style.setProperty("--tc", color);
    c.append(el("i"), el("span", "", label));
    c.title = label;
    c.addEventListener("click", () => { this.pick = slot; this.paintPick(); });
    return c;
  }

  private paintPick(): void {
    for (const c of Array.from(this.list.children) as HTMLElement[]) {
      const on = c.dataset.slot === String(this.pick);
      c.classList.toggle("on", on);
      if (c.dataset.slot) c.setAttribute("aria-pressed", String(on));
    }
    this.submitBtn.disabled = this.pick < 0;
  }

  private paintKind(): void {
    this.seg.forEach((b, i) => { b.classList.toggle("on", i === this.kind); b.setAttribute("aria-pressed", String(i === this.kind)); });
  }

  private async submit(): Promise<void> {
    if (this.busy) return;
    const target = this.d.roster().find((p) => p.slot === this.pick);
    if (!target) return;
    this.busy = true;
    this.submitBtn.disabled = true;
    try {
      const err = await this.d.chat.report(target.nick, this.kind, this.detail.value);
      if (err !== 0) { this.say(reportErrText(err)); this.busy = false; this.submitBtn.disabled = false; return; }
      this.d.chat.system(`Report sent: ${target.nick}.`);
      this.busy = false;
      this.close();
    } catch { this.say("No response from server."); this.busy = false; this.submitBtn.disabled = false; }
  }
}

/** short state for a refused report (also the match menu's Report label when the daily limit is used up) */
export function reportErrText(err: number): string {
  if (err === ERR_REPORT_NO_TICKET) return "Daily report limit reached.";
  if (err === 0x80001e6a) return "You already reported this player this match.";
  return "Could not send the report.";
}

// ---- bug report ----------------------------------------------------------------------------------------------------------

const BUG_MAX = 1000;

export interface BugDeps {
  host: HTMLElement;
  /** null in the lobby (no game input to release) */
  input: Input | null;
  /** net/bugReport.ts sendBugReport: resolves a short message for the player */
  send: (text: string) => Promise<string>;
}

export class BugPopup extends Modal {
  private area = el("textarea", "pbm-in");
  private count = el("small");
  private busy = false;
  private sendBtn!: HTMLElement;

  private constructor(private d: BugDeps) {
    super(d.host, d.input, "Report a bug");
    this.area.maxLength = BUG_MAX;
    this.area.spellcheck = false;
    this.area.placeholder = "What happened, and how can it be reproduced?";
    this.area.addEventListener("input", () => { this.count.textContent = `${this.area.value.length}/${BUG_MAX}`; this.sendBtn.classList.toggle("off", !this.area.value.trim()); });
    const s = this.section("Description", this.area);
    s.querySelector(".pbm-l")!.appendChild(this.count);
    this.body.appendChild(this.status);
    this.button(tOr("STR_TBL_BATTLEGUI_CANCEL_TEXT", "Cancel"), true, () => this.close(), ["Esc", "Escape"]);
    this.sendBtn = this.button("Send", false, () => void this.submit());
  }

  static async create(d: BugDeps): Promise<BugPopup> {
    await loadStrings().catch(() => {});
    return new BugPopup(d);
  }

  /** `prefill`: text typed after "/bug" */
  open(prefill = ""): void {
    this.busy = false;
    this.area.value = prefill.slice(0, BUG_MAX);
    this.count.textContent = `${this.area.value.length}/${BUG_MAX}`;
    this.sendBtn.classList.toggle("off", !this.area.value.trim());
    this.say("");
    this.show();
    this.area.focus({ preventScroll: true });
  }

  private async submit(): Promise<void> {
    const t = this.area.value.trim();
    if (this.busy || !t) return;
    this.busy = true;
    this.say("Sending…", true);
    let msg: string;
    try { msg = await this.d.send(t); } catch { msg = "Could not submit the report."; }
    const ok = /enviado|#\d+/i.test(msg);
    this.say(msg, ok);
    this.busy = false;
    if (ok) setTimeout(() => this.close(), 1200);
  }
}
