import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MotionBuffer } from '../combatTiming.ts';
import { encodeCombatRequest, decodeCombatRequest, encodeCombatEvent, decodeCombatEvent } from '../combat.ts';

test('movement delay responds to jitter, stays bounded and recovers', () => {
  const buffer = new MotionBuffer();
  let now = 0;
  for (let i = 0; i < 80; i++) buffer.sample(now += 50);
  assert.equal(buffer.delay, 28);
  for (let i = 0; i < 40; i++) buffer.sample(now += i % 2 ? 95 : 5);
  assert.ok(buffer.delay > 90 && buffer.delay <= 120);
  for (let i = 0; i < 150; i++) buffer.sample(now += 50);
  assert.ok(buffer.delay < 29);
});
test('wire bounds render delay and correlates confirmation to the shot', () => {
  const req = { slot: 1, generation: 2, seq: 87, action: { kind: 'fire' as const, yaw: 0, pitch: 0, heavy: true, bufferMs: 35 } };
  assert.deepEqual(decodeCombatRequest(encodeCombatRequest(req)), req);
  req.action.bufferMs = 121;
  assert.equal(decodeCombatRequest(encodeCombatRequest(req)), null);
  const hit = { kind: 'hit' as const, slot: 1, shotSeq: 87, victim: 2, damage: 30, head: false, killed: true };
  assert.deepEqual(decodeCombatEvent(encodeCombatEvent(hit)), hit);
});
