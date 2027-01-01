import { MOVE_STATE } from '../movement.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { MatchSequence } from '../matchSequence.ts';
import { connectMatch } from '../connectMatch.ts';
import { WebTransportMatch, type MatchWebTransportSession } from '../webTransportMatch.ts';
import { killPreview, encodeMatchFrame, readMatchFrames, decodeMatchControl, MAX_STREAM_FRAME } from '../webTransportFrames.ts';
import type { MatchSession } from '../matchUdpLink.ts';
import type { MatchTransport } from '../matchTransport.ts';

const session: MatchSession = { uniqueRoomId: 1, roomSeed: 2, slot: 3, accountId: 4, signalTicket: 'battle-ticket' };
const control = (data: unknown) => encodeMatchFrame({ kind: 'control', data: new TextEncoder().encode(JSON.stringify(data)) });
class Endpoint implements MatchWebTransportSession {
  ready: Promise<void> = Promise.resolve();
  reliability: 'supports-unreliable' | 'reliable-only' = 'supports-unreliable';
  closed: Promise<WebTransportCloseInfo>;
  closes = 0;
  writes: Uint8Array[] = [];
  reply: unknown = { t: 'ready' };
  sentDatagrams: Uint8Array[] = [];
  private resolveClosed: (value: WebTransportCloseInfo) => void = () => {};
  push: (bytes: Uint8Array) => void = () => {};
  pushDatagram: (bytes: Uint8Array) => void = () => {};
  private end: () => void = () => {};
  private endDatagrams: () => void = () => {};
  stream = {
    readable: new ReadableStream<Uint8Array>({ start: c => { this.push = bytes => c.enqueue(bytes); this.end = () => c.close(); } }),
    writable: new WritableStream<Uint8Array>({ write: bytes => {
      this.writes.push(bytes);
      if (bytes[4] === 0) this.push(control(this.reply));
    } }),
  };
  datagrams = {
    maxDatagramSize: 1200,
    readable: new ReadableStream<Uint8Array>({ start: c => { this.pushDatagram = bytes => c.enqueue(bytes); this.endDatagrams = () => c.close(); } }),
    writable: new WritableStream<Uint8Array>({ write: bytes => { this.sentDatagrams.push(bytes); } }),
  };
  constructor() { this.closed = new Promise(resolve => { this.resolveClosed = resolve; }); }
  async createBidirectionalStream() { return this.stream; }
  close(): void { if (this.closes++) return; this.end(); this.endDatagrams(); this.resolveClosed({ reason: 'closed' }); }
}
const fallback = (): MatchTransport => ({ onopen: null, onclose: null, onerror: null, onmessage: null, isOpen: true, send() {}, close() {} });

test('framing handles byte-by-byte reads, combined packets and rejects malformed boundaries', async () => {
  const a = encodeMatchFrame({ kind: 'packet', data: new Uint8Array([65, 3]) });
  const b = control({ t: 'ready' });
  const stream = new ReadableStream<Uint8Array>({ start(c) { for (const byte of a) c.enqueue(new Uint8Array([byte])); c.enqueue(b); c.close(); } });
  const frames = [];
  for await (const frame of readMatchFrames(stream)) frames.push(frame);
  assert.deepEqual(frames[0], { kind: 'packet', data: new Uint8Array([65, 3]) });
  assert.deepEqual(decodeMatchControl(frames[1].data), { t: 'ready' });
  for (const bytes of [new Uint8Array([0, 0]), new Uint8Array([0, 0, 0, 0]), new Uint8Array([0, 0, 0, 1, 7])]) {
    await assert.rejects(async () => { for await (const _ of readMatchFrames(new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }))) {} });
  }
  const oversized = new Uint8Array(4); new DataView(oversized.buffer).setUint32(0, MAX_STREAM_FRAME + 1);
  await assert.rejects(async () => { for await (const _ of readMatchFrames(new ReadableStream({ start(c) { c.enqueue(oversized); c.close(); } }))) {} }, /size/);
});

test('authenticates before open and routes reliable events and replaceable datagrams separately', async () => {
  const peer = new Endpoint(); let connectedUrl = '';
  const transport = await WebTransportMatch.connect('https://match.example/wt', session, { create: url => { connectedUrl = url; return peer; } });
  try {
    assert.equal(transport.isOpen, true);
    assert.equal(new URL(connectedUrl).searchParams.get('room'), '1-2');
    assert.equal(new URL(connectedUrl).searchParams.get('slot'), '3');
    assert.equal(connectedUrl.includes('battle-ticket'), false);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(peer.writes[0].subarray(5))), { t: 'auth', ticket: 'battle-ticket', protocol: 'pb-match-v2', remotePoses: true, killPreview: true, bundles: true });
    transport.send(new Uint8Array([1, 2]), false);
    transport.send(new Uint8Array([3, 4]), true);
    await setImmediate();
    const receiver = new MatchSequence();
    assert.deepEqual(receiver.decode(peer.sentDatagrams[0], false)?.data, new Uint8Array([1, 2]));
    assert.deepEqual(receiver.decode(peer.writes[1].subarray(5), true)?.data, new Uint8Array([3, 4]));
    const messages: { data: number[]; reliable: boolean }[] = [];
    transport.onmessage = (data, reliable) => messages.push({ data: [...data], reliable });
    const sender = new MatchSequence();
    peer.push(encodeMatchFrame({ kind: 'packet', data: sender.encode(new Uint8Array([5, 6])) })); peer.pushDatagram(sender.encode(new Uint8Array([7, 8])));
    await setImmediate();
    assert.ok(messages.some(m => m.reliable && m.data.join() === '5,6'));
    assert.ok(messages.some(m => !m.reliable && m.data.join() === '7,8'));
    transport.send(new Uint8Array(1300), false); await setImmediate();
    assert.equal(peer.sentDatagrams.length, 1);
    assert.equal(peer.writes[2].length, 1309);
    let why = ''; transport.onclose = value => { why = value; };
    peer.push(control({ t: 'close', code: 4004, reason: 'NOT_IN_MATCH' })); await setImmediate();
    assert.equal(why, '4004 NOT_IN_MATCH'); assert.equal(transport.isOpen, false);
  } finally { transport.close(); }
});

test('no endpoint leaves existing WebSocket behavior untouched', async () => {
  const expected = fallback(); let attempts = 0;
  assert.equal(await connectMatch('wss://game.example', session, { createWebTransport: () => { attempts++; return new Endpoint(); }, connectWebSocket: async () => expected }), expected);
  assert.equal(attempts, 0);
});

test('successful configured WebTransport does not create a second connection', async () => {
  const peer = new Endpoint(); let sockets = 0;
  const t = await connectMatch('wss://game.example', session, { webTransportUrl: 'https://match.example/wt', createWebTransport: () => peer, connectWebSocket: async () => { sockets++; return fallback(); } });
  assert.ok(t instanceof WebTransportMatch); assert.equal(sockets, 0); t.close();
});

test('failed construction, reliable-only session and timeout automatically fall back', async () => {
  for (const kind of ['throw', 'reliable-only', 'timeout']) {
    const peer = new Endpoint(), expected = fallback();
    if (kind === 'reliable-only') peer.reliability = 'reliable-only';
    if (kind === 'timeout') peer.ready = new Promise(() => {});
    const t = await connectMatch('wss://game.example', session, { webTransportUrl: 'https://match.example/wt', webTransportTimeoutMs: 5, createWebTransport: () => { if (kind === 'throw') throw new Error('blocked'); return peer; }, connectWebSocket: async () => expected });
    assert.equal(t, expected); if (kind !== 'throw') assert.ok(peer.closes > 0);
  }
});

test('cancelled attempts close WebTransport without opening a fallback; missing tickets never connect', async () => {
  const controller = new AbortController(), peer = new Endpoint(); peer.ready = new Promise(() => {}); let sockets = 0;
  const p = connectMatch('wss://game.example', session, { signal: controller.signal, webTransportUrl: 'https://match.example/wt', createWebTransport: () => peer, connectWebSocket: async () => { sockets++; return fallback(); } });
  controller.abort(); await assert.rejects(p); assert.ok(peer.closes > 0); assert.equal(sockets, 0);
  await assert.rejects(connectMatch('wss://game.example', { ...session, signalTicket: undefined }, { connectWebSocket: async () => { sockets++; return fallback(); } }), /ticket/);
  assert.equal(sockets, 0);
});


test('refused or malformed authentication closes the attempt before fallback', async () => {
  for (const reply of [{ t: 'close', code: 4005, reason: 'BAD_TICKET' }, { t: 'unexpected' }]) {
    const peer = new Endpoint(); peer.reply = reply; const expected = fallback();
    const result = await connectMatch('wss://game.example', session, { webTransportUrl: 'https://match.example/wt', createWebTransport: () => peer, connectWebSocket: async () => { assert.ok(peer.closes > 0); return expected; } });
    assert.equal(result, expected);
  }
});

test('malformed authenticated stream reports failure and closes exactly once', async () => {
  const peer = new Endpoint(), transport = await WebTransportMatch.connect('https://match.example/wt', session, { create: () => peer });
  const reasons: string[] = [], errors: Error[] = [];
  transport.onclose = why => reasons.push(why); transport.onerror = error => errors.push(error);
  peer.push(new Uint8Array([0, 0, 0, 1, 9])); await setImmediate();
  assert.equal(transport.isOpen, false); assert.equal(errors.length, 1); assert.equal(reasons.length, 1); assert.equal(peer.closes, 1);
});

test('missing browser API and invalid HTTPS configuration use WebSocket without asking the player', async () => {
  const expected = fallback();
  if (typeof globalThis.WebTransport !== 'function') assert.equal(await connectMatch('wss://game.example', session, { webTransportUrl: 'https://match.example/wt', connectWebSocket: async () => expected }), expected);
  let created = false;
  assert.equal(await connectMatch('wss://game.example', session, { webTransportUrl: 'http://match.example/wt', createWebTransport: () => { created = true; return new Endpoint(); }, connectWebSocket: async () => expected }), expected);
  assert.equal(created, false);
});


test('late state is dropped while late reliable events survive with stale-state metadata', () => {
  const sender = new MatchSequence(), receiver = new MatchSequence();
  const event = sender.encode(new Uint8Array([10]));
  const oldState = sender.encode(new Uint8Array([20]));
  const newState = sender.encode(new Uint8Array([30]));
  assert.deepEqual(receiver.decode(newState, false), { data: new Uint8Array([30]), staleState: false });
  assert.equal(receiver.decode(oldState, false), null);
  assert.deepEqual(receiver.decode(event, true), { data: new Uint8Array([10]), staleState: true });
  assert.equal(receiver.decode(event, true), null);
  assert.equal(receiver.decode(newState, false), null);
});

test('reordered movement snapshots supersede only snapshots of the same player', () => {
  const sender = new MatchSequence(), receiver = new MatchSequence();
  const snapshot = (slot: number) => sender.encode(Uint8Array.of(MOVE_STATE, slot));
  const old = snapshot(0), current = snapshot(0), other = snapshot(15);
  assert.ok(receiver.decode(other, false));
  assert.ok(receiver.decode(current, false));
  assert.equal(receiver.decode(old, false), null);
  assert.equal(receiver.decode(other, false), null);
  assert.equal(receiver.decode(snapshot(18), false), null);
});

test('kill previews never suppress ordered state, duplicate notifications or unrelated datagrams', async () => {
  const peer = new Endpoint();
  const transport = await WebTransportMatch.connect('https://match.example/wt', session, { create: () => peer });
  const seq = new MatchSequence();
  const messages: number[] = [], kills: number[] = [];
  transport.onKillPreview = data => {
    if (data[1] === 4) return false; // Not yet visible. Let the stream retry.
    kills.push(data[1]);
    return true;
  };
  transport.onmessage = (data, reliable, _stale, notified) => {
    messages.push(data[1]);
    if (reliable && !notified) kills.push(data[1]);
  };
  try {
    const state = seq.encode(Uint8Array.of(121, 0));
    const first = seq.encode(Uint8Array.of(121, 1));
    const second = seq.encode(Uint8Array.of(121, 2));
    const third = seq.encode(Uint8Array.of(121, 3));
    const fourth = seq.encode(Uint8Array.of(121, 4));
    for (const packet of [second, first, first, fourth]) peer.pushDatagram(killPreview(packet));
    peer.pushDatagram(state);
    await setImmediate();
    assert.deepEqual(kills, [2, 1]);
    assert.deepEqual(messages, [0]);
    for (const data of [first, second, third, fourth]) peer.push(encodeMatchFrame({ kind: 'packet', data }));
    await setImmediate();
    peer.pushDatagram(killPreview(third));
    await setImmediate();
    assert.deepEqual(kills, [2, 1, 3, 4]);
    assert.deepEqual(messages, [0, 1, 2, 3, 4]);
  } finally { transport.close(); }
});

test('a bundled correction and remote poses retain separate sequence checks', async () => {
  const { bundleDatagrams, unpackDatagrams } = await import('../webTransportFrames.ts');
  const { REMOTE_POSES } = await import('../remotePoses.ts');
  const peer = new Endpoint(), transport = await WebTransportMatch.connect('https://match.example/wt', session, { create: () => peer });
  const sender = new MatchSequence(), seen: number[] = [];
  transport.onmessage = bytes => seen.push(bytes[0]);
  const frame = bundleDatagrams([sender.encode(Uint8Array.of(MOVE_STATE, 3)), sender.encode(Uint8Array.of(REMOTE_POSES))]);
  assert.deepEqual(unpackDatagrams(frame.slice(0,-1)), []);
  peer.pushDatagram(frame);
  peer.pushDatagram(frame);
  await setImmediate();
  assert.deepEqual(seen, [MOVE_STATE, REMOTE_POSES]);
  transport.close();
});
