import { describe, it, expect } from 'vitest';
import { analyse, fileRows, fileStatus, planProblems } from '../tools/ci-report.mjs';

describe('ci-report file status', () => {
  it('calls a file skipped only when every assertion was skipped', () => {
    expect(fileStatus({ status: 'passed', assertionResults: [{ status: 'pending' }, { status: 'skipped' }] })).toBe('skipped');
    expect(fileStatus({ status: 'passed', assertionResults: [{ status: 'pending' }, { status: 'passed' }] })).toBe('passed');
    expect(fileStatus({ status: 'failed', assertionResults: [{ status: 'failed' }] })).toBe('failed');
    expect(fileStatus({ status: 'passed', assertionResults: [] })).toBe('passed');
  });
  it('carries the derived status into the rows', () => {
    const rows = fileRows({ testResults: [{ name: '/w/tests/a.ts', startTime: 0, endTime: 2000, status: 'passed', assertionResults: [{ status: 'pending' }] }] }, 1, '/w');
    expect(rows).toEqual([{ file: 'tests/a.ts', shard: 1, seconds: 2, status: 'skipped' }]);
  });
});

const rep = (...names: string[]) => ({ testResults: names.map((n) => ({ name: `/w/${n}`, startTime: 0, endTime: 1000, status: 'passed', assertionResults: [] })), numTotalTests: names.length });

describe('ci-report shard-set checks', () => {
  it('lists a file that two shards both ran as a duplicate', () => {
    const a = analyse({ reports: { 1: rep('tests/a.ts', 'tests/b.ts'), 2: rep('tests/b.ts', 'tests/c.ts') }, jobs: [], shards: 2, budget: 300, root: '/w' });
    expect(a.duplicates).toEqual(['tests/b.ts']);
    expect(analyse({ reports: { 1: rep('tests/a.ts'), 2: rep('tests/c.ts') }, jobs: [], shards: 2, budget: 300, root: '/w' }).duplicates).toEqual([]);
  });

  it('flags a file a shard was assigned but did not report (dropped file)', () => {
    const reports = { 1: rep('tests/a.ts'), 2: rep('tests/c.ts') };
    const plans = { 1: { total: 3, mine: 2 }, 2: { total: 3, mine: 1 } };
    expect(planProblems(reports, plans, 2)).toEqual(['shard 1 was assigned 2 files but its report lists 1']);
  });

  it('accepts a complete plan and flags a missing plan file, a disagreeing list and a non-partition', () => {
    const reports = { 1: rep('tests/a.ts'), 2: rep('tests/c.ts', 'tests/d.ts') };
    expect(planProblems(reports, { 1: { total: 3, mine: 1 }, 2: { total: 3, mine: 2 } }, 2)).toEqual([]);
    expect(planProblems(reports, { 1: { total: 3, mine: 1 } }, 2)).toEqual(['shard 2 has no plan file']);
    expect(planProblems(reports, { 1: { total: 3, mine: 1 }, 2: { total: 4, mine: 2 } }, 2)).toContain('shards disagree on the file list size (3 vs 4)');
    expect(planProblems(reports, { 1: { total: 4, mine: 1 }, 2: { total: 4, mine: 2 } }, 2)).toEqual(['shards were assigned 3 files in total, the list has 4']);
  });
});
