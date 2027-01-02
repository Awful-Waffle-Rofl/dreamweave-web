/**
 * DreamWeave Nav-to route feed v1: wire parser and request builder.
 * Golden bytes come from tests/fixtures/dreamweave-nav-route-v1-golden.hex, copied from the ACE contract doc
 * Docs/WebClient/nav-route-v1.md. This repo cannot read the ACE checkout at test time (separate repository), so the
 * fixture is pinned here and the reconciliation against the doc's golden lines is a manual step at each contract change.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  NAV_REQUEST, NAV_ROUTE, NAV_WIRE_VERSION, NavClearReason, NavOp, NavStepFlag, NavStepKind,
  buildNavRequestMessage, parseNavRoute,
} from '../packages/renderer/src/dreamweave/nav/navWire.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) GOLDEN[m[1]] = fromHex(m[2]);
}
const NOW = 0x65000000;

const u16 = (n: number): number[] => [n & 255, (n >>> 8) & 255];
const u32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const f32 = (n: number): number[] => Array.from(new Uint8Array(new Float32Array([n]).buffer));
const str = (s: string): number[] => { const b = Array.from(new TextEncoder().encode(s)); return [...u16(b.length), ...b]; };
const header = (kind: number, count: number, indicator = 1, current = 0, reason = 0): number[] =>
  [...u32(1), kind, indicator, ...u16(count), ...u32(NOW), current, reason, 0, 0];
const entryBody = (label: string, tail: number[] = []): number[] =>
  [0, 0, ...u32(0xa9b4001c), ...f32(1), ...f32(2), ...f32(3), ...u16(1), ...f32(4.5), ...u32(0), ...f32(0), ...f32(0), ...f32(0), ...str(label), ...tail];
const entry = (body: number[]): number[] => [...u16(body.length), ...body];

describe('nav v1: constants and enums', () => {
  it('opcodes, version and enum values match the contract', () => {
    expect(NAV_REQUEST).toBe(0x44570014);
    expect(NAV_ROUTE).toBe(0x44570015);
    expect(NAV_WIRE_VERSION).toBe(1);
    expect([NavStepKind.Walk, NavStepKind.Portal, NavStepKind.Talk, NavStepKind.Recall, NavStepKind.Gem]).toEqual([0, 1, 2, 3, 4]);
    expect([NavStepFlag.Locked, NavStepFlag.Indoor, NavStepFlag.NoWaypoint, NavStepFlag.ToIndoor]).toEqual([1, 2, 4, 8]);
    expect(NavClearReason.Disabled).toBe(8);
    expect(NavClearReason.Arrived).toBe(2);
    expect([NavOp.Subscribe, NavOp.Start, NavOp.Stop]).toEqual([0, 1, 2]);
  });
});

describe('nav v1: parse goldens', () => {
  it('parse_goldenSnapshot: every field of all three steps', () => {
    const r = parseNavRoute(GOLDEN.snapshot);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.msg).toEqual({
      kind: 'snapshot', indicator: 2, serverNowUnix: NOW, current: 1, reason: 0, requestId: 0,
      steps: [
        {
          kind: NavStepKind.Recall, flags: NavStepFlag.NoWaypoint | NavStepFlag.ToIndoor, cell: 0xa9b4001c, x: 100.5, y: 50.25, z: 12,
          realm: 1, distance: 0, toCell: 0x00070145, toX: 70, toY: -85, toZ: 0, label: 'Recall: /dn Drift Network', vias: [],
        },
        {
          kind: NavStepKind.Portal, flags: NavStepFlag.Indoor, cell: 0x00070145, x: 60, y: -80, z: 0,
          realm: 1, distance: 10, toCell: 0xa9b4001c, toX: 96, toY: 48, toZ: 12, label: 'Take Portal to Holtburg', vias: [],
        },
        {
          kind: NavStepKind.Walk, flags: 0, cell: 0xa9b4001c, x: 100.5, y: 50.25, z: 12,
          realm: 1, distance: 4.5, toCell: 0, toX: 0, toY: 0, toZ: 0, label: 'Walk to Pin 2', vias: [],
        },
      ],
    });
  });
  it('parse_goldenCleared / Disabled / Pending', () => {
    expect(parseNavRoute(GOLDEN.cleared_arrived)).toEqual({
      ok: true, msg: { kind: 'cleared', indicator: 0, serverNowUnix: NOW, current: 0, reason: NavClearReason.Arrived, requestId: 0, steps: [] },
    });
    expect(parseNavRoute(GOLDEN.disabled)).toEqual({
      ok: true, msg: { kind: 'disabled', indicator: 0, serverNowUnix: NOW, current: 0, reason: 0, requestId: 0, steps: [] },
    });
    expect(parseNavRoute(GOLDEN.pending)).toEqual({
      ok: true, msg: { kind: 'pending', indicator: 5, serverNowUnix: NOW, current: 0, reason: 0, requestId: 0, steps: [] },
    });
  });
});

describe('nav v1: parse edge cases', () => {
  it('parse_skipsUnknownEntryTail: an entryLength larger than the known fields is skipped', () => {
    const bytes = Uint8Array.from([...header(0, 2), ...entry(entryBody('a', [9, 9, 9])), ...entry(entryBody('b'))]);
    const r = parseNavRoute(bytes);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.msg.steps.map((s) => s.label)).toEqual(['a', 'b']);
  });
  it('parse_wrongVersion_isError: typed error, no throw', () => {
    const r = parseNavRoute(Uint8Array.from([...u32(2), 0, 0, 0, 0, ...u32(NOW), 0, 0, 0, 0]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.reason).toBe('version');
    const short = parseNavRoute(Uint8Array.from(u32(2)));
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.error.reason).toBe('version');
  });
  it('parse_truncated_isError: every prefix of the snapshot is a typed error, never a throw', () => {
    for (let n = 0; n < GOLDEN.snapshot.length; n++) expect(parseNavRoute(GOLDEN.snapshot.subarray(0, n)).ok).toBe(false);
  });
  it('parse_entriesOnNonSnapshot_areIgnored', () => {
    const bytes = Uint8Array.from([...header(2, 1), ...entry(entryBody('x'))]);
    const r = parseNavRoute(bytes);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.msg.steps).toEqual([]);
  });
  it('parse_badKindCountKindAndUtf8_areErrors', () => {
    const kind = parseNavRoute(Uint8Array.from(header(9, 0)));
    expect(!kind.ok && kind.error.reason).toBe('kind');
    const count = parseNavRoute(Uint8Array.from(header(0, 17)));
    expect(!count.ok && count.error.reason).toBe('count');
    const stepKind = entryBody('a');
    stepKind[0] = 5;
    const sk = parseNavRoute(Uint8Array.from([...header(0, 1), ...entry(stepKind)]));
    expect(!sk.ok && sk.error.reason).toBe('entry');
    const badUtf8 = entryBody('');
    badUtf8.splice(badUtf8.length - 2, 2, 1, 0, 0xff);
    const u = parseNavRoute(Uint8Array.from([...header(0, 1), ...entry(badUtf8)]));
    expect(!u.ok && u.error.reason).toBe('utf8');
  });
  it('parse_readsLabelsAsUtf8', () => {
    const CAFE = `Caf${String.fromCharCode(0xe9)} ${String.fromCodePoint(0x1f600)}`;
    const r = parseNavRoute(Uint8Array.from([...header(0, 1), ...entry(entryBody(CAFE))]));
    expect(r.ok && r.msg.steps[0].label).toBe(CAFE);
  });
});

describe('nav v1: request builder', () => {
  const body = (m: Uint8Array): Uint8Array => m.subarray(4);
  it('buildRequest_matchesGoldens: opcode then the documented body, byte for byte', () => {
    const sub = buildNavRequestMessage(NavOp.Subscribe, 0);
    expect(Array.from(sub.subarray(0, 4))).toEqual(u32(NAV_REQUEST));
    expect(Array.from(body(sub))).toEqual(Array.from(GOLDEN.req_subscribe));
    expect(Array.from(body(buildNavRequestMessage(NavOp.Start, 0)))).toEqual(Array.from(GOLDEN.req_start_quest));
    expect(Array.from(body(buildNavRequestMessage(NavOp.Stop, 0)))).toEqual(Array.from(GOLDEN.req_stop));
  });
  it('buildRequest_carriesIndicator; Subscribe forces 0', () => {
    expect(Array.from(body(buildNavRequestMessage(NavOp.Start, 3)))).toEqual([1, 0, 0, 0, 1, 3, 0, 0]);
    expect(Array.from(body(buildNavRequestMessage(NavOp.Subscribe, 4)))).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  });
});

describe('nav v1: the request id', () => {
  it('a Start carries it at request byte 6 and the answer echoes it at header byte 14', () => {
    const sent = buildNavRequestMessage(NavOp.Start, 2, 0x1234);
    expect(sent.subarray(4)).toEqual(GOLDEN.req_start_id);
    expect(parseNavRoute(GOLDEN.cleared_not_ready_id)).toEqual({
      ok: true, msg: { kind: 'cleared', indicator: 2, serverNowUnix: NOW, current: 0, reason: NavClearReason.NotReady, requestId: 0x1234, steps: [] },
    });
  });
  it('the two new clear reasons are 9 and 10', () => {
    expect([NavClearReason.NotReady, NavClearReason.TooSoon]).toEqual([9, 10]);
  });
});
