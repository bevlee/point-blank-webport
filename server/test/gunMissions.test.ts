import assert from "node:assert/strict";
import test from "node:test";
import { gunMissions, missionForGun } from "../../src/lobby/equipment/gunMissions.ts";

test("gun missions match primaries, including dual SMGs and shotguns, but exclude unrelated weapons", () => {
  for (const mission of gunMissions) assert(missionForGun(mission.gun));
  assert.equal(missionForGun(214001)?.type, "sidearm");
  assert.equal(missionForGun(301001)?.type, "melee");
  assert.equal(missionForGun(407001)?.id, "explosive-1");
  assert.equal(missionForGun(110003)?.id, "mg-1");
  assert.equal(missionForGun(103004)?.type, "rifle");
  assert.equal(missionForGun(118001)?.type, "smg");
  assert.equal(missionForGun(135001)?.type, "shotgun");
  for (const id of [0, 107001, 507001]) assert.equal(missionForGun(id), undefined);
});

// Supply a disposable PostgreSQL database. Use a private schema on all pool connections.
test("progress, concurrent completion, ownership and rollback", { skip: !process.env.PB_MISSIONS_TEST_URL }, async () => {
  const schema = "test_missions_" + process.pid;
  process.env.PB_DB_URL = process.env.PB_MISSIONS_TEST_URL!;
  process.env.PGOPTIONS = "-c search_path=" + schema;
  const { pool } = await import("../src/db.ts");
  const { Account } = await import("../src/shared/account.ts");
  const { recordGunKills, readGunMissions, ensureGunMissions } = await import("../src/game/gunMissions.ts");
  await pool.query("CREATE SCHEMA " + schema);
  try {
    await pool.query(`CREATE TABLE accounts(player_id bigint PRIMARY KEY, gold integer);
      CREATE TABLE player_items(object_id bigserial PRIMARY KEY, owner_id bigint, id integer, name text, count bigint, equip integer);
      INSERT INTO accounts VALUES (1,100),(2,500)`);
    await ensureGunMissions();
    await ensureGunMissions();
    const player = new Account();
    player.playerId = 1n;
    const [ar, smg, sniper, shotgun] = gunMissions;
    assert.equal(await recordGunKills(player, ar, ar.goal - 1), null);
    assert.equal((await readGunMissions(1n))[ar.id], ar.goal - 1);
    const results = await Promise.all(Array.from({ length: 8 }, () => recordGunKills(player, ar, 2)));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(player.gold, 100 + ar.credits);
    assert.equal(player.inventory.items[0].id, ar.gun);
    assert.equal((await readGunMissions(1n))[ar.id], ar.goal);
    assert.deepEqual(await readGunMissions(2n), {});
    await pool.query("INSERT INTO player_items(owner_id,id,count,equip) VALUES(1,$1,20,2),(1,$2,1,3)", [smg.gun,sniper.gun]);
    await recordGunKills(player, smg, smg.goal);
    await recordGunKills(player, sniper, sniper.goal);
    await pool.query("ALTER TABLE player_items ADD CONSTRAINT simulate_failure CHECK(id <> " + shotgun.gun + ")");
    await assert.rejects(recordGunKills(player, shotgun, shotgun.goal));
    assert.equal((await readGunMissions(1n))[shotgun.id], undefined);
    await pool.query("ALTER TABLE player_items DROP CONSTRAINT simulate_failure");
    await recordGunKills(player, shotgun, shotgun.goal);
    for (const extra of gunMissions.slice(4)) {
      assert.equal((await recordGunKills(player, extra, extra.goal))?.id, extra.gun);
      assert.equal(await recordGunKills(player, extra, 1), null);
    }
    const items = await pool.query("SELECT * FROM player_items WHERE owner_id=1");
    assert.equal(items.rowCount, gunMissions.length);
    assert(items.rows.every(row => row.equip === 3 && Number(row.count) === 1));
    assert.equal(player.gold, 100 + gunMissions.reduce((n,m) => n + m.credits, 0));
  } finally {
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await pool.end();
  }
});

test("hosted scoring ignores repeats, team kills, suicides and unrelated weapons", async () => {
  const { battleRoom, coreDeath } = await import("./fakeRoom.ts");
  for (const stage of [1, 2]) {
    const { room } = battleRoom(6);
    room.stage = stage;
    const recorded: string[] = [];
    room.svc.recordGunKills = async (player, mission, n) => {
      recorded.push(`${player.playerId}/${mission.id}/${n}`);
      return null;
    };
    room.slots[0].itemUsages.push(103004, 202001);
    coreDeath(room, 0, 1, 103004);
    coreDeath(room, 0, 1, 103004);
    coreDeath(room, 0, 2, 103004);
    coreDeath(room, 0, 3, 202001);
    coreDeath(room, 0, 5, 105005);
    coreDeath(room, 0, 0, 103004);
    assert.deepEqual(recorded, ["100/assault-1/1", "100/sidearm-1/1"]);
  }
});

test("hosted melee, explosive and machine gun headshot objectives use confirmed death types", async () => {
  const { battleRoom, coreDeath } = await import("./fakeRoom.ts");
  const { room } = battleRoom(8);
  const recorded: string[] = [];
  room.svc.recordGunKills = async (_, mission) => { recorded.push(mission.id); return null; };
  room.slots[0].itemUsages.push(301001, 407001, 110003);
  coreDeath(room, 0, 1, 301001);
  coreDeath(room, 0, 3, 407001, 2);
  coreDeath(room, 0, 5, 110003);
  assert.deepEqual(recorded, ["melee-1", "explosive-1"]);
  coreDeath(room, 0, 7, 110003, 3);
  assert.deepEqual(recorded, ["melee-1", "explosive-1", "mg-1"]);
});
