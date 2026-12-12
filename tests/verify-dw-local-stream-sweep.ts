/**
 * tools/dw-local-stream-sweep.ts's pure parts (tools/lib/dw-local-stream-sweep-lib.ts): the route, the argument rules, the page probe, aggregation and the
 * pass / fail rule. No browser and no network.
 *
 * The probe is page-side source, so it is run for real against fake windows (node:vm), and the key format it reads is pinned against the SHIPPED
 * store's own: a numeric FileKey from DatStore's `fileKey` must come out as the `<dat>:<8 hex>` string `noteMiss` writes into `__missTrace`, or the
 * sweep would compare two spellings of the same file and call everything stuck (or nothing stuck).
 */
import { describe, expect, it } from 'vitest';
import { runInNewContext } from 'node:vm';
import { fileKey } from '../packages/renderer/src/dat/streaming/DatStore.js';
import {
  DEFAULT_STOP_NAMES, EXIT_INCONCLUSIVE, EXIT_OK, EXIT_RUN_FAILED, EXIT_STUCK, MAX_KEYS_LISTED, MISS_PROBE_JS, MISS_TRACE_INIT_JS, STOP_CATALOG,
  aggregateMisses, callerOf, judge, keyList, localStreamParam, missType, normalizeProbe, parseSweepArgs, resolveStops, resolvedOf, runDirName, shotName, stuckOf,
  validateRouteJson,
  type FinalRecord, type RawMiss, type StopRecord, type UnresolvedSample,
} from '../tools/lib/dw-local-stream-sweep-lib.js';
import { runSelftest } from '../tools/lib/dw-local-stream-sweep-selftest.js';

const key = (dat: string, id: number): string => `${dat}:${(id >>> 0).toString(16).padStart(8, '0')}`;
const miss = (k: string, stack = 'Error\n    at DatStore.noteMiss (http://localhost:3000/src/DatStore.ts:1:1)\n    at paint (http://localhost:3000/src/ui/Thing.ts:5:5)'): RawMiss => ({ key: k, at: 1, stack });
const unres = (keys: string[] | null, count?: number): UnresolvedSample => (keys ? { source: 'fn', keys, count: keys.length } : count === undefined ? { source: 'none', keys: null, count: null } : { source: 'count', keys: null, count });

function stopRec(name: string, o: { stuck?: number | null; source?: StopRecord['unresolved']['source']; misses?: number; error?: string | null; consoleErrors?: number } = {}): StopRecord {
  const total = o.misses ?? 0;
  return {
    name, kind: 'teleport', cmd: '@telepoi X', startedAt: '2026-01-01T00:00:00.000Z', settleMs: 1000, early: null,
    misses: { total, unique: total, byType: {}, byCaller: [] }, resolved: { count: total, exact: true },
    unresolved: { source: o.source ?? 'fn', atSettle: o.stuck ?? 0, stuck: o.stuck === undefined ? 0 : o.stuck, basis: o.stuck === null ? 'none' : 'keys', keys: [], keysTruncated: false, byType: {} },
    consoleErrors: { count: o.consoleErrors ?? 0, first: [] }, screenshot: null, error: o.error ?? null,
  };
}
const OPT = { localStream: true, maxUnresolved: 0, failOnConsoleErrors: false };
const runProbe = (win: Record<string, unknown>) => normalizeProbe(runInNewContext(MISS_PROBE_JS, { window: win }));

describe('route', () => {
  it('the default route is the documented stops in order, each with a known teleport or panel shape', () => {
    const r = resolveStops(undefined);
    expect(r.error).toBeUndefined();
    expect(r.stops!.map((s) => s.name)).toEqual([...DEFAULT_STOP_NAMES]);
    expect(DEFAULT_STOP_NAMES).toEqual(['arrival', 'town', 'inventory', 'spellbook', 'landscape', 'dungeon-entry', 'dungeon-cell-b', 'dungeon-cell-c', 'portal-transit', 'town-2']);
    for (const s of r.stops!) {
      if (s.kind === 'teleport') expect(validateRouteJson({ stops: [{ name: s.name, kind: 'teleport', cmd: s.cmd, settleMs: s.settleMs }] }).error).toBeUndefined();
      if (s.kind === 'panel') { expect(s.open).toContain('toggle'); expect(s.close).toContain('toggle'); }
    }
    expect(STOP_CATALOG['portal-transit'].earlyMs).toBeLessThan(STOP_CATALOG['portal-transit'].settleMs);
  });

  it('--stops: order kept, @ms overrides one stop, a default settle overrides the rest', () => {
    const r = resolveStops('landscape,town@30000', 8000);
    expect(r.stops!.map((s) => [s.name, s.settleMs])).toEqual([['landscape', 8000], ['town', 30000]]);
  });

  it.each([
    ['nowhere', /unknown stop "nowhere"/],
    ['town,town', /listed twice/],
    ['town@abc', /not a whole number/],
    ['town@100', /outside 500\.\.300000/],
    ['town,,landscape', /empty item/],
  ])('--stops %s is refused', (spec, re) => {
    expect(resolveStops(spec).error).toMatch(re);
  });

  it('a route file: valid stops pass, bad names, kinds, commands and early times are refused', () => {
    const ok = validateRouteJson({ stops: [{ name: 'a', kind: 'here', settleMs: 1000 }, { name: 'b', kind: 'teleport', cmd: '@teleloc 0x8602023A [60 -20 0.005] 1 0 0 0', settleMs: 5000, earlyMs: 1000 }, { name: 'c', kind: 'panel', open: '1', close: '2', settleMs: 1000 }] });
    expect(ok.error).toBeUndefined();
    expect(ok.stops).toHaveLength(3);
    const bad = (s: unknown): string | undefined => validateRouteJson({ stops: [s] }).error;
    expect(validateRouteJson({ stops: [] }).error).toMatch(/at least one/);
    expect(validateRouteJson(null).error).toMatch(/must be/);
    expect(bad({ name: 'bad name', kind: 'here', settleMs: 1000 })).toMatch(/name/);
    expect(bad({ name: 'a', kind: 'walk', settleMs: 1000 })).toMatch(/kind/);
    expect(bad({ name: 'a', kind: 'here', settleMs: 10 })).toMatch(/settleMs/);
    expect(bad({ name: 'a', kind: 'teleport', cmd: '@kill me', settleMs: 1000 })).toMatch(/cmd/);
    expect(bad({ name: 'a', kind: 'teleport', cmd: '@telepoi Holtburg', settleMs: 1000, earlyMs: 1000 })).toMatch(/earlyMs/);
    expect(bad({ name: 'a', kind: 'panel', open: 'x', settleMs: 1000 })).toMatch(/open.*close/);
    expect(validateRouteJson({ stops: [{ name: 'a', kind: 'here', settleMs: 1000 }, { name: 'a', kind: 'here', settleMs: 1000 }] }).error).toMatch(/twice/);
  });
});

describe('arguments', () => {
  it('defaults: local stream on, threshold 0, the default route, screenshots on', () => {
    const r = parseSweepArgs([]);
    expect(r.error).toBeUndefined();
    expect(r.opts).toMatchObject({ localStream: true, maxUnresolved: 0, recheckMs: 4000, finalSettleMs: 10_000, screenshots: true, selftest: false, clean: false, routeFile: null });
    expect(r.opts!.stops.map((s) => s.name)).toEqual([...DEFAULT_STOP_NAMES]);
  });

  it('--local-stream accepts 0 and 1 in both spellings and nothing else; the URL param follows', () => {
    expect(parseSweepArgs(['--local-stream=0']).opts!.localStream).toBe(false);
    expect(parseSweepArgs(['--local-stream', '0']).opts!.localStream).toBe(false);
    expect(parseSweepArgs(['--local-stream', '1']).opts!.localStream).toBe(true);
    expect(parseSweepArgs(['--local-stream', 'yes']).error).toMatch(/0 or 1/);
    expect(localStreamParam(true)).toEqual(['localStream', '1']);
    expect(localStreamParam(false)).toEqual(['localStream', '0']);
  });

  it('numbers, labels, flags and the game-session --param pass-through', () => {
    const r = parseSweepArgs(['--max-unresolved', '3', '--recheck-ms=0', '--label', 'run-1', '--selftest', '--clean', '--no-screenshots', '--fail-on-console-errors', '--param', 'x=1', '--settle-ms', '9000', '--stops', 'town']);
    expect(r.error).toBeUndefined();
    expect(r.opts).toMatchObject({ maxUnresolved: 3, recheckMs: 0, label: 'run-1', selftest: true, clean: true, screenshots: false, failOnConsoleErrors: true });
    expect(r.opts!.stops).toEqual([{ ...STOP_CATALOG.town, settleMs: 9000 }]);
  });

  it.each([
    [['--max-unresolved', '-1'], /whole number/],
    [['--max-unresolved'], /needs a value/],
    [['--label', '../x'], /label/],
    [['--bogus'], /unknown flag/],
    [['town'], /unexpected argument/],
    [['--stops', 'town', '--route', 'r.json'], /exclusive/],
    [['--selftest=1'], /no value/],
    [['--settle-ms', '10'], /whole number/],
  ])('%j is refused', (args, re) => {
    expect(parseSweepArgs(args as string[]).error).toMatch(re);
  });

  it('--route leaves the stops to the tool (it reads the file) and records the path', () => {
    const r = parseSweepArgs(['--route', 'r.json']);
    expect(r.opts!.routeFile).toBe('r.json');
    expect(r.opts!.stops).toEqual([]);
  });

  it('run folder and screenshot names', () => {
    const d = new Date('2026-12-12T10:11:12.345Z');
    expect(runDirName('', true, d)).toBe('ls-on-2026-12-12T10-11-12-345Z');
    expect(runDirName('', false, d)).toBe('ls-off-2026-12-12T10-11-12-345Z');
    expect(runDirName('x', true, d)).toBe('x-2026-12-12T10-11-12-345Z');
    expect(shotName(0, 'arrival')).toBe('01-arrival.png');
    expect(shotName(9, 'town-2')).toBe('10-town-2.png');
  });
});

describe('page probe (run for real against fake windows)', () => {
  it('drains __missTrace in place, so a store holding the array keeps pushing onto the same one', () => {
    const trace = [{ key: key('portal', 0x06000001), at: 5, stack: 'Error' }, { key: key('cell', 0x86020115), at: 6, stack: 'Error' }];
    const win = { __missTrace: trace } as Record<string, unknown>;
    const p = runProbe(win);
    expect(p.traceInstalled).toBe(true);
    expect(p.trace.map((m) => m.key)).toEqual([key('portal', 0x06000001), key('cell', 0x86020115)]);
    expect(win.__missTrace).toBe(trace);
    expect(trace).toHaveLength(0);
    expect(runProbe(win).trace).toEqual([]);
  });

  it('the init script creates the hook once and never replaces an existing one', () => {
    const w: Record<string, unknown> = {};
    runInNewContext(MISS_TRACE_INIT_JS, { window: w });
    const made = w.__missTrace;
    expect(Array.isArray(made)).toBe(true);
    runInNewContext(MISS_TRACE_INIT_JS, { window: w });
    expect(w.__missTrace).toBe(made);
  });

  it('source 1: __missUnresolved() wins over the store', () => {
    const p = runProbe({ __missTrace: [], __missUnresolved: () => [key('portal', 0x0a000001)], __datStream: { store: { missedKeys: new Set([fileKey('cell', 1)]), stats: { unresolvedMisses: 9 } } } });
    expect(p.unresolved).toEqual({ source: 'fn', keys: [key('portal', 0x0a000001)], count: 1 });
    expect(p.storePresent).toBe(true);
  });

  it("source 2: the shipped store's numeric FileKeys come out in the spelling noteMiss writes into the trace", () => {
    const dats = ['portal', 'cell', 'local', 'highres'] as const;
    const ids = [0x0a0004cd, 0x86020115, 0x86020000 + 0xfffe, 0xffffffff, 0x00000001];
    const keys = dats.flatMap((d) => ids.map((id) => fileKey(d, id)));
    const p = runProbe({ __missTrace: [], __datStream: { store: { missedKeys: new Set(keys), stats: { unresolvedMisses: 0 } } } });
    expect(p.unresolved.source).toBe('private-set');
    // noteMiss: `${dat}:${id.toString(16).padStart(8, '0')}`
    expect(p.unresolved.keys).toEqual(dats.flatMap((d) => ids.map((id) => key(d, id))));
  });

  it('source 3: a stats count only; source 4: nothing readable', () => {
    expect(runProbe({ __missTrace: [], __datStream: { store: { stats: { unresolvedMisses: 4 } } } }).unresolved).toEqual({ source: 'count', keys: null, count: 4 });
    expect(runProbe({ __missTrace: [] }).unresolved).toEqual({ source: 'none', keys: null, count: null });
    const bare = runProbe({});
    expect(bare.traceInstalled).toBe(false);
    expect(bare.storePresent).toBe(false);
  });

  it('a throwing page provider never throws out of the probe', () => {
    const p = runProbe({ __missTrace: [], __missUnresolved: () => { throw new Error('boom'); } });
    expect(p.unresolved.source).toBe('none');
  });

  it('normalizeProbe survives null, junk and truncated results', () => {
    for (const raw of [null, undefined, 3, 'x', {}, { trace: 'no', unresolved: 7 }, { unresolved: { source: 'fn', keys: 'nope' } }]) {
      const p = normalizeProbe(raw);
      expect(p.trace).toEqual([]);
      expect(['none', 'fn']).toContain(p.unresolved.source);
    }
    expect(normalizeProbe({ trace: [{ key: 'a:00000001' }, null, { at: 1 }] }).trace).toHaveLength(1);
    expect(normalizeProbe({ unresolved: { source: 'count', count: -5 } }).unresolved.count).toBe(0);
  });
});

describe('aggregation', () => {
  it('types: the high byte for portal / highres / local, info vs envcell for cell, unknown for junk', () => {
    expect(missType(key('portal', 0x0a0004cd))).toBe('portal:0a');
    expect(missType(key('highres', 0x06001234))).toBe('highres:06');
    expect(missType(key('local', 0x23000001))).toBe('local:23');
    expect(missType(key('cell', 0xa9b4fffe))).toBe('cell:info');
    expect(missType(key('cell', 0xa9b40100))).toBe('cell:envcell');
    expect(missType('garbage')).toBe('unknown');
  });

  it('callerOf skips the dat layer (hosted and local) and trims URLs to src paths', () => {
    const stack = ['Error', '    at DatStore.noteMiss (http://localhost:3000/src/dat/streaming/DatStore.ts:1:1)', '    at LocalDatStore.read (http://localhost:3000/src/dreamweave/localDats/store.ts:2:2)',
      '    at DatDatabase.getFileData (http://localhost:3000/src/dat/DatDatabase.ts:3:3)', '    at buildIcon (http://localhost:3000/src/ui/GameUI.ts?t=1:10:5)', '    at repaint (http://localhost:3000/src/ui/Panel.ts:20:2)'].join('\n');
    expect(callerOf(stack)).toBe('buildIcon [src/ui/GameUI.ts] <- repaint [src/ui/Panel.ts]');
    expect(callerOf('Error\n    at DatStore.noteMiss (x)')).toBe('(no frame outside the dat layer)');
    expect(callerOf('')).toBe('(no frame outside the dat layer)');
  });

  it('totals, unique files, per-type counts and callers sorted by count', () => {
    const a = key('portal', 0x0a000001), b = key('portal', 0x06000002), c = key('cell', 0x86020115);
    const other = 'Error\n    at DatStore.noteMiss (x)\n    at other (http://h/src/world/Other.ts:1:1)';
    const agg = aggregateMisses([miss(a), miss(a), miss(b), miss(c, other)]);
    expect(agg).toMatchObject({ total: 4, unique: 3, byType: { 'portal:0a': 2, 'portal:06': 1, 'cell:envcell': 1 } });
    expect(agg.byCaller.map((x) => [x.caller, x.count])).toEqual([['paint [src/ui/Thing.ts]', 3], ['other [src/world/Other.ts]', 1]]);
    expect(aggregateMisses([])).toEqual({ total: 0, unique: 0, byType: {}, byCaller: [] });
  });

  it('keyList caps the list and counts every key by type', () => {
    const many = Array.from({ length: MAX_KEYS_LISTED + 5 }, (_, i) => key('portal', 0x0a000000 + i));
    const kl = keyList(many);
    expect(kl.keys).toHaveLength(MAX_KEYS_LISTED);
    expect(kl.truncated).toBe(true);
    expect(kl.byType['portal:0a']).toBe(MAX_KEYS_LISTED + 5);
    expect(keyList(null)).toEqual({ keys: [], truncated: false, byType: {} });
  });
});

describe('stuck and resolved', () => {
  it('a miss is stuck only when it is in BOTH samples (by key)', () => {
    expect(stuckOf(unres(['a', 'b', 'a']), unres(['b', 'c']))).toEqual({ count: 1, keys: ['b'], basis: 'keys' });
    expect(stuckOf(unres(['a']), unres([]))).toEqual({ count: 0, keys: [], basis: 'keys' });
  });
  it('count only: the smaller of the two; one side unreadable: nothing to judge', () => {
    expect(stuckOf(unres(null, 5), unres(null, 2))).toEqual({ count: 2, keys: null, basis: 'count' });
    expect(stuckOf(unres(['a']), unres(null, 3))).toEqual({ count: 1, keys: null, basis: 'count' });
    expect(stuckOf(unres(['a']), unres(null))).toEqual({ count: null, keys: null, basis: 'none' });
  });
  it('resolved = unique missed files no longer unresolved (exact with keys, approximate with a count)', () => {
    expect(resolvedOf(['a', 'b', 'c'], unres(['b']))).toEqual({ count: 2, exact: true });
    expect(resolvedOf(['a', 'b', 'c'], unres(null, 1))).toEqual({ count: 2, exact: false });
    expect(resolvedOf(['a'], unres(null, 7))).toEqual({ count: 0, exact: false });
    expect(resolvedOf(['a'], unres(null))).toEqual({ count: null, exact: false });
  });
});

describe('verdict', () => {
  const final = (unresolved: number | null): FinalRecord => ({ source: 'fn', unresolved, keys: [], keysTruncated: false, byType: {}, neverResolved: [] });

  it('passes a route with misses that all resolved', () => {
    const v = judge([stopRec('a', { misses: 5 }), stopRec('b', { misses: 2 })], final(0), OPT, true);
    expect(v).toMatchObject({ ok: true, exit: EXIT_OK, failures: [] });
  });

  it('fails when a stop has more stuck misses than the limit; equal to the limit passes', () => {
    expect(judge([stopRec('a', { stuck: 1, misses: 5 })], final(0), OPT, true)).toMatchObject({ ok: false, exit: EXIT_STUCK });
    expect(judge([stopRec('a', { stuck: 2, misses: 5 })], final(0), { ...OPT, maxUnresolved: 2 }, true).ok).toBe(true);
    expect(judge([stopRec('a', { stuck: 3, misses: 5 })], final(0), { ...OPT, maxUnresolved: 2 }, true).exit).toBe(EXIT_STUCK);
  });

  it('fails on misses still unresolved at the end of the route even when no stop was stuck', () => {
    const v = judge([stopRec('a', { misses: 5 })], final(1), OPT, true);
    expect(v.exit).toBe(EXIT_STUCK);
    expect(v.failures.join()).toMatch(/never resolved/);
  });

  it('console errors fail only when asked to', () => {
    const s = [stopRec('a', { misses: 1, consoleErrors: 2 })];
    expect(judge(s, final(0), OPT, true).ok).toBe(true);
    expect(judge(s, final(0), { ...OPT, failOnConsoleErrors: true }, true).exit).toBe(EXIT_STUCK);
  });

  it('a stop that could not run is exit 4, and outranks a stuck finding', () => {
    const v = judge([stopRec('a', { stuck: 4, misses: 5 }), stopRec('b', { error: 'the session ended' })], null, OPT, true);
    expect(v.exit).toBe(EXIT_RUN_FAILED);
    expect(v.failures.join()).toMatch(/b: the session ended/);
  });

  it('local stream on, misses recorded, no unresolved source: inconclusive, never a pass', () => {
    const v = judge([stopRec('a', { misses: 3, source: 'none', stuck: null })], null, OPT, true);
    expect(v).toMatchObject({ ok: false, exit: EXIT_INCONCLUSIVE });
  });

  it('local stream on but the store never showed up: inconclusive even with zero misses', () => {
    expect(judge([stopRec('a')], final(0), OPT, false)).toMatchObject({ ok: false, exit: EXIT_INCONCLUSIVE });
  });

  it('a stuck finding outranks inconclusive', () => {
    const v = judge([stopRec('a', { stuck: 2, misses: 2 }), stopRec('b', { misses: 3, source: 'none', stuck: null })], null, OPT, true);
    expect(v.exit).toBe(EXIT_STUCK);
  });

  it('zero misses everywhere passes but says it cannot tell "all hit" from "hook not wired"', () => {
    const v = judge([stopRec('a'), stopRec('b')], final(0), OPT, true);
    expect(v.ok).toBe(true);
    expect(v.notes.join()).toMatch(/hook is not wired/);
  });

  it('the control run (local stream off) is not failed for an unreadable source, and says so', () => {
    const v = judge([stopRec('a', { source: 'none', stuck: null })], null, { ...OPT, localStream: false }, false);
    expect(v.ok).toBe(true);
    expect(v.notes.join()).toMatch(/control run/);
    expect(judge([stopRec('a', { misses: 2, source: 'none', stuck: null })], null, { ...OPT, localStream: false }, false).notes.join()).toMatch(/not a whole-dat control/);
  });
});

describe('--selftest', () => {
  it('every check of the shipped self-test passes', () => {
    const lines: string[] = [];
    expect(runSelftest((s) => lines.push(s))).toBe(0);
    expect(lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(lines.filter((l) => l.startsWith('PASS')).length).toBeGreaterThanOrEqual(10);
  });
});
