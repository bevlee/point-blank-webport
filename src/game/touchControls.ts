// [RECRIADO] On-screen controls for touch play (the original client is keyboard and mouse only). They feed the shared Input (game/input.ts) the same key / button / look state the keyboard and
// mouse would, so movement, firing, aiming and weapon swaps go through the normal game paths. Shown only while touch play owns the
// game (no menu, respawn selection or end screen open).
import "./touchControls.css";
import type { Input } from "./input";
import { PB_KEYS } from "./keymap";
import { pageRect, toPage, viewW } from "../ui/viewport.ts";

export interface TouchSlot { slot: number; name: string }

export interface TouchControlsDeps {
  input: Input;
  host: HTMLElement;
  /** the controls own the game this frame */
  active: () => boolean;
  slots: () => { current: number; list: readonly TouchSlot[] } | null;
  onMenu: () => void;
}

/** mouse counts per CSS pixel: a full-width swipe on a landscape phone turns about 180 degrees at the default sensitivity */
const LOOK_GAIN = 1.5;
const PAD_RADIUS = 52;
const DEAD_ZONE = 0.3;
/** 8 directions, from atan2 sector 0 (right) clockwise in screen space (y down) */
const SECTOR_KEYS: readonly (readonly string[])[] = [
  [PB_KEYS.right[0]], [PB_KEYS.back[0], PB_KEYS.right[0]], [PB_KEYS.back[0]], [PB_KEYS.back[0], PB_KEYS.left[0]],
  [PB_KEYS.left[0]], [PB_KEYS.forward[0], PB_KEYS.left[0]], [PB_KEYS.forward[0]], [PB_KEYS.forward[0], PB_KEYS.right[0]],
];

const ICONS = {
  fire: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/><path d="M12 1v5M12 18v5M1 12h5M18 12h5" stroke="currentColor" stroke-width="2"/></svg>',
  aim: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 5v4M12 15v4M5 12h4M15 12h4" stroke="currentColor" stroke-width="2"/></svg>',
  reload: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12a7 7 0 1 1-2.05-4.95" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><path d="M19 3v5h-5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  menu: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>',
};

type Touch =
  | { kind: "move" }
  | { kind: "look"; x: number; y: number }
  | { kind: "fire"; x: number; y: number }
  | { kind: "button"; release: () => void };

export class TouchControls {
  private root: HTMLDivElement;
  private pad: HTMLDivElement;
  private knob: HTMLDivElement;
  private weapons: HTMLDivElement;
  private touches = new Map<number, Touch>();
  private padCenter = { x: 0, y: 0 };
  private moveKeys: readonly string[] = [];
  private shown = false;
  private slotKey = "";
  private raf = 0;
  private abort = new AbortController();

  constructor(private d: TouchControlsDeps) {
    const root = document.createElement("div");
    root.className = "tc-root";
    root.hidden = true;
    root.innerHTML =
      `<div class="tc-pad"><div class="tc-knob"></div></div>` +
      `<div class="tc-weapons" role="group" aria-label="Weapons"></div>` +
      `<button type="button" class="tc-btn tc-menu" data-tc="menu" aria-label="Menu">${ICONS.menu}</button>` +
      `<button type="button" class="tc-btn tc-reload" data-tc="reload" aria-label="Reload">${ICONS.reload}</button>` +
      `<button type="button" class="tc-btn tc-aim" data-tc="aim" aria-label="Aim">${ICONS.aim}</button>` +
      `<button type="button" class="tc-btn tc-fire" data-tc="fire" aria-label="Fire">${ICONS.fire}</button>`;
    d.host.appendChild(root);
    this.root = root;
    this.pad = root.querySelector(".tc-pad")!;
    this.knob = root.querySelector(".tc-knob")!;
    this.weapons = root.querySelector(".tc-weapons")!;

    const signal = this.abort.signal;
    root.addEventListener("pointerdown", (e) => this.down(e), { signal });
    root.addEventListener("pointermove", (e) => this.move(e), { signal });
    root.addEventListener("pointerup", (e) => this.up(e.pointerId), { signal });
    root.addEventListener("pointercancel", (e) => this.up(e.pointerId), { signal });
    // no synthesized clicks (the match's click-to-play handler), double-tap zoom, long-press callout or text selection
    root.addEventListener("touchstart", (e) => e.preventDefault(), { passive: false, signal });
    root.addEventListener("contextmenu", (e) => e.preventDefault(), { signal });

    const tick = () => { this.raf = requestAnimationFrame(tick); this.sync(); };
    tick();
  }

  dispose(): void {
    cancelAnimationFrame(this.raf);
    this.abort.abort();
    this.releaseAll();
    this.root.remove();
  }

  private sync(): void {
    const on = this.d.active();
    if (on !== this.shown) {
      this.shown = on;
      this.root.hidden = !on;
      if (!on) this.releaseAll();
    }
    if (!on) return;
    const s = this.d.slots();
    const key = s ? `${s.current}|${s.list.map((w) => `${w.slot}:${w.name}`).join(",")}` : "";
    if (key === this.slotKey) return;
    this.slotKey = key;
    this.weapons.replaceChildren(...(s?.list ?? []).map((w) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tc-weapon";
      b.dataset.tc = "slot";
      b.dataset.slot = String(w.slot);
      b.textContent = w.name;
      b.setAttribute("aria-pressed", String(w.slot === s!.current));
      return b;
    }));
  }

  private down(e: PointerEvent): void {
    e.preventDefault();
    const pt = toPage(e.clientX, e.clientY);
    if (this.touches.has(e.pointerId)) return;
    this.root.setPointerCapture(e.pointerId);
    const inp = this.d.input;
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-tc]");
    const kind = el?.dataset.tc;
    if (kind === "fire") {
      inp.setButton(0, true);
      this.touches.set(e.pointerId, { kind: "fire", x: pt.x, y: pt.y });
      this.press(el!);
    } else if (kind === "aim") {
      inp.setButton(2, true); // a press toggles the zoom / scope (WeaponSystem: RMB is a press toggle)
      this.hold(e.pointerId, el!, () => inp.setButton(2, false));
    } else if (kind === "reload") {
      inp.setKey(PB_KEYS.reload[0], true);
      this.hold(e.pointerId, el!, () => inp.setKey(PB_KEYS.reload[0], false));
    } else if (kind === "slot") {
      const code = PB_KEYS.slots[Number(el!.dataset.slot)];
      if (!code) return;
      inp.setKey(code, true);
      this.hold(e.pointerId, el!, () => inp.setKey(code, false));
    } else if (kind === "menu") {
      this.hold(e.pointerId, el!, () => this.d.onMenu());
    } else if (pt.x < viewW() * 0.4 && ![...this.touches.values()].some((t) => t.kind === "move")) {
      // the pad re-centres under the thumb wherever it lands on the left side
      const r = pageRect(this.root.getBoundingClientRect());
      this.padCenter = pt;
      this.pad.style.left = `${pt.x - r.left}px`;
      this.pad.style.top = `${pt.y - r.top}px`;
      this.pad.classList.add("tc-active");
      this.touches.set(e.pointerId, { kind: "move" });
      this.steer(0, 0);
    } else {
      this.touches.set(e.pointerId, { kind: "look", x: pt.x, y: pt.y });
    }
  }

  private move(e: PointerEvent): void {
    const t = this.touches.get(e.pointerId);
    if (!t) return;
    const pt = toPage(e.clientX, e.clientY);
    if (t.kind === "move") this.steer(pt.x - this.padCenter.x, pt.y - this.padCenter.y);
    else if (t.kind === "look" || t.kind === "fire") {
      // dragging from the fire button aims while shooting
      this.d.input.addLook((pt.x - t.x) * LOOK_GAIN, (pt.y - t.y) * LOOK_GAIN);
      t.x = pt.x;
      t.y = pt.y;
    }
  }

  private up(id: number): void {
    const t = this.touches.get(id);
    if (!t) return;
    this.touches.delete(id);
    if (t.kind === "move") {
      this.steer(0, 0);
      this.pad.classList.remove("tc-active");
      this.pad.style.left = this.pad.style.top = "";
    } else if (t.kind === "fire") {
      this.d.input.setButton(0, false);
      this.root.querySelector(".tc-fire")?.classList.remove("tc-held");
    } else if (t.kind === "button") t.release();
  }

  private hold(id: number, el: HTMLElement, release: () => void): void {
    this.press(el);
    this.touches.set(id, { kind: "button", release: () => { el.classList.remove("tc-held"); release(); } });
  }

  private press(el: HTMLElement): void { el.classList.add("tc-held"); }

  private steer(dx: number, dy: number): void {
    const len = Math.hypot(dx, dy);
    const k = len > PAD_RADIUS ? PAD_RADIUS / len : 1;
    this.knob.style.transform = `translate(${dx * k}px, ${dy * k}px)`;
    const sector = len / PAD_RADIUS < DEAD_ZONE ? -1 : ((Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) % 8) + 8) % 8;
    const next = sector < 0 ? [] : SECTOR_KEYS[sector];
    for (const c of this.moveKeys) if (!next.includes(c)) this.d.input.setKey(c, false);
    for (const c of next) if (!this.moveKeys.includes(c)) this.d.input.setKey(c, true);
    this.moveKeys = next;
  }

  private releaseAll(): void {
    for (const id of [...this.touches.keys()]) this.up(id);
    this.steer(0, 0);
  }
}
