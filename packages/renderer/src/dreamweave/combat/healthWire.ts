/**
 * DreamWeave health feed, v1 wire (browser side, no UI).
 *
 * The contract is frozen in the ACE repo at Docs/WebClient/health-feed-v1.md:
 *  - C2S 0x44570018 HealthSubscribe: u32 version, u32 flags (0);
 *  - S2C 0x44570019 HealthUpdate: a 12-byte header (u32 version, u8 kind, u8 + u16 reserved, u32 count), then
 *    `count` entries of u32 guid, u8 percent (0 to 100).
 * All integers are little-endian. This module takes the payload only (the opcode is already consumed).
 *
 * The payload is untrusted: every failure is a typed result, never a throw. Pure: no DOM, no network, no clock.
 * Guids are UNSIGNED 32-bit (`>>> 0`).
 */
import { buildOpcodeMessage } from '../quests/feedMessage.js';

export const HEALTH_SUBSCRIBE = 0x44570018;
export const HEALTH_UPDATE = 0x44570019;
export const HEALTH_FEED_VERSION = 1;

const HEADER_BYTES = 12;
const ENTRY_BYTES = 5;

export type HealthUpdateKind = 'snapshot' | 'delta' | 'disabled';
export interface HealthWireEntry { guid: number; percent: number }
export interface HealthUpdate { version: 1; kind: HealthUpdateKind; entries: HealthWireEntry[] }
export type HealthParseErrorReason = 'too_short' | 'version' | 'kind' | 'truncated' | 'entry';
export type HealthParse = { ok: true; msg: HealthUpdate } | { ok: false; error: { reason: HealthParseErrorReason; detail: string } };

const KINDS: HealthUpdateKind[] = ['snapshot', 'delta', 'disabled'];
const bad = (reason: HealthParseErrorReason, detail: string): { ok: false; error: { reason: HealthParseErrorReason; detail: string } } =>
  ({ ok: false, error: { reason, detail } });

/** The C2S body (without the opcode): u32 version, u32 flags 0, little-endian. */
export function buildHealthSubscribe(version = HEALTH_FEED_VERSION): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setUint32(0, version >>> 0, true);
  return b;
}

/** The whole C2S game message: opcode then body. */
export function buildHealthSubscribeMessage(version = HEALTH_FEED_VERSION): Uint8Array {
  return buildOpcodeMessage(HEALTH_SUBSCRIBE, buildHealthSubscribe(version));
}

/** Parses an S2C HealthUpdate body (the bytes after the opcode). Never throws. */
export function parseHealthUpdate(bytes: Uint8Array): HealthParse {
  try {
    return parse(bytes);
  } catch (e) {
    return bad('entry', `unexpected: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function parse(bytes: Uint8Array): HealthParse {
  if (!(bytes instanceof Uint8Array)) return bad('too_short', 'not a byte array');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 4) {
    const version = dv.getUint32(0, true);
    if (version !== HEALTH_FEED_VERSION) return bad('version', `unsupported version ${version}`);
  }
  if (bytes.length < HEADER_BYTES) return bad('too_short', `header needs ${HEADER_BYTES} bytes`);
  const kind = KINDS[dv.getUint8(4)];
  if (!kind) return bad('kind', `unknown kind ${dv.getUint8(4)}`);
  if (kind === 'disabled') return { ok: true, msg: { version: 1, kind, entries: [] } };
  const count = dv.getUint32(8, true);
  // Checked before anything is built: a huge count cannot allocate ahead of the bytes.
  if (count * ENTRY_BYTES > bytes.length - HEADER_BYTES) return bad('truncated', `${count} entries need ${count * ENTRY_BYTES} bytes, ${bytes.length - HEADER_BYTES} remain`);

  const entries: HealthWireEntry[] = [];
  for (let i = 0, pos = HEADER_BYTES; i < count; i++, pos += ENTRY_BYTES) {
    const percent = dv.getUint8(pos + 4);
    if (percent > 100) return bad('entry', `entry ${i}: percent ${percent}`);
    entries.push({ guid: dv.getUint32(pos, true) >>> 0, percent });
  }
  return { ok: true, msg: { version: 1, kind, entries } };
}
