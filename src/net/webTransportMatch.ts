import { MatchSequence } from './matchSequence.ts';
import type { MatchTransport } from './matchTransport.ts';
import type { MatchSession } from './matchUdpLink.ts';
import { unpackDatagrams, decodeMatchControl, encodeMatchFrame, MAX_MATCH_PACKET, readMatchFrames } from './webTransportFrames.ts';

export interface MatchWebTransportSession {
  ready: Promise<void>;
  closed: Promise<WebTransportCloseInfo>;
  reliability?: 'pending' | 'reliable-only' | 'supports-unreliable';
  datagrams: Pick<WebTransportDatagramDuplexStream, 'readable' | 'writable' | 'maxDatagramSize'>;
  createBidirectionalStream(): Promise<Pick<WebTransportBidirectionalStream, 'readable' | 'writable'>>;
  close(info?: WebTransportCloseInfo): void;
}
export type MatchWebTransportFactory = (url: string) => MatchWebTransportSession;
export interface WebTransportMatchOptions { signal?: AbortSignal; timeoutMs?: number; create?: MatchWebTransportFactory }
const MAX_QUEUED_RELIABLE = 512 * 1024;

export class WebTransportMatch implements MatchTransport {
  onopen: (() => void) | null = null;
  onmessage: MatchTransport['onmessage'] = null;
  onKillPreview?: (data: Uint8Array) => boolean;
  private streamSequence = 0;
  private previews = new Set<number>();
  onclose: ((reason: string) => void) | null = null;
  onerror: ((error: Error) => void) | null = null;
  private ready = false;
  private done = false;
  private reliable: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private datagram: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private queuedBytes = 0;
  private sequence = new MatchSequence();
  private readonly session: MatchWebTransportSession;
  private constructor(session: MatchWebTransportSession) { this.session = session; }

  static async connect(endpoint: string, session: MatchSession, opts: WebTransportMatchOptions = {}): Promise<WebTransportMatch> {
    opts.signal?.throwIfAborted();
    if (!session.signalTicket) throw new Error('webtransport match: no battle ticket');
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('WebTransport endpoint must be HTTPS');
    url.searchParams.set('room', `${(session.uniqueRoomId >>> 0).toString(16)}-${(session.roomSeed >>> 0).toString(16)}`);
    url.searchParams.set('slot', String(session.slot));
    const create = opts.create ?? ((url: string) => new WebTransport(url));
    const transport = new WebTransportMatch(create(url.href));
    let cancel: (reason: Error) => void = () => {};
    const cancelled = new Promise<never>((_, reject) => { cancel = reject; });
    const abort = () => cancel(new Error('match start cancelled'));
    opts.signal?.addEventListener('abort', abort, { once: true });
    if (opts.signal?.aborted) abort();
    const timeout = () => cancel(new Error('WebTransport connection timed out'));
    let timer = setTimeout(timeout, opts.timeoutMs ?? 1500);
    const closed = transport.session.closed.then(info => {
      throw new Error(info.reason ?? 'WebTransport closed');
    });
    const setup = async (): Promise<WebTransportMatch> => {
      await transport.session.ready;
      if (transport.done) throw new Error('WebTransport closed');
      if (transport.session.reliability === 'reliable-only') throw new Error('WebTransport datagrams unavailable');
      // A live QUIC session may still need a retransmission for auth on lossy links.
      // Explicit deadlines still cover the entire attempt.
      if (opts.timeoutMs === undefined) {
        clearTimeout(timer);
        timer = setTimeout(timeout, 1500);
      }
      const stream = await transport.session.createBidirectionalStream();
      if (transport.done) throw new Error('WebTransport closed');
      transport.reliable = stream.writable.getWriter();
      transport.datagram = transport.session.datagrams.writable.getWriter();
      const frames = readMatchFrames(stream.readable);
      await transport.reliable.write(encodeMatchFrame({ kind: 'control', data: new TextEncoder().encode(JSON.stringify({ t: 'auth', ticket: session.signalTicket, protocol: 'pb-match-v2', remotePoses: true, killPreview: true, bundles: true })) }));
      const first = await frames.next();
      if (first.done || first.value.kind !== 'control') throw new Error('WebTransport authentication failed');
      const message = decodeMatchControl(first.value.data);
      if (message.t !== 'ready' || transport.done) throw new Error('WebTransport authentication refused');
      transport.ready = true;
      void transport.readReliable(frames);
      void transport.readDatagrams();
      return transport;
    };
    try {
      return await Promise.race([setup(), closed, cancelled]);
    } catch (error) {
      transport.close();
      throw error;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      void transport.session.closed.then(info => transport.finish(info.closeCode ? `${info.closeCode} ${info.reason ?? ''}` : info.reason ?? 'WebTransport closed'), error => transport.fail(error));
    }
  }

  get isOpen(): boolean { return this.ready && !this.done; }
  send(data: Uint8Array, reliable: boolean): void {
    if (!this.isOpen) return;
    if (data.length > MAX_MATCH_PACKET) { this.fail(new Error('match packet too large')); return; }
    const wire = this.sequence.encode(data);
    const datagram = this.datagram;
    if (!reliable && wire.length <= this.session.datagrams.maxDatagramSize && datagram) {
      if ((datagram.desiredSize ?? 0) <= 0) return;
      void datagram.write(wire).catch(error => this.fail(error));
      return;
    }
    // Oversized state uses the stream, but never builds a state backlog behind reliable events.
    if (!reliable && this.queuedBytes) return;
    const frame = encodeMatchFrame({ kind: 'packet', data: wire });
    if (this.queuedBytes + frame.length > MAX_QUEUED_RELIABLE) { this.fail(new Error('match reliable queue full')); return; }
    const writer = this.reliable;
    if (!writer) return;
    this.queuedBytes += frame.length;
    void writer.write(frame).catch(error => this.fail(error)).finally(() => { this.queuedBytes -= frame.length; });
  }

  private async readReliable(frames: AsyncGenerator<import('./webTransportFrames.ts').MatchStreamFrame>): Promise<void> {
    try {
      for await (const frame of frames) {
        if (this.done) return;
        if (frame.kind === 'packet') {
          const packet = this.sequence.decode(frame.data, true);
          if (!packet) continue;
          this.streamSequence = new DataView(frame.data.buffer, frame.data.byteOffset).getUint32(0);
          const notified = this.previews.delete(this.streamSequence);
          this.onmessage?.(packet.data, true, packet.staleState, notified);
        }
        else {
          const message = decodeMatchControl(frame.data);
          if (message.t !== 'close') throw new Error('unexpected match control');
          this.finish(`${message.code} ${message.reason}`); return;
        }
      }
      this.finish('WebTransport reliable stream ended');
    } catch (error) { this.fail(error); }
  }
  private async readDatagrams(): Promise<void> {
    const reader = this.session.datagrams.readable.getReader();
    try {
      while (!this.done) {
        const { done, value } = await reader.read();
        if (done) { this.finish('WebTransport datagrams ended'); return; }
        // Preview packets must not advance the ordinary datagram watermark.
        if (value.length >= 9 && value.length <= MAX_MATCH_PACKET + 8) {
          const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
          if (view.getUint32(0) === 0) {
            const id = view.getUint32(4);
            if (id === 0) {
              for (const wire of unpackDatagrams(value)) {
                const packet = this.sequence.decode(wire, false);
                if (!this.done && packet) this.onmessage?.(packet.data, false, packet.staleState);
              }
              continue;
            }
            if (id > this.streamSequence && !this.previews.has(id) && this.previews.size < 64 && !this.done) {
              if (this.onKillPreview?.(value.slice(8))) this.previews.add(id);
            }
            continue;
          }
        }
        const packet = this.sequence.decode(value, false);
        if (!this.done && packet) this.onmessage?.(packet.data, false, packet.staleState);
      }
    } catch (error) { this.fail(error); }
    finally { reader.releaseLock(); }
  }
  private fail(error: unknown): void {
    if (this.done) return;
    this.onerror?.(error instanceof Error ? error : new Error('WebTransport failed'));
    this.finish('WebTransport connection error');
  }
  private finish(reason: string): void {
    if (this.done) return;
    this.done = true; this.ready = false;
    this.session.close();
    this.onclose?.(reason);
  }
  close(): void { this.finish('closed'); }
}
