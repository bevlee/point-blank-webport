import { pool } from "../db.ts";
import { ItemEquipType, ItemsModel } from "../shared/items.ts";
import type { Account } from "../shared/account.ts";
import type { GunMission } from "../../../src/lobby/equipment/gunMissions.ts";

export async function ensureGunMissions(): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS player_gun_missions (
    owner_id bigint REFERENCES accounts(player_id) ON DELETE CASCADE,
    mission text NOT NULL, kills integer NOT NULL CHECK (kills >= 0),
    completed_at timestamptz, PRIMARY KEY (owner_id, mission)
  )`);
}

export async function readGunMissions(playerId: bigint): Promise<Record<string, number>> {
  const result = await pool.query("SELECT mission,kills FROM player_gun_missions WHERE owner_id=$1", [String(playerId)]);
  return Object.fromEntries(result.rows.map(row => [row.mission, row.kills]));
}

// The upsert serializes concurrent kills on the same track. Only the write that
// crosses the threshold returns a completion. Both grants commit with that write.
export async function recordGunKills(player: Account, mission: GunMission, kills: number): Promise<ItemsModel | null> {
  if (!Number.isSafeInteger(kills) || kills < 1) return null;
  const owner = String(player.playerId);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await db.query(`INSERT INTO player_gun_missions AS m (owner_id,mission,kills,completed_at)
      VALUES ($1,$2,LEAST($3::int,$4::int),CASE WHEN $3 >= $4 THEN now() END)
      ON CONFLICT(owner_id,mission) DO UPDATE SET
        kills=LEAST(m.kills + EXCLUDED.kills,$4),
        completed_at=CASE WHEN m.kills + EXCLUDED.kills >= $4 THEN now() END
      WHERE m.completed_at IS NULL RETURNING completed_at`, [owner, mission.id, kills, mission.goal]);
    if (!result.rows[0]?.completed_at) {
      await db.query("COMMIT");
      return null;
    }
    const wallet = await db.query("UPDATE accounts SET gold=gold+$1 WHERE player_id=$2 RETURNING gold", [mission.credits, owner]);
    const item = new ItemsModel(mission.gun, mission.name, ItemEquipType.Permanent, 1);
    const existing = await db.query("SELECT object_id FROM player_items WHERE owner_id=$1 AND id=$2 ORDER BY equip=3 DESC,object_id LIMIT 1 FOR UPDATE", [owner,item.id]);
    if (existing.rowCount) {
      item.objectId = BigInt(existing.rows[0].object_id);
      await db.query("UPDATE player_items SET equip=$1, count=1 WHERE object_id=$2", [item.equip,String(item.objectId)]);
    } else {
      const added = await db.query("INSERT INTO player_items(owner_id,id,name,count,equip) VALUES($1,$2,$3,1,$4) RETURNING object_id", [owner,item.id,item.name,item.equip]);
      item.objectId = BigInt(added.rows[0].object_id);
    }
    await db.query("COMMIT");
    player.gold = Number(wallet.rows[0].gold);
    const owned = player.inventory.items.find(i => i.objectId === item.objectId);
    if (owned) Object.assign(owned, item);
    else player.inventory.items.push(item);
    return item;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally { db.release(); }
}
