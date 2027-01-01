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

import { ShotClock, clockReply } from '../combatTiming.ts';
import { shotRewind } from '../../../server/src/match/shotRewind.ts';

for (const rtt of [20, 50, 100, 150, 250]) test(`clock and rewind over ${rtt} ms RTT with jitter`, () => {
  const clock = new ShotClock();
  assert.equal(clock.stamp(0), undefined);
  const offset = 912345;
  const first = clock.probe(3, 100);
  clock.accept(clockReply(first, offset + 100 + rtt / 2), 3, 100 + rtt);
  // Asymmetric queueing shouldn't displace the cleaner sample.
  const burst = clock.probe(3, 3100);
  clock.accept(clockReply(burst, offset + 3100 + rtt / 2 + 80), 3, 3100 + rtt + 80);
  const firedAt = clock.stamp(4000);
  assert.equal(firedAt, offset + 4000);
  const now = offset + 4000 + rtt / 2;
  assert.equal(shotRewind(now, rtt, firedAt, 28), Math.min(250, rtt + 28));
  for (const bogus of [now + 1, now - 1500, now - 0x7fffffff])
    assert.equal(shotRewind(now, rtt, bogus, 120), Math.min(250, rtt + 50));
  assert.equal(clock.stamp(16000), undefined);
});

test('clock rejects unrelated replies and handles unsigned rollover', () => {
  const clock = new ShotClock(), probe = clock.probe(1, 1000);
  const reply = clockReply(probe, 0xfffffff0);
  clock.accept(reply, 2, 1030);
  clock.accept(reply.subarray(0, 6), 1, 1030);
  assert.equal(clock.stamp(1030), undefined);
  clock.accept(reply, 1, 1040);
  assert.equal(clock.stamp(1040), 4);
  assert.equal(shotRewind(4, 40, 0xfffffff0, 28), 68);
});

test('legacy, production and clock-aware fire formats round trip without guessing', () => {
  const fire = { kind: 'fire' as const, yaw: 0, pitch: 0, heavy: false };
  for (const ext of [{}, {bufferMs: 28}, {bufferMs: 28, firedAt: 0xffffffff}]) {
    const req = {slot: 1, seq: 2, generation: 1, action: {...fire, ...ext}};
    const bytes = encodeCombatRequest(req);
    assert.deepEqual(decodeCombatRequest(bytes), req);
    assert.equal(decodeCombatRequest(Uint8Array.from([...bytes, 0, 0])), null);
  }
  assert.equal(shotRewind(1000, 50, undefined, 120), 100);
  assert.equal(shotRewind(1000, undefined), 28);
});

test('a dropped snapshot is not a jitter spike', () => {
  const b = new MotionBuffer();
  for (let i = 1; i < 80; ++i) b.sample(i * 100, 6);
  assert.equal(b.delay, 28);
});

import { MatchSequence } from '../matchSequence.ts';

test('a reliable clock probe cannot supersede a gameplay datagram', () => {
  const seq = new MatchSequence();
  const packet = seq.encode(Uint8Array.of(121, 0));
  const probe = seq.encode(new ShotClock().probe(0, 5));
  assert.ok(seq.decode(probe, true));
  assert.equal(seq.decode(probe, true), null);
  assert.ok(seq.decode(packet, false));
});
