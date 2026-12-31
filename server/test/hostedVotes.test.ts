import test from "node:test";
import assert from "node:assert/strict";
import { battleRoom } from "./fakeRoom.ts";
import { activeVote, cancelVote } from "../src/game/voteCommon.ts";
import { startKickVote, castKickVote, KICK_ERR, deps } from "../src/game/voteKick.ts";
import { startLeaderVote, castLeaderVote, LEADER_ERR } from "../src/game/voteLeader.ts";
import { slotLeftHooks, battleEndHooks } from "../src/game/roomModel.ts";

test("leader vote shares the room ballot and requires a majority", () => {
  const { room, accounts } = battleRoom(4);
  assert.equal(startLeaderVote(accounts[0], 1), 0);
  assert.equal(startKickVote(accounts[1], 2, 0), KICK_ERR.active);
  assert.equal(castLeaderVote(accounts[0], true), LEADER_ERR.voted);
  assert.equal(castLeaderVote(accounts[1], true), 0);
  assert.equal(room.leader, 0);
  assert.equal(castLeaderVote(accounts[2], true), 0);
  assert.equal(room.leader, 1);
  assert.equal(activeVote(room), null);
});

test("a kick needs both teams, removes the hosted player and expires at match end", t => {
  const { room, accounts } = battleRoom(4);
  const remove = t.mock.method(deps, "removePlayer", () => {});
  assert.equal(startKickVote(accounts[0], 1, 0), 0);
  assert.equal(castKickVote(accounts[2], true), 0);
  assert.equal(remove.mock.callCount(), 0);
  assert.equal(castKickVote(accounts[3], true), 0);
  assert.equal(remove.mock.callCount(), 1);
  assert(room.kickedPlayersVote.has(accounts[1].playerId));
  for (const hook of battleEndHooks) hook(room);
  assert.equal(room.kickedPlayersVote.size, 0);
});

test("spectators are excluded and a changed electorate cancels the vote", t => {
  const { room, accounts } = battleRoom(4);
  t.after(() => cancelVote(room));
  room.slots[2].spectator = true;
  assert.equal(startKickVote(accounts[0], 1, 0), KICK_ERR.fewPlayers);
  room.slots[2].spectator = false;
  assert.equal(startKickVote(accounts[0], 1, 0), 0);
  for (const hook of slotLeftHooks) hook(room, 2);
  assert.equal(activeVote(room), null);
});
