import { CLOCK_OP, ShotClock } from "./combatTiming.ts";
import {PROTECTION_STATE,decodeProtection,VISIBILITY_STATE,decodeVisibility,type VisibilityState} from "./visibility.ts";
import {COMBAT_STATE,COMBAT_EVENT,decodeCombatState,decodeCombatEvent,type CombatState,type CombatEvent} from "./combat.ts";
import { PROP_STATE, decodePropState, type PropState } from "./propState.ts";
import { REMOTE_POSES, decodeRemotePoses, type RemotePose } from './remotePoses.ts';
import { MOVE_STATE, decodeMovementState, type MovementState } from "./movement.ts";
// Client side of the match link (Server.Match datagrams: register 65/66, game data, ping). The transport is the
// server-hosted match over WebSocket.
import { defaultServerUrl } from "./connection.ts";
import type { MatchTransport, MatchTransportFactory } from "./matchTransport.ts";
import {
  MatchOp, buildGameData, buildHandshake, buildPing, decodeActions, decodeServerGameData, encodeActions, readHeader,
  type ActionIn, type ActionOut, type RoomKey,
} from "./matchUdp.ts";

export interface MatchSession extends RoomKey {
  slot: number;
  /** Low byte of the account PlayerId (Server.Game EquipmentSync writes GetBytes(PlayerId)[0]). */
  accountId: number;
  /** the /match ticket of this battle and slot (MatchEndpoint.signalTicket); /match refuses a socket without it */
  signalTicket?: string;
}

export class MatchLink {
  readonly session: MatchSession;
  readonly serverUrl: string;
  /** Slot.SpawnsCount (header "respawn"): hits are accepted only when it matches the server's. */
  respawn = 0;
  round = 0;
  connected = false;
  clock = new ShotClock();
  rxPackets = 0;
  txPackets = 0;
  onKillPreview?: (action: ActionIn) => boolean;
  onActions: ((actions: ActionIn[], time: number, skipKill?: boolean) => void) | null = null;
  onProtection: ((mask: number) => void) | null = null;
  onVisibility:((state:VisibilityState)=>void)|null=null;
  onCombat: ((state:CombatState)=>void)|null=null;
  onCombatEvent: ((event:CombatEvent)=>void)|null=null;
  onProps: ((state: PropState) => void) | null = null;
  onMovement: ((state: MovementState | RemotePose) => void) | null = null;
  onClose: ((reason: string) => void) | null = null;
  /** set by PbBattleNet.connect() before open() (match server or guest link) */
  transport: MatchTransportFactory | null = null;

  private ws: MatchTransport | null = null;
  private t0 = Date.now();
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(session: MatchSession, serverUrl = defaultServerUrl()) {
    this.session = session;
    this.serverUrl = serverUrl;
  }

  /** Opens the tunnel and registers (opcode 65) until the server answers CONNECT (66). */
  open(timeoutMs = 8000): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.transport) { reject(new Error("match: no transport (server match not opened)")); return; }
      this.clock = new ShotClock();
      const ws = (this.ws = this.transport());
      let retry: ReturnType<typeof setInterval> | null = null;
      const timer = setTimeout(() => {
        if (retry) clearInterval(retry);
        reject(new Error(`match: no CONNECT (66) within ${timeoutMs}ms — room not known to Server.Match?`));
      }, timeoutMs);
      const register = () => this.raw(buildHandshake(MatchOp.REGISTER, this.session.slot, this.session.accountId, this.session), true);
      ws.onopen = () => {
        register();
        retry = setInterval(register, 700); // UDP: resend until acknowledged
      };
      ws.onerror = (err) => reject(err);
      ws.onclose = (reason) => {
        this.connected = false;
        this.stopPing();
        clearTimeout(timer);
        if (retry) clearInterval(retry);
        reject(new Error(`match: link closed before CONNECT (${reason})`)); // no-op once resolved
        this.onClose?.(reason);
      };
      ws.onKillPreview = data => {
        if (ws !== this.ws || !this.onKillPreview) return false;
        const dec = decodeServerGameData(data);
        if (!dec) return false;
        const deaths = decodeActions(dec.actions).filter(a => a.death);
        if (deaths.length !== 1) return false;
        // Only the kill notification may overtake ordered HP and other actions.
        const { slot, death } = deaths[0];
        return this.onKillPreview({ slot, death, flags: 0 });
      };
      ws.onmessage = (data, _reliable, staleState, killNotified) => {
        if (ws !== this.ws) return;
        if (data.length < 2) return;
        const op = data[0];
        if (op === CLOCK_OP) { this.clock.accept(data, this.session.slot, performance.now()); return; }
        if (op === PROTECTION_STATE) {
          const mask = decodeProtection(data);
          if (mask !== null) this.onProtection?.(mask);
          return;
        }
        if(op===VISIBILITY_STATE){const s=decodeVisibility(data);if(s)this.onVisibility?.(s);return;}
        if(op===COMBAT_STATE){const s=decodeCombatState(data);if(s)this.onCombat?.(s);return;}
        if(op===COMBAT_EVENT){const e=decodeCombatEvent(data);if(e)this.onCombatEvent?.(e);return;}
        if (op === PROP_STATE) { const s=decodePropState(data);if(s)this.onProps?.(s);return; }
        if (op === REMOTE_POSES) {
          for (const pose of decodeRemotePoses(data)) if (pose.slot !== this.session.slot) this.onMovement?.(pose);
          return;
        }
        if (op === MOVE_STATE) { const s = decodeMovementState(data); if (s) this.onMovement?.(s); return; }
        if (op === MatchOp.CONNECT && !this.connected) {
          this.connected = true;
          clearTimeout(timer);
          if (retry) clearInterval(retry);
          const probe = () => this.raw(this.clock.probe(this.session.slot, performance.now()), true);
          probe();
          this.pingTimer = setInterval(() => {
            this.raw(buildPing(this.session.slot, this.session.accountId, this.session, this.time()), false);
            probe();
          }, 3000);
          resolve();
          return;
        }
        if (op === MatchOp.PVE || op === 132) {
          const dec = decodeServerGameData(data);
          if (!dec) return;
          this.rxPackets++;
          const actions = decodeActions(dec.actions);
          if (staleState) for (const action of actions) delete action.posRot;
          this.onActions?.(actions, dec.header.time, killNotified);
        } else if (op !== MatchOp.PING && op !== MatchOp.CONNECT) {
          console.debug(`[match] << op ${op} (${readHeader(data).length}b)`);
        }
      };
      if (ws.isOpen) ws.onopen?.(); // a transport that is already open fires no transition
    });
  }

  /** Seconds since this link was created (goes in the header time field / cipher key). */
  time(): number {
    return (Date.now() - this.t0) / 1000;
  }

  send(a: ActionOut): void {
    this.sendRecords([{ slot: this.session.slot, a }]);
  }

  /** Several slot records in ONE datagram: the match host sends its AI slots this way. The core relays every record under its
   *  own slot (the header slot is only the sender's identity), so the other peers see a bot like a player. */
  sendRecords(recs: { slot: number; a: ActionOut }[]): void {
    if (!this.connected || !recs.length) return;
    const s = this.session;
    this.txPackets++;
    // events a lost datagram would drop for good ride the reliable event path
    const reliable = recs.some(({ a }) => !!(a.hits?.length || a.drop || a.pickup || a.radio || a.weapon || a.grenades?.length || a.dropped?.some((d) => d.d.resting)));
    const parts = recs.map(({ slot, a }) => encodeActions(slot, a));
    const body = new Uint8Array(parts.reduce((n, r) => n + r.length, 0));
    let o = 0;
    for (const r of parts) { body.set(r, o); o += r.length; }
    this.raw(buildGameData(
      { slot: s.slot, time: this.time(), round: this.round, respawn: this.respawn, roundNumber: 0, accountId: s.accountId, unk1: 0 },
      body, s), reliable);
  }

  /** Host change: drop the dead transport without an UNREGISTER, register again over `factory` (the new host's core). */
  reopen(factory: MatchTransportFactory, timeoutMs = 8000): Promise<void> {
    this.stopPing();
    this.connected = false;
    const old = this.ws;
    this.ws = null;
    if (old) { old.onclose = null; try { old.close(); } catch { /* ignore */ } }
    this.transport = factory;
    return this.open(timeoutMs);
  }

  close(): void {
    this.stopPing();
    if (this.ws?.isOpen) {
      try { this.raw(buildHandshake(MatchOp.UNREGISTER, this.session.slot, this.session.accountId, this.session), true); } catch { /* ignore */ }
    }
    this.connected = false;
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  /** a web-only datagram (net/moveTrace.ts): droppable under backpressure, like a state frame */
  sendRaw(b: Uint8Array, reliable = false): void {
    if (this.connected) this.raw(b, reliable);
  }

  private raw(b: Uint8Array, reliable: boolean): void {
    if (this.ws?.isOpen) this.ws.send(b, reliable);
  }
}
