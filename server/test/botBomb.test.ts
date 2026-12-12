// Network clients may only plant / defuse for their own seat.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fromServerMatch, handleBombInstall, handleBombUninstall } from "../src/game/roomHandlers.ts";
import type { GameSyncOut } from "../../src/host/matchCore.ts";
import { DeadEnum } from "../src/game/roomModel.ts";
import { PacketReader, PacketWriter } from "../../src/net/packet.ts";
import { battleRoom, u32, type Fixture } from "./fakeRoom.ts";
import type { GameClient } from "../src/game/gameServer.ts";

const BOT = 15;
const install = (f: Fixture, from: number, slot: number) => handleBombInstall({ player: f.accounts[from] } as unknown as GameClient,
  new PacketReader(new PacketWriter(24).writeD(slot).writeC(1).writeD(0).writeT(3).writeT(0.5).writeT(-4).toBytes()));
const uninstall = (f: Fixture, from: number, slot: number) => handleBombUninstall({ player: f.accounts[from] } as unknown as GameClient,
  new PacketReader(new PacketWriter(8).writeD(slot).toBytes()));
const aiBomb = (stage: number): Fixture => {
  const f = battleRoom(2);
  f.room.stage = stage; f.room.roomType = 8; f.room.killTime = 0x13; f.room.leader = 0;
  return f;
};
const done = (f: Fixture) => { f.room.stopTimers(); f.room.stopBomb(); };

test("the leader cannot plant or defuse for a bot", () => {
  const f = aiBomb(2);
  install(f,0,BOT);
  assert.equal(f.ops(5157).length,0);
  assert.equal(f.room.activeC4,false);
  f.room.activeC4=true;
  uninstall(f,0,BOT);
  assert.equal(f.ops(5159).length,0);
  assert.equal(f.room.activeC4,true);
  done(f);
});

test("no client speaks for a bot or another player", () => {
  const notLeader = aiBomb(2);
  install(notLeader, 1, BOT);
  assert.equal(notLeader.ops(5157).length, 0, "a guest cannot plant for a bot");
  assert.equal(notLeader.room.activeC4, false);

  const noAi = aiBomb(1);
  install(noAi, 0, BOT);
  assert.equal(noAi.ops(5157).length, 0, "no AI in this room: an empty seat plants nothing");

  const humanSeat = aiBomb(2);
  humanSeat.room.slots[BOT].playerId = 777n; // a (disconnected-state) player owns it: not an AI seat
  install(humanSeat, 0, BOT);
  assert.equal(humanSeat.ops(5157).length, 0);
  [notLeader, noAi, humanSeat].forEach(done);
});

test("a player's own 5156 / 5158 plants and defuses nothing: the match decides (MissionData)", () => {
  const f = aiBomb(2);
  install(f, 0, 0);
  assert.equal(f.ops(5157).length, 0);
  assert.equal(f.room.activeC4, false);
  f.room.activeC4 = true;
  uninstall(f, 1, 1);
  assert.equal(f.ops(5159).length, 0);
  assert.equal(f.room.activeC4, true);
  done(f);
});

const matchBomb = (f: Fixture, type: number, slot: number) =>
  fromServerMatch(f.room, { t: "bomb", room: { uniqueRoomId: f.room.uniqueRoomId, roomSeed: f.room.seed }, type, slot, bombArea: 1, pos: [3, 0.5, -4] } as unknown as GameSyncOut);

test("the match's plant: one per C4, and a dead player's counts for nothing", () => {
  const f = aiBomb(2);
  matchBomb(f, 0, 0);
  matchBomb(f, 0, 0);
  assert.equal(f.ops(5157).length, 2, "one ACK per human, not two");
  assert.equal(f.room.bombSlot, 0);
  assert.equal(f.room.activeC4, true);
  done(f);

  const dead = aiBomb(2);
  dead.room.slots[0].deathState = DeadEnum.Dead;
  matchBomb(dead, 0, 0);
  assert.equal(dead.ops(5157).length, 0);
  done(dead);
});
