/**
 * perf-ablate early stop: a row whose REFUSAL is already settled (vacuous or dead control) is dropped from the remaining cycles (tools/lib/perf-ablate-lib.ts decideStops / runAdaptive / simulateEarlyStop),
 * against the same fake game page the rest of the perf-ablate tests use (tests/_harness/perfAblateWorld.ts). What these pin: the dropped row is refused with the reason the full run gives, a row that is
 * measured is NEVER dropped and runs every cycle (no verdict is decided early), the rows that stay keep interleaved, balanced arms, and ablate.json says what was dropped where.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ablationByName, type Ablation } from '../tools/lib/ablations.ts';
import {
  analyze, buildSchedule, cycleSteps, decideStops, runAdaptive, runSchedule, simulateEarlyStop,
  type AdaptiveRun, type EarlyStopOptions, type SliceRecord,
} from '../tools/lib/perf-ablate-lib.ts';
import { EXIT_REFUSED, formatSummary, parseArgs, runAblate, type AblateOptions, type PerfAblateDeps } from '../tools/perf-ablate.ts';
import type { PreflightResult } from '../tools/lib/perf-preflight.ts';
import type { PerfScenario, PinReport, PinState } from '../tools/lib/perf-scenario.ts';
import { FULL_WORLD, createFakeWorld, type WorldSpec } from './_harness/perfAblateWorld.ts';

const RUN = { sliceMs: 500, settleMs: 100, tolerantFingerprint: false };
const SEED = 7;
const plan = (cycles: number, over: Partial<EarlyStopOptions> = {}): EarlyStopOptions => ({ cycles, earlyStop: true, ...over });

async function adaptive(spec: WorldSpec, names: string[], p: EarlyStopOptions): Promise<AdaptiveRun & { ablations: Ablation[] }> {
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

describe('early stop: a refusal that is already settled', () => {
  const spec = { ...FULL_WORLD, buildings: 0 }; // no building to hide: vacuous from the first base slice
  const names = ['buildings.hidden', 'hud.hidden'];

  it('a vacuous row is dropped after its first cycle and refused with the reason the full run gives; the other row keeps its verdict', async () => {
    const full = await fixed(spec, names, 6);
    const run = await adaptive(spec, names, plan(6));
    expect(run.stops['buildings.hidden']).toMatchObject({ cycles: 1, why: 'refused' });
    expect(ablationCount(run.records, 'buildings.hidden'), 'the dropped row gets no slice after cycle 1').toBe(1);
    expect(run.records.length, 'fewer slices than the fixed schedule').toBeLessThan(full.records.length);
    const early = analyze(run.records, run.ablations, { cycles: 6, seed: SEED, stops: run.stops }).ablations;
    expect(early['buildings.hidden']).toMatchObject({ refused: true, vacuous: true, stoppedEarly: { cycles: 1 } });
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

describe('early stop: a measured row is never dropped', () => {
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
        expect(early[n].stoppedEarly).toBeUndefined();
      }
    }
  });

  it('decideStops on a measured row returns nothing at any cycle, however clear its effect already is', async () => {
    const run = await adaptive(FULL_WORLD, names, plan(8, { earlyStop: false }));
    const ablations = names.map(ablationByName);
    for (let k = 1; k < 8; k++) expect(decideStops(run.records.filter((r) => r.step.cycle < k), ablations, names, k, plan(8)), `after cycle ${k}`).toEqual({});
  });

  it('--no-early-stop: runs exactly the fixed schedule and drops nothing, even where a row is vacuous', async () => {
    const rows = ['buildings.hidden', ...names];
    const run = await adaptive({ ...FULL_WORLD, buildings: 0 }, rows, plan(6, { earlyStop: false }));
    expect(run.stops).toEqual({});
    expect(run.records.map((r) => `${r.step.cycle}${r.step.kind}${r.step.ablation ?? ''}`)).toEqual(buildSchedule(rows, 6).map((s) => `${s.cycle}${s.kind}${s.ablation ?? ''}`));
  });
});

describe('early stop: the rows that stay keep interleaved, balanced arms', () => {
  const names = ['buildings.hidden', 'scenery.hidden', 'objects.anim', 'hud.hidden'];

  it('every cycle is B A B ... B over the rows still measured: one slice per row, no two ablation slices adjacent, every ablation slice paired with a base slice before and after', async () => {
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
    expect(cycles).toEqual(cycles.map((_, i) => i)); // no gap: cycles are consecutive from 0
    for (const c of cycles) {
      const inCycle = r.filter((x) => x.step.cycle === c);
      const abl = inCycle.filter((x) => x.step.kind === 'ablation').map((x) => x.step.ablation as string);
      expect(inCycle[0].step.kind).toBe('base');
      expect(inCycle[inCycle.length - 1].step.kind).toBe('base');
      expect(new Set(abl).size, `cycle ${c}: each row once`).toBe(abl.length);
      expect(abl.sort(), `cycle ${c}: exactly the rows not yet stopped`).toEqual(names.filter((n) => !(n in run.stops) || run.stops[n].cycles > c).sort());
      expect(inCycle.filter((x) => x.step.kind === 'base').length, `cycle ${c}: one more base slice than rows`).toBe(abl.length + 1);
    }
    for (const n of names) expect(ablationCount(r, n), n).toBe(run.stops[n]?.cycles ?? 8);
  });

  it('rows leaving at different cycles (a schedule built by hand) keep every cycle B A ... B with one slice per remaining row', () => {
    const leaves: Record<string, number> = { d: 1, b: 3 }; // d is gone from cycle 1 on, b from cycle 3 on
    const all = ['a', 'b', 'c', 'd'];
    const steps = [];
    for (let c = 0; c < 6; c++) steps.push(...cycleSteps(all.filter((n) => !(n in leaves) || leaves[n] > c), c, steps.length));
    expect(steps.map((s) => s.index)).toEqual(steps.map((_, i) => i));
    for (let c = 0; c < 6; c++) {
      const cyc = steps.filter((s) => s.cycle === c);
      const rows = all.filter((n) => !(n in leaves) || leaves[n] > c);
      expect(cyc.map((s) => s.kind)).toEqual(['base', ...rows.flatMap(() => ['ablation', 'base'])]);
      expect(cyc.filter((s) => s.kind === 'ablation').map((s) => s.ablation).sort()).toEqual(rows);
    }
    const kinds = steps.map((s) => s.kind);
    for (let i = 1; i < kinds.length; i++) expect(kinds[i] === 'ablation' && kinds[i - 1] === 'ablation', `slice ${i}`).toBe(false);
  });

  it('within any window of as many cycles as there are rows, each row takes each position in the cycle once (the rotation keeps counterbalancing as rows leave)', () => {
    for (const active of [['a', 'b', 'c', 'd'], ['a', 'c', 'd'], ['c', 'd']]) {
      for (let from = 0; from < 5; from++) {
        const slots = new Map<string, number[]>(active.map((n) => [n, []]));
        for (let c = from; c < from + active.length; c++) cycleSteps(active, c, 0).filter((s) => s.kind === 'ablation').forEach((s, pos) => slots.get(s.ablation!)!.push(pos));
        for (const [n, ps] of slots) expect([...ps].sort(), `${active.join('')} from cycle ${from}: ${n}`).toEqual(active.map((_, i) => i));
      }
    }
  });

  it('the schedule with every row active is buildSchedule\'s, slice for slice', () => {
    const rows = ['a', 'b', 'c'];
    expect(cycleSteps(rows, 4, 31)).toEqual(buildSchedule(rows, 6).filter((s) => s.cycle === 4).map((s, i) => ({ ...s, index: 31 + i })));
  });

  it('the replay of a stored run drops the same way: the replayed slices stay interleaved and its stops are what decideStops says on them', async () => {
    const spec = { ...FULL_WORLD, buildings: 0 };
    const stored = await fixed(spec, names, 6);
    const sim = simulateEarlyStop(stored.records, stored.ablations, plan(6));
    expect(sim.stops['buildings.hidden']).toMatchObject({ cycles: 1, why: 'refused' });
    expect(sim.records.length).toBeLessThan(stored.records.length);
    for (const c of new Set(sim.records.map((r) => r.step.cycle))) {
      const inCycle = sim.records.filter((r) => r.step.cycle === c);
      expect(inCycle.filter((r) => r.step.kind === 'base').length, `replayed cycle ${c}: one more base slice than ablation slices`).toBe(inCycle.filter((r) => r.step.kind === 'ablation').length + 1);
    }
    for (let i = 0; i < sim.records.length; i++) {
      expect(sim.records[i].step.index).toBe(i);
      if (sim.records[i].step.kind === 'ablation') { expect(sim.records[i - 1].step.kind).toBe('base'); expect(sim.records[i + 1].step.kind).toBe('base'); }
    }
    expect(simulateEarlyStop(stored.records, stored.ablations, plan(6, { earlyStop: false })).records.map((r) => `${r.step.cycle}${r.step.kind}${r.step.ablation ?? ''}`))
      .toEqual(stored.records.map((r) => `${r.step.cycle}${r.step.kind}${r.step.ablation ?? ''}`));
  });
});

describe('early stop: perf-ablate CLI and ablate.json', () => {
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
    const dir = mkdtempSync(join(tmpdir(), 'perf-ablate-early-'));
    tmp.push(dir);
    return { scenario: 'fake-view', ablate: ['buildings.hidden', 'objects.anim'], slices: 6, sliceMs: 500, settleMs: 100, seed: 11, label: 'unit', runsDir: dir, json: false, settlePopulation: false, earlyStop: true, attended: false, ...over };
  };

  it('early stop is on by default and --no-early-stop turns it off', () => {
    const base = ['--scenario', 's', '--ablate', 'hud.hidden,objects.anim'];
    expect(parseArgs(base, NOW).earlyStop).toBe(true);
    expect(parseArgs([...base, '--no-early-stop'], NOW).earlyStop).toBe(false);
  });

  it('ablate.json lists which rows stopped, at which cycle and why, how many slices ran, and marks each stopped row', async () => {
    const o = opts();
    const { result } = await runAblate(o, deps(createFakeWorld({ ...FULL_WORLD, buildings: 0 })));
    expect(result!.options.earlyStop).toBe(true);
    expect(result!.earlyStop).toMatchObject({ enabled: true, plannedSlices: 30 });
    expect(result!.earlyStop.rows['buildings.hidden']).toMatchObject({ cycles: 1, why: 'refused' });
    expect(Object.keys(result!.earlyStop.rows)).toEqual(['buildings.hidden']);
    expect(result!.earlyStop.runSlices).toBeLessThan(30);
    expect(result!.ablations['buildings.hidden']).toMatchObject({ refused: true, vacuous: true, stoppedEarly: { cycles: 1 } });
    expect(formatSummary(result!)[0]).toMatch(/rows dropped once refused: buildings\.hidden after cycle 1/);
    expect(result!.ablations['objects.anim']).toMatchObject({ refused: false, slices: 6 });
    expect(result!.ablations['objects.anim'].stoppedEarly).toBeUndefined();
    const onDisk = JSON.parse(readFileSync(join(o.runsDir, o.label, 'ablate.json'), 'utf8'));
    expect(onDisk.earlyStop.rows).toEqual(result!.earlyStop.rows);
    expect(JSON.parse(readFileSync(join(o.runsDir, o.label, 'records.json'), 'utf8')).length).toBe(result!.earlyStop.runSlices);
  });

  it('with early stop off the whole schedule runs and nothing is listed as stopped', async () => {
    const { result } = await runAblate(opts({ earlyStop: false }), deps(createFakeWorld({ ...FULL_WORLD, buildings: 0 })));
    expect(result!.earlyStop).toMatchObject({ enabled: false, plannedSlices: 30, runSlices: 30, rows: {} });
    expect(result!.ablations['buildings.hidden'].stoppedEarly).toBeUndefined();
    expect(result!.ablations['buildings.hidden']).toMatchObject({ refused: true, vacuous: true, slices: 6 });
  });

  it('a session whose every row is vacuous still ends in exit 3, after one cycle instead of all of them', async () => {
    const { result, exitCode } = await runAblate(opts({ ablate: ['buildings.hidden', 'statics.hidden'] }), deps(createFakeWorld({ ...FULL_WORLD, buildings: 0, statics: 0 })));
    expect(exitCode).toBe(EXIT_REFUSED);
    expect(result!.earlyStop.runSlices).toBe(5);
    expect(Object.values(result!.ablations).every((r) => r.refused && r.vacuous)).toBe(true);
  });
});
