import type { MatchTransport } from './matchTransport.ts';
import type { MatchSession } from './matchUdpLink.ts';
import { ServerMatchTransport } from './serverMatch.ts';
import { WebTransportMatch, type MatchWebTransportFactory } from './webTransportMatch.ts';

export interface ConnectMatchOptions {
  signal?: AbortSignal;
  webTransportUrl?: string;
  webTransportTimeoutMs?: number;
  createWebTransport?: MatchWebTransportFactory;
  connectWebSocket?: (serverUrl: string, session: MatchSession, opts: { signal?: AbortSignal }) => Promise<MatchTransport>;
}

/** Select once during connect/reconnect. Never replay gameplay events onto a second active transport. */
export async function connectMatch(serverUrl: string, session: MatchSession, opts: ConnectMatchOptions = {}): Promise<MatchTransport> {
  opts.signal?.throwIfAborted();
  if (!session.signalTicket) throw new Error('server match: no battle ticket');
  const endpoint = opts.webTransportUrl ?? import.meta.env?.VITE_MATCH_WEBTRANSPORT_URL;
  const available = !!opts.createWebTransport || typeof globalThis.WebTransport === 'function';
  if (endpoint && available) {
    try {
      return await WebTransportMatch.connect(endpoint, session, { signal: opts.signal, timeoutMs: opts.webTransportTimeoutMs, create: opts.createWebTransport });
    } catch {
      // Feature presence does not prove that this browser/network can reach the HTTP/3 service.
      opts.signal?.throwIfAborted();
    }
  }
  opts.signal?.throwIfAborted();
  return (opts.connectWebSocket ?? ServerMatchTransport.connect)(serverUrl, session, { signal: opts.signal });
}
