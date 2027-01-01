// Match packets carried by WebTransport when configured and reachable, otherwise WebSocket.

export interface MatchTransport {
  onopen: (() => void) | null;
  /** Return true only when the early death notice was consumed. */
  onKillPreview?: (data: Uint8Array) => boolean;
  /** Whether this frame must be delivered reliably. */
  onmessage: ((data: Uint8Array, reliable: boolean, staleState?: boolean, killNotified?: boolean) => void) | null;
  onclose: ((reason: string) => void) | null;
  onerror: ((err: Error) => void) | null;
  readonly isOpen: boolean;
  /** Event frames must be delivered; replaceable state frames may be dropped under backpressure. */
  send(data: Uint8Array, reliable: boolean): void;
  close(): void;
}

export type MatchTransportFactory = () => MatchTransport;
