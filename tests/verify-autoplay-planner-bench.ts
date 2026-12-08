import { describe, expect, it } from 'vitest';
import {
  DUNGEON_LBS, HEADER, UsageError, coldNote, countGraph, formatRow, formatTable, median, newRecorder, parseArgs, recordReads, timeRuns, type Row,
} from '../tools/autoplay-planner-bench.ts';

const row: Row = {
  lb: 0x280, arrival: 'ARRIVAL', counts: { floorCells: 11, airCells: 12, doorPairs: 13, outsideDoors: 14 },
  graph: { cold: 120.4, median: 80.123, min: 70.5, max: 90.25 },
  tour: { timing: { cold: 21, median: 22, min: 23, max: 24 }, sync: { cold: 31, median: 32, min: 33, max: 34 }, points: 85 },
  legFirst: { cold: 41, median: 42, min: 43, max: 44 }, legLongest: { cold: 51, median: 52, min: 53, max: 54 }, legLongestM: 61.25,
  serializeBytes: 'throws: DataCloneError', clone: { cold: 71, median: 72, min: 73, max: 74 }, datIds: { portal: 5, cell: 700, total: 705 }, datBytes: 123456,
};

describe('autoplay planner bench pure parts', () => {
  it('median takes the middle, or the mean of the middle two, and is NaN when empty', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(Number.isNaN(median([]))).toBe(true);
  });
  it('timeRuns runs once cold then N more and keeps median, min and max of the later ones', async () => {
    const clock = [0, 100, 100, 103, 103, 104, 104, 106]; // cold 100, then 3, 1, 2
    let i = 0, calls = 0;
    const t = await timeRuns(() => { calls++; }, 3, () => clock[i++]!);
    expect(calls).toBe(4);
    expect(t).toEqual({ cold: 100, median: 2, min: 1, max: 3 });
  });
  it('the dungeon set is the full patrol-nav-maps list plus 0x00d1', () => {
    expect(DUNGEON_LBS).toEqual([0x01d8, 0x01c7, 0x01e0, 0x01a7, 0x00a8, 0x0280, 0x01c9, 0x01d2, 0x00e5, 0x0023, 0x00d1]);
  });
});

describe('parseArgs', () => {
  it('defaults, and reads --only (hex with or without 0x), --json, --dats, --no-db, --fresh', () => {
    expect(parseArgs([], '/h')).toEqual({ dats: '/h/ace-dats', only: null, json: null, noDb: false, fresh: false, raw: false });
    expect(parseArgs(['--only', '0x0280,00d1', '--json', 'o.json', '--dats', '~/d', '--no-db', '--fresh'], '/h'))
      .toEqual({ dats: '/h/d', only: [0x280, 0xd1], json: 'o.json', noDb: true, fresh: true, raw: false });
  });
  it('a flag with no value, or whose value is another flag, is a usage error', () => {
    expect(() => parseArgs(['--only'])).toThrow(UsageError);
    expect(() => parseArgs(['--only', '--json', 'x.json'])).toThrow(/--only needs a value/);
    expect(() => parseArgs(['--json'])).toThrow(/--json needs a value/);
    expect(() => parseArgs(['--json', '--only', '0x0280'])).toThrow(/--json needs a value/);
  });
  it('bad hex and a landblock outside the set are usage errors', () => {
    expect(() => parseArgs(['--only', 'zz'])).toThrow(/not a landblock in hex/);
    expect(() => parseArgs(['--only', '0x0280,'])).toThrow(UsageError);
    expect(() => parseArgs(['--only', '0x1234'])).toThrow(/not in the set/);
  });
});

describe('formatRow / formatTable', () => {
  it('every column carries its own field', () => {
    const c = formatRow(row);
    expect(c).toHaveLength(HEADER.length);
    expect(c).toEqual([
      '0x0280', 'ARRIVAL', '11', '12', '13', '14',
      '120 / 80.1 (70.5-90.3)',
      '21.0 / 22.0 (23.0-24.0)', '31.0 / 32.0 (33.0-34.0)', '85',
      '41.0 / 42.0 (43.0-44.0)', '51.0 / 52.0 (53.0-54.0)', '61.3',
      'throws: DataCloneError', '71.0 / 72.0 (73.0-74.0)', '705 (5+700)', '123456',
    ]);
  });
  it('a refused tour prints the reason in the tour columns and no timings; legs print n/a', () => {
    const c = formatRow({ ...row, tour: { refused: 'too-small' }, legFirst: null, legLongest: null, legLongestM: null });
    expect(c.slice(7, 10)).toEqual(['refused: too-small', 'refused: too-small', 'refused: too-small']);
    expect(c.slice(10, 13)).toEqual(['n/a', 'n/a', 'n/a']);
    expect(c[6]).toBe('120 / 80.1 (70.5-90.3)'); // graph kept
    expect(c[13]).toBe('throws: DataCloneError'); // serialize kept
  });
  it('formatTable has a header, a rule and one line per row; coldNote differs by mode', () => {
    expect(formatTable([row, row]).split('\n')).toHaveLength(4);
    expect(coldNote(true)).toContain('--fresh');
    expect(coldNote(true)).not.toEqual(coldNote(false));
  });
});

describe('countGraph', () => {
  const door = (a: number, b: number) => ({ a, b }) as never;
  // cells 1,2,3 have floors, 4 is air; doorway 1-2 is listed in both cells, 2-3 only once, 3-4 both, 1 has an outside doorway.
  const g = {
    floors: new Map([[1, [{}]], [2, [{}]], [3, [{}]], [4, []]]),
    airCells: new Set([4]),
    doors: new Map([
      [1, [door(1, 2), door(1, 0xffff)]], [2, [door(2, 1), door(2, 3)]], [3, [door(3, 4)]], [4, [door(4, 3)]],
    ]),
  } as never;
  it('counts floor cells without air cells, each doorway pair once, and outside doorways apart', () => {
    expect(countGraph(g)).toEqual({ floorCells: 3, airCells: 1, doorPairs: 3, outsideDoors: 1 });
  });
});

describe('recordReads', () => {
  it('returns the original result, records each id once with its real byte length, and records nothing while inactive or on null', () => {
    const files = new Map<number, ArrayBuffer>([[1, new ArrayBuffer(10)], [2, new ArrayBuffer(30)]]);
    const db = { getFileData: (id: number): ArrayBuffer | null => files.get(id >>> 0) ?? null };
    const r = newRecorder();
    recordReads(db, 'portal', r);
    expect(db.getFileData(1)).toBe(files.get(1)); // inactive: returned, not recorded
    expect(r.portal.size).toBe(0);
    r.active = true;
    expect(db.getFileData(1)).toBe(files.get(1));
    db.getFileData(1);
    db.getFileData(2);
    expect(db.getFileData(99)).toBeNull();
    expect([...r.portal]).toEqual([[1, 10], [2, 30]]);
    expect(r.cell.size).toBe(0);
  });
});
