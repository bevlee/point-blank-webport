import { REMOTE_POSES } from './remotePoses.ts';
import { CLOCK_OP } from './combatTiming.ts';
import {COMBAT_EVENT} from "./combat.ts";
import { MOVE_INPUT, MOVE_STATE } from "./movement.ts";
import { MOVE_TRACE_OP } from './moveTrace.ts';
import { MAX_MATCH_PACKET } from './webTransportFrames.ts';

/** Transport-local sequence spans reliable frames and unreliable datagrams; a new connection resets it. */
export class MatchSequence {
  private sent = 0;
  private newest = 0;
  private newestPoses = 0;
  private newestClock = 0;
  private newestTrace = 0;
  private newestMovementInput = 0;
  private readonly newestMovementState = new Uint32Array(18);
  private newestCombatEvent=0;
  private reliable = 0;
  encode(data: Uint8Array): Uint8Array {
    if (!data.length || data.length > MAX_MATCH_PACKET || this.sent === 0xffffffff) throw new Error('invalid match packet or sequence exhausted');
    const wire = new Uint8Array(data.length + 4);
    new DataView(wire.buffer).setUint32(0, ++this.sent); wire.set(data, 4); return wire;
  }
  decode(wire: Uint8Array, reliable: boolean): { data: Uint8Array; staleState: boolean } | null {
    if (wire.length < 5 || wire.length > MAX_MATCH_PACKET + 4) throw new Error('invalid sequenced match packet');
    const seq = new DataView(wire.buffer, wire.byteOffset, wire.byteLength).getUint32(0);
    if (seq === 0) throw new Error('invalid match sequence');
    // A diagnostic trace contains no gameplay state and must not supersede an earlier gameplay datagram.
    if(wire[4]===COMBAT_EVENT){if(!reliable&&seq<=this.newestCombatEvent)return null;this.newestCombatEvent=Math.max(seq,this.newestCombatEvent);return {data:wire.slice(4),staleState:false};}
    if (wire[4] === MOVE_INPUT || wire[4] === MOVE_STATE) {
      const input = wire[4] === MOVE_INPUT;
      // Snapshots for different players can arrive out of order within one tick.
      const slot = wire[5];
      if (!input && (wire.length < 6 || slot >= this.newestMovementState.length)) return null;
      if (seq <= (input ? this.newestMovementInput : this.newestMovementState[slot])) return null;
      if (input) this.newestMovementInput = seq; else this.newestMovementState[slot] = seq;
      return { data: wire.slice(4), staleState: false };
    }
    if (wire[4] === REMOTE_POSES) {
      if (seq <= this.newestPoses) return null;
      this.newestPoses = seq;
      return { data: wire.slice(4), staleState: false };
    }
    if (wire[4] === CLOCK_OP) {
      if (seq <= this.newestClock) return null;
      this.newestClock = seq;
      return { data: wire.slice(4), staleState: false };
    }
    if (wire[4] === MOVE_TRACE_OP) {
      if (seq <= this.newestTrace) return null;
      this.newestTrace = seq;
      return { data: wire.slice(4), staleState: false };
    }
    if (reliable ? seq <= this.reliable : seq <= this.newest) return null;
    if (reliable) this.reliable = seq;
    const staleState = seq < this.newest;
    this.newest = Math.max(this.newest, seq);
    return { data: wire.slice(4), staleState };
  }
}
