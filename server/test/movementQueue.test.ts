import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { MovementQueue } from '../src/match/movementQueue.ts';

test('a blocked writer retains the latest snapshot per player in fair order', async () => {
  const sent: number[][] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const queue = new MovementQueue(async wire => {
    sent.push([...wire]);
    await gate;
  }, () => assert.fail('unexpected write failure'));
  for (let tick = 0; tick < 100; tick++) {
    for (let slot = 0; slot < 16; slot++) queue.send(slot, Uint8Array.of(slot, tick));
  }
  assert.deepEqual(sent, [[0, 0]]);
  release();
  await setImmediate();
  assert.deepEqual(sent.slice(1), Array.from({ length: 16 }, (_, i) => [(i + 1) % 16, 99]));
});

test('shutdown and failed writes discard queued movement', async () => {
  for (const fail of [false, true]) {
    let writes = 0, failures = 0;
    const queue = new MovementQueue(async () => {
      writes++;
      if (fail) throw new Error('closed');
    }, () => { failures++; });
    queue.send(0, Uint8Array.of(0));
    queue.send(1, Uint8Array.of(1));
    if (!fail) queue.stop();
    await setImmediate();
    queue.send(2, Uint8Array.of(2));
    assert.equal(writes, 1);
    assert.equal(failures, Number(fail));
  }
});

test('low QUIC send rate paces a burst and refreshes snapshots while waiting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: number[] = [];
  const queue = new MovementQueue(async wire => { sent.push(wire[0]); }, () => assert.fail());
  queue.setSendRate(320); // Budget of one byte per 50 ms.
  queue.send(0, Uint8Array.of(1));
  queue.send(1, Uint8Array.of(2));
  await setImmediate();
  queue.send(1, Uint8Array.of(3));
  queue.send(0, Uint8Array.of(4));
  assert.deepEqual(sent, [1]);
  t.mock.timers.tick(50);
  await setImmediate();
  assert.deepEqual(sent, [1, 3]);
  queue.stop();
  t.mock.timers.tick(50);
  await setImmediate();
  assert.deepEqual(sent, [1, 3]);
});
