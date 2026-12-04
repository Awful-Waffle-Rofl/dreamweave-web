/**
 * perf-ablate: the ablation catalog (tools/lib/ablations.ts), the slice runner and analysis (tools/lib/perf-ablate-lib.ts) and the CLI
 * (tools/perf-ablate.ts), against the fake page in tests/_harness/perfAblateWorld.ts (real three.js scene, real hidden-subtree matrix skip, real
 * FramePhaseTimer; the other members mirror the shapes cited in that file). No browser, no source-text reads.
 *
 * Every assertion about size is against the fake world's KNOWN cost model (FAKE_COSTS), so a test run on trivial data fails: with no animated objects
 * the objects.anim row cannot reach its expected -3.3 ms, and a control that would pass with zero draws everywhere is refused by judgeControl.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ABLATIONS, ABLATION_NAMES, CONTROL_FRAMES, ablationByName, diffFingerprints, fingerprintTask, judgeControl,
  type Ablation, type SceneFingerprint,
} from '../tools/lib/ablations.ts';
import {
  FLOOR_PAIRS, METRIC_KEYS, analyze, buildSchedule, metricSeries, runSchedule, type SliceRecord,
} from '../tools/lib/perf-ablate-lib.ts';
import { compareArms, diffOfMedians, noiseFloor } from '../tools/lib/perf-stats.ts';
import { REFUSING_PREFLIGHT, defaultDeps, parseArgs, runAblate, type AblateOptions, type PerfAblateDeps } from '../tools/perf-ablate.ts';
import type { PerfScenario, PinReport, PinState } from '../tools/lib/perf-scenario.ts';
import { FAKE_COSTS, FULL_WORLD, createFakeWorld, type WorldSpec } from './_harness/perfAblateWorld.ts';

const fp = async (w: ReturnType<typeof createFakeWorld>): Promise<SceneFingerprint> => (await w.page.evaluate(fingerprintTask())) as SceneFingerprint;
const RUN = { sliceMs: 500, settleMs: 100, tolerantFingerprint: false };
const CYCLES = 6;

async function record(spec: WorldSpec, names: string[], cycles = CYCLES): Promise<{ records: SliceRecord[]; ablations: Ablation[]; world: ReturnType<typeof createFakeWorld> }> {
  const world = createFakeWorld(spec);
  const ablations = names.map(ablationByName);
  const records = await runSchedule(world.page, buildSchedule(names, cycles), ablations, RUN);
  return { records, ablations, world };
}

describe('catalog', () => {
  it('has the v1 entries, each with apply, revert and a control', () => {
    expect(ABLATION_NAMES).toEqual(expect.arrayContaining([
      'objects.anim', 'objects.hidden', 'buildings.hidden', 'scenery.hidden', 'terrain.hidden', 'particles.hidden', 'sky.hidden', 'hud.hidden', 'render.null',
    ]));
    expect(new Set(ABLATION_NAMES).size).toBe(ABLATION_NAMES.length);
    for (const a of ABLATIONS) {
      expect(a.apply.length, a.name).toBeGreaterThan(20);
      expect(a.revert.length, a.name).toBeGreaterThan(20);
      expect(a.control.observe, a.name).toContain(`${CONTROL_FRAMES}`);
      expect(a.describe, a.name).toMatch(/\S/);
      expect(`${a.name}${a.describe}${a.apply}${a.revert}${a.control.observe}`, a.name).not.toMatch(new RegExp('[' + String.fromCharCode(0x2013, 0x2014) + ']'));
    }
  });
  it('refuses an unknown name and says what the catalog holds', () => {
    expect(() => ablationByName('nope.hidden')).toThrow(/catalog: objects\.anim/);
  });
});

describe('apply then revert', () => {
  for (const a of ABLATIONS) {
    it(`${a.name}: apply changes the scene fingerprint and revert restores it exactly`, async () => {
      const w = createFakeWorld(FULL_WORLD);
      const before = await fp(w);
      const info = await w.page.evaluate(a.apply);
      const during = await fp(w);
      expect(diffFingerprints(before, during).length, `${a.name} apply did nothing observable (info ${JSON.stringify(info)})`).toBeGreaterThan(0);
      await w.page.evaluate(a.apply); // idempotent: a second apply must not overwrite what the first saved
      await w.page.evaluate(a.revert);
      const after = await fp(w);
      expect(diffFingerprints(before, after)).toEqual([]);
    });
  }
  it('a root that was already hidden goes back hidden', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const pre = w.scene.children.find((c) => c.name.startsWith('sceneryinst_'))!;
    pre.visible = false;
    const a = ablationByName('scenery.hidden');
    await w.page.evaluate(a.apply);
    await w.page.evaluate(a.revert);
    expect(pre.visible).toBe(false);
    expect(w.scene.children.filter((c) => c.name.startsWith('sceneryinst_') && c.visible).length).toBe(FULL_WORLD.scenery - 1);
  });
  it('objects.hidden leaves the local player visible; objects.anim leaves no own property after revert', async () => {
    const w = createFakeWorld(FULL_WORLD);
    await w.page.evaluate(ablationByName('objects.hidden').apply);
    expect(w.scene.children.find((c) => c.name === 'player_character')!.visible).toBe(true);
    expect(w.scene.children.filter((c) => c.name.startsWith('server_') && c.visible).length).toBe(0);
    await w.page.evaluate(ablationByName('objects.anim').apply);
    expect(Object.prototype.hasOwnProperty.call(w.som, 'updateAnimations')).toBe(true);
    await w.page.evaluate(ablationByName('objects.anim').revert);
    expect(Object.prototype.hasOwnProperty.call(w.som, 'updateAnimations')).toBe(false);
  });
  it('a frameHook that was set goes back as the same function', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const hook = w.sceneManager.frameHook;
    await w.page.evaluate(ablationByName('render.null').apply);
    expect(w.sceneManager.frameHook).not.toBe(hook);
    await w.page.evaluate(ablationByName('render.null').revert);
    expect(w.sceneManager.frameHook).toBe(hook);
  });
});

describe('controls', () => {
  for (const a of ABLATIONS) {
    it(`${a.name}: observed quantity is above 0 in base and passes its control once applied`, async () => {
      const w = createFakeWorld(FULL_WORLD);
      const base = (await w.page.evaluate(a.control.observe)) as number;
      expect(base, `${a.name} base quantity`).toBeGreaterThan(0);
      await w.page.evaluate(a.apply);
      const abl = (await w.page.evaluate(a.control.observe)) as number;
      expect(judgeControl(a.control.expect, [base], [abl]).ok, `${a.name}: base ${base} ablated ${abl}`).toBe(true);
      // The observer leaves the page as it found it.
      await w.page.evaluate(a.revert);
      expect(Object.prototype.hasOwnProperty.call(w.renderer, 'renderBufferDirect')).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(Object.getPrototypeOf(w.som), 'updateAnimations')).toBe(true);
    });
  }
  it('the draw observer agrees with an independent host-side count', async () => {
    const w = createFakeWorld(FULL_WORLD);
    expect(await w.page.evaluate(ablationByName('scenery.hidden').control.observe)).toBe(w.drawsByPrefix('sceneryinst_', 3));
    expect(await w.page.evaluate(ablationByName('scenery.hidden').control.observe)).toBe(FULL_WORLD.scenery);
    expect(await w.page.evaluate(ablationByName('objects.hidden').control.observe)).toBe(w.drawsByPrefix('server_', 3));
    expect(await w.page.evaluate(ablationByName('objects.hidden').control.observe)).toBe(FULL_WORLD.objects * 2); // each server object has two part meshes
  });
  it('the call observer counts one real updateAnimations per frame', async () => {
    const w = createFakeWorld(FULL_WORLD);
    expect(await w.page.evaluate(ablationByName('objects.anim').control.observe)).toBe(1);
  });
  it('a control with nothing to observe is vacuous and fails (zero draws everywhere would pass a naive check)', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, scenery: 0 });
    const a = ablationByName('scenery.hidden');
    const base = (await w.page.evaluate(a.control.observe)) as number;
    await w.page.evaluate(a.apply);
    const abl = (await w.page.evaluate(a.control.observe)) as number;
    expect([base, abl]).toEqual([0, 0]);
    const j = judgeControl(a.control.expect, [base], [abl]);
    expect(j.ok).toBe(false);
    expect(j.reason).toMatch(/vacuous/);
  });
  it('judgeControl: zero, dropBy, empty and non-finite inputs', () => {
    const zero = { kind: 'zero' } as const;
    expect(judgeControl(zero, [5, 6], [0, 0]).ok).toBe(true);
    expect(judgeControl(zero, [5, 6], [0, 1]).ok).toBe(false);
    expect(judgeControl(zero, [5, 0], [0, 0]).ok).toBe(false);
    expect(judgeControl(zero, [], [0]).ok).toBe(false);
    expect(judgeControl(zero, [5], []).ok).toBe(false);
    expect(judgeControl(zero, [Number.NaN], [0]).ok).toBe(false);
    expect(judgeControl(zero, [5], [Number.POSITIVE_INFINITY]).ok).toBe(false);
    expect(judgeControl({ kind: 'dropBy', frac: 0.95 }, [100], [4]).ok).toBe(true);
    expect(judgeControl({ kind: 'dropBy', frac: 0.95 }, [100], [6]).ok).toBe(false);
  });
});

describe('schedule', () => {
  const names = ['objects.anim', 'objects.hidden', 'render.null'];
  const sched = buildSchedule(names, 5);
  it('alternates base and ablation slices, each ablation once per cycle, and ends every cycle with a base', () => {
    for (const n of names) expect(sched.filter((s) => s.ablation === n).length).toBe(5);
    for (const s of sched.filter((x) => x.kind === 'ablation')) {
      expect(sched[s.index - 1].kind, `slice ${s.index} is preceded by a base slice`).toBe('base');
      expect(sched[s.index + 1].kind, `slice ${s.index} is followed by a base slice`).toBe('base');
    }
    expect(sched[0].kind).toBe('base');
    expect(sched[sched.length - 1].kind).toBe('base');
  });
  it('includes base/base pairs (a cycle ends with the base the next cycle starts after)', () => {
    let pairs = 0;
    for (let i = 1; i < sched.length; i++) if (sched[i].kind === 'base' && sched[i - 1].kind === 'base') pairs++;
    expect(pairs).toBe(4); // cycles - 1
  });
  it('rotates the ablation order one place per cycle and numbers slices from 0', () => {
    const orderOf = (c: number): string[] => sched.filter((s) => s.cycle === c && s.kind === 'ablation').map((s) => s.ablation!);
    expect(orderOf(0)).toEqual(names);
    expect(orderOf(1)).toEqual([names[1], names[2], names[0]]);
    expect(orderOf(3)).toEqual(names);
    expect(sched.map((s) => s.index)).toEqual(sched.map((_, i) => i));
  });
  it('refuses empty, duplicate and bad cycle counts', () => {
    expect(() => buildSchedule([], 3)).toThrow();
    expect(() => buildSchedule(['a', 'a'], 3)).toThrow(/duplicate/);
    expect(() => buildSchedule(['a'], 0)).toThrow();
  });
  it('runSchedule runs the schedule in order against the page and records every slice', async () => {
    const { records } = await record(FULL_WORLD, ['objects.anim', 'hud.hidden'], 3);
    expect(records.map((r) => r.step.kind)).toEqual(buildSchedule(['objects.anim', 'hud.hidden'], 3).map((s) => s.kind));
    expect(records.every((r) => r.frames.length > 10)).toBe(true);
    expect(records.filter((r) => r.step.kind === 'base').every((r) => Object.keys(r.observations).sort().join() === 'hud.hidden,objects.anim')).toBe(true);
    expect(records.filter((r) => r.step.kind === 'ablation').every((r) => Object.keys(r.observations).length === 1)).toBe(true);
    expect(records.filter((r) => r.step.kind === 'ablation').every((r) => r.restoreDiff.length === 0)).toBe(true);
  });
  it('the recorder refuses a page without diagnostics', async () => {
    const w = createFakeWorld(FULL_WORLD);
    w.page.win.__ac.framePhases = { enabled: false, frameMs: [], begin() {} };
    await expect(runSchedule(w.page, buildSchedule(['objects.anim'], 3), [ablationByName('objects.anim')], RUN)).rejects.toThrow(/diag=1/);
  });
});

describe('analysis (known cost model)', () => {
  it('attributes each ablation its modelled cost, with the floor, and keeps counts out of cost', async () => {
    const { records, ablations } = await record(FULL_WORLD, ['objects.anim', 'hud.hidden', 'render.null', 'objects.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 7 });
    const anim = a.ablations['objects.anim'];
    const animCost = FAKE_COSTS.animBase + FAKE_COSTS.animPerAnimated * (FULL_WORLD.animated + 1); // + the local player, animated too
    expect(animCost, 'the fixture must carry a real animation cost, or this test measures nothing').toBeGreaterThan(3);
    expect(anim.refused).toBe(false);
    expect(anim.work!.deltaMs).toBeCloseTo(-animCost, 0);
    expect(anim.work!.ci95[1]).toBeLessThan(0);
    expect(anim.work!.verdict).toBe('improved');
    expect(anim.attribution).toBe('costly');
    expect(anim.phases!.anim.deltaMs).toBeCloseTo(-animCost, 0);
    expect(anim.phases!.hud.verdict).toBe('neutral');
    expect(anim.phases!.render.verdict).toBe('neutral');
    expect(anim.work!.floorMs).toBeGreaterThan(0);
    expect(anim.work!.floorMs).toBeLessThan(0.5);
    const hud = a.ablations['hud.hidden'];
    expect(hud.work!.deltaMs).toBeCloseTo(-FAKE_COSTS.hud, 0);
    expect(hud.phases!.hud.deltaMs).toBeCloseTo(-FAKE_COSTS.hud, 0);
    const none = a.ablations['render.null'];
    expect(none.work!.deltaMs).toBeLessThan(-1.2); // ~44 draws at 0.03 plus the gfx hook's 0.2
    expect(none.phases!['render.submit'].deltaMs).toBeLessThan(-1);
    expect(none.phases!['render.matrix'].deltaMs).toBeLessThan(0);
    expect(none.phases!['render.matrix'].verdict).toBe('improved');
    const hidden = a.ablations['objects.hidden'];
    expect(hidden.work!.deltaMs).toBeLessThan(-0.3); // 16 part draws at 0.03 plus their matrix walk
    // counts live under context, never in the metric rows
    expect(Object.keys(hidden.context)).toEqual(expect.arrayContaining(['apply', 'drawCalls', 'triangles']));
    expect((hidden.context.drawCalls as { base: number; ablated: number }).ablated).toBeLessThan((hidden.context.drawCalls as { base: number }).base);
    expect(Object.keys(hidden.work!)).toEqual(['deltaMs', 'ci95', 'floorMs', 'lowPower', 'verdict']);
    expect(Object.keys(hidden.phases!).sort()).toEqual(METRIC_KEYS.filter((k) => k !== 'work').sort());
    expect(a.noiseFloors.work).toMatchObject({ pairs: FLOOR_PAIRS, sessionsPerArm: CYCLES });
    expect(hidden.work!.lowPower).toBe(false);
  });

  it('stats come from perf-stats: the row equals perf-stats run by hand on the same slices', async () => {
    const { records, ablations } = await record(FULL_WORLD, ['hud.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 99 });
    const mine = records.filter((r) => r.step.ablation === 'hud.hidden');
    const base = mine.map((r) => metricSeries(records[r.step.index - 1].frames, 'work'));
    const cand = mine.map((r) => metricSeries(r.frames, 'work'));
    expect(a.ablations['hud.hidden'].work!.deltaMs).toBe(diffOfMedians(base, cand, { seed: 99 + 7 }).deltaMs);
    const floor = noiseFloor([0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 0.2], { sessionsPerArm: CYCLES });
    const row = compareArms(base, cand, floor, { seed: 1 });
    expect(row.deltaMs).toBe(a.ablations['hud.hidden'].work!.deltaMs);
    expect(row.verdict).toBe('improved'); // a 0.8 ms effect clears a 0.3 ms floor and its CI excludes 0
    const wide = compareArms(base, cand, noiseFloor(Array.from({ length: 20 }, () => 1.5), { sessionsPerArm: CYCLES }), { seed: 1 });
    expect(wide.verdict).toBe('neutral'); // the same slices under a 1.5 ms floor: not distinguishable from noise
  });

  it('a cheap ablation under heavy noise is neutral, not a verdict of zero cost', async () => {
    const { records, ablations } = await record({ ...FULL_WORLD, jitterMs: 4 }, ['statics.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 3 });
    expect(a.ablations['statics.hidden'].work!.verdict).toBe('neutral');
    expect(a.ablations['statics.hidden'].attribution).toBe('below-floor');
  });

  it('fewer than 6 slices per arm is flagged low power', async () => {
    const { records, ablations } = await record(FULL_WORLD, ['objects.anim'], 4);
    const a = analyze(records, ablations, { cycles: 4, seed: 1 });
    expect(a.ablations['objects.anim'].work!.lowPower).toBe(true);
  });

  it('refuses a row whose control did not see the effect (the game re-shows the meshes), keeps the others, and carries no deltas', async () => {
    const { records, ablations } = await record({ ...FULL_WORLD, reshowScenery: true }, ['scenery.hidden', 'objects.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
    const s = a.ablations['scenery.hidden'];
    expect(s.refused).toBe(true);
    expect(s.reason).toMatch(/control failed: the ablation did not take effect/);
    expect(s.work).toBeUndefined();
    expect(s.phases).toBeUndefined();
    expect(Math.max(...s.control.ablated)).toBeGreaterThan(0);
    expect(a.ablations['objects.hidden'].refused).toBe(false);
  });

  it('refuses a row whose ablation had nothing to remove', async () => {
    const { records, ablations } = await record({ ...FULL_WORLD, buildings: 0 }, ['buildings.hidden', 'hud.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
    expect(a.ablations['buildings.hidden'].refused).toBe(true);
    expect(a.ablations['buildings.hidden'].reason).toMatch(/vacuous/);
    expect(a.ablations['hud.hidden'].refused).toBe(false);
  });

  it('refuses a row whose revert left the scene changed', async () => {
    const world = createFakeWorld(FULL_WORLD);
    const real = ablationByName('scenery.hidden');
    const noopRevert: Ablation = { ...real, revert: '({ restored: 0 })' };
    const records = await runSchedule(world.page, buildSchedule(['scenery.hidden'], CYCLES), [noopRevert], RUN);
    const a = analyze(records, [noopRevert], { cycles: CYCLES, seed: 5 });
    expect(a.ablations['scenery.hidden'].refused).toBe(true);
    expect(a.ablations['scenery.hidden'].reason).toMatch(/revert did not restore the scene/);
  });

  it('refuses to analyse a slice that recorded no frames, and too few cycles', async () => {
    const { records, ablations } = await record(FULL_WORLD, ['hud.hidden'], 3);
    const empty = records.map((r, i) => (i === 2 ? { ...r, frames: [] } : r));
    expect(() => analyze(empty, ablations, { cycles: 3, seed: 1 })).toThrow(/recorded no frames/);
    expect(() => analyze(records, ablations, { cycles: 2, seed: 1 })).toThrow(/at least 3/);
  });
});

describe('fingerprint', () => {
  const a: SceneFingerprint = { nodes: { x: 1, y: 0 }, handles: { h: 'proto' } };
  it('flags a visible flip and a handle change, and in strict mode an added or removed node', () => {
    expect(diffFingerprints(a, { nodes: { x: 1, y: 0 }, handles: { h: 'proto' } })).toEqual([]);
    expect(diffFingerprints(a, { nodes: { x: 0, y: 0 }, handles: { h: 'proto' } })).toEqual(['node x: visible 1 -> 0']);
    expect(diffFingerprints(a, { nodes: { x: 1, y: 0 }, handles: { h: 'fn3' } })).toEqual(['handle h: proto -> fn3']);
    expect(diffFingerprints(a, { nodes: { x: 1, y: 0, z: 1 }, handles: { h: 'proto' } })).toEqual(['node z: added']);
    expect(diffFingerprints(a, { nodes: { x: 1 }, handles: { h: 'proto' } })).toEqual(['node y: removed']);
  });
  it('tolerant mode ignores nodes that came or went but still flags shared ones', () => {
    expect(diffFingerprints(a, { nodes: { x: 1, z: 1 }, handles: { h: 'proto' } }, { tolerant: true })).toEqual([]);
    expect(diffFingerprints(a, { nodes: { x: 0, z: 1 }, handles: { h: 'proto' } }, { tolerant: true })).toEqual(['node x: visible 1 -> 0']);
  });
});

describe('perf-ablate CLI', () => {
  const NOW = (): Date => new Date('2026-12-04T10:20:30.000Z');
  it('parses the documented flags and defaults', () => {
    const o = parseArgs(['--scenario', 'holtburg-town-view', '--ablate', 'objects.anim,render.null'], NOW);
    expect(o).toMatchObject({ scenario: 'holtburg-town-view', ablate: ['objects.anim', 'render.null'], slices: 12, sliceMs: 4000, json: false });
    expect(o.label).toBe('ablate-holtburg-town-view-20261204T102030Z');
    expect(o.runsDir.endsWith('/perf-lab/runs')).toBe(true);
    expect(parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--slices', '6', '--slice-ms', '1000', '--json', '--label', 'x1'], NOW)).toMatchObject({ slices: 6, sliceMs: 1000, json: true, label: 'x1' });
  });
  it('refuses bad input with one clear line', () => {
    expect(() => parseArgs([], NOW)).toThrow(/--scenario/);
    expect(() => parseArgs(['--scenario', 's'], NOW)).toThrow(/--ablate/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'nope'], NOW)).toThrow(/unknown ablation/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden,hud.hidden'], NOW)).toThrow(/twice/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--slices', '2'], NOW)).toThrow(/>= 3/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--slice-ms', '10'], NOW)).toThrow(/>= 500/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--label', '../x'], NOW)).toThrow(/--label/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--bogus', '1'], NOW)).toThrow(/unknown flag/);
  });

  const tmp: string[] = [];
  afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
  const scenario = { name: 'fake-view' } as PerfScenario;
  const heldReport: PinReport = { held: true, checks: [{ pin: 'preset', want: 'high', got: 'high', ok: true }], state: {} as PinState };
  function deps(world: ReturnType<typeof createFakeWorld>, over: Partial<PerfAblateDeps> = {}): { d: PerfAblateDeps; logs: string[]; opened: number[] } {
    const logs: string[] = [];
    const opened: number[] = [];
    const d: PerfAblateDeps = {
      preflight: async () => ({ ok: true }),
      openSession: async () => { opened.push(1); return { page: world.page, close: async () => {} }; },
      loadScenario: () => scenario,
      goto: async () => ({ arrived: true, report: heldReport }),
      readPins: async () => heldReport,
      now: NOW,
      log: (s) => logs.push(s),
      ...over,
    };
    return { d, logs, opened };
  }
  function opts(over: Partial<AblateOptions> = {}): AblateOptions {
    const dir = mkdtempSync(join(tmpdir(), 'perf-ablate-test-'));
    tmp.push(dir);
    return { scenario: 'fake-view', ablate: ['objects.anim', 'buildings.hidden'], slices: CYCLES, sliceMs: 500, settleMs: 100, seed: 11, label: 'unit', runsDir: dir, json: false, ...over };
  }

  it('the default preflight refuses, and refuses BEFORE a session opens', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const { d, logs, opened } = deps(w, { preflight: REFUSING_PREFLIGHT });
    const r = await runAblate(opts(), d);
    expect(r.exitCode).toBe(4);
    expect(opened).toEqual([]);
    expect(logs.join('\n')).toMatch(/PR5/);
    expect((await defaultDeps(() => {}).preflight()).ok).toBe(false);
  });
  it('an unknown scenario exits 2 without opening a session', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const { d, opened } = deps(w, { loadScenario: () => { throw new Error('no such scenario'); } });
    expect((await runAblate(opts(), d)).exitCode).toBe(2);
    expect(opened).toEqual([]);
  });
  it('a teleport that never lands, or a pin that does not hold, exits 3 with no file', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const o = opts();
    expect((await runAblate(o, deps(w, { goto: async () => ({ arrived: false, report: null }) }).d)).exitCode).toBe(3);
    const bad: PinReport = { held: false, checks: [{ pin: 'preset', want: 'high', got: 'low', ok: false }], state: {} as PinState };
    const { d, logs } = deps(w, { goto: async () => ({ arrived: true, report: bad }) });
    expect((await runAblate(o, d)).exitCode).toBe(3);
    expect(logs.join('\n')).toMatch(/pin FAIL preset/);
  });
  it('a full run writes ablate.json with a row per ablation (deltaMs, ci95, floor, phases, control) and exits 0', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const o = opts();
    const { d } = deps(w);
    const r = await runAblate(o, d);
    expect(r.exitCode).toBe(0);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'unit', 'ablate.json'), 'utf8'));
    expect(file).toMatchObject({ schema: 1, kind: 'ablate', scenario: 'fake-view', primaryMetric: 'work', pinsHeldAtEnd: true });
    for (const n of ['objects.anim', 'buildings.hidden']) {
      const row = file.ablations[n];
      expect(row.refused, n).toBe(false);
      expect(row.work.deltaMs).toBeLessThan(0);
      expect(row.work.ci95).toHaveLength(2);
      expect(row.work.floorMs).toBeGreaterThan(0);
      expect(row.control.ok).toBe(true);
      expect(Object.keys(row.phases)).toContain('render.matrix');
      expect(row.context.drawCalls).toBeDefined();
      expect(row.describe).toMatch(/\S/);
    }
    expect(file.ablations['objects.anim'].phases.anim.deltaMs).toBeLessThan(-3);
  });
  it('a refused row makes the run exit 3 but still writes the file with the evidence', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, reshowScenery: true });
    const o = opts({ ablate: ['scenery.hidden', 'hud.hidden'], label: 'refused' });
    const r = await runAblate(o, deps(w).d);
    expect(r.exitCode).toBe(3);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'refused', 'ablate.json'), 'utf8'));
    expect(file.ablations['scenery.hidden'].refused).toBe(true);
    expect(file.ablations['scenery.hidden'].work).toBeUndefined();
    expect(file.ablations['hud.hidden'].refused).toBe(false);
  });
  it('a pin that no longer holds at the end exits 3', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const drifted: PinReport = { held: false, checks: [], state: {} as PinState };
    const o = opts({ label: 'drift', ablate: ['hud.hidden'] });
    expect((await runAblate(o, deps(w, { readPins: async () => drifted }).d)).exitCode).toBe(3);
  });
});
