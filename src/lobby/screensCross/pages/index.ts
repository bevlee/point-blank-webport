// The Cross menu-bar pages (inventory / shop / profile / clan) and the 3D character: one entry point for app.ts. The pages build
// into their own layer, put under `above` (the menu bar: the menu bar and the message box stay on top of them). The clan menu
// is a controller page too (mbClan -> openClan, page "clan"): it replaces the lobby in the same layer.
import type { Lobby2017 } from "../../core/controller.ts";
import { CrossPreview } from "../preview.ts";
import { loadPack, type PageCtx, type Str } from "./common.ts";
import { ClanPage } from "./clan.ts";
import { CommunityPage, type OpenMenu } from "./community.ts";
import { useCosmeticItem } from "./inven.ts";
import { ProfilePage } from "./profile.ts";
import { ReadyRoomPage } from "./readyRoom.ts";
import { EquipmentPage } from "./equipment.ts";

export class CrossPages {
  private pages: { paint(): void }[] = [];
  private preview: CrossPreview;
  private status = document.createElement("button");
  private pending = new Map<string, () => void>();
  private failed = new Set<string>();
  private communityRequestedOn?: string;
  private ctl: Lobby2017;
  private community: CommunityPage | null = null;

  constructor(design: HTMLElement, above: HTMLElement | undefined, ctl: Lobby2017, str: Str, addFriend: (nick: string) => void, inviteFriend: (nick: string) => void, openMenu: OpenMenu, roomTools: { invite(): void; advanced(): void }) {
    this.preview = new CrossPreview(design, ctl);
    const layer = document.createElement("div");
    layer.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;";
    design.insertBefore(layer, above ?? null);
    const ctx: PageCtx = { ctl, layer, str };
    ctl.cosmeticUse = (it) => useCosmeticItem(ctx, it);
    this.pages = [new EquipmentPage(ctx), new ReadyRoomPage(ctx, roomTools)];
    this.ctl = ctl;
    this.status.hidden = true;
    this.status.style.cssText = "position:absolute;left:352px;top:350px;width:320px;padding:16px;background:#232b1b;color:#e6e4d6;border:1px solid #454b3b;z-index:10";
    layer.append(this.status);
    // Fetch in parallel, then spread the optional window construction across frames.
    // An explicit navigation can run a queued build immediately.
    let frame = 0;
    const schedule = () => {
      if (frame || !this.pending.size) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        this.pending.values().next().value?.();
        schedule();
      });
    };
    const prepare = (key: string, pack: string, build: () => Promise<void>) => {
      const start = () => {
        this.failed.delete(key);
        this.status.disabled = true;
        const fail = (error: unknown) => {
          console.warn("[cross]", key, error);
          this.failed.add(key);
          ctl.draw();
        };
        void loadPack(pack).then(() => {
          this.pending.set(key, () => {
            this.pending.delete(key);
            void build().then(() => { this.retry.delete(key); ctl.draw(); }, fail);
          });
          if (this.requested() === key) this.pending.get(key)!();
          else schedule();
        }, fail);
      };
      this.retry.set(key, start);
      start();
    };
    prepare("community", "UI_Project_Popup", async () => {
      this.community = await CommunityPage.create(ctx, addFriend, inviteFriend, openMenu);
      if (this.communityRequestedOn === ctl.page) this.community.openWindow();
      this.communityRequestedOn = undefined;
    });
    prepare("profile", "UI_Project_Profile", async () => { this.pages.push(await ProfilePage.create(ctx)); });
    prepare("clan", "UI_Project_Clan", async () => { this.pages.push(await ClanPage.create(ctx)); });
    this.status.onclick = () => {
      const key = this.requested();
      if (key && this.failed.has(key)) { this.retry.get(key)?.(); ctl.draw(); }
    };
  }

  private retry = new Map<string, () => void>();

  private requested(): string | undefined {
    if (this.communityRequestedOn === this.ctl.page) return "community";
    return this.retry.has(this.ctl.page) ? this.ctl.page : undefined;
  }

  /** mbCommunity (menu bar): the Comunidade window */
  openCommunity(): void {
    if (this.community) this.community.openWindow();
    else { this.communityRequestedOn = this.ctl.page; this.ctl.draw(); }
  }
  communityOpen(): boolean { return !!this.community?.isOpen; }
  /** Buscar do menu de amigo (app.ts pickContext): seleciona o nick na lista de amigos */
  findFriend(nick: string): void { this.community?.findFriend(nick); }

  paint(): void {
    for (const p of this.pages) p.paint();
    if (this.communityRequestedOn !== this.ctl.page) this.communityRequestedOn = undefined;
    const key = this.requested();
    this.status.hidden = !key;
    if (key) {
      this.pending.get(key)?.();
      this.status.disabled = !this.failed.has(key);
      this.status.textContent = this.status.disabled ? `Loading ${key}…` : `Could not load ${key}. Retry`;
    }
    this.community?.paint();
    this.preview.paint();
  }
}
