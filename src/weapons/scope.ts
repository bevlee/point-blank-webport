import { sightInfo, type SightInfo } from "./sights";
import type { AimStyle } from "./aimPresentation";
import { viewH, viewW } from "../ui/viewport.ts";

/** Original, resolution-independent aiming artwork; no imported scope textures. */
export class ScopeOverlay {
  private el: HTMLCanvasElement | null = null;
  private visible = false;
  private sight: SightInfo | null = null;
  private weaponId = 0;
  private style: AimStyle = "scope";
  level = 0;
  private readonly resize = () => { if (this.visible) this.draw(); };

  constructor() {
    if (typeof document === "undefined") return;
    const el = document.createElement("canvas");
    el.dataset.weaponScope = "";
    el.style.cssText = "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;display:none;z-index:40;";
    document.body.appendChild(el);
    this.el = el;
    if (typeof addEventListener === "function") addEventListener("resize", this.resize);
  }

  setWeapon(id: number, style: AimStyle = "scope"): void {
    if (id === this.weaponId && style === this.style) return;
    this.weaponId = id;
    this.style = style;
    this.sight = sightInfo(id);
    this.level = 0;
    if (this.visible) this.draw();
  }

  get info(): SightInfo | null {
    return this.sight ?? (this.sight = sightInfo(this.weaponId));
  }

  press(): number {
    const n = Math.max(1, this.info?.levels.length ?? 1);
    this.level = this.level >= n ? 0 : this.level + 1;
    return this.level;
  }

  fov(fallback: number): number {
    const levels = this.info?.mode === "scope" ? this.info.levels : [];
    return levels[Math.min(levels.length, Math.max(1, this.level)) - 1] ?? fallback;
  }

  get isVisible(): boolean { return this.visible; }

  setVisible(visible: boolean): void {
    if (!visible) this.level = 0;
    else if (this.level === 0) this.level = 1;
    if (visible === this.visible) return;
    this.visible = visible;
    if (this.el) this.el.style.display = visible ? "block" : "none";
    if (visible) this.draw();
  }

  private draw(): void {
    const el = this.el;
    if (!el) return;
    const W = viewW(), H = viewH();
    const dpr = Math.min(typeof devicePixelRatio === "number" ? devicePixelRatio : 1, 2);
    el.width = Math.round(W * dpr);
    el.height = Math.round(H * dpr);
    el.dataset.aimStyle = this.style;
    const g = el.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const x = W / 2, y = H / 2;
    if (this.style === "scope") {
      const radius = Math.min(W, H) * 0.46;
      g.fillStyle = "#080a0c";
      g.beginPath();
      g.rect(0, 0, W, H);
      g.arc(x, y, radius, 0, Math.PI * 2, true);
      g.fill("evenodd");
      g.strokeStyle = "#171d22";
      g.lineWidth = 4;
      g.beginPath(); g.arc(x, y, radius, 0, Math.PI * 2); g.stroke();
      g.save();
      g.beginPath(); g.arc(x, y, radius - 2, 0, Math.PI * 2); g.clip();
      g.strokeStyle = "rgba(12,18,22,0.9)";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(x - radius, y); g.lineTo(x + radius, y);
      g.moveTo(x, y - radius); g.lineTo(x, y + radius);
      for (let i = -3; i <= 3; i++) {
        if (!i) continue;
        const offset = i * radius * 0.13;
        g.moveTo(x + offset, y - 4); g.lineTo(x + offset, y + 4);
        g.moveTo(x - 4, y + offset); g.lineTo(x + 4, y + offset);
      }
      g.stroke(); g.restore();
      this.dot(g, x, y, 1.5, "#ed655b");
    } else if (this.style === "red-dot") {
      this.dot(g, x, y, 4, "rgba(255,81,74,0.15)");
      this.dot(g, x, y, 2, "#ff514a");
    } else {
      g.strokeStyle = "rgba(0,0,0,0.8)"; g.lineWidth = 3;
      this.cross(g, x, y);
      g.strokeStyle = "#85e1ec"; g.lineWidth = 1;
      this.cross(g, x, y);
      this.dot(g, x, y, 1, "#b9f5fa");
    }
  }

  private cross(g: CanvasRenderingContext2D, x: number, y: number): void {
    g.beginPath();
    g.moveTo(x - 8, y); g.lineTo(x - 3, y);
    g.moveTo(x + 3, y); g.lineTo(x + 8, y);
    g.moveTo(x, y - 8); g.lineTo(x, y - 3);
    g.moveTo(x, y + 3); g.lineTo(x, y + 8);
    g.stroke();
  }

  private dot(g: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string): void {
    g.fillStyle = color;
    g.beginPath(); g.arc(x, y, radius, 0, Math.PI * 2); g.fill();
  }

  dispose(): void {
    if (typeof removeEventListener === "function") removeEventListener("resize", this.resize);
    this.el?.remove();
  }
}
