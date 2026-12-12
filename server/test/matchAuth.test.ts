import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PacketReader, PacketWriter } from "../../src/net/packet.ts";
import { pool } from "../src/db.ts";
import { SlotState } from "../src/game/roomModel.ts";
import { handlePreStartBattle } from "../src/game/roomHandlers.ts";
import type { GameClient } from "../src/game/gameServer.ts";
import { handleMatch, matchHooks, matchKey } from "../src/match/serverMatch.ts";
import { mintMatchTicket, readMatchTicket } from "../src/web/matchTicket.ts";
import { battleRoom, opOf } from "./fakeRoom.ts";
after(async () => { await pool.end(); });

class FakeWs extends EventEmitter {
  closed: {code:number;reason:string} | null = null;
  close(code: number, reason: string) { this.closed = {code,reason}; this.emit("close"); }
}
const open = (key: string, slot: number, ticket?: unknown) => {
  const ws = new FakeWs();
  handleMatch(ws as never, new URL(`http://x/match?room=${key}&slot=${slot}`), () => {});
  if (ticket !== undefined) ws.emit("message", JSON.stringify({ t: "auth", ticket }), false);
  return ws;
};
test("ticket: round trip, and nothing but the server's own unexpired MAC reads back", () => {
  const key = matchKey(0x100003, 0x400004);
  const t = mintMatchTicket(key, 5, 123456789012345n);
  assert.deepEqual({ ...readMatchTicket(t)!, exp: 0 }, { key, slot: 5, playerId: 123456789012345n, exp: 0 });
  const [body, sig] = t.split(".");
  const forged = Buffer.from(Buffer.from(body, "base64url").toString().replace(".5.", ".6.")).toString("base64url");
  assert.equal(readMatchTicket(`${forged}.${sig}`), null, "claims changed under the old MAC");
  assert.equal(readMatchTicket(`${body}.${sig.slice(0, -2)}AA`), null, "MAC changed");
  assert.equal(readMatchTicket(mintMatchTicket(key, 5, 1n, -1000)), null, "expired");
  assert.equal(readMatchTicket(`${t}.x`), null);
  assert.equal(readMatchTicket(42), null);
});


test("/match refuses expired, forged, other-room and other-slot tickets", () => {
  const key = matchKey(1,2);
  for (const ticket of ["invalid",mintMatchTicket(key,2,100n),mintMatchTicket(matchKey(2,2),1,100n),mintMatchTicket(key,1,100n,-1)]) {
    assert.deepEqual(open(key,1,ticket).closed,{code:4005,reason:"BAD_TICKET"});
  }
});
test("/match requires a ticket and current room membership", () => {
  mock.timers.enable({apis:["setTimeout"]});
  try {
    const key=matchKey(1,3);
    const waiting=open(key,1);
    mock.timers.tick(5001);
    assert.deepEqual(waiting.closed,{code:4005,reason:"NO_TICKET"});
    matchHooks.allow=()=>false;
    assert.deepEqual(open(key,1,mintMatchTicket(key,1,100n)).closed,{code:4004,reason:"NOT_IN_MATCH"});
  } finally {matchHooks.allow=null;mock.timers.reset();}
});
test("PRESTARTBATTLE: the account gets its own ticket ahead of 5130, good for its slot only", async () => {
  const { room, accounts } = battleRoom(2);
  room.udpServer = { host: "127.0.0.1", port: 40000 };
  room.slots[1].state = SlotState.LOAD;
  const p = accounts[1];
  const out: (string | number)[] = [];
  const texts: Record<string, unknown>[] = [];
  const c = { player: p, session: { send: (b: Uint8Array) => out.push(opOf(b)), sendText: (m: Record<string, unknown>) => { out.push("text"); texts.push(m); } } } as unknown as GameClient;
  handlePreStartBattle(c, new PacketReader(new PacketWriter().writeC(room.mapId).writeC(room.rule).writeC(room.stage).writeC(room.roomType).toBytes(), 0));
  room.slots[1].stopTiming();
  assert.deepEqual(out.slice(out.indexOf("text")), ["text", 5130]);
  assert.equal(texts[0].t, "signalTicket");
  const key = matchKey(room.uniqueRoomId, room.seed);
  assert.deepEqual({ ...readMatchTicket(texts[0].ticket)!, exp: 0 }, { key, slot: 1, playerId: p.playerId, exp: 0 });
  room.stopTimers();
});
