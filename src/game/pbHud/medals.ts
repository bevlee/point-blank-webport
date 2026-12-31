import type { GameSettings } from "../../gameplay/settings.ts";
import type { KillMarkId } from "./killmarks.ts";

// Sprite indices in the original 3 × 3 atlas. Both precision awards share the
// reticle, with a gold treatment for repeated headshots.
const awards: Partial<Record<KillMarkId, [number, string]>> = {
  headshot: [0, "Headshot"],
  chainHeadshot: [0, "Deadeye"],
  doubleKill: [1, "Double kill"],
  tripleKill: [2, "Triple kill"],
  massKill: [3, "Mass kill"],
  chainKiller: [4, "Kill streak"],
  chainStopper: [5, "Streak breaker"],
  revenge: [6, "Revenge"],
  piercing: [7, "Piercing shot"],
  chainSlugger: [8, "Blade streak"],
};

// Optical centers in the 72px atlas cells. Transparent margins differ by glyph.
// Align them to the broad part of the shield, just above its geometric center.
const centers = [
  [38, 39.5], [36, 41], [33, 41],
  [38, 38.5], [36, 39], [34, 38.5],
  [38, 35], [35.5, 34], [33.5, 36.5],
] as const;

export const medalAtlas = new URL("./medal-icons.webp", import.meta.url).href;
export const medalCss = `
#pbhud .medal-title{
  position:absolute;left:50%;transform:translateX(-50%);opacity:0;pointer-events:none;
  color:#fff;font:800 clamp(12px,1.85vh,19px)/1.1 system-ui,sans-serif;
  text-transform:uppercase;letter-spacing:.09em;white-space:nowrap;
  text-shadow:0 1px 3px #000,0 0 6px #000
}
#pbhud .medal-track, #pbhud .medal-record {
  position:absolute;color:#fff;display:flex;align-items:center;gap:clamp(3px,.55vh,7px);
  font:700 12px/1 system-ui,sans-serif;font-variant-numeric:tabular-nums;
  filter:drop-shadow(0 1px 2px #000b);pointer-events:none
}
#pbhud .medal-track[hidden],#pbhud .medal-record[hidden]{display:none}
#pbhud .medal-track[data-layout=row]{
  top:var(--medal-top,78px);left:50%;transform:translateX(-50%)
}
#pbhud .medal-track[data-layout=column]{
  top:54%;right:1.6%;transform:translateY(-50%);flex-direction:column
}
#pbhud .medal-record{bottom:2%;left:50%;transform:translateX(-50%);gap:min(1.5vw,16px)}
#pbhud .medal-icon{
  --shield:polygon(50% 0,96% 15%,92% 65%,80% 80%,50% 100%,20% 80%,8% 65%,4% 15%);
  --rim:linear-gradient(160deg,#fff 5%,#a5b6c6 48%,#65798c 52%,#e6edf4 92%);
  position:relative;display:block;width:clamp(36px,5.6vh,54px);aspect-ratio:1;
  clip-path:var(--shield);background:var(--rim)
}
#pbhud .medal-icon::before{
  content:"";position:absolute;inset:4.5%;clip-path:var(--shield);
  background:linear-gradient(90deg,#212d39 50%,#18222d 50%)
}
#pbhud .medal-icon::after{
  content:"";position:absolute;inset:10% 14% 18%;background:currentColor;
  transform:translate(var(--center-x),var(--center-y));
  mask-image:url("${medalAtlas}");
  mask-size:300% 300%;mask-position:var(--glyph)
}
#pbhud .medal-icon.elite{
  color:#ffda80;--rim:linear-gradient(160deg,#fff0b9,#eeb54a 48%,#a66a22 52%,#ffdf8c)
}
#pbhud .medal-count{position:relative;display:flex;align-items:center;gap:3px}
#pbhud .medal-record .medal-icon{width:min(4.5vw,28px)}
#pbhud .medal-track .medal-icon{width:min(7.6vw,4.7vh,38px)}
#pbhud .medal-track .medal-number:not(:empty)::before{content:"×"}
#pbhud .medal-track .medal-number:not(:empty){
  position:absolute;right:-2px;bottom:-1px;min-width:1.2em;padding:.1em;
  border-radius:3px;background:#111b26;text-align:center;font-size:clamp(9px,1.3vh,12px)
}
`;

type Slot = { node: HTMLElement; label: HTMLElement; total: number };
type Layout = GameSettings["medalLayout"];

/** Match totals survive respawns. The visible strip belongs only to the current life. */
export class MatchMedals {
  private readonly track = document.createElement("div");
  private readonly record = document.createElement("div");
  private readonly totals = new Map<KillMarkId, Slot>();
  private readonly life = new Map<KillMarkId, Slot>();
  private readonly title = document.createElement("span");
  private titleFade?: Animation;
  private flight?: Animation;
  private flyingCount?: HTMLElement;
  private alive = true;
  private top = 78;

  constructor(private root: HTMLElement, layout: Layout = "column") {
    this.track.className = "medal-track";
    this.track.dataset.layout = layout;
    this.track.setAttribute("role", "status");
    this.track.setAttribute("aria-label", "Medals this life");
    this.record.className = "medal-record";
    this.record.hidden = true;
    this.record.setAttribute("aria-label", "My match medals");
    this.title.className = "medal-title";
    this.title.setAttribute("aria-hidden", "true"); // the icon already announces the name
    root.append(this.track, this.record, this.title);
  }

  private increment(id: KillMarkId, award: [number, string], slots: Map<KillMarkId, Slot>, parent: HTMLElement): Slot {
    let slot = slots.get(id);
    if (!slot) {
      const [index, name] = award;
      const el = document.createElement("span");
      el.className = "medal-icon" + (id === "chainHeadshot" ? " elite" : "");
      el.style.setProperty("--glyph", `${index % 3 * 50}% ${Math.floor(index / 3) * 50}%`);
      const [x, y] = centers[index];
      el.style.setProperty("--center-x", `${(36 - x) / 72 * 100}%`);
      el.style.setProperty("--center-y", `${(36 - y) / 72 * 100}%`);
      el.setAttribute("role", "img");
      el.setAttribute("aria-label", name);
      const node = document.createElement("span"), label = document.createElement("span");
      node.className = "medal-count";
      label.className = "medal-number";
      node.append(el, label);
      parent.append(node);
      slot = { node, label, total: 0 };
      slots.set(id, slot);
    }
    slot.total++;
    slot.label.textContent = parent === this.track && slot.total === 1 ? "" : String(slot.total);
    return slot;
  }

  private cancelReveal(): void {
    if (this.flyingCount) this.flyingCount.hidden = false;
    this.flyingCount = undefined;
    this.flight?.cancel();
    this.titleFade?.cancel();
    this.flight = this.titleFade = undefined;
  }

  award(id: KillMarkId, effects: boolean): boolean {
    const award = awards[id];
    if (!award) return false;
    this.increment(id, award, this.totals, this.record);
    if (!this.alive) return true;
    this.cancelReveal();
    const { node, label } = this.increment(id, award, this.life, this.track);
    if (!effects || this.track.hidden || !node.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return true;

    // Animate the actual slot from the reveal point. Measure only on awards, never per frame.
    const hud = this.root.getBoundingClientRect(), dest = node.getBoundingClientRect();
    if (!dest.width || !hud.height) return true;
    const x = hud.left + hud.width / 2 - dest.left - dest.width / 2;
    const size = Math.min(96, hud.height * .115);
    const centerY = Math.min(hud.height * .31, this.top + 48 + size / 2);
    const y = hud.top + centerY - dest.top - dest.height / 2;
    const scale = size / dest.width;
    const start = `translate(${x}px,${y + 20}px) scale(${scale * .625})`;
    const peak = `translate(${x}px,${y}px) scale(${scale})`;
    const timing = { duration: 950 };
    // Keep the name under the reveal point as the icon travels to its slot.
    this.title.textContent = award[1];
    this.title.style.top = `${centerY + size / 2 + 6}px`;
    this.titleFade = this.title.animate([
      { opacity: 0, offset: 0 },
      { opacity: 1, offset: .18 },
      { opacity: 1, offset: .62 },
      { opacity: 0, offset: .76 },
      { opacity: 0, offset: 1 }
    ], timing);
    label.hidden = true;
    this.flyingCount = label;
    const flight = this.flight = node.animate([
      { transform: start, opacity: 0, offset: 0, easing: "cubic-bezier(.18,.72,.32,1)" },
      { transform: peak, opacity: 1, offset: .24 },
      { transform: peak, opacity: 1, offset: .62, easing: "cubic-bezier(.3,0,.15,1)" },
      { transform: "translate(0,0) scale(1)", opacity: 1 }
    ], timing);
    flight.onfinish = () => {
      if (this.flight !== flight) return;
      label.hidden = false;
      this.flyingCount = undefined;
    };
    return true;
  }

  resetMatch(): void {
    this.resetLife(true);
    this.totals.clear();
    this.record.replaceChildren();
  }

  resetLife(alive: boolean): void {
    this.cancelReveal();
    this.alive = alive;
    this.life.clear();
    this.track.replaceChildren();
  }

  update(showRecord: boolean, layout: Layout, hideLife: boolean, top: number): void {
    const hidden = showRecord || hideLife || !this.alive;
    if (this.track.hidden !== hidden || this.track.dataset.layout !== layout || this.top !== top) {
      this.cancelReveal();
      this.track.hidden = hidden;
      this.track.dataset.layout = layout;
      this.top = top;
      this.track.style.setProperty("--medal-top", top + "px");
    }
    if (this.record.hidden === showRecord) this.record.hidden = !showRecord;
  }
}
