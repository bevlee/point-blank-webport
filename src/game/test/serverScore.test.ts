import assert from "node:assert/strict";
import test from "node:test";
import { Match } from "../match.ts";
import type { Actor, KillInfo } from "../types.ts";

for (const order of ["score first", "death first", "offline"]) {
  test("TDM final kill counts once with " + order, () => {
    const match = new Match({
      mode: "TDM", killLimit: 15, timeLimit: 600, countdown: 0,
      respawnDelay: 3, spawnProtect: 2, endScreen: 5, serverScore: order !== "offline",
    });
    const killer = { id: "k", team: 1 } as Actor;
    const victim = { id: "v", team: 0 } as Actor;
    match.addActor(killer);
    match.addActor(victim);
    match.phase = "live";
    match.score[1] = order === "score first" ? 15 : 14;
    match.registerKill({ killer, victim } as KillInfo);
    assert.equal(match.score[1], order === "death first" ? 14 : 15);
    assert.equal(match.phase, order === "offline" ? "ended" : "live");
    assert.equal(match.rows().find(row => row.id === killer.id)?.kills, 1);
    assert.equal(match.rows().find(row => row.id === victim.id)?.deaths, 1);
  });
}
