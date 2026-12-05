/**
 * DreamWeave debuff feed, v1 wire (browser side, no UI).
 *
 * The contract is frozen in the ACE repo at Docs/WebClient/debuff-feed-v1.md:
 *  - C2S 0x44570012 DebuffSubscribe: u32 version, u32 flags (0);
 *  - S2C 0x44570013 DebuffUpdate: a 12-byte header (u32 version, u8 kind, u8 + u16 reserved, u32 count), then
 *    `count` entries of u32 guid, u16 n, n x (u32 spellId, f32 remainingSeconds). Entries have no length prefix.
 * All integers and floats are little-endian. This module takes the payload only (the opcode is already consumed).
 *
 * The payload is untrusted: every failure is a typed result, never a throw. Pure: no DOM, no network, no clock.
 * Guids are UNSIGNED 32-bit (`>>> 0`). remainingSeconds is passed through unchanged (NaN, negatives included).
 */
import { buildOpcodeMessage } from '../quests/feedMessage.js';

export const DEBUFF_SUBSCRIBE = 0x44570012;
export const DEBUFF_UPDATE = 0x44570013;
export const DEBUFF_FEED_VERSION = 1;

const HEADER_BYTES = 12;
const ENTRY_HEAD_BYTES = 6;
const SPELL_BYTES = 8;
const MAX_ENTRIES = 4096;
const MAX_SPELLS = 256;

export type DebuffUpdateKind = 'snapshot' | 'delta' | 'disabled';
export interface DebuffWireEntry { guid: number; spells: { spellId: number; remainingSeconds: number }[] }
export interface DebuffUpdate { version: 1; kind: DebuffUpdateKind; entries: DebuffWireEntry[] }
export type DebuffParseErrorReason = 'too_short' | 'version' | 'kind' | 'count' | 'truncated' | 'entry';
export type DebuffParse = { ok: true; msg: DebuffUpdate } | { ok: false; error: { reason: DebuffParseErrorReason; detail: string } };

const KINDS: DebuffUpdateKind[] = ['snapshot', 'delta', 'disabled'];
const bad = (reason: DebuffParseErrorReason, detail: string): { ok: false; error: { reason: DebuffParseErrorReason; detail: string } } =>
  ({ ok: false, error: { reason, detail } });

/** The C2S body (without the opcode): u32 version, u32 flags 0, little-endian. */
export function buildDebuffSubscribe(version = DEBUFF_FEED_VERSION): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setUint32(0, version >>> 0, true);
  return b;
}

/** The whole C2S game message: opcode then body. */
export function buildDebuffSubscribeMessage(version = DEBUFF_FEED_VERSION): Uint8Array {
  return buildOpcodeMessage(DEBUFF_SUBSCRIBE, buildDebuffSubscribe(version));
}

/** Parses an S2C DebuffUpdate body (the bytes after the opcode). Never throws. */
export function parseDebuffUpdate(bytes: Uint8Array): DebuffParse {
  try {
    return parse(bytes);
  } catch (e) {
    return bad('entry', `unexpected: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function parse(bytes: Uint8Array): DebuffParse {
  if (!(bytes instanceof Uint8Array)) return bad('too_short', 'not a byte array');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 4) {
    const version = dv.getUint32(0, true);
    if (version !== DEBUFF_FEED_VERSION) return bad('version', `unsupported version ${version}`);
  }
  if (bytes.length < HEADER_BYTES) return bad('too_short', `header needs ${HEADER_BYTES} bytes`);
  const kind = KINDS[dv.getUint8(4)];
  if (!kind) return bad('kind', `unknown kind ${dv.getUint8(4)}`);
  if (kind === 'disabled') return { ok: true, msg: { version: 1, kind, entries: [] } };
  const count = dv.getUint32(8, true);
  if (count > MAX_ENTRIES) return bad('count', `count ${count} exceeds ${MAX_ENTRIES}`);

  const entries: DebuffWireEntry[] = [];
  let pos = HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    if (pos + ENTRY_HEAD_BYTES > bytes.length) return bad('truncated', `entry ${i}: missing guid or spell count`);
    const guid = dv.getUint32(pos, true) >>> 0;
    const n = dv.getUint16(pos + 4, true);
    if (n > MAX_SPELLS) return bad('entry', `entry ${i}: ${n} spells exceeds ${MAX_SPELLS}`);
    pos += ENTRY_HEAD_BYTES;
    if (pos + n * SPELL_BYTES > bytes.length) return bad('truncated', `entry ${i}: needs ${n * SPELL_BYTES} spell bytes, ${bytes.length - pos} remain`);
    const spells: DebuffWireEntry['spells'] = [];
    for (let s = 0; s < n; s++) {
      spells.push({ spellId: dv.getUint32(pos, true) >>> 0, remainingSeconds: dv.getFloat32(pos + 4, true) });
      pos += SPELL_BYTES;
    }
    entries.push({ guid, spells });
  }
  return { ok: true, msg: { version: 1, kind, entries } };
}
