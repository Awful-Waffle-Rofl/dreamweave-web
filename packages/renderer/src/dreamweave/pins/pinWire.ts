/**
 * DreamWeave world pins feed, v1 wire (browser side, no UI).
 *
 * The contract is frozen in the ACE repo at Docs/WebClient/pins-v1.md:
 *  - C2S 0x44570009 PinSubscribe: u32 version;
 *  - S2C 0x4457000A PinUpdate: a 12-byte header, then `count` length-prefixed entries;
 *  - C2S 0x4457000B PinRequest: a 22-byte fixed part plus a length-prefixed label.
 * The parse functions take the payload only (the opcode already consumed); the build functions include the opcode.
 *
 * The inbound payload is untrusted: every failure is a typed result, never a throw. Pure: no DOM, no network, no clock.
 * u32 values are UNSIGNED everywhere (`>>> 0`).
 */

export const PIN_SUBSCRIBE = 0x44570009;
export const PIN_UPDATE = 0x4457000a;
export const PIN_REQUEST = 0x4457000b;
export const PIN_WIRE_VERSION = 1;

export enum PinFlag { Quest = 1, Hidden = 2, Indoor = 4, OtherRealm = 8 }
export enum PinOp { SetHere = 1, SetTarget = 2, SetMap = 3, Clear = 4, Hide = 5, Unhide = 6, Rename = 7, ClearAllPlayer = 8 }

export interface PinEntry {
  /** 1 to 5. */
  slot: number;
  /** PinFlag bits. */
  flags: number;
  /** Unsigned 32-bit full cell id. */
  cellId: number;
  /** Landblock-local metres. */
  x: number;
  y: number;
  z: number;
  realmId: number;
  label: string;
  /** Indoor pins only: the server's best name for the dungeon, else empty. */
  place: string;
}
export interface PinUpdateMsg { kind: 'snapshot' | 'disabled'; serverNowUnix: number; entries: PinEntry[] }

export type PinWireErrorReason = 'too_short' | 'version' | 'kind' | 'count' | 'truncated' | 'entry' | 'utf8';
export interface PinWireError { reason: string; detail: string }
export type PinUpdateParse = { ok: true; msg: PinUpdateMsg } | { ok: false; error: PinWireError };

const HEADER_BYTES = 12;
/** slot, flags, cellId, x, y, z, realmId, two string length prefixes. */
const MIN_ENTRY_BYTES = 1 + 1 + 4 + 12 + 2 + 2 + 2;
const MAX_ENTRIES = 5;
const MAX_LABEL_BYTES = 32;

const bad = (reason: PinWireErrorReason, detail: string): { ok: false; error: PinWireError } => ({ ok: false, error: { reason, detail } });

/** Parses an S2C PinUpdate body (the bytes after the opcode). Never throws. */
export function parsePinUpdate(bytes: Uint8Array): PinUpdateParse {
  try {
    return parse(bytes);
  } catch (e) {
    return bad('entry', `unexpected: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function parse(bytes: Uint8Array): PinUpdateParse {
  if (!(bytes instanceof Uint8Array)) return bad('too_short', 'not a byte array');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The version is checked first whenever it is readable, so a future-version message shorter than the v1 header
  // still reports 'version' rather than 'too_short'.
  if (bytes.length >= 4) {
    const version = dv.getUint32(0, true);
    if (version !== PIN_WIRE_VERSION) return bad('version', `unsupported version ${version}`);
  }
  if (bytes.length < HEADER_BYTES) return bad('too_short', `header needs ${HEADER_BYTES} bytes`);
  const kindByte = dv.getUint8(4);
  const count = dv.getUint16(6, true);
  const serverNowUnix = dv.getUint32(8, true);
  if (kindByte === 2) return { ok: true, msg: { kind: 'disabled', serverNowUnix, entries: [] } };
  if (kindByte !== 0) return bad('kind', `unknown kind ${kindByte}`);
  if (count > MAX_ENTRIES) return bad('count', `count ${count} exceeds ${MAX_ENTRIES}`);

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const entries: PinEntry[] = [];
  let pos = HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    if (pos + 2 > bytes.length) return bad('truncated', `entry ${i}: missing length`);
    const len = dv.getUint16(pos, true);
    const start = pos + 2;
    const end = start + len;
    if (len < MIN_ENTRY_BYTES) return bad('entry', `entry ${i}: length ${len} below ${MIN_ENTRY_BYTES}`);
    if (end > bytes.length) return bad('truncated', `entry ${i}: needs ${len} bytes, ${bytes.length - start} remain`);
    const slot = dv.getUint8(start);
    if (slot < 1 || slot > MAX_ENTRIES) return bad('entry', `entry ${i}: slot ${slot} outside 1..${MAX_ENTRIES}`);
    const flags = dv.getUint8(start + 1);
    const cellId = dv.getUint32(start + 2, true) >>> 0;
    const x = dv.getFloat32(start + 6, true);
    const y = dv.getFloat32(start + 10, true);
    const z = dv.getFloat32(start + 14, true);
    const realmId = dv.getUint16(start + 18, true);
    let p = start + 20;
    const strs: string[] = [];
    for (let s = 0; s < 2; s++) {
      if (p + 2 > end) return bad('entry', `entry ${i}: string length exceeds entry`);
      const n = dv.getUint16(p, true);
      p += 2;
      if (p + n > end) return bad('entry', `entry ${i}: string exceeds entry`);
      try {
        strs.push(decoder.decode(bytes.subarray(p, p + n)));
      } catch {
        return bad('utf8', `entry ${i}: invalid UTF-8`);
      }
      p += n;
    }
    entries.push({ slot, flags, cellId, x, y, z, realmId, label: strs[0], place: strs[1] });
    pos = end; // skips any unknown trailing bytes inside the entry
  }
  return { ok: true, msg: { kind: 'snapshot', serverNowUnix, entries } };
}

/** The full C2S PinSubscribe message: opcode, then u32 version. */
export function buildPinSubscribeMessage(): Uint8Array {
  const b = new Uint8Array(8);
  const v = new DataView(b.buffer);
  v.setUint32(0, PIN_SUBSCRIBE, true);
  v.setUint32(4, PIN_WIRE_VERSION, true);
  return b;
}

/** Cuts a string to at most `max` UTF-8 bytes on a character boundary and returns its bytes. */
function truncateUtf8(s: string, max: number): Uint8Array {
  const enc = new TextEncoder();
  let out = '';
  let used = 0;
  for (const ch of s) {
    const n = enc.encode(ch).length;
    if (used + n > max) break;
    out += ch;
    used += n;
  }
  return enc.encode(out);
}

export interface PinRequestArgs { op: PinOp; slot?: number; targetGuid?: number; northSouth?: number; eastWest?: number; label?: string }

/** The full C2S PinRequest message: opcode, then version, op, slot, reserved, targetGuid, northSouth, eastWest, label. */
export function buildPinRequestMessage(req: PinRequestArgs): Uint8Array {
  const label = truncateUtf8(req.label ?? '', MAX_LABEL_BYTES);
  const b = new Uint8Array(4 + 22 + label.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, PIN_REQUEST, true);
  v.setUint32(4, PIN_WIRE_VERSION, true);
  v.setUint8(8, req.op);
  v.setUint8(9, (req.slot ?? 0) & 255);
  v.setUint16(10, 0, true);
  v.setUint32(12, (req.targetGuid ?? 0) >>> 0, true);
  v.setFloat32(16, req.northSouth ?? 0, true);
  v.setFloat32(20, req.eastWest ?? 0, true);
  v.setUint16(24, label.length, true);
  b.set(label, 26);
  return b;
}
