import { openGunMissions } from "./gunMissions.ts";
import { mapFromRoomMapId } from "../../../config.ts";
import { KNUCKLE_STAGE, WEAPONS_FLAG, slotAllowed } from "../../../game/respawnSelect.ts";
import type { RoomInfo } from "../../../net/gameClient.ts";
import type { Lobby2017 } from "../../core/controller.ts";
import { MAIN_BUTTONS, stageName } from "../../core/model.ts";
import { KILLS, ROUNDS, TIMES_MIN } from "../../core/roomModes.ts";
import { STAGE_PASSWORD, STAGE_RANDOM_MAP } from "../../core/roomRules.ts";
import { control, node } from "../../equipment/kitView.ts";
import { crossIcons, loadIconIndex, paintIcon, paintRect } from "../../screens/icons.ts";
import "./matchRooms.css";

const PRIMARY_CLASSES = [
  [WEAPONS_FLAG.Assault, "Assault rifle", 103004],
  [WEAPONS_FLAG.SMG, "SMG", 104003],
  [WEAPONS_FLAG.Sniper, "Sniper rifle", 105005],
  [WEAPONS_FLAG.Shotgun, "Shotgun", 106001],
  [WEAPONS_FLAG.Machinegun, "Machine gun", 110001],
  [WEAPONS_FLAG.RocketLauncher, "Rocket launcher", 116001],
  [WEAPONS_FLAG.Shield, "Shield", 117001],
] as const;

function weaponRules(room: RoomInfo): HTMLElement {
  const wrap = node("span", "match-weapons");
  const flag = room.weaponsFlag, fist = room.stage === KNUCKLE_STAGE;
  const classes = PRIMARY_CLASSES.filter(([bit]) => flag & bit);
  const primary = classes.length === 1 ? classes[0] : undefined;
  const primaryEnabled = !fist && slotAllowed("primary", flag) && classes.length > 0;
  const label = primary ? primary[1] : "Primary";
  const slots: [string, number, boolean][] = [
    [label, primary?.[2] ?? 103004, primaryEnabled],
    ["Secondary", 202022, !fist && slotAllowed("secondary", flag)],
    [fist ? "Bare fists" : "Melee", fist ? 323001 : 301001, fist || slotAllowed("melee", flag)],
    ["Grenade", 407001, !fist && slotAllowed("grenade", flag)],
    ["Tactical", 507002, slotAllowed("special", flag)],
  ];
  for (const [name, id, allowed] of slots) {
    const box = node("span", "match-weapon" + (allowed ? "" : " match-blocked"));
    const art = node("span", "match-sprite");
    const description = name + (allowed ? " available" : " unavailable");
    box.setAttribute("role", "img");
    box.setAttribute("aria-label", description);
    box.title = description;
    paintIcon(art, id, 38, 22);
    box.append(art);
    wrap.append(box);
  }
  const summary = slots.every(([, , enabled]) => enabled) && (flag & WEAPONS_FLAG.all) === WEAPONS_FLAG.all
    ? "All weapons"
    : !primaryEnabled ? "No primary" : primary ? primary[1] + " only" : "Restricted";
  wrap.append(node("span", "match-rule-label", summary));
  return wrap;
}

function thumbnail(room: RoomInfo): HTMLElement {
  const box = node("span", "match-thumb");
  const key = mapFromRoomMapId(room.mapId).toLowerCase();
  const icons = crossIcons();
  const maps = icons?.byName.map ?? {};
  const rect = room.flag & STAGE_RANDOM_MAP ? icons?.maps.random
    : icons?.maps[room.mapId & 0xff] ?? Object.entries(maps).find(([name]) => name.toLowerCase() === key)?.[1];
  if (rect) {
    const art = node("span", "match-sprite");
    paintRect(art, rect, 106, 56);
    box.append(art);
  }
  return box;
}

function matchStatus(room: RoomInfo): HTMLElement {
  const box = node("span", "match-status"), summary = room.match;
  const scoring = room.roomType === 4 ? "kills" : room.roomType === 8 ? "rounds" : "";
  if (room.state === 7 && scoring && summary) {
    const score = node("span", "match-score");
    score.append(node("span", "match-blue", String(summary.blueScore)), "–", node("span", "match-red", String(summary.redScore)), " " + scoring);
    score.setAttribute("aria-label", `Blue ${summary.blueScore}, Red ${summary.redScore} ${scoring}`);
    box.append(score);
  }
  if (summary) box.append(node("span", "match-blue", `Blue ${summary.bluePlayers}`), " · ", node("span", "match-red", `Red ${summary.redPlayers}`));
  else box.append(`${room.players} / ${room.slots} players`);
  return box;
}

function matchLimit(room: RoomInfo): string {
  if (!room.match) return "";
  const { killTime } = room.match;
  const time = TIMES_MIN[(killTime >> 4) & 15] ?? 10;
  const goal = killTime & 15;
  if (room.roomType === 8) return `${time} min per round · First to ${ROUNDS[goal] ?? 3} rounds`;
  if (room.roomType === 4) return `${time} min match · First to ${KILLS[goal] ?? 60} kills`;
  return "";
}

const isFull = (room: RoomInfo): boolean => room.players >= room.slots;

export class MatchRooms {
  readonly root = node("section", "pb-match-rooms");
  private list = node("div", "match-list");
  private join: HTMLButtonElement;
  private showFull = node("input");
  private joinHint = node("span", "match-join-hint");
  private chat: HTMLButtonElement;
  showChat = false;
  private selectedId: number | null = null;
  private rows = new Map<number, { signature: string; button: HTMLButtonElement }>();

  constructor(private ctl: Lobby2017, private rooms: () => RoomInfo[], private mode: (r: RoomInfo) => string) {
    this.root.hidden = true;
    const header = node("header", "match-header");
    const loadouts = control("Loadouts", () => ctl.click("main", MAIN_BUTTONS.inventory));
    const create = control("Create room", () => ctl.click("roomlist", "btn04"));
    this.join = control("Join room", () => this.activate());
    header.append(node("h2", "", "Match rooms"), control("Missions", () => openGunMissions(ctl)), loadouts, control("Bot match", () => ctl.specialWar("modeBots")), create);
    const filter = node("label", "match-full-filter");
    this.showFull.type = "checkbox";
    this.showFull.addEventListener("change", () => this.paint());
    filter.append(this.showFull, "Show full rooms");
    const footer = node("footer", "match-footer");
    this.joinHint.setAttribute("role", "status");
    this.chat = control("Chat & players", () => {
      this.showChat = !this.showChat;
      ctl.draw();
      this.chat.focus();
    });
    this.chat.className = "match-chat";
    footer.append(this.joinHint, this.join);
    this.root.append(header, filter, this.list, footer, this.chat);
    void loadIconIndex().then(() => { this.rows.clear(); ctl.draw(); });
  }

  paint(): void {
    const c = this.ctl;
    this.root.hidden = c.page !== "lobby";
    if (this.root.hidden) { this.showChat = false; return; }
    this.root.classList.toggle("match-chat-open", this.showChat);
    this.chat.textContent = this.showChat ? "Back to match rooms" : "Chat & players";
    this.chat.setAttribute("aria-expanded", String(this.showChat));
    const allRooms = this.rooms();
    const rooms = this.showFull.checked ? allRooms : allRooms.filter(room => !isFull(room));
    const blocked = !!(c.loading || c.busy || c.create || c.pwdPrompt || c.msg);
    this.root.inert = blocked;
    const selected = rooms.find(room => room.roomId === this.selectedId)
      ?? rooms.find(room => !isFull(room)) ?? rooms[0];
    const empty = c.loadingRooms ? "Loading rooms…" : allRooms.length ? "All rooms are full." : "No rooms yet. Create a room to start a match.";
    const next = new Map<number, { signature: string; button: HTMLButtonElement }>();
    const focused = document.activeElement;
    for (const [index, room] of rooms.entries()) {
      const signature = JSON.stringify(room);
      const old = this.rows.get(room.roomId);
      const entry = old?.signature === signature ? old : { signature, button: this.row(room) };
      next.set(room.roomId, entry);
      const current = this.list.children.item(index);
      if (current !== entry.button) this.list.insertBefore(entry.button, current);
      if (old && old.button !== entry.button) {
        old.button.remove();
        if (focused === old.button) entry.button.focus({ preventScroll: true });
      }
    }
    this.rows = next;
    if (rooms.length) {
      while (this.list.childElementCount > rooms.length) this.list.lastElementChild!.remove();
    } else if (this.list.firstElementChild?.className !== "match-empty" || this.list.textContent !== empty) {
      this.list.replaceChildren(node("p", "match-empty", empty));
    }
    this.select(selected);
  }

  private select(room: RoomInfo | undefined): void {
    const id = room?.roomId ?? null;
    if (this.selectedId !== null && this.selectedId !== id) this.rows.get(this.selectedId)?.button.setAttribute("aria-pressed", "false");
    this.selectedId = id;
    if (id !== null) this.rows.get(id)?.button.setAttribute("aria-pressed", "true");
    this.join.disabled = this.root.inert || !room || isFull(room);
    const hint = !room ? "" : isFull(room) ? "Room is full." : room.state === 7 ? "You may spectate before playing." : "";
    if (this.joinHint.textContent !== hint) this.joinHint.textContent = hint;
  }

  private activate(): void {
    if (this.root.inert || this.ctl.page !== "lobby") return;
    const index = this.rooms().findIndex(room => room.roomId === this.selectedId && !isFull(room));
    if (index >= 0) this.ctl.listActivate("rooms", index);
  }

  private row(room: RoomInfo): HTMLButtonElement {
    const row = control("", () => this.select(room));
    row.className = "match-row";
    row.setAttribute("aria-pressed", "false");
    row.dataset.roomId = String(room.roomId);
    row.ondblclick = () => this.activate();
    const map = room.flag & STAGE_RANDOM_MAP ? "Random map" : stageName(room.mapId);
    const state = room.state === 1 ? "open" : room.state === 7 ? "live" : "starting";
    row.dataset.matchState = state;
    const status = node("span", "match-state", state === "open" ? "Open" : state === "live" ? "In progress" : "Starting");
    const title = node("span", "match-room-title");
    title.append(node("b", "", room.name), status);
    if (isFull(room)) title.append(node("span", "match-full", "Full"));
    const info = node("span", "match-room-info");
    info.append(title, node("small", "", `${map} · ${this.mode(room)}${room.flag & STAGE_PASSWORD ? " · Password" : ""}`));
    row.append(thumbnail(room), info, matchStatus(room), weaponRules(room), node("span", "match-limit", matchLimit(room)));
    return row;
  }
}
