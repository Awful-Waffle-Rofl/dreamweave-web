/**
 * tools/lib/rule1-residual.ts: the rule 1 (closed-door) false-cull allow-list the census gate applies and the pixel A/B bound the shots probe applies.
 * Evidence: docs/superpowers/specs/2026-12-07-rule1-falsecull-triage.md.
 *
 * The census tests run the real runCensus on a synthetic record (no GPU): the aggregation, the gate and the exit code are the shipped code. The pixel-bound tests use
 * the real 2026-12-07 rule1-shots.json of town-40fps (20 px, max delta 10) cut down to its pixels and its four door boxes.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { analyzeCensus, type CensusDrawRow, type CensusRecord, type PassKind } from '../tools/lib/visibility-census-lib.ts';
import {
  RULE1_PIXEL_BOUND, RULE1_RESIDUAL_ALLOWLIST, RULE1_TRIAGE_DOC, classifyFalseCulls, formatExcused, isRule1OnlyRun, residualEntryFor, rule1PixelBound,
} from '../tools/lib/rule1-residual.ts';
import { EXIT_FALSE_CULL, runCensus, type CensusDeps, type CensusOptions } from '../tools/visibility-census.ts';
import type { PerfScenario } from '../tools/lib/perf-scenario.ts';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------------------------------------------------------------
// A synthetic census record: a main pass (and optionally a shadow pass) per frame, one tagged draw per object.

const ENV_CELL = 1, SERVER_OBJECT = 2;
const CELL_4016A = 0xa9b4016a, CELL_4016B = 0xa9b4016b;

function record(frames: number, tagged: Array<{ name: string; cell: number; sub: number; pass: PassKind; state: number }>): CensusRecord {
  const rec: CensusRecord = {
    frames, passes: [], draws: [], subsystems: ['control', 'env-cell', 'server-object'],
    objects: [], materials: [{ i: 0, type: 'MeshBasicMaterial', name: '', side: 0, transparent: false, alphaTest: 0, colorWrite: true, depthTest: true, depthWrite: true, stencilWrite: false, stencilWriteMask: 255, stencilFunc: 519, stencilFail: 7680, stencilZFail: 7680, stencilZPass: 7680 }],
    serverRoots: [], resolve: { ms: 1, unresolved: 0, notQueried: 0, limitMs: 5000 },
  };
  const obj = (n: string, sub: number, cell: number): number => { rec.objects.push({ n, p: [n], c: cell, ck: '', k: 'mesh', i: 1, s: sub, pos: [0, 0, 0] }); return rec.objects.length - 1; };
  const off = obj('vc_control_offscreen', 0, 0), full = obj('vc_control_fullscreen', 0, 0);
  const ids = tagged.map((t) => obj(t.name, t.sub, t.cell));
  const draw = (oi: number, pi: number, frame: number, state: number, tag?: number): void => {
    const row: CensusDrawRow = [oi, 0, rec.objects[oi].s, pi, frame, -1, state, 1];
    if (tag !== undefined) row.push(tag);
    rec.draws.push(row);
  };
  for (let f = 0; f < frames; f++) {
    for (const kind of new Set<PassKind>(['main', ...tagged.map((t) => t.pass)])) {
      rec.passes.push({ frame: f, pass: rec.passes.length, kind, renderNo: rec.passes.length, w: 64, h: 64 });
      const pi = rec.passes.length - 1;
      if (kind === 'main') { draw(off, pi, f, 0); draw(full, pi, f, 1); }
      tagged.forEach((t, i) => { if (t.pass === kind) draw(ids[i], pi, f, t.state, 1); });
    }
  }
  return rec;
}

const scenarioNamed = (name: string): PerfScenario => ({ name, pins: { degmul: 0, renderAdapt: 0 } }) as unknown as PerfScenario;
const opts = (over: Partial<CensusOptions> = {}): CensusOptions => ({ scenario: 'town-40fps', frames: 2, outDir: '/nonexistent-out-dir-never-written', json: false, attended: true, failOnFalseCull: true, params: ['doorclosedry=1', 'debug=1'], label: null, ...over });

function deps(rec: CensusRecord, scenarioName = 'town-40fps'): CensusDeps & { logs: string[] } {
  const logs: string[] = [];
  const base: CensusDeps = {
    openSession: async () => ({
      page: {
        evaluate: async (js: string) => (js.includes('censusCapture') ? rec : { gpu: 'Test GPU', canvas: { width: 8, height: 8 }, dpr: 1, pixelRatio: 1 }),
        waitForTimeout: async () => undefined,
      },
      close: async () => undefined,
    }),
    closeOwnPages: async () => undefined,
    loadScenario: () => scenarioNamed(scenarioName),
    goto: async () => ({ arrived: true, report: { held: true, checks: [] } }) as unknown as Awaited<ReturnType<CensusDeps['goto']>>,
    runLive: (async (body: () => Promise<number>) => body()) as unknown as CensusDeps['runLive'],
    now: () => new Date('2026-12-07T12:00:00.000Z'),
    log: (s) => { logs.push(s); },
  };
  return Object.assign(base, { logs });
}

async function run(rec: CensusRecord, over: Partial<CensusOptions> = {}, scenarioName = 'town-40fps'): Promise<{ code: number; logs: string[]; gate: Awaited<ReturnType<typeof runCensus>>['file'] }> {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'rule1-allow-'));
  const d = deps(rec, scenarioName);
  try {
    const out = await runCensus(opts({ outDir: dir, ...over }), d);
    return { code: out.exitCode, logs: d.logs, gate: out.file };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const listedFalseCull = (over: Partial<{ name: string; cell: number; sub: number; pass: PassKind; state: number }> = {}) =>
  record(2, [{ name: 'envcell_a9b4016a', cell: CELL_4016A, sub: ENV_CELL, pass: 'main', state: 1, ...over }]);

// ---------------------------------------------------------------------------------------------------------------------------------

describe('rule 1 census allow-list: the scope', () => {
  it('applies only to the run where rule 1 alone is dry', () => {
    expect(isRule1OnlyRun(['doorclosedry=1'])).toBe(true);
    expect(isRule1OnlyRun(['doorclosedry=1', 'debug=1', 'objbatch=0'])).toBe(true);
    expect(isRule1OnlyRun(['doorclosedry=true'])).toBe(true);
    expect(isRule1OnlyRun([])).toBe(false);
    expect(isRule1OnlyRun(['debug=1'])).toBe(false);
    expect(isRule1OnlyRun(['doorclosedry=0'])).toBe(false);
    expect(isRule1OnlyRun(['doorclosedry=1', 'doorwayquerydry=1'])).toBe(false);   // the both run
    expect(isRule1OnlyRun(['doorwayquerydry=1'])).toBe(false);                     // rule 2 alone
    expect(isRule1OnlyRun(['doorclosedry=1', 'doorwayflooddry=1'])).toBe(false);   // the flood dry too
    expect(isRule1OnlyRun(['doorclosedry=1', 'doorwayquerydry=0'])).toBe(true);    // a switch turned off is not dry
  });

  it('the allow-list covers one (scenario, cell) pair once, every entry cites the triage file, and the file names the cell', () => {
    expect(existsSync(join(REPO, RULE1_TRIAGE_DOC))).toBe(true);
    const doc = readFileSync(join(REPO, RULE1_TRIAGE_DOC), 'utf8');
    const seen = new Set<string>();
    for (const e of RULE1_RESIDUAL_ALLOWLIST) {
      const key = `${e.scenario}/${e.cell}`;
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
      expect(e.evidence, key).toMatch(/triage file/);
      expect(doc, key).toContain(e.cell.toString(16));
      expect(doc, key).toContain(e.door);
    }
    expect(RULE1_RESIDUAL_ALLOWLIST.map((e) => e.scenario).sort()).toEqual(['town-40fps', 'town-40fps', 'town-40fps', 'town-40fps', 'town-40fps', 'town-noon', 'town-noon', 'town-noon', 'town-noon', 'town-noon']);
  });

  it('every allow-list entry is preceded by a comment citing the triage file (source scan)', () => {
    const src = readFileSync(join(REPO, 'tools/lib/rule1-residual.ts'), 'utf8').split('\n');
    const start = src.findIndex((l) => l.includes('export const RULE1_RESIDUAL_ALLOWLIST'));
    const entries = src.map((l, i) => ({ l, i })).filter(({ l, i }) => i > start && /^\s*\{ scenario:/.test(l));
    expect(entries.length).toBe(RULE1_RESIDUAL_ALLOWLIST.length);
    for (const { i } of entries) expect(src[i - 1], `line ${i + 1}`).toMatch(/^\s*\/\/ Triage file/);
  });
});

describe('rule 1 census allow-list: the gate', () => {
  it('an allow-listed false cull passes (exit 0, file written) and is LISTED under its own heading in the log and the file', async () => {
    const r = await run(listedFalseCull());
    expect(r.code).toBe(0);
    const log = r.logs.join('\n');
    expect(log).toMatch(/1 distinct tagged draws, 1 false culls \(1 excused by the rule 1 allow-list, 0 failing\)/);
    expect(log).toContain('### excused false culls: rule 1 residual');
    expect(log).toContain('| a9b4016a | 7A9B401E | envcell_a9b4016a |');
    expect(log).toContain(RULE1_TRIAGE_DOC);
    expect(r.gate?.falseCullGate).toMatchObject({ scope: 'rule1-only', scenario: 'town-40fps' });
    expect(r.gate?.falseCullGate?.excused.map((x) => x.row.cell)).toEqual([CELL_4016A]);
    expect(r.gate?.falseCullGate?.failing).toEqual([]);
    expect(r.gate?.analysis.wouldCull.falseCulls).toBe(1); // the analysis itself still counts it
  });

  it('the same cell in a run where rule 2 is dry still fails (alone, and in the both run)', async () => {
    for (const params of [['doorwayquerydry=1', 'debug=1'], ['doorclosedry=1', 'doorwayquerydry=1', 'debug=1'], ['doorclosedry=1', 'doorwayflooddry=1']]) {
      const r = await run(listedFalseCull(), { params });
      expect(r.code, params.join(' ')).toBe(EXIT_FALSE_CULL);
      expect(r.logs.join('\n')).not.toContain('excused false culls');
      expect(r.gate?.falseCullGate).toMatchObject({ scope: 'strict', excused: [] });
    }
  });

  it('the same cell in a scenario that is not listed still fails', async () => {
    const r = await run(listedFalseCull(), {}, 'town-dusk');
    expect(r.code).toBe(EXIT_FALSE_CULL);
    expect(r.gate?.falseCullGate?.excused).toEqual([]);
    expect(r.gate?.falseCullGate?.failing.length).toBe(1);
  });

  it('a cell that is not listed fails, with the rule 1 scope and the right scenario', async () => {
    const r = await run(listedFalseCull({ name: 'envcell_a9b4016b', cell: CELL_4016B }));
    expect(r.code).toBe(EXIT_FALSE_CULL);
    expect(r.logs.join('\n')).toMatch(/1 FALSE CULLS/);
  });

  it('a server-object part in a listed cell number, and a shadow-pass sample of a listed env cell, still fail', async () => {
    expect((await run(listedFalseCull({ name: 'part_0', sub: SERVER_OBJECT }))).code).toBe(EXIT_FALSE_CULL);
    // A shadow-pass sample of the listed cell (a main-pass tagged draw with no sample keeps the record a real world capture).
    const shadow = (state: number) => record(2, [
      { name: 'envcell_a9b4016b', cell: CELL_4016B, sub: ENV_CELL, pass: 'main', state: 0 },
      { name: 'envcell_a9b4016a', cell: CELL_4016A, sub: ENV_CELL, pass: 'shadow', state },
    ]);
    expect((await run(shadow(0))).code).toBe(0);                  // positive control: the same record without the shadow sample passes
    expect((await run(shadow(1))).code).toBe(EXIT_FALSE_CULL);
  });

  it('a listed false cull next to an unlisted one: the unlisted one fails and only the listed one is excused', async () => {
    const rec = record(2, [
      { name: 'envcell_a9b4016a', cell: CELL_4016A, sub: ENV_CELL, pass: 'main', state: 1 },
      { name: 'envcell_a9b4016b', cell: CELL_4016B, sub: ENV_CELL, pass: 'main', state: 1 },
    ]);
    const r = await run(rec);
    expect(r.code).toBe(EXIT_FALSE_CULL);
    expect(r.gate?.falseCullGate?.excused.map((x) => x.row.cell)).toEqual([CELL_4016A]);
    expect(r.gate?.falseCullGate?.failing.map((x) => x.cell)).toEqual([CELL_4016B]);
  });

  it('without --fail-on-false-cull nothing is classified and no gate is written', async () => {
    const r = await run(listedFalseCull(), { failOnFalseCull: false });
    expect(r.code).toBe(0);
    expect(r.gate?.falseCullGate).toBeUndefined();
  });

  it('classifyFalseCulls and residualEntryFor agree with the table on the rows the analysis produces', () => {
    const rows = analyzeCensus(listedFalseCull()).wouldCull.rows;
    expect(rows.length).toBe(1);
    expect(residualEntryFor(rows[0], 'town-40fps')?.door).toBe('7A9B401E');
    expect(residualEntryFor(rows[0], 'town-noon')?.door).toBe('7A9B401E');
    expect(residualEntryFor(rows[0], 'dungeon-1')).toBeNull();
    expect(classifyFalseCulls(rows, 'town-40fps', ['doorclosedry=1']).excused.length).toBe(1);
    expect(classifyFalseCulls(rows, 'town-40fps', []).failing.length).toBe(1);
    expect(formatExcused(classifyFalseCulls(rows, 'town-40fps', []))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The pixel bound, on the real town-40fps run (GL row order: y counted from the bottom of the 708 px frame)

const DOORS = [
  { name: 'server_7a9b4016_Door', px: [858, 548, 874, 567] },
  { name: 'server_7a9b401a_Door', px: [507, 546, 522, 567] },
  { name: 'server_7a9b401e_Door', px: [360, 540, 387, 568] },
  { name: 'server_7a9b401f_Door', px: [410, 542, 435, 568] },
];
/** The 20 pixels of /home/danie/perf-lab/probes/rule1-triage-20261207/shots-town-40fps/rule1-shots.json (yTopLeft 167 and 162 of 708 rows), with their max deltas. */
const REAL_PIXELS = [
  ...Array.from({ length: 15 }, (_, i) => ({ x: 370 + i, y: 540, d: [4, 5, 5, 6, 7, 8, 9, 10, 10, 9, 8, 7, 6, 5, 4][i] })),
  ...Array.from({ length: 5 }, (_, i) => ({ x: 512 + i, y: 545, d: [9, 9, 10, 9, 9][i] })),
];

describe('rule 1 pixel A/B bound', () => {
  it('the bound is 32 px, delta 12, two rows below to one above a door\'s bottom row', () => {
    expect(RULE1_PIXEL_BOUND).toMatchObject({ maxPixels: 32, maxDelta: 12, bottomRowsBelow: 2, bottomRowsAbove: 1 });
  });

  it('accepts the measured residual: 20 px, max delta 10, rows 540 (door 7A9B401E) and 545 (door 7A9B401A)', () => {
    const v = rule1PixelBound(REAL_PIXELS, DOORS);
    expect(v).toMatchObject({ ok: true, pixels: 20, maxDelta: 10, outsideDoorBottom: 0, problems: [] });
  });

  it('fails more than 32 pixels, even at a door foot', () => {
    const many = Array.from({ length: 33 }, (_, i) => ({ x: 360 + (i % 28), y: 540, d: 4 }));
    expect(rule1PixelBound(many.slice(0, 32), DOORS).ok).toBe(true);
    const v = rule1PixelBound(many, DOORS);
    expect(v.ok).toBe(false);
    expect(v.problems.join(' ')).toMatch(/33 differing pixels/);
  });

  it('fails a channel delta above 12 and accepts exactly 12', () => {
    expect(rule1PixelBound([{ x: 370, y: 540, d: 12 }], DOORS).ok).toBe(true);
    const v = rule1PixelBound([{ x: 370, y: 540, d: 13 }], DOORS);
    expect(v.ok).toBe(false);
    expect(v.problems.join(' ')).toMatch(/delta 13/);
  });

  it('fails a pixel in the body of a door (a room showing through the leaf) and a pixel away from every door', () => {
    const body = rule1PixelBound([{ x: 370, y: 555, d: 4 }], DOORS);
    expect(body).toMatchObject({ ok: false, outsideDoorBottom: 1 });
    expect(body.problems.join(' ')).toMatch(/outside a closed door's bottom rows, first at x 370 y 555/);
    expect(rule1PixelBound([{ x: 700, y: 540, d: 4 }], DOORS).ok).toBe(false);
    expect(rule1PixelBound([{ x: 370, y: 540, d: 4 }], []).ok).toBe(false); // no door boxes: nothing to be a bottom row of
  });

  it('the bottom-row window is y0-2 to y0+1 and x within 2 px of the box', () => {
    const door = [{ name: 'd', px: [100, 50, 120, 90] }];
    const at = (x: number, y: number) => rule1PixelBound([{ x, y, d: 1 }], door).ok;
    expect([at(110, 48), at(110, 49), at(110, 50), at(110, 51)]).toEqual([true, true, true, true]);
    expect([at(110, 47), at(110, 52)]).toEqual([false, false]);
    expect([at(98, 50), at(122, 50)]).toEqual([true, true]);
    expect([at(97, 50), at(123, 50)]).toEqual([false, false]);
  });

  it('zero differing pixels is within the bound (the probe reports that case on its own, exit 3)', () => {
    expect(rule1PixelBound([], DOORS).ok).toBe(true);
  });
});
