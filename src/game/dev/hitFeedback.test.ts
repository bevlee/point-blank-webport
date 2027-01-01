import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HitFeedback } from '../hitFeedback.ts';

test('one flinch per victim per shot, including several shotgun pellets', () => {
  const fx = new HitFeedback();
  fx.beginLife(1);
  fx.sent(1, false, new Set(['slot1']));
  assert.deepEqual(fx.confirm(1, 'slot1'), { first: true, flinch: false, melee: false });
  assert.equal(fx.confirm(1, 'slot2').flinch, true);
  fx.beginLife(1);
  assert.deepEqual(fx.confirm(1, 'slot2'), { first: false, flinch: false, melee: false });
  fx.beginLife(2);
  assert.equal(fx.confirm(1, 'slot1').flinch, true);
});

test('melee and unsequenced legacy confirmations never consume another shot', () => {
  const fx = new HitFeedback();
  fx.sent(2, true, new Set());
  assert.equal(fx.confirm(undefined, 'slot1').first, true);
  assert.equal(fx.confirm(2, "slot1").first, true);
  assert.deepEqual(fx.confirm(2, 'slot1'), { first: true, flinch: true, melee: true });
});
