/**
 * suite-guard owner.json lock-holder info: scope, budget and the wait line.
 * Pure helpers only; the lock itself is exercised by every vitest run.
 */
import { describe, expect, it } from 'vitest';
import { buildOwnerRecord, deriveScope, durationSec, formatWaitLine, parseTimeoutArgv } from './_harness/suite-guard';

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
    const r = buildOwnerRecord({ ...base, envBudgetSec: '120', detectedBudgetSec: 600 });
    expect(r).toEqual({
      pid: 42, cwd: '/w', started: '2026-12-07T10:00:00.000Z',
      scope: 'scoped: 1 file', budgetSec: 120, expectedEndAt: '2026-12-07T10:02:00.000Z',
    });
  });
  it('falls back to the detected timeout, then to null', () => {
    expect(buildOwnerRecord({ ...base, detectedBudgetSec: 600 }).budgetSec).toBe(600);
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
