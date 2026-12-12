// Bomb Mission wipe with a GM observer in the room (roomHandlers.ts checkBombWipe): the observer seat 16 is team FR by id but on no
// side, so the last FR death must still end the round.   node --test test/bombWipeGm.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { SlotState } from "../src/game/roomModel.ts";
import { battleRoom, coreDeath } from "./fakeRoom.ts";

test("CT kills the last FR with a GM watching from seat 16: round ends for CT (5155)", () => {
  const f = battleRoom(2);
  f.room.roomType = 8; f.room.killTime = 0x13;
  const gm = f.room.slots[16];
  gm.playerId = 900n; gm.state = SlotState.BATTLE; gm.specGM = true;
  coreDeath(f.room, 1, 0, 100003);
  assert.equal(f.ops(5155).length, 2, "round-end ACK to both fighters");
  assert.equal(f.room.ctRounds, 1);
  f.room.stopTimers(); f.room.stopBomb();
});
