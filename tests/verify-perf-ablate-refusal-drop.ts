/**
 * perf-ablate refusal drop: a row whose REFUSAL is already settled (vacuous or dead control) is dropped from the remaining cycles (tools/lib/perf-ablate-lib.ts decideDrops / runAdaptive / simulateRefusalDrop),
 * against the same fake game page the rest of the perf-ablate tests use (tests/_harness/perfAblateWorld.ts). What these pin: the dropped row is refused with the reason the full run gives, a row that is
 * measured is NEVER dropped and runs every cycle (no verdict is decided early), the rows that stay keep interleaved, balanced arms, and ablate.json says what was dropped where.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ablationByName, type Ablation } from '../tools/lib/ablations.ts';
import {
  analyze, buildSchedule, cycleSteps, decideDrops, runAdaptive, runSchedule, simulateRefusalDrop,
  type AdaptiveRun, type RefusalDropOptions, type SliceRecord,
} from '../tools/lib/perf-ablate-lib.ts';
import { EXIT_REFUSED, formatSummary, parseArgs, runAblate, type AblateOptions, type PerfAblateDeps } from '../tools/perf-ablate.ts';
import type { PreflightResult } from '../tools/lib/perf-preflight.ts';
import type { PerfScenario, PinReport, PinState } from '../tools/lib/perf-scenario.ts';
import { FULL_WORLD, createFakeWorld, type WorldSpec } from './_harness/perfAblateWorld.ts';

const RUN = { sliceMs: 500, settleMs: 100, tolerantFingerprint: false };
const SEED = 7;
const plan = (cycles: number, over: Partial<RefusalDropOptions> = {}): RefusalDropOptions => ({ cycles, refusalDrop: true, ...over });

async function adaptive(spec: WorldSpec, names: string[], p: RefusalDropOptions): Promise<AdaptiveRun & { ablations: Ablation[] }> {
  const world = createFakeWorld(spec);
  const ablations = names.map(ablationByName);
  return { ...(await runAdaptive(world.page, ablations, p, RUN)), ablations };
}
/** Today's run: the whole fixed schedule, analysed once. */
async function fixed(spec: WorldSpec, names: string[], cycles: number): Promise<{ records: SliceRecord[]; ablations: Ablation[]; rows: ReturnType<typeof analyze>['ablations'] }> {
  const world = createFakeWorld(spec);
  const ablations = names.map(ablationByName);
  const records = await runSchedule(world.page, buildSchedule(names, cycles), ablations, RUN);
  return { records, ablations, rows: analyze(records, ablations, { cycles, seed: SEED }).ablations };
}
const ablationCount = (rs: readonly SliceRecord[], name: string): number => rs.filter((r) => r.step.ablation === name).length;

describe('refusal drop: a refusal that is already settled', () => {
  const spec = { ...FULL_WORLD, buildings: 0 }; // no building to hide: vacuous from the first base slice
  const names = ['buildings.hidden', 'hud.hidden'];

  it('a vacuous row is dropped after its first cycle and refused with the reason the full run gives; the other row keeps its verdict', async () => {
    const full = await fixed(spec, names, 6);
    const run = await adaptive(spec, names, plan(6));
    expect(run.stops['buildings.hidden']).toMatchObject({ cycles: 1, why: 'refused' });
    expect(ablationCount(run.records, 'buildings.hidden'), 'the dropped row gets no slice after cycle 1').toBe(1);
    expect(run.records.length, 'fewer slices than the fixed schedule').toBeLessThan(full.records.length);
    const early = analyze(run.records, run.ablations, { cycles: 6, seed: SEED, stops: run.stops }).ablations;
    expect(early['buildings.hidden']).toMatchObject({ refused: true, vacuous: true, droppedEarly: { cycles: 1 } });
    expect(full.rows['buildings.hidden']).toMatchObject({ refused: true, vacuous: true });
    expect(early['buildings.hidden'].reason).toBe(full.rows['buildings.hidden'].reason);
    expect(early['hud.hidden'].refused).toBe(false);
    expect(early['hud.hidden'].work!.verdict).toBe(full.rows['hud.hidden'].work!.verdict);
    expect(early['hud.hidden'].work!.deltaMs).toBeCloseTo(full.rows['hud.hidden'].work!.deltaMs, 1);
  });

  it('a dead control (the game re-shows the meshes) is dropped after its first ablated slice, as a refusal that is NOT vacuous', async () => {
    const dead = { ...FULL_WORLD, reshowScenery: true };
    const full = await fixed(dead, ['scenery.hidden', 'objects.hidden'], 6);
    const run = await adaptive(dead, ['scenery.hidden', 'objects.hidden'], plan(6));
    expect(run.stops['scenery.hidden']).toMatchObject({ cycles: 1, why: 'refused' });
    const early = analyze(run.records, run.ablations, { cycles: 6, seed: SEED, stops: run.stops }).ablations;
    expect(early['scenery.hidden'].refused).toBe(true);
    expect(early['scenery.hidden'].vacuous).toBeUndefined();
    expect(early['scenery.hidden'].reason).toMatch(/^control failed: the ablation did not take effect/);
    expect(full.rows['scenery.hidden'].reason).toMatch(/^control failed: the ablation did not take effect/);
    expect(early['objects.hidden'].work!.verdict).toBe(full.rows['objects.hidden'].work!.verdict);
  });

  it('when every row is refused the run ends after the first cycle, and the analysis still reports every row', async () => {
    const empty = { ...FULL_WORLD, buildings: 0, statics: 0 };
    const run = await adaptive(empty, ['buildings.hidden', 'statics.hidden'], plan(6));
    expect(run.records.length, 'one cycle of B A B A B').toBe(5);
    const a = analyze(run.records, run.ablations, { cycles: 6, seed: SEED, stops: run.stops });
    expect(Object.values(a.ablations).every((r) => r.refused && r.vacuous)).toBe(true);
    expect(a.noiseFloors).toEqual({}); // no measured row, so no floor was built
  });
});

describe('refusal drop: a measured row is never dropped', () => {
  const names = ['objects.anim', 'hud.hidden'];

  it('rows with a large effect, a small one or none run every cycle, with exactly the fixed schedule and the verdicts of the full run', async () => {
    for (const jitterMs of [0.05, 0.3, 4]) {
      const spec = { ...FULL_WORLD, jitterMs };
      const rows = [...names, 'statics.hidden'];
      const full = await fixed(spec, rows, 8);
      const run = await adaptive(spec, rows, plan(8));
      expect(run.stops, `jitter ${jitterMs}`).toEqual({});
      expect(run.records.map((r) => `${r.step.cycle}${r.step.kind}${r.step.ablation ?? ''}`)).toEqual(full.records.map((r) => `${r.step.cycle}${r.step.kind}${r.step.ablation ?? ''}`));
      const early = analyze(run.records, run.ablations, { cycles: 8, seed: SEED, stops: run.stops }).ablations;
      for (const n of rows) {
        expect(early[n].work!.verdict, `${n} at jitter ${jitterMs}`).toBe(full.rows[n].work!.verdict);
        expect(early[n].slices).toBe(8);
        expect(early[n].droppedEarly).toBeUndefined();
      }
    }
  });

  it('decideDrops on a measured row returns nothing at any cycle, however clear its effect already is', async () => {
    const run = await adaptive(FULL_WORLD, names, plan(8, { refusalDrop: false }));
    const ablations = names.map(ablationByName);
    for (let k = 1; k < 8; k++) expect(decideDrops(run.records.filter((r) => r.step.cycle < k), ablations, names, k, plan(8)), `after cycle ${k}`).toEqual({});
  });

  it('--no-refusal-drop: runs exactly the fixed schedule and drops nothing, even where a row is vacuous', async () => {
    const rows = ['buildings.hidden', ...names];
    const run = await adaptive({ ...FULL_WORLD, buildings: 0 }, rows, plan(6, { refusalDrop: false }));
    expect(run.stops).toEqual({});
    expect(run.records.map((r) => `${r.step.cycle}${r.step.kind}${r.step.ablation ?? ''}`)).toEqual(buildSchedule(rows, 6).map((s) => `${s.cycle}${s.kind}${s.ablation ?? ''}`));
  });
});

describe('refusal drop: the rows that stay keep interleaved, balanced arms and every base slice', () => {
  const names = ['buildings.hidden', 'scenery.hidden', 'objects.anim', 'hud.hidden'];

  it('a dropped row loses its ablation slice only: every cycle still has the full run\'s n+1 base slices, one slice per row still measured, and no ablation slice has a neighbour that is not a base slice', async () => {
    const run = await adaptive({ ...FULL_WORLD, buildings: 0, reshowScenery: true }, names, plan(8));
    expect(Object.keys(run.stops).sort(), 'the vacuous row and the dead-control row dropped out, the measured rows did not').toEqual(['buildings.hidden', 'scenery.hidden']);
    const r = run.records;
    expect(r.map((x) => x.step.index)).toEqual(r.map((_, i) => i));
    for (let i = 0; i < r.length; i++) {
      if (r[i].step.kind === 'ablation') {
        expect(r[i - 1]?.step.kind, `slice ${i} follows a base slice`).toBe('base');
        expect(r[i + 1]?.step.kind, `slice ${i} precedes a base slice`).toBe('base');
        expect(r[i - 1].step.cycle, `slice ${i}'s base is from its own cycle`).toBe(r[i].step.cycle);
      }
    }
    const cycles = [...new Set(r.map((x) => x.step.cycle))];
    expect(cycles).toEqual([0, 1, 2, 3, 4, 5, 6, 7]); // no row is measured out: every cycle runs, no gap
    for (const c of cycles) {
      const inCycle = r.filter((x) => x.step.cycle === c);
      const abl = inCycle.filter((x) => x.step.kind === 'ablation').map((x) => x.step.ablation as string);
      expect(inCycle[0].step.kind).toBe('base');
      expect(inCycle[inCycle.length - 1].step.kind).toBe('base');
      expect(new Set(abl).size, `cycle ${c}: each row once`).toBe(abl.length);
      expect(abl.sort(), `cycle ${c}: exactly the rows not yet dropped`).toEqual(names.filter((n) => !(n in run.stops) || run.stops[n].cycles > c).sort());
      expect(inCycle.filter((x) => x.step.kind === 'base').length, `cycle ${c}: the full run's base slices`).toBe(names.length + 1);
    }
    for (const n of names) expect(ablationCount(r, n), n).toBe(run.stops[n]?.cycles ?? 8);
    expect(r.filter((x) => x.step.kind === 'base').length, 'base slices: exactly the fixed schedule\'s').toBe(8 * (names.length + 1));
  });

  it('rows dropped at different cycles (a schedule built by hand) keep every base slice and every cycle B A ... B, with no two ablation slices adjacent', () => {
    const drops: Record<string, number> = { d: 1, b: 3 }; // d is dropped from cycle 1 on, b from cycle 3 on
    const all = ['a', 'b', 'c', 'd'];
    const steps: ReturnType<typeof cycleSteps> = [];
    for (let c = 0; c < 6; c++) steps.push(...cycleSteps(all, c, steps.length, new Set(all.filter((n) => n in drops && drops[n] <= c))));
    expect(steps.map((s) => s.index)).toEqual(steps.map((_, i) => i));
    for (let c = 0; c < 6; c++) {
      const cyc = steps.filter((s) => s.cycle === c);
      const rows = all.filter((n) => !(n in drops) || drops[n] > c);
      expect(cyc.filter((s) => s.kind === 'base').length, `cycle ${c}: base slices`).toBe(all.length + 1);
      expect(cyc.filter((s) => s.kind === 'ablation').map((s) => s.ablation).sort()).toEqual(rows);
      expect(cyc[0].kind).toBe('base');
      expect(cyc[cyc.length - 1].kind).toBe('base');
    }
    const kinds = steps.map((s) => s.kind);
    for (let i = 1; i < kinds.length; i++) expect(kinds[i] === 'ablation' && kinds[i - 1] === 'ablation', `slice ${i}`).toBe(false);
    for (let i = 0; i < kinds.length; i++) if (kinds[i] === 'ablation') { expect(kinds[i - 1]).toBe('base'); expect(kinds[i + 1]).toBe('base'); }
  });

  it('the ablation order rotates exactly as in the fixed schedule whoever has dropped out: each remaining row still takes each position once in any window of as many cycles as there are rows', () => {
    const all = ['a', 'b', 'c', 'd'];
    for (const dropped of [[], ['d'], ['a', 'c']]) {
      const left = all.filter((n) => !dropped.includes(n));
      for (let from = 0; from < 5; from++) {
        const slots = new Map<string, number[]>(left.map((n) => [n, []]));
        for (let c = from; c < from + all.length; c++) {
          const order = cycleSteps(all, c, 0).filter((s) => s.kind === 'ablation').map((s) => s.ablation!);
          expect(cycleSteps(all, c, 0, new Set(dropped)).filter((s) => s.kind === 'ablation').map((s) => s.ablation), `cycle ${c}: the fixed order with the dropped rows removed`).toEqual(order.filter((n) => !dropped.includes(n)));
          order.forEach((n, pos) => slots.get(n)?.push(pos));
        }
        for (const [n, ps] of slots) expect([...ps].sort(), `dropped ${dropped.join('')} from cycle ${from}: ${n}`).toEqual(all.map((_, i) => i));
      }
    }
  });

  it('the schedule with no row dropped is buildSchedule\'s, slice for slice', () => {
    const rows = ['a', 'b', 'c'];
    expect(cycleSteps(rows, 4, 31)).toEqual(buildSchedule(rows, 6).filter((s) => s.cycle === 4).map((s, i) => ({ ...s, index: 31 + i })));
  });

  it('replayed over a stored run: the measured rows come out exactly as the full run (same floor, delta, CI, phases), the dropped row is refused as the full run refuses it, and only ablation slices are gone', async () => {
    const spec = { ...FULL_WORLD, buildings: 0, reshowScenery: true };
    const stored = await fixed(spec, names, 6);
    const sim = simulateRefusalDrop(stored.records, stored.ablations, plan(6));
    expect(Object.keys(sim.stops).sort()).toEqual(['buildings.hidden', 'scenery.hidden']);
    expect(sim.stops['buildings.hidden']).toMatchObject({ cycles: 1, why: 'refused' });
    const lost = stored.records.length - sim.records.length;
    expect(lost, 'one ablation slice per dropped row per later cycle').toBe(2 * 5);
    expect(sim.records.filter((r) => r.step.kind === 'base').length).toBe(stored.records.filter((r) => r.step.kind === 'base').length);
    for (let i = 0; i < sim.records.length; i++) {
      expect(sim.records[i].step.index).toBe(i);
      if (sim.records[i].step.kind === 'ablation') { expect(sim.records[i - 1].step.kind).toBe('base'); expect(sim.records[i + 1].step.kind).toBe('base'); }
    }
    const full = analyze(stored.records, stored.ablations, { cycles: 6, seed: SEED });
    const early = analyze(sim.records, stored.ablations, { cycles: 6, seed: SEED, stops: sim.stops });
    for (const n of ['objects.anim', 'hud.hidden']) expect(early.ablations[n], n).toEqual(full.ablations[n]);
    expect(early.noiseFloors).toEqual(full.noiseFloors);
    expect(early.baseSlices).toBe(full.baseSlices);
    expect(early.baseWorkMs).toBe(full.baseWorkMs);
    for (const n of ['buildings.hidden', 'scenery.hidden']) expect({ refused: early.ablations[n].refused, vacuous: early.ablations[n].vacuous }).toEqual({ refused: full.ablations[n].refused, vacuous: full.ablations[n].vacuous });
    expect(simulateRefusalDrop(stored.records, stored.ablations, plan(6, { refusalDrop: false })).records.map((r) => `${r.step.cycle}${r.step.kind}${r.step.ablation ?? ''}`))
      .toEqual(stored.records.map((r) => `${r.step.cycle}${r.step.kind}${r.step.ablation ?? ''}`));
  });
});

describe('refusal drop: perf-ablate CLI and ablate.json', () => {
  const NOW = (): Date => new Date('2026-12-04T10:20:30.000Z');
  const tmp: string[] = [];
  afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
  const scenario = { name: 'fake-view' } as PerfScenario;
  const held: PinReport = { held: true, checks: [{ pin: 'preset', want: 'high', got: 'high', ok: true }], state: {} as PinState };
  const PRE: PreflightResult = { ok: true, reasons: [], errors: [], facts: { bridgeSessions: 1, otherSessions: 0, idleSecs: 4000, acclientProcesses: 0, busyPorts: [], psSession: 1, interactiveSession: 1, windowsCpuPct: 12 } };
  const deps = (world: ReturnType<typeof createFakeWorld>): PerfAblateDeps => ({
    runLive: async (fn) => fn(PRE), closeOwnPages: async () => {}, settle: async () => { throw new Error('unused'); },
    openSession: async () => ({ page: world.page, close: async () => {} }), loadScenario: () => scenario, goto: async () => ({ arrived: true, report: held }),
    readPins: async () => held, now: NOW, log: () => {},
  });
  const opts = (over: Partial<AblateOptions> = {}): AblateOptions => {
    const dir = mkdtempSync(join(tmpdir(), 'perf-ablate-refusal-drop-'));
    tmp.push(dir);
    return { scenario: 'fake-view', ablate: ['buildings.hidden', 'objects.anim'], slices: 6, sliceMs: 500, settleMs: 100, seed: 11, label: 'unit', runsDir: dir, json: false, settlePopulation: false, refusalDrop: true, attended: false, ...over };
  };

  it('the refusal drop is on by default and --no-refusal-drop turns it off', () => {
    const base = ['--scenario', 's', '--ablate', 'hud.hidden,objects.anim'];
    expect(parseArgs(base, NOW).refusalDrop).toBe(true);
    expect(parseArgs([...base, '--no-refusal-drop'], NOW).refusalDrop).toBe(false);
  });

  it('ablate.json lists which rows stopped, at which cycle and why, how many slices ran, and marks each stopped row', async () => {
    const o = opts();
    const { result } = await runAblate(o, deps(createFakeWorld({ ...FULL_WORLD, buildings: 0 })));
    expect(result!.options.refusalDrop).toBe(true);
    expect(result!.refusalDrop).toMatchObject({ enabled: true, plannedSlices: 30 });
    expect(result!.refusalDrop.rows['buildings.hidden']).toMatchObject({ cycles: 1, why: 'refused' });
    expect(Object.keys(result!.refusalDrop.rows)).toEqual(['buildings.hidden']);
    expect(result!.refusalDrop.runSlices).toBeLessThan(30);
    expect(result!.ablations['buildings.hidden']).toMatchObject({ refused: true, vacuous: true, droppedEarly: { cycles: 1 } });
    expect(formatSummary(result!)[0]).toMatch(/rows dropped once refused: buildings\.hidden after cycle 1/);
    expect(result!.ablations['objects.anim']).toMatchObject({ refused: false, slices: 6 });
    expect(result!.ablations['objects.anim'].droppedEarly).toBeUndefined();
    const onDisk = JSON.parse(readFileSync(join(o.runsDir, o.label, 'ablate.json'), 'utf8'));
    expect(onDisk.refusalDrop.rows).toEqual(result!.refusalDrop.rows);
    expect(JSON.parse(readFileSync(join(o.runsDir, o.label, 'records.json'), 'utf8')).length).toBe(result!.refusalDrop.runSlices);
  });

  it('with the refusal drop off the whole schedule runs and nothing is listed as stopped', async () => {
    const { result } = await runAblate(opts({ refusalDrop: false }), deps(createFakeWorld({ ...FULL_WORLD, buildings: 0 })));
    expect(result!.refusalDrop).toMatchObject({ enabled: false, plannedSlices: 30, runSlices: 30, rows: {} });
    expect(result!.ablations['buildings.hidden'].droppedEarly).toBeUndefined();
    expect(result!.ablations['buildings.hidden']).toMatchObject({ refused: true, vacuous: true, slices: 6 });
  });

  it('a session whose every row is vacuous still ends in exit 3, after one cycle instead of all of them', async () => {
    const { result, exitCode } = await runAblate(opts({ ablate: ['buildings.hidden', 'statics.hidden'] }), deps(createFakeWorld({ ...FULL_WORLD, buildings: 0, statics: 0 })));
    expect(exitCode).toBe(EXIT_REFUSED);
    expect(result!.refusalDrop.runSlices).toBe(5);
    expect(Object.values(result!.ablations).every((r) => r.refused && r.vacuous)).toBe(true);
  });
});
