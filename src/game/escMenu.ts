import { lockPointer } from "../lockPointer.ts";
import { loadStrings } from "../lobby/ui/i18n.ts";
import { ClassicOptionWindow } from "./classicOptionWindow.ts";
import { withKey } from "../lobby/equipment/kitView.ts";
import { CHANGE_WEAPON_KEY } from "./respawnSelect.ts";
import "./matchMenu.css";

export interface EscSocial { report(): void; reportBlocked(): Promise<string | null>; bug(): void }

export class EscMenu {
  private root = document.createElement("div");
  private panel = document.createElement("section");
  private open = false;
  private loadouts: (() => void) | null = null;
  private social: EscSocial | null = null;
  /** why Report is unavailable right now (asked each time the menu opens) */
  private reportNote: string | null = null;
  onLeave: (() => void) | null = null;

  private constructor(host: HTMLElement, private options: ClassicOptionWindow) {
    this.root.className = "pb-match-menu";
    this.root.hidden = true;
    this.panel.setAttribute("role", "dialog");
    this.panel.setAttribute("aria-modal", "true");
    this.panel.setAttribute("aria-label", "Match menu");
    this.root.append(this.panel);
    this.root.addEventListener("click", event => event.stopPropagation());
    host.append(this.root);
    // Options replaces the menu while open (no menu showing through its dimmed backdrop), then hands back to it
    options.onClose = () => { if (!this.open) return; this.root.hidden = false; this.panel.querySelector<HTMLButtonElement>("button")?.focus(); };
    this.render();
  }
  static async preload(): Promise<void> { await loadStrings(); }
  static async create(host: HTMLElement): Promise<EscMenu> {
    await loadStrings();
    return new EscMenu(host, await ClassicOptionWindow.create(host, true));
  }
  private render(): void {
    const title = document.createElement("div"); title.className = "match-menu-title"; title.textContent = "Match menu";
    this.panel.replaceChildren(title);
    // a key cap only on the actions that have a shortcut; a blocked action says why on the button
    const add = (label: string, run: () => void, disabled = false, key?: [string, string], note?: string | null): void => {
      const button = document.createElement("button"); button.type = "button"; button.textContent = label; button.disabled = disabled; button.onclick = run;
      if (key) withKey(button, key[0], key[1]);
      if (note) { const n = document.createElement("small"); n.className = "match-menu-note"; n.textContent = note; button.append(n); }
      this.panel.append(button);
    };
    add("Resume", () => this.close(), false, ["Esc", "Escape"]);
    add("Loadouts", () => this.loadouts?.(), !this.loadouts, [CHANGE_WEAPON_KEY.name, CHANGE_WEAPON_KEY.name]);
    add("Options", () => { this.root.hidden = true; this.options.open(); });
    const social = this.social;
    if (social) {
      add("Report", () => { this.hide(); social.report(); }, !!this.reportNote, undefined, this.reportNote);
    }
    add("Leave match", () => this.onLeave?.(), !this.onLeave);
  }
  setLoadouts(open: () => void): void { this.loadouts = open; this.render(); }
  setSocial(social: EscSocial): void { this.social = social; this.render(); }
  get isOpen(): boolean { return this.open; }
  hide(): void { this.open = false; this.root.hidden = true; this.options.close(); }
  toggle(): void { if (this.open) this.close(); else this.openMenu(); }
  openMenu(): void {
    this.open = true; this.render(); this.root.hidden = false;
    const social = this.social;
    if (social) void social.reportBlocked().then((note) => { if (this.open && note !== this.reportNote) { this.reportNote = note; const f = document.activeElement; this.render(); if (f instanceof HTMLElement && !this.panel.contains(f)) this.panel.querySelector<HTMLButtonElement>("button")?.focus(); } });
    document.getElementById("blocker")?.classList.add("hidden");
    this.panel.querySelector<HTMLButtonElement>("button")?.focus();
    if (document.pointerLockElement) document.exitPointerLock();
  }
  close(): void {
    this.hide();
    if (document.pointerLockElement !== document.body) void lockPointer().catch(() => { document.getElementById("blocker")?.classList.remove("hidden"); });
  }
  dispose(): void { this.options.dispose(); this.root.remove(); }
}
