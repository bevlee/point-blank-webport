import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Http3Server, type WebTransportSession } from '@fails-components/webtransport';
import { admitMatchPeer, type MatchPeerLink } from './serverMatch.ts';
import { bundleDatagrams, encodeMatchFrame, readMatchFrames, killPreview } from '../../../src/net/webTransportFrames.ts';
import { encodeRemotePoses, MAX_REMOTE_POSES_BYTES } from '../../../src/net/remotePoses.ts';
import { MOVE_STATE, type MovementState } from '../../../src/net/movement.ts';
import { MovementQueue } from './movementQueue.ts';
import { MatchSequence } from '../../../src/net/matchSequence.ts';

interface ListenerOptions {
  host: string; port: number; certFile: string; keyFile: string;
  origins: readonly string[];
  log?: (message: string) => void;
}
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
function request(header: unknown, origins: readonly string[]): URL | null {
  if (!isRecord(header) || typeof header[':path'] !== 'string' || typeof header.origin !== 'string' || !origins.includes(header.origin)) return null;
  const url = URL.parse(header[':path'], 'https://match.invalid');
  return url?.pathname === '/match-wt' ? url : null;
}

export async function startWebTransportServer(options: ListenerOptions): Promise<{ close(): void; port: number }> {
  if (!options.origins.length) throw new Error('WebTransport requires explicit allowed origins');
  const server = new Http3Server({ host: options.host, port: options.port, secret: randomBytes(32).toString('hex'), cert: readFileSync(options.certFile, 'utf8'), privKey: readFileSync(options.keyFile, 'utf8'), defaultDatagramsReadableMode: 'bytes', maxConnections: 128 });
  server.setRequestCallback(async ({ header }: { header: unknown }) => ({ status: request(header, options.origins) ? 200 : 403, path: '/match-wt' }));
  const sessions = server.sessionStream('/match-wt').getReader();
  const active = new Set<WebTransportSession>();
  let stopped = false;
  const log = options.log ?? (() => {});
  const accept = async (): Promise<void> => {
    while (!stopped) {
      const next = await sessions.read();
      if (next.done) return;
      const session = next.value;
      const header: unknown = 'header' in session ? session.header : null;
      const url = request(header, options.origins);
      if (!url || active.size >= 128) { session.close({ closeCode: 1008, reason: 'refused' }); continue; }
      active.add(session);
      void serveSession(session, url, log).catch(error => log(`webtransport: ${error instanceof Error ? error.message : 'session failed'}`)).finally(() => active.delete(session));
    }
  };
  server.startServer();
  await server.ready;
  void accept().catch(error => { if (!stopped) log(`webtransport listener: ${String(error)}`); });
  // Mounted cert-manager files change on renewal. Reload without retaining private key material in logs.
  let cert = readFileSync(options.certFile, 'utf8');
  const renewal = setInterval(() => {
    try {
      const next = readFileSync(options.certFile, 'utf8');
      if (next !== cert) { server.updateCert(next, readFileSync(options.keyFile, 'utf8'), false); cert = next; }
    } catch { log('webtransport: certificate reload failed'); }
  }, 60000);
  renewal.unref();
  return { port: server.address()?.port ?? options.port, close() { stopped = true; clearInterval(renewal); for (const session of active) session.close({ closeCode: 1001, reason: 'server stopping' }); server.stopServer(); } };
}

async function serveSession(session: WebTransportSession, url: URL, log: (message: string) => void): Promise<void> {
  let rtt: number | undefined, sampling = false;
  async function sampleRtt() {
    if (sampling || done) return;
    sampling = true;
    try {
      const { smoothedRtt, estimatedSendRate } = await session.getStats();
      movement?.setSendRate(estimatedSendRate);
      if (Number.isFinite(smoothedRtt) && smoothedRtt > 0) rtt = smoothedRtt;
    } catch { /* Optional QUIC statistics may be unavailable during shutdown. */ }
    finally { sampling = false; }
  }
  let statsTimer: ReturnType<typeof setInterval> | undefined;
  const incoming = session.incomingBidirectionalStreams.getReader();
  let link: MatchPeerLink | null = null, done = false, queued = 0;
  let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let movement: MovementQueue | undefined;
  const sequence = new MatchSequence();
  const disconnect = (): void => {
    done = true;
    movement?.stop();
    link?.disconnect();
  };
  const close = (code: number, reason: string): void => {
    if (done) return;
    disconnect();
    const control = encodeMatchFrame({ kind: 'control', data: new TextEncoder().encode(JSON.stringify({ t: 'close', code, reason })) });
    const timer = setTimeout(() => session.close({ closeCode: code, reason: reason.slice(0, 120) }), 100);
    timer.unref();
    if (writer) void writer.write(control).then(() => { clearTimeout(timer); session.close({ closeCode: code, reason: reason.slice(0, 120) }); }, () => {});
    else { clearTimeout(timer); session.close({ closeCode: code, reason: reason.slice(0, 120) }); }
  };
  const timer = setTimeout(() => close(4005, 'NO_TICKET'), 5000); timer.unref();
  const completion = session.closed.then(disconnect, disconnect);
  try {
    await session.ready;
    const first = await incoming.read(); if (first.done || done) return;
    const streamWriter = first.value.writable.getWriter();
    writer = streamWriter;
    const frames = readMatchFrames(first.value.readable);
    const auth = await frames.next();
    if (auth.done || auth.value.kind !== 'control') { close(4005, 'BAD_TICKET'); return; }
    const claims: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(auth.value.data));
    if (!isRecord(claims) || claims.t !== 'auth' || claims.protocol !== 'pb-match-v2') { close(4005, 'BAD_PROTOCOL'); return; }
    if (done) return;
    const datagrams = session.datagrams.writable.getWriter();
    const snapshots = new MovementQueue(wire => datagrams.write(wire), () => close(1011, 'WRITE_FAILED'));
    movement = snapshots;
    // All visible poses are published synchronously in a simulation tick.
    // Coalesce catch-up ticks and retain one pending batch alongside the local correction.
    const remote = new Map<number, MovementState>();
    const limit = session.datagrams.maxDatagramSize;
    const bundle = claims.bundles === true && claims.remotePoses === true;
    let correction: Uint8Array | undefined;
    let scheduled = false;
    const scheduleFrame = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (done) return;
        const poses = remote.size ? sequence.encode(encodeRemotePoses([...remote.values()], performance.now())) : null;
        remote.clear();
        if (correction && poses && correction.length + poses.length + 12 <= limit) {
          snapshots.send(18, bundleDatagrams([correction, poses]));
        } else {
          if (correction) snapshots.send(correction[5], correction);
          if (poses) snapshots.send(18, poses);
        }
        correction = undefined;
      });
    };
    // Batch small presentation packets separately. Never hold reliable events,
    // clock replies or movement behind a presentation burst.
    let pending: Uint8Array[] = [], size = 8;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(flushTimer);
      flushTimer = undefined;
      if (!done && pending.length && (datagrams.desiredSize ?? 0) > 0)
        void datagrams.write(bundleDatagrams(pending)).catch(() => close(1011, 'WRITE_FAILED'));
      pending = [];
      size = 8;
    };
    const sendRemote = (state: MovementState): void => {
      if (done) return;
      scheduleFrame();
      remote.set(state.slot, state);
    };
    link = admitMatchPeer(url.searchParams.get('room') ?? '', Number(url.searchParams.get('slot')), claims.ticket, {
      sendRemote: claims.remotePoses === true && session.datagrams.maxDatagramSize >= MAX_REMOTE_POSES_BYTES + 4 ? sendRemote : undefined,
      kind: 'webtransport', rttMs: () => rtt,
      close,
      send(data, reliable, death) {
        if (done) return;
        const wire = sequence.encode(data);
        if (!reliable && wire.length <= session.datagrams.maxDatagramSize) {
          if (bundle && data[0] === MOVE_STATE && data[1] === Number(url.searchParams.get('slot'))) {
            correction = wire;
            scheduleFrame();
          } else if (data[0] === MOVE_STATE) snapshots.send(data[1], wire);
          else if (bundle && data[0] === 4 && wire.length + 10 <= limit) {
            if (size + 2 + wire.length > limit) flush();
            pending.push(wire);
            size += 2 + wire.length;
            flushTimer ??= setTimeout(flush, 32);
          }
          else if ((datagrams.desiredSize ?? 0) > 0) void datagrams.write(wire).catch(() => close(1011, 'WRITE_FAILED'));
          return;
        }
        if (!reliable && queued) return;
        const frame = encodeMatchFrame({ kind: 'packet', data: wire });
        if (queued + frame.length > 512 * 1024) { close(1008, 'SLOW_READER'); return; }
        // Send only the recipient's already-filtered death record. The ordered
        // stream still owns HP and supplies the kill if this datagram is lost.
        if (death && claims.killPreview === true && wire.length + 4 <= session.datagrams.maxDatagramSize) {
          void datagrams.write(killPreview(wire)).catch(() => {});
        }
        queued += frame.length;
        void streamWriter.write(frame).catch(() => close(1011, 'WRITE_FAILED')).finally(() => { queued -= frame.length; });
      },
    }, log);
    if (!link || done) return;
    clearTimeout(timer);
    void sampleRtt();
    statsTimer = setInterval(sampleRtt, 1000);
    await streamWriter.write(encodeMatchFrame({ kind: 'control', data: new TextEncoder().encode('{"t":"ready"}') }));
    const peer = link;
    const receive = (wire: Uint8Array, reliable: boolean): void => {
      if (done) return;
      const packet = sequence.decode(wire, reliable);
      if (packet) peer.receive(packet.data, packet.staleState);
    };
    const reliable = async (): Promise<void> => { for await (const frame of frames) { if (frame.kind !== 'packet') throw new Error('unexpected control'); receive(frame.data, true); } };
    const unreliable = async (): Promise<void> => {
      const reader = session.datagrams.readable.getReader();
      try { while (!done) { const next = await reader.read(); if (next.done) return; receive(next.value, false); } }
      finally { reader.releaseLock(); }
    };
    const extraStreams = async (): Promise<void> => { const extra = await incoming.read(); if (!extra.done) close(1008, 'EXTRA_STREAM'); };
    const extraUnidirectional = async (): Promise<void> => {
      const reader = session.incomingUnidirectionalStreams.getReader();
      try { const next = await reader.read(); if (!next.done) close(1008, 'EXTRA_STREAM'); }
      finally { reader.releaseLock(); }
    };
    await Promise.race([reliable(), unreliable(), extraStreams(), extraUnidirectional(), completion]);
  } catch { close(1008, 'INVALID_MATCH_DATA'); }
  finally { clearInterval(statsTimer); clearTimeout(timer); close(1000, 'closed'); await completion; incoming.releaseLock(); }
}
