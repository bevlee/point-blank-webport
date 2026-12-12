// Everything social inside a room battle, behind one object so game.ts only needs a few hooks: the chat (battleChat.ts),
// "/" commands, the report popup (reportPopup.ts), the bug popup and the GM panel. No vote kick / host vote: the room host can kick
// before a match and reports go to the admin page. Online room battles only: offline there is no Game connection.
// Everything is created asynchronously (scenes load); the hooks tolerate a part that is not up yet.
import { ChatType, chat, splitArgs, type ChatClient } from "../net/chatClient.ts";
import type { PbConnection } from "../net/connection.ts";
import { sendBugReport, setBugContext, setBugOpener } from "../net/bugReport.ts";
import type { RoomClient } from "../net/roomClient.ts";
import { loadStrings, tOr } from "../lobby/ui/i18n.ts";
import { BattleChat } from "./battleChat.ts";
import type { Input } from "./input.ts";
import { GM_KEY, GmPanel } from "./gmPanel.ts";
import { BugPopup, ReportPopup, reportErrText, type PlayerRef } from "./reportPopup.ts";

export interface BattleSocialDeps {
  host: HTMLElement;
  input: Input;
  room: RoomClient;
  /** field may open: pointer locked, no menu / final screen */
  canOpenChat: () => boolean;
}

const SLOT_IN_BATTLE = 12; // SlotState LOAD and up (boot.ts: s.state >= 12)

export class BattleSocial {
  readonly chat: ChatClient = chat;
  private chatUi: BattleChat | null = null;
  private report: ReportPopup | null = null;
  private bug: BugPopup | null = null;
  private gm: GmPanel | null = null;
  private disposed = false;
  private offBug: () => void;
  private prevBugOpener: (() => void) | null = null;

  constructor(private d: BattleSocialDeps) {
    const conn = d.room.game.conn as PbConnection;
    if (!chat.connected) chat.attach(conn);
    chat.nickOfSlot = (s) => d.room.slots[s]?.nick ?? "";
    chat.nickColorOfSlot = (s) => d.room.slots[s]?.nickColor ?? 0;
    chat.myNick = d.room.slots[d.room.mySlot]?.nick ?? chat.myNick;
    setBugContext(() => ({ room_id: d.room.room?.roomId ?? null, map: d.room.room?.mapId ?? null, mode: d.room.room?.roomType ?? null }));
    this.prevBugOpener = setBugOpener(() => this.openBug());
    this.offBug = chat.onBugPopup(() => this.openBug());
    void this.load();
  }

  private async load(): Promise<void> {
    await loadStrings().catch(() => {});
    const d = this.d, host = d.host;
    const mod = { host, input: d.input, roster: () => this.roster(), mySlot: () => d.room.mySlot, chat };
    const results = await Promise.allSettled([
      BattleChat.create({
        host, input: d.input, chat, canOpen: () => !this.modalOpen && d.canOpenChat(), command: (l) => this.command(l),
        inClan: () => !!d.room.slots[d.room.mySlot]?.clan,
      }),
      ReportPopup.create(mod),
      BugPopup.create({ host, input: d.input, send: async (t) => (await sendBugReport(t)).message }),
      Promise.resolve(d.room.isGM || chat.isGM ? new GmPanel({ host, input: d.input, roster: () => this.roster(), send: (t) => chat.send(ChatType.ROOM, t), onLine: (cb) => chat.onLine(cb) }) : null),
    ]);
    const ok = <T>(r: PromiseSettledResult<T>): T | null => (r.status === "fulfilled" ? r.value : (console.error("[battleSocial] scene failed", r.reason), null));
    const [c, r, b, g] = [ok(results[0]), ok(results[1]), ok(results[2]), ok(results[3])];
    if (this.disposed) { c?.dispose(); r?.dispose(); b?.dispose(); g?.dispose(); return; }
    this.chatUi = c; this.report = r; this.bug = b; this.gm = g;
    if (g) window.addEventListener("keydown", this.gmKey, true);
  }

  /** players of the room battle (human slots): nick + slot */
  roster(): PlayerRef[] {
    const out: PlayerRef[] = [];
    for (const s of this.d.room.slots) if (s.nick && s.state >= SLOT_IN_BATTLE) out.push({ slot: s.slot, nick: s.nick, rank: s.rank });
    return out;
  }

  /** nick (exact, else a unique prefix, case-insensitive) -> roster entry */
  private resolve(arg: string): PlayerRef | null {
    const a = arg.trim().toLowerCase();
    if (!a) return null;
    const r = this.roster();
    return r.find((p) => p.nick.toLowerCase() === a) ?? (r.filter((p) => p.nick.toLowerCase().startsWith(a)).length === 1 ? r.find((p) => p.nick.toLowerCase().startsWith(a))! : null);
  }

  // ---- hooks used by game.ts --------------------------------------------------------------------------------------

  get chatOpen(): boolean { return !!this.chatUi?.isOpen; }
  /** the chat field and the chat history count: both free the pointer like a popup, so no ESC menu and no "click to play" blocker on that unlock (game.ts) */
  get modalOpen(): boolean { return !!(this.report?.isOpen || this.bug?.isOpen || this.gm?.isOpen || this.chatOpen || this.chatUi?.historyOpen); }
  /** an Escape that closed the chat field must not open the ESC menu */
  escConsumed(): boolean { return !!this.chatUi?.escConsumed(); }
  isBlockedNick(nick: string): boolean { return chat.isBlocked(nick); }

  openReport(preselect = -1): void { this.report?.open(preselect); }
  /** why Report cannot be used now (daily limit), or null; the match menu shows it on its Report button */
  async reportBlocked(): Promise<string | null> {
    try { const c = await chat.reportCondition(); return c.canReport ? null : reportErrText(c.err); } catch { return null; }
  }
  openBug(prefill = ""): void { this.bug?.open(prefill); }
  openGm(): void { this.gm?.open(); }
  private gmKey = (e: KeyboardEvent): void => {
    if (e.code !== GM_KEY || !this.gm) return;
    e.preventDefault(); e.stopPropagation();
    if (this.gm.isOpen) this.gm.close();
    else if (this.d.canOpenChat() && !this.modalOpen) this.gm.open();
  };

  /** every frame; `dt` real seconds */
  update(dt: number): void {
    this.chatUi?.update(dt);
  }

  /** "/..." typed in the chat field; true = handled here (not sent) */
  private command(line: string): boolean {
    const [cmd = "", ...rest] = splitArgs(line, 2);
    const arg = rest.join(" ");
    switch (cmd.toLowerCase()) {
      case "/bloquear": case "/block": {
        const nick = splitArgs(arg, 1)[0] ?? "";
        if (!nick) { chat.system("Usage: /bloquear <nickname>"); return true; }
        const p = this.resolve(nick);
        chat.block(p?.nick ?? nick);
        chat.system(`${p?.nick ?? nick}: blocked (chat and radio).`);
        return true;
      }
      case "/desbloquear": case "/unblock": {
        const nick = splitArgs(arg, 1)[0] ?? "";
        if (!nick) { chat.system(chat.blockedNicks().length ? `Blocked: ${chat.blockedNicks().join(", ")}` : "No blocked players."); return true; }
        const p = this.resolve(nick);
        chat.unblock(p?.nick ?? nick);
        chat.system(`${p?.nick ?? nick}: unblocked.`);
        return true;
      }
      case "/denunciar": if (!arg) { this.openReport(); return true; } return false; // with arguments the server parses it
      case "/bug": this.openBug(arg); return true;
      default: return false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.offBug();
    setBugOpener(this.prevBugOpener);
    this.chatUi?.dispose(); this.report?.dispose(); this.bug?.dispose(); this.gm?.dispose();
    window.removeEventListener("keydown", this.gmKey, true);
  }
}
