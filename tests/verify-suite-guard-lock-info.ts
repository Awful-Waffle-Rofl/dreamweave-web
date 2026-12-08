/**
 * suite-guard owner.json lock-holder info: scope, budget and the wait line.
 * Pure helpers only; the lock itself is exercised by every vitest run.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildOwnerRecord, deriveScope, detectTimeoutBudget, durationSec, formatWaitLine, ownerRecordForThisProcess,
  parseTimeoutArgv, tryAcquire, type ProcReader,
} from './_harness/suite-guard';

const NOW = new Date('2026-12-07T10:00:00.000Z');

describe('parseTimeoutArgv', () => {
  it('reads the duration after -k KILLAFTER', () => {
    expect(parseTimeoutArgv(['timeout', '-k', '30', '600', 'npx', 'vitest', 'run'])).toBe(600);
  });
  it('reads a bare duration, absolute path and suffixes', () => {
    expect(parseTimeoutArgv(['/usr/bin/timeout', '560', 'npm', 'test'])).toBe(560);
    expect(parseTimeoutArgv(['timeout', '--kill-after=30', '10m', 'x'])).toBe(600);
    expect(parseTimeoutArgv(['timeout', '1.5h', 'x'])).toBe(5400);
  });
  it('is null for non-timeout commands and bad durations', () => {
    expect(parseTimeoutArgv(['npx', 'vitest'])).toBeNull();
    expect(parseTimeoutArgv([])).toBeNull();
    expect(parseTimeoutArgv(['timeout', 'abc', 'x'])).toBeNull();
    expect(durationSec('12x')).toBeNull();
  });
});

describe('deriveScope', () => {
  it('is full with no file filters', () => {
    expect(deriveScope(['node', '/r/node_modules/.bin/vitest', 'run'])).toBe('full');
    expect(deriveScope(['node', '/r/node_modules/vitest/vitest.mjs', 'run', '--reporter', 'dot'])).toBe('full');
  });
  it('counts file filters, skipping flag values', () => {
    expect(deriveScope(['node', '/r/node_modules/.bin/vitest', 'run', 'tests/a.ts'])).toBe('scoped: 1 file');
    expect(deriveScope(['node', '/r/node_modules/vitest/vitest.mjs', 'run', '--reporter', 'dot', 'a.ts', 'b.ts'])).toBe('scoped: 2 files');
  });
  it('reports a -t only filter', () => {
    expect(deriveScope(['node', '/r/node_modules/.bin/vitest', 'run', '-t', 'foo'])).toBe('scoped: -t filter');
  });
});

describe('buildOwnerRecord', () => {
  const base = { pid: 42, cwd: '/w', now: NOW, argv: ['node', '/r/.bin/vitest', 'run', 'a.ts'] };
  it('keeps the legacy fields and adds scope + budget from env', () => {
    const r = buildOwnerRecord({ ...base, envBudgetSec: '120', detected: { budgetSec: 600, startedAtMs: null } });
    expect(r).toEqual({
      pid: 42, cwd: '/w', started: '2026-12-07T10:00:00.000Z',
      scope: 'scoped: 1 file', budgetSec: 120, expectedEndAt: '2026-12-07T10:02:00.000Z', budgetAnchor: 'lock',
    });
  });
  it('falls back to the detected timeout, then to null', () => {
    expect(buildOwnerRecord({ ...base, detected: { budgetSec: 600, startedAtMs: null } }).budgetSec).toBe(600);
    const none = buildOwnerRecord({ ...base, envBudgetSec: 'junk' });
    expect(none.budgetSec).toBeNull();
    expect(none.expectedEndAt).toBeNull();
  });
});

describe('formatWaitLine', () => {
  const started = '2026-12-07T09:50:00.000Z';
  it('shows holder, scope, elapsed, budget end and own wait', () => {
    const line = formatWaitLine('/tmp/l', {
      pid: 7, cwd: '/w', started, scope: 'full', budgetSec: 1800, expectedEndAt: '2026-12-07T10:20:00.000Z',
    }, NOW, 45_000);
    expect(line).toContain('pid 7, /w, full, held for 10m00s, budget ends in ~20m (at ');
    expect(line).toContain('you have waited 45s');
  });
  it('says budget unknown for old or budgetless records', () => {
    expect(formatWaitLine('/tmp/l', { pid: 7, cwd: '/w', started }, NOW, 0)).toContain('scope ?, held for 10m00s, budget unknown');
    expect(formatWaitLine('/tmp/l', null, NOW, 0)).toContain('pid ?');
  });
  it('flags an elapsed budget', () => {
    const line = formatWaitLine('/tmp/l', { pid: 7, cwd: '/w', started, expectedEndAt: '2026-12-07T09:59:00.000Z' }, NOW, 0);
    expect(line).toContain('budget already elapsed');
  });
});

describe('F1/F3 clamps', () => {
  const base = { pid: 1, cwd: '/w', now: NOW, argv: ['node', '/r/.bin/vitest', 'run'] };
  it('absurd budgets do not throw and read as unknown', () => {
    for (const e of ['1e13', '99999999999999999', '0', '-5', 'NaN']) {
      const r = buildOwnerRecord({ ...base, envBudgetSec: e });
      expect(r.budgetSec).toBeNull();
      expect(r.expectedEndAt).toBeNull();
    }
    const d = buildOwnerRecord({ ...base, detected: { budgetSec: durationSec('99999999999999d')!, startedAtMs: 0 } });
    expect(d.budgetSec).toBeNull();
  });
  it('timeout 0 means no limit', () => {
    expect(parseTimeoutArgv(['timeout', '0', 'x'])).toBeNull();
    expect(parseTimeoutArgv(['timeout', '99999999999999d', 'x'])).toBeNull();
  });
  it('a throwing record builder still leaves a valid owner.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sg-')), lock = join(dir, 'lock');
    try {
      expect(tryAcquire(lock, () => { throw new RangeError('Invalid time value'); })).toBe(true);
      const o = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'));
      expect(o.pid).toBe(process.pid);
      expect(typeof o.started).toBe('string');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('an absurd env budget through the real wiring yields a valid owner.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sg-')), lock = join(dir, 'lock');
    try {
      expect(tryAcquire(lock, () => ownerRecordForThisProcess({ ACJS_TEST_BUDGET_SEC: '1e13' }, ['node', 'vitest'], () => { throw new Error('x'); }))).toBe(true);
      expect(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).budgetSec).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

/** A fake /proc: pid -> { argv, ppid, startTicks }. */
function fakeProc(tree: Record<number, { argv: string[]; ppid: number; ticks: number }>, btime = 1_000_000): ProcReader {
  return (path) => {
    if (path === '/proc/stat') return `cpu 1 2 3\nbtime ${btime}\n`;
    const m = /^\/proc\/(\d+)\/(cmdline|stat)$/.exec(path);
    const e = m && tree[Number(m[1])];
    if (!m || !e) throw new Error(`ENOENT ${path}`);
    if (m[2] === 'cmdline') return e.argv.join('\0') + '\0';
    // pid (comm with ) paren) state ppid ... field 22 = starttime
    const rest = ['S', String(e.ppid), ...Array(17).fill('0'), String(e.ticks)];
    return `${m[1]} (we ) ird) ${rest.join(' ')} 0 0`;
  };
}

describe('detectTimeoutBudget (fake /proc)', () => {
  const chain = {
    50: { argv: ['sh', '-c', 'x'], ppid: 40, ticks: 5000 },
    40: { argv: ['bash', '-c', 'y'], ppid: 30, ticks: 4000 },
    30: { argv: ['timeout', '-k', '30', '600', 'npx', 'vitest'], ppid: 20, ticks: 3000 },
    20: { argv: ['bash'], ppid: 1, ticks: 100 },
  };
  it('finds a timeout through bash/sh and anchors on its start time', () => {
    const d = detectTimeoutBudget(fakeProc(chain), 50, 'linux', 0);
    expect(d).toEqual({ budgetSec: 600, startedAtMs: 1_000_000 * 1000 + 30_000 });
  });
  it('takes the soonest end among nested timeouts', () => {
    const nested = { ...chain, 20: { argv: ['timeout', '10', 'bash'], ppid: 1, ticks: 3000 } };
    expect(detectTimeoutBudget(fakeProc(nested), 50, 'linux', 0)?.budgetSec).toBe(10);
    const inner = { ...chain, 20: { argv: ['timeout', '9999', 'bash'], ppid: 1, ticks: 3000 } };
    expect(detectTimeoutBudget(fakeProc(inner), 50, 'linux', 0)?.budgetSec).toBe(600);
  });
  it('is null with no timeout, unreadable procs or a non-linux platform', () => {
    expect(detectTimeoutBudget(fakeProc({ 50: { argv: ['sh'], ppid: 1, ticks: 1 } }), 50, 'linux')).toBeNull();
    expect(detectTimeoutBudget(() => { throw new Error('no'); }, 50, 'linux')).toBeNull();
    expect(detectTimeoutBudget(() => { throw new Error('must not read'); }, 50, 'darwin')).toBeNull();
  });
  it('tryAcquire wiring: the detected budget lands in owner.json, anchored to the timeout start', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sg-')), lock = join(dir, 'lock');
    try {
      expect(tryAcquire(lock, () => ownerRecordForThisProcess({}, ['node', '/r/.bin/vitest', 'run', 'a.ts'], fakeProc(chain), 50, 'linux'))).toBe(true);
      const o = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'));
      expect(o.budgetSec).toBe(600);
      expect(o.budgetAnchor).toBe('timeout');
      expect(Date.parse(o.expectedEndAt)).toBe(1_000_000 * 1000 + 30_000 + 600_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('F2 anchors, F6 scope flags, F7 holder', () => {
  const base = { pid: 1, cwd: '/w', now: NOW, argv: ['node', '/r/.bin/vitest', 'run'] };
  it('a detected timeout ends relative to ITS start, not lock acquisition', () => {
    const start = NOW.getTime() - 40 * 60_000;
    const r = buildOwnerRecord({ ...base, detected: { budgetSec: 3600, startedAtMs: start } });
    expect(Date.parse(r.expectedEndAt!)).toBe(start + 3600_000);
    expect(r.budgetAnchor).toBe('timeout');
  });
  it('labels the anchor in the wait line', () => {
    const lock = buildOwnerRecord({ ...base, envBudgetSec: '1800' });
    expect(formatWaitLine('/l', lock, NOW, 0)).toContain('budget from lock)');
    const tmo = buildOwnerRecord({ ...base, detected: { budgetSec: 1800, startedAtMs: NOW.getTime() } });
    expect(formatWaitLine('/l', tmo, NOW, 0)).toContain('budget from timeout start)');
  });
  it('value flags do not count as files', () => {
    const v = ['node', '/r/.bin/vitest', 'run'];
    expect(deriveScope([...v, '--exclude', 'x'])).toBe('full');
    expect(deriveScope([...v, '--bail', '1'])).toBe('full');
    expect(deriveScope([...v, '--bail', 'a.ts'])).toBe('scoped: 1 file');
  });
  it('shows perf-preflight holder when scope is absent', () => {
    const line = formatWaitLine('/l', { pid: 9, cwd: '/w', started: NOW.toISOString(), holder: 'perf-preflight withLiveLock' }, NOW, 0);
    expect(line).toContain('perf-preflight withLiveLock');
  });
});
