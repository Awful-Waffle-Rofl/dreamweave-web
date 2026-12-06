/**
 * DreamWeave debuff feed v1: wire parser. Golden bytes come from tests/fixtures/dreamweave-debuff-feed-v1-golden.hex
 * (copied from the ACE contract doc Docs/WebClient/debuff-feed-v1.md).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEBUFF_SUBSCRIBE, DEBUFF_UPDATE, buildDebuffSubscribe, buildDebuffSubscribeMessage, parseDebuffUpdate,
  type DebuffUpdate,
} from '../packages/renderer/src/dreamweave/combat/debuffWire.js';

const hex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const G: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-debuff-feed-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) G[m[1]] = hex(m[2]);
}
const ok = (b: Uint8Array): DebuffUpdate => {
  const r = parseDebuffUpdate(b);
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};
const reason = (b: unknown): string => {
  const r = parseDebuffUpdate(b as Uint8Array);
  return r.ok ? 'ok' : r.error.reason;
};
const u32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const header = (version: number, kind: number, count: number): number[] => [...u32(version), kind, 0, 0, 0, ...u32(count)];
const f32 = (x: number): number[] => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, x, true);
  return [...b];
};

describe('debuff feed v1 wire', () => {
  it('constants and subscribe', () => {
    expect(DEBUFF_SUBSCRIBE).toBe(0x44570012);
    expect(DEBUFF_UPDATE).toBe(0x44570013);
    expect([...buildDebuffSubscribe()]).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect([...buildDebuffSubscribeMessage()]).toEqual([0x12, 0, 0x57, 0x44, 1, 0, 0, 0, 0, 0, 0, 0]);
  });
  it('golden snapshot', () => expect(ok(G.snapshot)).toEqual({ version: 1, kind: 'snapshot', entries: [
    { guid: 0x50000001, spells: [{ spellId: 1234, remainingSeconds: 30 }, { spellId: 5000, remainingSeconds: 12.5 }] },
    { guid: 0x50000002, spells: [{ spellId: 2, remainingSeconds: -1 }] }] }));
  it('golden delta clear', () => expect(ok(G.delta_clear)).toEqual({ version: 1, kind: 'delta', entries: [{ guid: 0x50000001, spells: [] }] }));
  it('golden disabled; Disabled ignores count and any entries', () => {
    expect(ok(G.disabled).entries).toEqual([]);
    expect(ok(hex('010000000200000003000000ffffffff')).kind).toBe('disabled');
  });
  it('accepts what the contract allows: n = 300 spells, and more than 4096 entries', () => {
    const spells: number[] = [];
    for (let i = 0; i < 300; i++) spells.push(...u32(1000 + i), ...f32(-1));
    const one = ok(Uint8Array.from([...header(1, 0, 1), ...u32(7), 300 & 255, 300 >> 8, ...spells]));
    expect(one.entries[0].spells).toHaveLength(300);
    expect(one.entries[0].spells[299]).toEqual({ spellId: 1299, remainingSeconds: -1 });
    const many: number[] = [...header(1, 0, 5000)];
    for (let i = 0; i < 5000; i++) many.push(...u32(i + 1), 0, 0);
    expect(ok(Uint8Array.from(many)).entries).toHaveLength(5000);
  });

  it('typed errors, never throws', () => {
    expect(reason(Uint8Array.from(header(2, 0, 0)))).toBe('version');
    expect(reason(Uint8Array.from(header(1, 0, 0).slice(0, 11)))).toBe('too_short');
    expect(reason(Uint8Array.from(header(1, 3, 0)))).toBe('kind');
    expect(reason(Uint8Array.from(header(1, 0, 4097)))).toBe('truncated'); // no bound but the bytes themselves
    expect(reason(Uint8Array.from([...header(1, 0, 1), ...u32(1), 1, 1]))).toBe('truncated'); // n = 257 with no spell bytes
    for (let n = 12; n <= 47; n++) expect(reason(G.snapshot.slice(0, n))).not.toBe('ok');
    expect(reason(G.snapshot)).toBe('ok');
    expect(reason([1, 2, 3])).toBe('too_short');
    expect(reason(null)).toBe('too_short');
  });
  it('a guid with the top bit set stays unsigned; a view with byteOffset parses the same', () => {
    const body = Uint8Array.from([...header(1, 0, 1), ...u32(0xdeadbeef), 1, 0, ...u32(7), ...f32(1.5)]);
    expect(ok(body).entries[0].guid).toBe(0xdeadbeef);
    const padded = new Uint8Array(body.length + 5);
    padded.set(body, 3);
    expect(ok(padded.subarray(3, 3 + body.length))).toEqual(ok(body));
  });
  it('f32 NaN and -5 parse through unchanged (the store decides)', () => {
    const body = Uint8Array.from([...header(1, 0, 1), ...u32(9), 2, 0, ...u32(1), ...f32(NaN), ...u32(2), ...f32(-5)]);
    const sp = ok(body).entries[0].spells;
    expect(Number.isNaN(sp[0].remainingSeconds)).toBe(true);
    expect(sp[1].remainingSeconds).toBe(-5);
  });
});
