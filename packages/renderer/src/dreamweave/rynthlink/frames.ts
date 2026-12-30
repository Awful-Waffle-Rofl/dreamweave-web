/**
 * RynthLink frame bodies (the type byte and the length prefix belong to the transport). All numbers are
 * little-endian. No I/O. Decoding never throws: a body that cannot be read comes back as `malformed`.
 */
import { FRAME, MAX_FRAME_BYTES, type ActionOutcome, type Pose, type RynthFrame } from './contracts.js';

const utf8 = new TextEncoder();

/** A body of `size` bytes, filled by `write`. */
function body(size: number, write: (v: DataView) => void): Uint8Array {
  const out = new Uint8Array(size);
  write(new DataView(out.buffer));
  return out;
}

export function encodeHello(h: { token: string; client: string; account: string; capabilities: readonly string[] }): Uint8Array {
  return utf8.encode(JSON.stringify({ protocol: 1, token: h.token, client: h.client, account: h.account, capabilities: h.capabilities }));
}

export function encodePose(p: Pose): Uint8Array {
  return body(33, (v) => {
    v.setUint32(0, p.cell, true);
    [p.x, p.y, p.z, p.qw, p.qx, p.qy, p.qz].forEach((n, i) => v.setFloat32(4 + 4 * i, n, true));
    v.setUint8(32, p.onGround ? 1 : 0);
  });
}

export function encodeServerTime(t: number): Uint8Array {
  return body(8, (v) => v.setFloat64(0, t, true));
}

export function encodeCommand(line: string): Uint8Array {
  return utf8.encode(line);
}

export function encodeOwnAction(type: number, payload: Uint8Array): Uint8Array {
  const out = body(4 + payload.length, (v) => v.setUint32(0, type, true));
  out.set(payload, 4);
  return out;
}

export function encodeSelection(objectId: number): Uint8Array {
  return body(4, (v) => v.setUint32(0, objectId, true));
}

export function encodeActionResult(id: number, o: ActionOutcome): Uint8Array {
  return body(9, (v) => {
    v.setUint32(0, id, true);
    v.setUint8(4, o.status);
    v.setUint32(5, o.code, true);
  });
}

const isStrings = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string');

/** HELLO_ACK's JSON, or null when it is not the documented shape. `features` may be absent (a later draft added it). */
function helloAck(b: Uint8Array): RynthFrame | null {
  let json: unknown;
  try { json = JSON.parse(new TextDecoder().decode(b)); } catch { return null; }
  if (typeof json !== 'object' || json === null) return null;
  const { protocol, commandPrefixes, features = [] } = json as Record<string, unknown>;
  if (typeof protocol !== 'number' || !isStrings(commandPrefixes) || !isStrings(features)) return null;
  return { kind: 'helloAck', protocol, commandPrefixes, features };
}

export function decodeRynthFrame(type: number, b: Uint8Array): RynthFrame {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u32 = (o: number): number => v.getUint32(o, true);
  const f32 = (o: number): number => v.getFloat32(o, true);
  const bad: RynthFrame = {
    kind: 'malformed', type,
    // A tracked action keeps its id, so it can still be answered.
    id: type === FRAME.sendActionTracked && b.length >= 4 ? u32(0) : null,
  };
  if (b.length + 1 > MAX_FRAME_BYTES) return bad;
  switch (type) {
    case FRAME.helloAck:
      return helloAck(b) ?? bad;
    case FRAME.sendAction:
      // new Uint8Array, not slice: the payload must be a copy even when the body is a Node Buffer.
      return b.length < 4 ? bad : { kind: 'sendAction', id: null, type: u32(0), payload: new Uint8Array(b.subarray(4)) };
    case FRAME.sendActionTracked:
      return b.length < 8 ? bad : { kind: 'sendAction', id: u32(0), type: u32(4), payload: new Uint8Array(b.subarray(8)) };
    case FRAME.print:
      return b.length < 4 ? bad : { kind: 'print', chatType: u32(0), text: new TextDecoder().decode(b.subarray(4)) };
    case FRAME.key:
      return b.length < 6 ? bad : { kind: 'key', motion: u32(0), down: v.getUint8(4) !== 0, run: v.getUint8(5) !== 0 };
    case FRAME.autorun:
      return b.length < 1 ? bad : { kind: 'autorun', on: v.getUint8(0) !== 0 };
    case FRAME.stop:
      return { kind: 'stop' };
    case FRAME.face: {
      if (b.length < 4) return bad;
      const degrees = f32(0);
      return Number.isFinite(degrees) ? { kind: 'face', degrees } : bad;
    }
    case FRAME.jump: {
      if (b.length < 16) return bad;
      const [extent, vx, vy, vz] = [f32(0), f32(4), f32(8), f32(12)];
      if (![extent, vx, vy, vz].every(Number.isFinite)) return bad;
      return { kind: 'jump', extent: Math.min(1, Math.max(0, extent)), vx, vy, vz };
    }
    case FRAME.select:
      return b.length < 4 ? bad : { kind: 'select', objectId: u32(0) };
    case FRAME.uiTexture:
    case FRAME.uiFrame:
      return { kind: 'ui', type, body: b };
    case FRAME.draw3d:
      return { kind: 'draw3d', body: b };
    default:
      return { kind: 'unknown', type };
  }
}
