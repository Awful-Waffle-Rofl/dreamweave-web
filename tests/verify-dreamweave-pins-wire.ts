/**
 * DreamWeave world pins feed v1: wire parser and request builder.
 * Golden bytes come from tests/fixtures/dreamweave-pins-v1-golden.hex (copied from the ACE contract doc).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PIN_REQUEST, PIN_SUBSCRIBE, PIN_UPDATE, PIN_WIRE_VERSION, PinFlag, PinOp,
  buildPinRequestMessage, buildPinSubscribeMessage, parsePinUpdate,
} from '../packages/renderer/src/dreamweave/pins/pinWire.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-pins-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) GOLDEN[m[1]] = fromHex(m[2]);
}
const NOW = 1795000000;

const u16 = (n: number): number[] => [n & 255, (n >>> 8) & 255];
const u32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const f32 = (n: number): number[] => Array.from(new Uint8Array(new Float32Array([n]).buffer));
const str = (s: string): number[] => { const b = Array.from(new TextEncoder().encode(s)); return [...u16(b.length), ...b]; };
const header = (kind: number, count: number): number[] => [...u32(1), kind, 0, ...u16(count), ...u32(NOW)];
const entryBody = (slot: number, label: string, tail: number[] = []): number[] =>
  [slot, 0, ...u32(0xa9b40022), ...f32(1), ...f32(2), ...f32(3), ...u16(0), ...str(label), ...str(''), ...tail];
const entry = (body: number[]): number[] => [...u16(body.length), ...body];

describe('pins v1: constants and subscribe', () => {
  it('opcodes, version and the subscribe message', () => {
    expect(PIN_SUBSCRIBE).toBe(0x44570009);
    expect(PIN_UPDATE).toBe(0x4457000a);
    expect(PIN_REQUEST).toBe(0x4457000b);
    expect(PIN_WIRE_VERSION).toBe(1);
    expect(Array.from(buildPinSubscribeMessage())).toEqual([0x09, 0x00, 0x57, 0x44, 1, 0, 0, 0]);
  });
});

describe('pins v1: parse', () => {
  it('parse_goldenSnapshot: every field of both entries', () => {
    const r = parsePinUpdate(GOLDEN.snapshot);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.msg.kind).toBe('snapshot');
    expect(r.msg.serverNowUnix).toBe(NOW);
    expect(r.msg.entries).toEqual([
      { slot: 1, flags: 0, cellId: 0xa9b40022, x: 84.5, y: 102.25, z: 20, realmId: 0, label: 'Hub', place: '' },
      {
        slot: 3, flags: PinFlag.Quest | PinFlag.Hidden | PinFlag.Indoor, cellId: 0x01ab0105, x: 12, y: -3.5, z: 6,
        realmId: 1, label: 'Cairn', place: 'Mite Maze',
      },
    ]);
  });
  it('parse_goldenDisabled: no entries', () => {
    const r = parsePinUpdate(GOLDEN.disabled);
    expect(r).toEqual({ ok: true, msg: { kind: 'disabled', serverNowUnix: NOW, entries: [] } });
  });
  it('parse_skipsUnknownEntryTail: unknown trailing entry bytes are skipped', () => {
    const bytes = Uint8Array.from([...header(0, 2), ...entry(entryBody(1, 'a', [9, 9, 9])), ...entry(entryBody(2, 'b'))]);
    const r = parsePinUpdate(bytes);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.msg.entries.map((e) => [e.slot, e.label])).toEqual([[1, 'a'], [2, 'b']]);
  });
  it('parse_wrongVersion_isError: typed error, no throw', () => {
    const bytes = Uint8Array.from([...u32(2), 0, 0, 0, 0, ...u32(NOW)]);
    const r = parsePinUpdate(bytes);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.reason).toBe('version');
    const short = parsePinUpdate(Uint8Array.from(u32(2)));
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.error.reason).toBe('version');
  });
  it('parse_truncated_isError: every prefix of the snapshot is a typed error, never a throw', () => {
    for (let n = 0; n < GOLDEN.snapshot.length; n++) {
      const r = parsePinUpdate(GOLDEN.snapshot.subarray(0, n));
      expect(r.ok).toBe(false);
    }
  });
  it('parse_slotOutOfRange_isEntryError', () => {
    for (const slot of [0, 6, 255]) {
      const r = parsePinUpdate(Uint8Array.from([...header(0, 1), ...entry(entryBody(slot, 'a'))]));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.reason).toBe('entry');
    }
  });
  it('parse_badKindAndCount_areErrors', () => {
    const kind = parsePinUpdate(Uint8Array.from(header(1, 0)));
    expect(kind.ok).toBe(false);
    if (!kind.ok) expect(kind.error.reason).toBe('kind');
    const count = parsePinUpdate(Uint8Array.from(header(0, 6)));
    expect(count.ok).toBe(false);
    if (!count.ok) expect(count.error.reason).toBe('count');
  });
});

describe('pins v1: PinRequest builder', () => {
  const body = (op: number, slot: number, guid: number, ns: number, ew: number, label: string): number[] =>
    [...u32(PIN_REQUEST), ...u32(1), op, slot, 0, 0, ...u32(guid), ...f32(ns), ...f32(ew), ...str(label)];

  it('buildRequest_matchesServerLayout: every op, byte for byte', () => {
    const cases: Array<[PinOp, Parameters<typeof buildPinRequestMessage>[0], number[]]> = [
      [PinOp.SetHere, { op: PinOp.SetHere, label: 'Home' }, body(1, 0, 0, 0, 0, 'Home')],
      [PinOp.SetTarget, { op: PinOp.SetTarget, targetGuid: 0x80001234, label: 'Foe' }, body(2, 0, 0x80001234, 0, 0, 'Foe')],
      [PinOp.SetMap, { op: PinOp.SetMap, northSouth: 12.5, eastWest: -33.25, label: 'Map' }, body(3, 0, 0, 12.5, -33.25, 'Map')],
      [PinOp.Clear, { op: PinOp.Clear, slot: 4 }, body(4, 4, 0, 0, 0, '')],
      [PinOp.Hide, { op: PinOp.Hide, slot: 2 }, body(5, 2, 0, 0, 0, '')],
      [PinOp.Unhide, { op: PinOp.Unhide, slot: 5 }, body(6, 5, 0, 0, 0, '')],
      [PinOp.Rename, { op: PinOp.Rename, slot: 3, label: 'New' }, body(7, 3, 0, 0, 0, 'New')],
      [PinOp.ClearAllPlayer, { op: PinOp.ClearAllPlayer }, body(8, 0, 0, 0, 0, '')],
    ];
    for (const [, req, expected] of cases) expect(Array.from(buildPinRequestMessage(req))).toEqual(expected);
  });
  it('buildRequest_truncatesLabelOnCharBoundary', () => {
    // 10 x 3-byte characters = 30 bytes, plus a 4-byte emoji would reach 34: cut before the emoji, never mid-character.
    const label = '€'.repeat(10) + '\u{1F600}';
    const msg = buildPinRequestMessage({ op: PinOp.SetHere, label });
    const len = msg[24] | (msg[25] << 8);
    expect(len).toBe(30);
    expect(msg.length).toBe(4 + 22 + 30);
    expect(new TextDecoder('utf-8', { fatal: true }).decode(msg.subarray(26))).toBe('€'.repeat(10));
    // 11 x 3-byte characters = 33 bytes: the 11th would end at 33, past the 32 cap, so the cut is at 30.
    const m2 = buildPinRequestMessage({ op: PinOp.SetHere, label: '€'.repeat(11) });
    expect(m2[24] | (m2[25] << 8)).toBe(30);
    // longer ASCII is cut to 32 bytes
    const m3 = buildPinRequestMessage({ op: PinOp.SetHere, label: 'x'.repeat(40) });
    expect(m3[24] | (m3[25] << 8)).toBe(32);
    // exactly 32 bytes stays 32
    const m4 = buildPinRequestMessage({ op: PinOp.SetHere, label: 'x'.repeat(32) });
    expect(m4[24] | (m4[25] << 8)).toBe(32);
    // 31 + a 2-byte character would be 33: the character is dropped, leaving 31
    const m5 = buildPinRequestMessage({ op: PinOp.SetHere, label: 'x'.repeat(31) + '\u00e9' });
    expect(m5[24] | (m5[25] << 8)).toBe(31);
  });
});
