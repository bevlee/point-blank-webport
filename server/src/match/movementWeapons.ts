import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { weaponBase } from '../../../src/lobby/equipment/variants.ts';
import type { MovementState } from '../../../src/net/movement.ts';
import { assetsDir } from './mapAssets.ts';

const movementPct = z.object({ stand: z.number(), fire: z.number(), sit: z.number(), zoom: z.number(), scope: z.number() }).partial();
const catalogSchema = z.object({ weapons: z.array(z.object({ id: z.number(), pb: z.object({ moveNormal: movementPct.optional() }).optional() })) });
let catalog: Map<number, NonNullable<MovementState['moveNormal']>> | null = null;
export function weaponMovement(id: number): MovementState['moveNormal'] {
  if (!catalog) {
    const json: unknown = JSON.parse(readFileSync(path.join(assetsDir(), 'portable/weapons/weapons.json'), 'utf8'));
    catalog = new Map(catalogSchema.parse(json).weapons.map(w => [w.id, { stand: 100, fire: 100, sit: 100, zoom: 0, scope: 0, ...w.pb?.moveNormal }]));
  }
  return catalog.get(weaponBase(id)) ?? null;
}
