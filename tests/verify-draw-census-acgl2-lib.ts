/**
 * tools/lib/draw-census-acgl2-lib.ts - the pure parts of the draw census's `--acgl2` mode: the per-kind tally of a draw list, the
 * ratchet comparison (a rise or a setup mismatch fails, a fall does not) and the argument rules. No GL, no dats.
 */
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../tools/draw-census.js';
import { PIPE_LAND, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, PIPE_PUNCH } from '../packages/acgl2/src/draw/Pipelines.js';
import { REC_INTS, REC_PIPELINE } from '../packages/acgl2/src/draw/Executor.js';
import {
  ACGL2_CENSUS_SCHEMA, acgl2CheckExitCode, acgl2RowTotals, compareAcgl2Census, formatAcgl2Ratchet, tallyKinds,
  acgl2DroppedRows, acgl2Table, ACGL2_NOT_MODELED,
  type Acgl2CensusResult, type Acgl2HeadingResult,
} from '../tools/lib/draw-census-acgl2-lib.js';

function list(pipelines: number[]): Int32Array {
  const l = new Int32Array(pipelines.length * REC_INTS);
  pipelines.forEach((p, i) => { l[i * REC_INTS + REC_PIPELINE] = p; });
  return l;
}

function heading(h: number, over: Partial<Acgl2HeadingResult> = {}): Acgl2HeadingResult {
  return { heading: h, yaw: h, draws: 10, glCalls: 25, programSwitches: 3, textureBinds: 4, triangles: 900, partsTested: 50, partsDrawn: 20, kinds: { land: 4, mesh_opaque: 6 }, ...over };
}

function result(headings: Acgl2HeadingResult[]): Acgl2CensusResult {
  const id = { file: 'x', bytes: 1, headSha256: 'a' };
  return {
    schema: ACGL2_CENSUS_SCHEMA, tool: 'draw-census-acgl2', label: 'l', generatedAt: '', commit: 'c', dats: { portal: id, cell: id },
    spot: { landblock: '0xa9b4', x: 1, z: 2, feetY: 3 }, degMul: 1, headingCount: headings.length, notModeled: [],
    rows: [{ id: 'classic@ldd5', preset: 'classic', ldd: 5, blocks: { requested: 121, loaded: 121, dropped: 0, refused: 0, evicted: 0, capacity: 2688, objects: 9 }, threeMeanPasses: 1, headings, totals: acgl2RowTotals(headings) }],
  };
}

describe('draw-census --acgl2 lib', () => {
  it('tallyKinds counts records per pipeline, adds into an existing tally and ignores records past the count', () => {
    const l = list([PIPE_LAND, PIPE_LAND, PIPE_PUNCH, PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA]);
    expect(tallyKinds(l, 4)).toEqual({ land: 2, punch: 1, mesh_opaque: 1 });
    const into = tallyKinds(l, 4);
    expect(tallyKinds(l.subarray(4 * REC_INTS), 2, into)).toEqual({ land: 2, punch: 1, mesh_opaque: 1, mesh_alpha: 2 });
    expect(tallyKinds(list([99]), 1)).toEqual({ pipeline_99: 1 });
  });

  it('compares leaf by leaf: identical is same, a rise fails, a fall is reported but passes, a setup change fails', () => {
    const base = result([heading(0), heading(1)]);
    expect(compareAcgl2Census(base, result([heading(0), heading(1)])).verdict).toBe('same');

    const rise = compareAcgl2Census(base, result([heading(0), heading(1, { triangles: 901 })]));
    expect(rise.verdict).toBe('rise');
    expect(rise.rises).toEqual([{ path: 'classic@ldd5/h1/triangles', baseline: 900, current: 901 }]);
    expect(acgl2CheckExitCode(rise)).toBe(3);
    expect(formatAcgl2Ratchet(rise)).toContain('RISE  classic@ldd5/h1/triangles: 900 -> 901');

    const kindRise = compareAcgl2Census(base, result([heading(0), heading(1, { kinds: { land: 4, mesh_opaque: 6, mesh_alpha: 1 } })]));
    expect(kindRise.rises.map((d) => d.path)).toEqual(['classic@ldd5/h1/kind/mesh_alpha']);

    const fall = compareAcgl2Census(base, result([heading(0), heading(1, { partsDrawn: 19 })]));
    expect(fall.verdict).toBe('fall');
    expect(acgl2CheckExitCode(fall)).toBe(0);

    const other = result([heading(0), heading(1)]);
    other.spot.x = 9;
    const mm = compareAcgl2Census(base, other);
    expect(mm.mismatch[0]).toMatch(/^setup differs: spot/);
    expect(acgl2CheckExitCode(mm)).toBe(3);

    const blocks = result([heading(0), heading(1)]);
    blocks.rows[0].blocks.objects = 8;
    expect(acgl2CheckExitCode(compareAcgl2Census(base, blocks))).toBe(3);
  });

  it('a row that dropped blocks is a truncated world: it fails the check even against an identical baseline, and the table says so', () => {
    const base = result([heading(0)]);
    const cur = result([heading(0)]);
    cur.rows[0].blocks = { requested: 961, loaded: 512, dropped: 449, refused: 449, evicted: 0, capacity: 512, objects: 9 };
    expect(acgl2DroppedRows(cur.rows)).toEqual(['classic@ldd5: dropped 449 of 961 terrain blocks (refused 449, evicted 0, capacity 512)']);
    expect(acgl2DroppedRows(base.rows)).toEqual([]);
    const cmp = compareAcgl2Census(base, cur);
    expect(cmp.mismatch.some((m) => m.startsWith('TRUNCATED classic@ldd5'))).toBe(true);
    expect(acgl2CheckExitCode(cmp)).toBe(3);
    expect(acgl2Table(cur.rows[0], [100], 100)).toContain('DROPPED 449');
  });

  it('the table header carries three meanPasses, and the not-modeled text no longer claims acgl2 sits below three', () => {
    const r = result([heading(0)]);
    r.rows[0].threeMeanPasses = 10;
    expect(acgl2Table(r.rows[0], [100], 507.8)).toContain('(three mean 507.8 over 10 passes)');
    expect(ACGL2_NOT_MODELED.join('\n')).not.toMatch(/sit below/);
    expect(ACGL2_NOT_MODELED.join('\n')).toMatch(/passes/);
  });

  it('row totals are the mean, min and max of the headings draws', () => {
    expect(acgl2RowTotals([heading(0, { draws: 10 }), heading(1, { draws: 15 })])).toEqual({ meanDraws: 12.5, maxDraws: 15, minDraws: 10 });
  });

  it('--acgl2 parses, and cannot be combined with --calibrate', () => {
    expect(parseArgs([]).acgl2).toBe(false);
    expect(parseArgs(['--acgl2', '--check']).acgl2).toBe(true);
    const exit = (() => { throw new Error('exit'); }) as never;
    const spy = (globalThis as unknown as { process: { exit: unknown } }).process;
    const saved = spy.exit;
    spy.exit = exit;
    const err = console.error;
    console.error = () => {};
    try { expect(() => parseArgs(['--acgl2', '--calibrate', 'x.json'])).toThrow('exit'); } finally { spy.exit = saved; console.error = err; }
  });
});
