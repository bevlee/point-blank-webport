/** PB WebTransport v1: u32 big-endian length, then kind (0 = JSON control, 1 = match packet) and payload. */
// A zero transport sequence is reserved. Prefixing an existing reliable wire
// packet with it makes the preview unambiguous without changing legacy frames.
export function killPreview(wire: Uint8Array): Uint8Array {
  const copy = new Uint8Array(4 + wire.length);
  copy.set(wire, 4);
  return copy;
}

export const MAX_MATCH_PACKET = 8192;
export const MAX_STREAM_FRAME = MAX_MATCH_PACKET + 5;
export type MatchStreamFrame = { kind: 'control'; data: Uint8Array } | { kind: 'packet'; data: Uint8Array };

export function encodeMatchFrame(frame: MatchStreamFrame): Uint8Array {
  if (frame.data.length > MAX_MATCH_PACKET + (frame.kind === 'packet' ? 4 : 0)) throw new Error('match frame too large');
  const bytes = new Uint8Array(frame.data.length + 5);
  new DataView(bytes.buffer).setUint32(0, frame.data.length + 1);
  bytes[4] = frame.kind === 'control' ? 0 : 1;
  bytes.set(frame.data, 5);
  return bytes;
}

export async function* readMatchFrames(stream: ReadableStream<Uint8Array>): AsyncGenerator<MatchStreamFrame> {
  const reader = stream.getReader();
  const header = new Uint8Array(4);
  let headerBytes = 0, payload: Uint8Array | null = null, payloadBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        if (headerBytes || payload) throw new Error('truncated match frame');
        return;
      }
      let offset = 0;
      while (offset < chunk.value.length) {
        if (!payload) {
          const n = Math.min(4 - headerBytes, chunk.value.length - offset);
          header.set(chunk.value.subarray(offset, offset + n), headerBytes);
          offset += n; headerBytes += n;
          if (headerBytes !== 4) continue;
          const size = new DataView(header.buffer).getUint32(0);
          if (size < 1 || size > MAX_STREAM_FRAME) throw new Error('invalid match frame size');
          payload = new Uint8Array(size); payloadBytes = 0; headerBytes = 0;
        }
        const n = Math.min(payload.length - payloadBytes, chunk.value.length - offset);
        payload.set(chunk.value.subarray(offset, offset + n), payloadBytes);
        offset += n; payloadBytes += n;
        if (payloadBytes === payload.length) {
          const kind = payload[0], data = payload.slice(1);
          payload = null; payloadBytes = 0;
          if (kind !== 0 && kind !== 1) throw new Error('invalid match frame kind');
          yield { kind: kind === 0 ? 'control' : 'packet', data };
        }
      }
    }
  } finally { reader.releaseLock(); }
}

export type MatchControl = { t: 'ready' } | { t: 'close'; code: number; reason: string };
export function decodeMatchControl(bytes: Uint8Array): MatchControl {
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (typeof value !== 'object' || value === null || !('t' in value)) throw new Error('invalid match control');
  if (value.t === 'ready') return { t: 'ready' };
  if (value.t === 'close' && 'code' in value && Number.isInteger(value.code) && typeof value.code === 'number' && 'reason' in value && typeof value.reason === 'string') return { t: 'close', code: value.code, reason: value.reason };
  throw new Error('invalid match control');
}

// Zero sequence + zero preview id marks a bundle of independently sequenced
// datagrams. A lost bundle never blocks the next frame.
export function bundleDatagrams(packets: readonly Uint8Array[]): Uint8Array {
  if (packets.length === 1) return packets[0];
  const out = new Uint8Array(8 + packets.reduce((n, p) => n + 2 + p.length, 0));
  const view = new DataView(out.buffer);
  let at = 8;
  for (const packet of packets) {
    view.setUint16(at, packet.length);
    out.set(packet, at + 2);
    at += 2 + packet.length;
  }
  return out;
}

export function unpackDatagrams(data: Uint8Array): Uint8Array[] {
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  const packets: Uint8Array[] = [];
  for (let at = 8; at < data.length;) {
    if (at + 2 > data.length) return [];
    const n = view.getUint16(at);
    at += 2;
    if (n < 5 || at + n > data.length || !view.getUint32(at)) return [];
    packets.push(data.subarray(at, at + n));
    at += n;
  }
  return packets;
}
