/**
 * DreamWeave health feed v1 wire. The goldens are the three samples of the frozen contract (ACE
 * Docs/WebClient/health-feed-v1.md), copied verbatim into tests/fixtures.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  HEALTH_SUBSCRIBE, HEALTH_UPDATE, buildHealthSubscribe, buildHealthSubscribeMessage, parseHealthUpdate, type HealthUpdate,
} from '../packages/renderer/src/dreamweave/combat/healthWire.js';

const hex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));
const G = Object.fromEntries(readFileSync(fileURLToPath(new URL('./fixtures/dreamweave-health-feed-v1-golden.hex', import.meta.url)), 'utf8')
  .trim().split('\n').map((l) => { const [k, v] = l.split(': '); return [k, hex(v)]; })) as Record<string, Uint8Array>;

const ok = (b: Uint8Array): HealthUpdate => { const r = parseHealthUpdate(b); if (!r.ok) throw new Error(r.error.reason); return r.msg; };
const reason = (b: Uint8Array): string => { const r = parseHealthUpdate(b); return r.ok ? 'ok' : r.error.reason; };

describe('health feed v1 wire', () => {
  it('opcodes and subscribe bytes', () => {
    expect([HEALTH_SUBSCRIBE, HEALTH_UPDATE]).toEqual([0x44570018, 0x44570019]);
    expect([...buildHealthSubscribe()]).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect([...buildHealthSubscribeMessage()]).toEqual([0x18, 0, 0x57, 0x44, 1, 0, 0, 0, 0, 0, 0, 0]);
  });
  it('golden snapshot', () => expect(ok(G.snapshot)).toEqual({ version: 1, kind: 'snapshot', entries: [
    { guid: 0x50000001, percent: 75 }, { guid: 0x50000002, percent: 40 }] }));
  it('golden delta back to full', () => expect(ok(G.delta_full)).toEqual({ version: 1, kind: 'delta', entries: [{ guid: 0x50000001, percent: 100 }] }));
  it('golden disabled; Disabled ignores count and any entries', () => {
    expect(ok(G.disabled)).toEqual({ version: 1, kind: 'disabled', entries: [] });
    expect(ok(hex('010000000200000003000000ffffffff')).entries).toEqual([]);
  });
  it('guids are unsigned', () => expect(ok(hex('010000000100000001000000feffffff32')).entries[0].guid).toBe(0xfffffffe));
  it('parses a payload that sits at an offset in its buffer', () => {
    const b = new Uint8Array(G.snapshot.length + 3);
    b.set(G.snapshot, 3);
    expect(ok(b.subarray(3)).entries).toHaveLength(2);
  });
  it('every truncation of the golden snapshot is a typed failure, never a throw', () => {
    for (let n = 0; n < G.snapshot.length; n++) expect(reason(G.snapshot.subarray(0, n)), String(n)).not.toBe('ok');
    expect(reason(G.snapshot.subarray(0, 11))).toBe('too_short');
    expect(reason(G.snapshot.subarray(0, G.snapshot.length - 1))).toBe('truncated');
    expect(reason(hex('0100000000000000ffffffff'))).toBe('truncated'); // a huge count builds nothing
  });
  it('bad version, kind, percent and input', () => {
    expect(reason(hex('020000000000000000000000'))).toBe('version');
    expect(reason(hex('010000000300000000000000'))).toBe('kind');
    expect(reason(hex('01000000000000000100000001000050' + '65'))).toBe('entry');
    expect(reason(null as unknown as Uint8Array)).toBe('too_short');
  });
});
