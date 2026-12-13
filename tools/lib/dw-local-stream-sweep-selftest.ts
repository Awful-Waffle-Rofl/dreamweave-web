/**
 * Self-test of tools/dw-local-stream-sweep.ts's pure parts (`--selftest`): route parsing, the page probe run against a fake window, aggregation and the
 * pass / fail rule. No browser, no network. The vitest file (tests/verify-dw-local-stream-sweep.ts) pins the same rules in more depth; this is the
 * quick check an operator or a job can run before a live sweep, and it exits non-zero on any failure.
 */
import { runInNewContext } from 'node:vm';
import {
  DEFAULT_STOP_NAMES, EXIT_INCONCLUSIVE, EXIT_OK, EXIT_STUCK, MISS_PROBE_JS, aggregateMisses, browserPlan, judge, missType, normalizeProbe, parseSweepArgs, resolveStops, stuckOf,
  type StopRecord, type StoreSnapshot,
} from './dw-local-stream-sweep-lib.ts';

const HEALTHY: StoreSnapshot = { failed: false, stats: { failures: 0 }, counters: null, missesByType: null };

function stop(name: string, o: { stuck?: number | null; source?: StopRecord['unresolved']['source']; misses?: number; store?: StoreSnapshot } = {}): StopRecord {
  const total = o.misses ?? 0;
  return {
    name, kind: 'teleport', cmd: '@telepoi X', startedAt: '2026-01-01T00:00:00.000Z', settleMs: 1000, early: null,
    misses: { total, unique: total, byType: {}, byCaller: [] }, resolved: { count: total, exact: true },
    unresolved: { source: o.source ?? 'fn', atSettle: o.stuck ?? 0, stuck: o.stuck ?? 0, basis: 'keys', keys: [], keysTruncated: false, byType: {} },
    consoleErrors: { count: 0, first: [] }, store: o.store ?? HEALTHY, storeDelta: {}, screenshot: null, error: null,
  };
}

export function runSelftest(log: (s: string) => void = console.log): number {
  let failed = 0;
  const check = (name: string, ok: boolean, detail = ''): void => { if (!ok) failed++; log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`); };

  const def = resolveStops(undefined);
  check('default route is the documented stops, in order', !def.error && def.stops!.map((s) => s.name).join(',') === DEFAULT_STOP_NAMES.join(','));
  const custom = resolveStops('town@30000,landscape');
  check('--stops takes @ms and keeps order', !custom.error && custom.stops![0].settleMs === 30000 && custom.stops![1].name === 'landscape');
  check('an unknown stop is refused', !!resolveStops('nowhere').error);
  const a = parseSweepArgs(['--local-stream=0', '--max-unresolved', '2']);
  check('--local-stream=0 and --max-unresolved parse', !a.error && !a.opts!.localStream && a.opts!.maxUnresolved === 2);
  check('--local-stream 2 is refused', !!parseSweepArgs(['--local-stream', '2']).error);

  const key = (dat: string, id: number): string => `${dat}:${(id >>> 0).toString(16).padStart(8, '0')}`;
  check('missType: portal high byte, cell split', missType(key('portal', 0x0a0004cd)) === 'portal:0a' && missType(key('cell', 0x8602fffe)) === 'cell:info' && missType(key('cell', 0x86020115)) === 'cell:envcell');
  const agg = aggregateMisses([{ key: key('portal', 0x0a000001), at: 1, stack: 'Error\n    at x' }, { key: key('portal', 0x0a000001), at: 2, stack: 'Error\n    at x' }]);
  check('aggregate counts total and unique', agg.total === 2 && agg.unique === 1 && agg.byType['portal:0a'] === 2);

  const win = { __missTrace: [{ key: key('portal', 0x06000001), at: 5, stack: 'Error' }], __missUnresolved: () => [key('portal', 0x06000001)] };
  const probe = normalizeProbe(runInNewContext(MISS_PROBE_JS, { window: win }));
  check('probe drains the trace in place and reads __missUnresolved', probe.trace.length === 1 && win.__missTrace.length === 0 && probe.unresolved.source === 'fn' && probe.unresolved.count === 1);

  const first = { source: 'fn' as const, keys: ['a', 'b'], count: 2 };
  const second = { source: 'fn' as const, keys: ['b', 'c'], count: 2 };
  check('stuck = unresolved in both samples', stuckOf(first, second).keys!.join() === 'b');

  const opt = { localStream: true, maxUnresolved: 0, failOnConsoleErrors: false };
  check('judge passes a clean route', judge([stop('a', { misses: 3 })], null, opt, true).exit === EXIT_OK);
  check('judge fails a stuck miss', judge([stop('a', { stuck: 1, misses: 3 })], null, opt, true).exit === EXIT_STUCK);
  check('judge is inconclusive when misses are unreadable', judge([stop('a', { source: 'none', stuck: null, misses: 3 })], null, opt, true).exit === EXIT_INCONCLUSIVE);
  check('judge is inconclusive when the store never showed', judge([stop('a')], null, opt, false).exit === EXIT_INCONCLUSIVE);

  const dead = runInNewContext(MISS_PROBE_JS, { window: { __missTrace: [], __missUnresolved: () => [], __datStream: { store: { failed: true, stats: { failures: 1 } } } } });
  const deadProbe = normalizeProbe(dead);
  check('probe reads a failed store', deadProbe.store.failed === true && deadProbe.store.stats?.failures === 1);
  check('judge fails a failed store that reads zero unresolved', judge([stop('a', { misses: 1, store: deadProbe.store })], null, opt, true).exit === EXIT_STUCK);
  const plan = browserPlan({ AC_ATTACH: 'http://127.0.0.1:9401' }, true, false);
  check('inside a grant the granted browser is attached; outside, launched', plan.mode === 'attach' && browserPlan({ AC_ATTACH: 'http://127.0.0.1:9401' }, false, false).mode === 'launch');

  log(failed === 0 ? 'selftest: all checks passed' : `selftest: ${failed} check(s) FAILED`);
  return failed === 0 ? 0 : 1;
}
