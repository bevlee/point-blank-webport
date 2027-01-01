import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shotRewind } from '../../../server/src/match/shotRewind.ts';
import { remoteViewDelay } from '../combatTiming.ts';
import { MatchSequence } from '../matchSequence.ts';
import { MOVE_STATE, type MovementState } from '../movement.ts';
import { decodeRemotePoses, encodeRemotePoses, MAX_REMOTE_POSES_BYTES } from '../remotePoses.ts';

function checkpoint(slot: number): MovementState {
  return { slot, generation: 2, respawn: 1, tick: 27, ack: 4, yaw: 1, pitch: 0, active: true, hold: false,
    state: [3, 4, 5, 1, 0, -6, 65, 123], title: { move: 0, jump: 0, accel: 0, fall: 0 }, moveNormal: null };
}

test('all remote players fit in one datagram without private simulation fields', () => {
  const batch = encodeRemotePoses(Array.from({ length: 17 }, (_, i) => checkpoint(i + 1)), 0x100000007);
  assert.equal(batch.length, MAX_REMOTE_POSES_BYTES);
  assert.ok(batch.length + 4 <= 1200);
  const poses = decodeRemotePoses(batch);
  assert.equal(poses.length, 17);
  assert.deepEqual(poses[16], { slot: 17, sampledAt: 7, tick: 27, generation: 2, yaw: 1, pitch: 0, state: [3, 4, 5, 1, 0, -6, 65] });
  assert.deepEqual(decodeRemotePoses(batch.slice(0, -1)), []);
  assert.deepEqual(decodeRemotePoses(encodeRemotePoses([checkpoint(18)], 0)), []);
  assert.deepEqual(decodeRemotePoses(encodeRemotePoses([{ ...checkpoint(0), yaw: NaN }], 0)), []);
});

test('a newer remote batch supersedes old batches but not local corrections or combat', () => {
  const seq = new MatchSequence();
  const event = seq.encode(Uint8Array.of(3, 0));
  const local = seq.encode(Uint8Array.of(MOVE_STATE, 0));
  const first = seq.encode(encodeRemotePoses([checkpoint(1)], 10));
  const second = seq.encode(encodeRemotePoses([checkpoint(1)], 60));
  assert.ok(seq.decode(second, false));
  assert.equal(seq.decode(first, false), null);
  assert.ok(seq.decode(local, false));
  assert.ok(seq.decode(event, false));
});

test('remote rendering matches the server rewind budget even when jitter inflates the buffer', () => {
  for (const rtt of [20, 100, 150, 220, 250]) for (const buffer of [28, 50, 120]) {
    const receipt = 1000 + rtt / 2;
    assert.equal(1000 - remoteViewDelay(rtt, buffer), receipt - shotRewind(receipt, rtt, 1000, buffer));
  }
  assert.equal(remoteViewDelay(undefined, 120), 28);
});
