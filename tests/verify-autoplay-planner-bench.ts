import { describe, expect, it } from 'vitest';
import { DUNGEON_LBS, HEADER, formatRow, formatTable, median, parseArgs, timeRuns, type Row } from '../tools/autoplay-planner-bench.ts';

const row: Row = {
  lb: 0x280, arrival: 'first floor cell 0x2800100', cells: 678, doors: 900,
  graph: { cold: 120.4, median: 80.123 }, tour: { cold: 12, median: 9.5 }, tourSync: null, leg: { cold: 0.5, median: 0.25 }, tourPoints: 200,
  serializeBytes: 'throws: DataCloneError', clone: { cold: 40, median: 30 }, datIds: { portal: 5, cell: 700, total: 705 }, datBytes: 123456,
};

describe('autoplay planner bench pure parts', () => {
  it('median takes the middle, or the mean of the middle two, and is NaN when empty', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(Number.isNaN(median([]))).toBe(true);
  });
  it('parseArgs reads --only as hex with or without 0x, --json, --dats and --no-db', () => {
    expect(parseArgs([], '/h')).toEqual({ dats: '/h/ace-dats', only: null, json: null, noDb: false });
    expect(parseArgs(['--only', '0x0280,00d1', '--json', 'o.json', '--dats', '~/d', '--no-db'], '/h')).toEqual({ dats: '/h/d', only: [0x280, 0xd1], json: 'o.json', noDb: true });
  });
  it('timeRuns runs once cold then N more and keeps the median of the later ones', async () => {
    const clock = [0, 100, 100, 101, 101, 103, 103, 106]; // cold 100, then 1, 2, 3
    let i = 0;
    let calls = 0;
    const t = await timeRuns(() => { calls++; }, 3, () => clock[i++]!);
    expect(calls).toBe(4);
    expect(t).toEqual({ cold: 100, median: 2 });
  });
  it('formatRow gives one cell per header, shows n/a for a missing timing and keeps a throw text', () => {
    const c = formatRow(row);
    expect(c).toHaveLength(HEADER.length);
    expect(c[0]).toBe('0x0280');
    expect(c[4]).toBe('120 / 80.1');
    expect(c[6]).toBe('n/a');
    expect(c[9]).toBe('throws: DataCloneError');
    expect(c[11]).toBe('705 (5+700)');
  });
  it('formatTable has a header, a rule and one line per row', () => {
    expect(formatTable([row, row]).split('\n')).toHaveLength(4);
  });
  it('the dungeon set keeps 0x0280 and 0x00d1', () => {
    expect(DUNGEON_LBS).toContain(0x280);
    expect(DUNGEON_LBS).toContain(0xd1);
  });
});
