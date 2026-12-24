/**
 * gfx-ab cost mode (tools/lib/gfx-ab-cost.ts): the whole per-effect run over a FAKE page, no browser. The fake plays a build in which one effect key either costs
 * something and changes the picture (a consumed key) or does nothing (a key no host feature reads yet), so both controls of F0 are exercised: a consumed key must read as a
 * difference, an unconsumed one as no difference, and the switch the run makes must be the one the page has IN FORCE.
 */
import { describe, expect, it } from 'vitest';
import type { BuildPage } from '../tools/lib/acgl2-verify-run.ts';
import {
  ARM_OFF, ARM_ON, COST_COLUMNS, EFFECT_KEYS, STANDARD_SCENES, armEffects, checkSwitch, columnStat, controlFailures, costExitCode, costLine, formatCostReport, pairedDeltas,
  parseCostArgs, pixelCheck, fxSettled, waitFxSettled, snapChanged, readsOf, runKeyCost, switchEffectJs, tCritical975, refreshPeriodOf, measureRefreshPeriod, DEFAULT_REPS, CAPTURE_PLAN,
  gradeArmProblem, grassArmProblem, grassRecvAsk, waitGrassDrawing, waitGradeInline, readGradeFrames, diffGradeCounts, type GradeCounts,
  type CostOptions, type CostRecord, type CostResult, type CostRun,
} from '../tools/lib/gfx-ab-cost.ts';
import { vsyncLock } from '../tools/lib/gfx-ab-cost.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';

const W = 8, H = 4;
const LIVE_STEP = String(1000 / 60);

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

interface FakeOpts {
  /** The key's cost when on: ms added to CPU and to the sync part of total. */
  dCpu?: number; dSync?: number;
  /** Whether the on frame differs from the off frame (some pixels). */
  changesPixels?: boolean;
  /** The page ignores setEffects (a classic preset or a shed): effects stay all false. */
  ignoreSwitch?: boolean;
  /** The page reports the classic preset. */
  classic?: boolean;
  noiseSd?: number;
  /** Random pixels (a count) that differ in EVERY capture frame regardless of the key: the drift between frames that the noise floor must absorb. */
  driftPx?: number; driftSeed?: number; frameW?: number; frameH?: number;
  /** After this many timed chunks the page reports an all-off vector in force (a shed): the read after the chunk must catch it. */
  flipAtChunk?: number;
  /** Ms added to the first ON chunk (a lazy build landing in rep 0). */
  firstOnOutlier?: number;
  /** The SNAP_JS answers, one per ask (default: nobody else, steady counts). */
  snaps?: Array<{ others: number[] | null; fx: { emitters: number; scripts: number; detached: number } | null }>;
  /** A grass report on `acgl2Info().grass`: `recv` follows the receiver knob the switch last set (the host rule, shadows on, when the knob is null); `recvStuckAfterChunk` makes it read false from that chunk on (a set that swapped back mid-run). */
  grass?: { recvStuckAfterChunk?: number };
}

/** A page that answers the four things the cost run asks: the switch, a timed chunk, the acgl2 state read, a capture chunk. It records every switch in order. */
function fakePage(key: string, f: FakeOpts = {}) {
  const r = rng(7);
  let on = false;
  const switches: boolean[] = [];
  const captureTasks: string[] = [];
  const chunkSources: string[] = [];
  let lastVec: Record<string, boolean> = { ...NO_EFFECTS };
  let knob: boolean | null = null;
  let chunks = 0, firstOnSeen = false;
  const dr = rng(f.driftSeed ?? 3);
  const fw = f.frameW ?? W, fh = f.frameH ?? H;
  const noise = (): number => ((r() + r() + r() + r()) - 2) * (f.noiseSd ?? 0.05);
  const page: BuildPage = {
    async evaluate(js: string): Promise<unknown> {
      if (js.includes('const seqList = [')) { // the one-task capture: a frame per vector, in order
        captureTasks.push(js);
        const vecs = JSON.parse(/const seqList = (\[.*\]);/.exec(js)![1]) as Array<Record<string, boolean>>;
        return { ok: true, cpu: [1], total: [2], seq: vecs.map((v) => {
          const b = new Uint8Array(fw * fh * 4).fill(100);
          if (v[key] === true && f.changesPixels) for (let i = 0; i < 12; i++) b[i * 4] = 200;
          for (let i = 0; i < (f.driftPx ?? 0); i++) b[Math.floor(dr() * fw * fh) * 4 + 1] = 160;
          const eff = f.ignoreSwitch ? { ...NO_EFFECTS } : v;
          return { w: fw, h: fh, effects: eff, effectsAfter: eff, b64: Buffer.from(b).toString('base64') };
        }) };
      }
      if (js.includes('readEffects')) return { ok: true, active: 'high', effects: f.flipAtChunk !== undefined && chunks >= f.flipAtChunk ? { ...NO_EFFECTS } : lastVec };
      if (js.includes('setEffects')) {
        const m = /g\.setEffects\((\{[^}]*\})/.exec(js)!;
        const vec = JSON.parse(m[1]) as Record<string, boolean>;
        lastVec = vec;
        const km = /knobs\.grassShadow = (true|false|null)/.exec(js);
        if (km) knob = km[1] === 'null' ? null : km[1] === 'true';
        on = vec[key] === true;
        switches.push(on);
        return { ok: true, active: f.classic ? 'classic' : 'high', effects: f.ignoreSwitch ? { ...NO_EFFECTS } : vec };
      }
      if (js.includes('getAllObjects')) return f.snaps && f.snaps.length ? f.snaps.shift()! : { others: [], fx: { emitters: 2, scripts: 0, detached: 0 } };
      if (js.includes('i.grass') && f.grass) {
        const asked = knob ?? lastVec.shadows === true;
        return { drawing: true, instances: 9409, failure: null, recv: f.grass.recvStuckAfterChunk !== undefined && chunks >= f.grass.recvStuckAfterChunk ? false : asked };
      }
      if (js.includes('acgl2Info')) return { failure: null, built: true, enabled: true };
      chunkSources.push(js);
      chunks++;
      const n = Number(/for \(let i = 0; i < (\d+); i\+\+\) one\(true\)/.exec(js)![1]);
      const cpu: number[] = [], total: number[] = [];
      for (let i = 0; i < n; i++) {
        const c = 6 + (on ? f.dCpu ?? 0 : 0) + noise(); // total about 12.3 ms: between the 90 and 75 Hz periods, so the vsync guard stays quiet
        cpu.push(c); total.push(c + 6.3 + (on ? f.dSync ?? 0 : 0) + noise());
      }
      if (on && !firstOnSeen) { firstOnSeen = true; if (f.firstOnOutlier) for (let i = 0; i < n; i++) { cpu[i] += f.firstOnOutlier; total[i] += f.firstOnOutlier; } }
      return { ok: true, cpu, total };
    },
    async waitForTimeout() { /* nothing to wait for */ },
    async close() { /* nothing */ },
  };
  return { page, switches, captureTasks, chunkSources };
}

const OPTS = { reps: 12, chunk: 20, warm: 2, settleMs: 0, pixelThreshold: 4, toleranceMs: 0.1, refreshMs: 16.67 };
const run = (key: string, f: FakeOpts, reps = OPTS.reps, extra: Partial<Parameters<typeof runKeyCost>[3]> = {}) => {
  const p = fakePage(key, f);
  return runKeyCost(p.page, 'eastham-square', key as keyof typeof NO_EFFECTS, { ...OPTS, reps, ...extra }, Number.POSITIVE_INFINITY).then((r) => ({ ...r, switches: p.switches, captureTasks: p.captureTasks, chunkSources: p.chunkSources }));
};

describe('gfx-ab cost mode: the run over a fake page', () => {
  it('a consumed key (costs CPU and sync, changes pixels) reads as a DIFFERENCE with the right sign', async () => {
    const { result } = await run('lights', { dCpu: 0.6, dSync: 1.2, changesPixels: true });
    expect(result.reads).toBe('difference');
    expect(result.columns.cpu.delta.mean).toBeGreaterThan(0.4);
    expect(result.columns.sync.delta.mean).toBeGreaterThan(0.9);
    expect(result.columns.cpu.moved && result.columns.sync.moved && result.columns.total.moved).toBe(true);
    expect(result.pixels.differs).toBe(true);
    expect(result.pixels.n).toBe(12);
  });

  it('an unconsumed key (nothing changes) reads as NO difference: every column holds zero and the frames are identical', async () => {
    const { result } = await run('smoothing', {});
    expect(result.reads).toBe('none');
    expect(COST_COLUMNS.some((c) => result.columns[c].moved)).toBe(false);
    expect(result.pixels).toMatchObject({ n: 0, differs: false });
  });

  it('a key that only changes pixels (no measurable cost) still reads as a DIFFERENCE', async () => {
    const { result } = await run('lights', { changesPixels: true });
    expect(result.reads).toBe('difference');
    expect(result.why).toContain('pixels differ');
  });

  it('a key that only costs time (frames identical) reads as a DIFFERENCE from the column', async () => {
    const { result } = await run('shadows', { dCpu: 0.5, dSync: 0.5 });
    expect(result.reads).toBe('difference');
    expect(result.why).toContain('moved');
  });

  it('the arms alternate in a balanced order (off,on / on,off per rep pair) and the page is left with the key OFF', async () => {
    const { switches } = await run('lights', {}, 4);
    // A warm rep (rep 0, never recorded) then 4 recorded reps, 2 arms each. Williams order for two arms: off,on then on,off, alternating by rep.
    expect(switches.slice(0, 10)).toEqual([false, true, true, false, false, true, true, false, false, true]);
    expect(switches.slice(10)).toEqual([false, false]); // the switch to off before the capture task (the frames themselves switch inside the page task), then the final off
    expect(switches.at(-1)).toBe(false);
  });

  it('a switch the page did not honour throws instead of timing the wrong arm (effects ignored, or a classic preset)', async () => {
    await expect(run('lights', { ignoreSwitch: true })).rejects.toThrow(/effect lights is false in force, wanted true/);
    await expect(run('lights', { classic: true })).rejects.toThrow(/active preset is classic/);
  });

  it('stops between chunks when the wall-clock deadline passes, and says where', async () => {
    const p = fakePage('lights', {});
    let t = 0;
    const r = await runKeyCost(p.page, 'eastham-square', 'lights', OPTS, 3, () => t++);
    expect(r.stopped).toMatch(/wall-clock budget spent at eastham-square lights rep/);
  });
});

describe('gfx-ab cost mode: controls', () => {
  const mk = (key: string, scene: string, reads: CostResult['reads']): CostResult => ({
    scene, key, reps: 12, chunk: 20, reads, why: 'x', retakes: 0, flagged: false, refreshMs: 16.67, time: 'frozen', toleranceMs: 0.1, pixels: { n: 0, share: 0, threshold: 4, w: 1, h: 1, floor: 0, limit: 0, samples: 5, differs: false },
    columns: Object.fromEntries(COST_COLUMNS.map((c) => [c, { off: { n: 1, median: 1, p95: 1 }, on: { n: 1, median: 1, p95: 1 }, delta: { mean: 0, se: 0, half: 0, reps: 12 }, moved: false, resolved: true, neededReps: 0 }])) as CostResult['columns'],
  });
  const o = { expectations: [{ key: 'lights', scene: 'eastham-square-night', reads: 'diff' as const }, { key: 'smoothing', scene: 'eastham-square', reads: 'none' as const }], label: 't' };

  it('both controls hold -> no failure, exit 0', () => {
    const run: CostRun = { results: [mk('lights', 'eastham-square-night', 'difference'), mk('smoothing', 'eastham-square', 'none')], stopped: null };
    expect(controlFailures(run.results, o.expectations)).toEqual([]);
    expect(costExitCode(run, o)).toBe(0);
  });

  it('a positive control that reads none, a negative control that reads a difference, and an unmeasured control each fail (exit 3)', () => {
    const bad: CostRun = { results: [mk('lights', 'eastham-square-night', 'none'), mk('smoothing', 'eastham-square', 'difference')], stopped: null };
    expect(controlFailures(bad.results, o.expectations)).toHaveLength(2);
    expect(costExitCode(bad, o)).toBe(3);
    expect(controlFailures([], o.expectations)).toHaveLength(2);
    expect(costExitCode({ results: [mk('lights', 'eastham-square-night', 'difference'), mk('smoothing', 'eastham-square', 'none')], stopped: 'budget' }, o)).toBe(3);
  });

  it('the report names every control and the failures', () => {
    const text = formatCostReport({ results: [mk('lights', 'eastham-square-night', 'none')], stopped: null }, o);
    expect(text).toContain('control lights@eastham-square-night (expect difference): no difference');
    expect(text).toContain('control smoothing@eastham-square (expect no difference): not measured');
    expect(text).toContain('CONTROL FAILED: positive control lights@eastham-square-night');
  });

  it('end to end over the fake: the consumed key passes its positive control and the unconsumed key its negative one', async () => {
    const a = await run('lights', { dCpu: 0.5, dSync: 1, changesPixels: true });
    const b = await run('smoothing', {});
    const results = [{ ...a.result, scene: 'eastham-square-night' }, b.result];
    expect(controlFailures(results, o.expectations)).toEqual([]);
  });
});

describe('gfx-ab cost mode: the login effect and the shared clock', () => {
  const r = (e: number, s = 0, d = 0) => ({ emitters: e, scripts: s, detached: d });
  it('fxSettled needs the last 5 readings equal: a decaying swirl is not settled, standing torches that stopped moving are', () => {
    expect(fxSettled([r(9), r(7), r(5), r(3), r(2), r(2)])).toBe(false);
    expect(fxSettled([r(4), r(4), r(4), r(4)])).toBe(false); // fewer than 5 readings
    expect(fxSettled([r(9), r(3), r(2), r(2), r(2), r(2), r(2)])).toBe(true); // 2 standing emitters (a dungeon's torches), nothing changing
    expect(fxSettled([r(2), r(2), r(2), r(2), r(2, 1)])).toBe(false); // a script started
  });
  it('waitFxSettled waits out the effect (not before the minimum), returns the final counts, and gives up with a reason at the ceiling', async () => {
    let t = 0; const seq = [r(8), r(6), r(4), r(3), r(3), r(3), r(3), r(3), r(3), r(3)]; let i = 0;
    const page = { evaluate: async () => seq[Math.min(i++, seq.length - 1)], waitForTimeout: async (ms: number) => { t += ms; }, close: async () => undefined } as unknown as BuildPage;
    const ok = await waitFxSettled(page, () => t);
    expect(ok).toMatchObject({ settled: true, final: r(3) });
    expect(ok.waitedMs).toBeGreaterThanOrEqual(6000);
    t = 0; i = 0;
    const churn = { evaluate: async () => r(i++), waitForTimeout: async (ms: number) => { t += ms; }, close: async () => undefined } as unknown as BuildPage;
    const bad = await waitFxSettled(churn, () => t);
    expect(bad.settled).toBe(false);
    expect(bad.why).toContain('still changing');
    const none = { evaluate: async () => null, waitForTimeout: async () => undefined, close: async () => undefined } as unknown as BuildPage;
    expect((await waitFxSettled(none, () => 0)).why).toContain('no acDebug.fxState');
  });
  const S = (others: number[], emitters = 2) => ({ others, fx: { emitters, scripts: 0, detached: 0 } });
  it('snapChanged: a player appearing or vanishing, or the effect counts moving, is a change; the same player standing still is not', () => {
    expect(snapChanged(S([7]), S([7]))).toBe(false);
    expect(snapChanged(S([]), S([9]))).toBe(true); // logged in
    expect(snapChanged(S([9]), S([]))).toBe(true); // logged out
    expect(snapChanged(S([7]), S([8]))).toBe(true);
    expect(snapChanged(S([7], 2), S([7], 5))).toBe(true); // a swirl started
    expect(snapChanged({ others: null, fx: null }, { others: null, fx: null })).toBe(false);
  });
  it('a swirl that starts inside the capture window makes the set be retaken once; the retake is counted and the kept set is not flagged', async () => {
    // asks: before, after (changed), before, after (steady)
    const { result, captureTasks } = await run('lights', { changesPixels: true, snaps: [S([]), S([9]), S([9]), S([9])] });
    expect(result.retakes).toBe(1);
    expect(result.flagged).toBe(false);
    expect(captureTasks).toHaveLength(2); // two capture tasks, each holding every frame
    expect(costLine(result)).toContain('1 retake(s)');
    expect(formatCostReport({ results: [result], stopped: null }, { label: 't', expectations: [] })).toContain('retakes fired for another character\'s login/logout effect: 1');
  });
  it('a player standing still in view is fine: no retake, and nothing waits for the scene to be empty', async () => {
    const { result, captureTasks } = await run('lights', { snaps: [S([7]), S([7])] });
    expect(result.retakes).toBe(0);
    expect(captureTasks).toHaveLength(1);
  });
  it('after 2 retakes the shot is kept and flagged, never failed', async () => {
    const { result, captureTasks } = await run('lights', { snaps: [S([]), S([1]), S([1]), S([2]), S([2]), S([3])] });
    expect(result.retakes).toBe(2);
    expect(result.flagged).toBe(true);
    expect(captureTasks).toHaveLength(3);
    expect(costLine(result)).toContain('FLAGGED');
  });
  it('F2: every frame of a key (off, on, then four more off) is taken inside ONE page task, the vectors in plan order, with the camera, clock and seed pinned once for the task', async () => {
    const { captureTasks } = await run('lights', {});
    expect(captureTasks).toHaveLength(1);
    const vecs = JSON.parse(/const seqList = (\[.*\]);/.exec(captureTasks[0])![1]) as Array<Record<string, boolean>>;
    expect(vecs.map((v) => v.lights)).toEqual([...CAPTURE_PLAN]);
    expect(CAPTURE_PLAN.filter((x) => !x).length).toBeGreaterThanOrEqual(4); // at least 4 off samples behind the floor
    expect(vecs.every((v) => Object.keys(v).length === EFFECT_KEYS.length)).toBe(true);
    expect(captureTasks[0].match(/camState\.read\(sm\)/g)).toHaveLength(1); // the pin is read once, at the task's first render
  });
});

describe('gfx-ab cost mode: vsync guard (measured refresh period) and capture noise floor', () => {
  const arm = (median: number, p95: number) => ({ n: 100, median, p95 });
  const cols = (offT: ReturnType<typeof arm>, onT: ReturnType<typeof arm>) => {
    const c = { off: arm(2, 3), on: arm(2, 3), delta: { mean: 0, se: 0, half: 0, reps: 9 }, moved: false, resolved: true, neededReps: 0 };
    return { cpu: c, sync: c, total: { ...c, off: offT, on: onT } } as unknown as Parameters<typeof vsyncLock>[0];
  };
  it('F3: both arms on the measured period are locked, even with a wide p95 spread (the old table rule missed that)', () => {
    expect(vsyncLock(cols(arm(16.7, 17.5), arm(16.7, 17.5)), 16.67)).toMatch(/vsync-locked/);
    expect(vsyncLock(cols(arm(16.66, 17.46), arm(16.7, 17.5)), 16.67)).toMatch(/1 x the measured 16.67 ms/);
    expect(vsyncLock(cols(arm(33.3, 34.1), arm(33.4, 34.2)), 16.67)).toMatch(/2 x/); // a lock at twice the period
  });
  it('F3: a genuine 6.9 ms scene is not a lock when the page refreshes every 16.67 ms, nor when the arms differ (6.7 vs 7.0 at P 6.94)', () => {
    expect(vsyncLock(cols(arm(6.9, 7.0), arm(6.9, 7.0)), 16.67)).toBeNull();
    expect(vsyncLock(cols(arm(6.7, 6.8), arm(7.0, 7.1)), 6.94)).toBeNull();
    expect(vsyncLock(cols(arm(16.67, 17.0), arm(9, 10)), 16.67)).toBeNull(); // one arm only
  });
  it('F3: with no measured period nothing is guessed: no lock, and the line says refresh unknown', async () => {
    expect(vsyncLock(cols(arm(16.67, 17.0), arm(16.7, 17.1)), null)).toBeNull();
    const { result } = await run('lights', { changesPixels: true }, 12, { refreshMs: null });
    expect(result.refreshMs).toBeNull();
    expect(costLine(result)).toContain('refresh unknown');
    expect(costLine(result)).not.toContain('VSYNC-LOCKED');
  });
  it('refreshPeriodOf is the median of the rAF deltas, null with too few or an unbelievable period; measureRefreshPeriod never throws', async () => {
    expect(refreshPeriodOf(Array.from({ length: 120 }, (_, i) => (i % 5 === 0 ? 17.4 : 16.67)))).toBeCloseTo(16.67, 2);
    expect(refreshPeriodOf(Array.from({ length: 30 }, () => 16.7))).toBeNull();
    expect(refreshPeriodOf(Array.from({ length: 100 }, () => 400))).toBeNull();
    expect(refreshPeriodOf('x')).toBeNull();
    const bad = { evaluate: async () => { throw new Error('no page'); }, waitForTimeout: async () => undefined, close: async () => undefined } as unknown as BuildPage;
    expect(await measureRefreshPeriod(bad)).toBeNull();
  });
  it('totals pinned to the measured period in both arms read VSYNC-LOCKED end to end, and the result is never judged', async () => {
    const p = fakePage('lights', { changesPixels: true });
    const slow = { ...p.page, evaluate: async (js: string) => { const r = await p.page.evaluate(js) as { total?: number[]; cpu?: number[] }; if (r && r.total && r.cpu && r.cpu.length > 1) r.total = r.total.map(() => 16.7); return r; } };
    const r = await runKeyCost(slow, 'eastham-square', 'lights', { ...OPTS }, Number.POSITIVE_INFINITY);
    expect(r.result.reads).toBe('locked');
    expect(costLine(r.result)).toContain('VSYNC-LOCKED, NOT JUDGED');
    expect(costExitCode({ results: [r.result], stopped: null }, { expectations: [] })).toBe(3);
    expect(controlFailures([r.result], [{ key: 'lights', scene: 'eastham-square', reads: 'diff' }])[0]).toContain('VSYNC-LOCKED');
  });
  const frame = (n: number, v = 10) => { const b = new Uint8Array(100 * 100 * 4).fill(v); for (let i = 0; i < n; i++) b[i * 4] = v + 80; return { w: 100, h: 100, b64: Buffer.from(b).toString('base64') }; };
  it('F2: the floor is the largest off-vs-off count over at least 4 samples, printed; a difference must beat 1.5 x floor + 0.1% of the pixels', () => {
    const offs = [frame(0), frame(120), frame(40), frame(0), frame(80)];
    const c = pixelCheck(offs, frame(150), 4);
    expect(c.samples).toBe(5);
    expect(c.floor).toBe(120); // frame(0) vs frame(120): the largest pair
    expect(c.limit).toBeCloseTo(1.5 * 120 + 10, 6); // 0.1% of 10000 px
    expect(c.differs).toBe(false); // 150 beats the single-sample floor of 120 (the old rule said DIFFERENCE) but not the limit 190
    expect(pixelCheck(offs, frame(900), 4).differs).toBe(true);
    expect(pixelCheck([frame(0), frame(0)], frame(5), 4).differs).toBe(false); // 5 px < 0.1% of the pixels (10)
    expect(pixelCheck([frame(0), frame(0)], frame(40), 4)).toMatchObject({ n: 40, floor: 0, differs: true });
    expect(pixelCheck([frame(0)], { w: 100, h: 101, b64: '' }, 4)).toMatchObject({ n: null, differs: false });
  });
  it('F2: pure drift (3% of the pixels moved in every frame, no key effect) never reads DIFFERENCE over 100 seeds, where the old single-sample rule read it about half the time', async () => {
    let hits = 0, oldHits = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const { result } = await run('smoothing', { driftPx: 300, driftSeed: seed, frameW: 100, frameH: 100 }, 6);
      if (result.pixels.differs) hits++;
      // the old rule on the same kind of frames: one off-vs-off-again sample as the floor, differs = n > floor
      const noisy = (k: number) => { const b = new Uint8Array(100 * 100 * 4).fill(10); const r2 = rng(seed * 7919 + k); for (let i = 0; i < 300; i++) b[Math.floor(r2() * 10000) * 4 + 1] = 90; return { w: 100, h: 100, b64: Buffer.from(b).toString('base64') }; };
      const off = noisy(1), onF = noisy(2), again = noisy(3);
      if ((pixelCheck([off], onF, 4).n ?? 0) > (pixelCheck([off], again, 4).n ?? 0)) oldHits++;
    }
    expect(hits).toBe(0);
    expect(oldHits).toBeGreaterThan(25); // the single-sample rule misfires on a large share of seeds
  });
});

describe('gfx-ab cost mode: the PR-body line', () => {
  it('names the scene, the key, CPU / total / sync (GPU proxy) as off -> on with p95 and the paired change, the pixels and the reading', async () => {
    const { result } = await run('lights', { dCpu: 0.6, dSync: 1.2, changesPixels: true });
    const line = costLine({ ...result, scene: 'eastham-square-night' });
    expect(line).toMatch(/^eastham-square-night lights on vs off, 12 paired reps x 20 frames, time=frozen, bar 0\.10 ms, refresh 16\.67 ms: CPU \d+\.\d\d -> \d+\.\d\d ms \(\+0\.\d\d \+\/- \d\.\d\d; p95 /);
    expect(line).toContain('total ');
    expect(line).toContain('sync (GPU proxy) ');
    expect(line).toContain('12 px over 4/255');
    expect(line.endsWith('reads: DIFFERENCE')).toBe(true);
    expect(/[\u2013\u2014]/.test(line)).toBe(false); // the line is ASCII-only (the regex source holds escapes, written below as char codes)
  });
});

describe('gfx-ab cost mode: pure helpers', () => {
  it('armEffects is the full vector with only the key on (or all off)', () => {
    const on = armEffects('lights', true);
    expect(Object.keys(on)).toEqual(Object.keys(NO_EFFECTS));
    expect(Object.entries(on).filter(([, v]) => v).map(([k]) => k)).toEqual(['lights']);
    expect(Object.values(armEffects('lights', false)).some(Boolean)).toBe(false);
  });

  it('a key that only acts on top of another carries it in both arms (vividGrade rides on grade), and no other key gets a companion', () => {
    expect(armEffects('vividGrade', true)).toEqual({ ...armEffects('lights', false), grade: true, vividGrade: true });
    expect(armEffects('vividGrade', false)).toEqual({ ...armEffects('lights', false), grade: true });
    expect(armEffects('grade', true).vividGrade).toBe(false);
    expect(Object.entries(armEffects('lights', true)).filter(([, v]) => v).map(([k]) => k)).toEqual(['lights']);
  });
  it('the switch expression carries the full vector and persist:false, and checkSwitch accepts exactly that state', () => {
    const js = switchEffectJs('shadows', true);
    expect(js).toContain('"shadows":true');
    expect(js).toContain('persist: false');
    expect(() => checkSwitch({ ok: true, active: 'high', effects: armEffects('shadows', true) }, 'shadows', true)).not.toThrow();
    expect(() => checkSwitch({ ok: true, active: 'high', effects: { ...armEffects('shadows', true), lights: true } }, 'shadows', true)).toThrow(/effect lights is true in force/);
    expect(() => checkSwitch({ ok: false, why: 'no gfx' }, 'shadows', true)).toThrow(/no gfx/);
  });

  it('tCritical975 matches the standard table and is continuous past 30 df', () => {
    expect(tCritical975(1)).toBeCloseTo(12.706, 3);
    expect(tCritical975(11)).toBeCloseTo(2.201, 3);
    expect(tCritical975(30)).toBeCloseTo(2.042, 3);
    expect(tCritical975(60)).toBeCloseTo(2.0, 1);
    expect(Math.abs(tCritical975(31) - tCritical975(30))).toBeLessThan(0.01);
    expect(Number.isNaN(tCritical975(0))).toBe(true);
  });

  it('columnStat: paired deltas of chunk medians, a half width from the t interval, tolerance and interval both required', () => {
    const rec = (rep: number, arm: string, cpu: number): CostRecord => ({ rep, arm, cpu: [cpu, cpu, cpu], total: [cpu + 2, cpu + 2, cpu + 2] });
    const recs: CostRecord[] = [];
    for (let i = 0; i < 8; i++) { recs.push(rec(i, ARM_OFF, 4), rec(i, ARM_ON, 4.5 + (i % 2) * 0.02)); }
    expect(pairedDeltas(recs, 'cpu')).toHaveLength(8);
    const c = columnStat(recs, 'cpu', 0.1);
    expect(c.delta.mean).toBeCloseTo(0.51, 6);
    expect(c.delta.half).toBeGreaterThan(0);
    expect(c.moved).toBe(true);
    expect(columnStat(recs, 'cpu', 0.6).moved).toBe(false); // under the tolerance bar
    expect(columnStat(recs, 'sync', 0.1).delta.mean).toBeCloseTo(0, 9); // sync = total - cpu is unchanged here
    // a rep with one arm missing contributes no pair
    expect(pairedDeltas([rec(0, ARM_OFF, 1), rec(0, ARM_ON, 2), rec(1, ARM_OFF, 1)], 'cpu')).toEqual([1]);
  });

  it('readsOf: a moved column or differing pixels is a difference, neither is none', () => {
    const cols = Object.fromEntries(COST_COLUMNS.map((c) => [c, { off: { n: 1, median: 1, p95: 1 }, on: { n: 1, median: 1, p95: 1 }, delta: { mean: 0, se: 0, half: 0, reps: 9 }, moved: false, resolved: true, neededReps: 0 }])) as CostResult['columns'];
    const px = { n: 0, share: 0, threshold: 4, w: 1, h: 1, floor: 0, limit: 0, samples: 5, differs: false };
    expect(readsOf(cols, px).reads).toBe('none');
    expect(readsOf({ ...cols, cpu: { ...cols.cpu, moved: true } }, px).reads).toBe('difference');
    expect(readsOf(cols, { ...px, n: 5, differs: true }).reads).toBe('difference');
  });
});

describe('gfx-ab cost mode: F1 inconclusive, F4 time mode, F6 warm rep and the check after each chunk', () => {
  it('F1: noise SD 1.0 with a real +0.3 ms CPU cost on 12 reps reads INCONCLUSIVE, never "no difference", and says what it would take', async () => {
    const { result } = await run('shadows', { noiseSd: 3.5, dCpu: 0.3 }, 12);
    expect(result.columns.cpu.delta.half).toBeGreaterThan(0.1);
    expect(result.columns.cpu.resolved).toBe(false);
    expect(result.reads).toBe('inconclusive');
    expect(result.why).toMatch(/cpu \|mean\| \d\.\d\d \+ half width \d\.\d\d = \d\.\d\d ms \(about \d+ reps to bring the half width to the bar if the true change is 0\).* is over the 0\.10 ms bar/);
    expect(costLine(result)).toContain('INCONCLUSIVE (');
    expect(costLine(result)).not.toContain('reads: no difference');
  });
  it('F1: a negative control that is INCONCLUSIVE fails the run (exit 3); a positive control that is inconclusive fails too', async () => {
    const { result } = await run('smoothing', { noiseSd: 3.5 }, 12);
    expect(result.reads).toBe('inconclusive');
    const fails = controlFailures([result], [{ key: 'smoothing', scene: 'eastham-square', reads: 'none' }]);
    expect(fails[0]).toMatch(/negative control smoothing@eastham-square read as INCONCLUSIVE/);
    expect(fails[0]).toContain('raise --reps');
    expect(costExitCode({ results: [result], stopped: null }, { expectations: [{ key: 'smoothing', scene: 'eastham-square', reads: 'none' }] })).toBe(3);
    expect(controlFailures([result], [{ key: 'smoothing', scene: 'eastham-square', reads: 'diff' }])[0]).toContain('INCONCLUSIVE');
    expect(formatCostReport({ results: [result], stopped: null }, { label: 't', expectations: [] })).toContain('INCONCLUSIVE: eastham-square smoothing');
  });
  it('F1: a quiet unconsumed key resolves the bar and still reads "no difference"; pixels that differ read DIFFERENCE even when the columns are noisy', async () => {
    expect((await run('smoothing', {})).result.reads).toBe('none');
    expect((await run('lights', { noiseSd: 3.5, changesPixels: true })).result.reads).toBe('difference');
  });
  it('F1: the default reps resolve 0.1 ms at a per-rep SD of about 0.39 ms (60 reps)', () => {
    expect(DEFAULT_REPS).toBe(60);
    expect(parseCostArgs([]).reps).toBe(60);
    expect((tCritical975(59) * 0.39) / Math.sqrt(60)).toBeLessThan(0.103);
  });
  it('F4: --time live reaches the chunk source (adv = 16.67) and frozen does not; the line prints time=', async () => {
    const live = await run('lights', {}, 6, { liveTime: true });
    expect(live.chunkSources.length).toBeGreaterThan(0);
    expect(live.chunkSources.every((c) => c.includes(`const adv = ${LIVE_STEP};`))).toBe(true);
    expect(live.result.time).toBe('live');
    expect(costLine(live.result)).toContain('time=live');
    const frozen = await run('lights', {}, 6);
    expect(frozen.chunkSources.every((c) => c.includes('const adv = 0;'))).toBe(true);
    expect(costLine(frozen.result)).toContain('time=frozen');
    expect(parseCostArgs([]).liveTime).toBe(false);
    expect(parseCostArgs(['--time', 'live']).liveTime).toBe(true);
    expect(() => parseCostArgs(['--time', 'later'])).toThrow(/frozen or live/);
  });
  it('F6: a page that reports a different vector in force after a chunk makes the run throw, naming the key and the chunk', async () => {
    await expect(run('lights', { flipAtChunk: 2 })).rejects.toThrow(/effects changed during the lights=true chunk/);
  });
  it('F6: a 50 ms outlier in the first ON chunk (the warm rep) leaves the delta unchanged', async () => {
    const clean = await run('lights', { dCpu: 0.4 }, 12);
    const spiked = await run('lights', { dCpu: 0.4, firstOnOutlier: 50 }, 12);
    expect(spiked.result.columns.cpu.delta.mean).toBe(clean.result.columns.cpu.delta.mean);
    expect(spiked.result.columns.total.delta.mean).toBe(clean.result.columns.total.delta.mean);
    expect(spiked.result.reps).toBe(12); // the warm rep is on top of the asked reps
  });
});

describe('gfx-ab cost mode: re-review round (strict bar, t-based reps, chunk mean)', () => {
  const rec = (rep: number, arm: string, base: number, spread: number): CostRecord => ({ rep, arm, cpu: [base - spread, base, base + spread], total: [base - spread, base, base + spread] });
  it('F1: "no difference" needs the WHOLE interval inside the bar: mean +0.09 with half 0.099 is INCONCLUSIVE (the half width alone is inside 0.1)', () => {
    // 50 paired reps whose deltas alternate around +0.09 with an SD that gives a half width just under 0.1
    const recs: CostRecord[] = [];
    for (let i = 1; i <= 50; i++) { recs.push(rec(i, ARM_OFF, 4, 0.01), rec(i, ARM_ON, 4.09 + (i % 2 ? 0.35 : -0.35) * 0.97, 0.01)); }
    const c = columnStat(recs, 'cpu', 0.1);
    expect(c.delta.half).toBeLessThan(0.1);
    expect(Math.abs(c.delta.mean) + c.delta.half).toBeGreaterThan(0.1);
    expect(c.resolved).toBe(false);
    const cols = Object.fromEntries(COST_COLUMNS.map((k) => [k, c])) as CostResult['columns'];
    const r = readsOf(cols, { n: 0, share: 0, threshold: 4, w: 1, h: 1, floor: 0, limit: 0, samples: 5, differs: false });
    expect(r.reads).toBe('inconclusive');
    expect(r.why).toContain('|mean|');
  });
  it('F1: a column whose whole interval is inside the bar is resolved and reads none', () => {
    const recs: CostRecord[] = [];
    for (let i = 1; i <= 30; i++) recs.push(rec(i, ARM_OFF, 4, 0.01), rec(i, ARM_ON, 4 + (i % 2 ? 0.01 : -0.01), 0.01));
    const c = columnStat(recs, 'cpu', 0.1);
    expect(c.resolved).toBe(true);
    expect(c.neededReps).toBe(0);
  });
  it('F3: the reps needed come from the t interval and always exceed the reps run (sd 0.39 at 60 reps needs 61 or more, and 20 reps at sd 0.35 needs 50)', () => {
    const r2 = rng(5);
    const mk = (n: number, sd: number) => {
      const out: CostRecord[] = [];
      for (let i = 1; i <= n; i++) { const z = (r2() + r2() + r2() + r2() - 2) * Math.sqrt(3) * sd; out.push(rec(i, ARM_OFF, 4, 0), rec(i, ARM_ON, 4 + z, 0)); }
      return out;
    };
    for (const [n, sd] of [[60, 0.39], [20, 0.35], [30, 1.0]] as const) {
      const c = columnStat(mk(n, sd), 'cpu', 0.1);
      if (c.resolved) continue;
      expect(c.neededReps).toBeGreaterThan(n);
      expect(tCritical975(c.neededReps - 1) * c.delta.se * Math.sqrt(n) / Math.sqrt(c.neededReps)).toBeLessThanOrEqual(0.1 + 1e-9);
      expect(tCritical975(c.neededReps - 2) * c.delta.se * Math.sqrt(n) / Math.sqrt(c.neededReps - 1)).toBeGreaterThan(0.1);
    }
  });
  it('F5: the paired delta is of chunk MEANS: a quiet 0.1 ms-quantized column with a +0.06 ms true shift reads +0.06, where a median would land on 0 or 0.1', () => {
    const quant = (v: number): number => Math.round(v * 10) / 10;
    const chunk = (base: number, seed: number): number[] => { const r2 = rng(seed); return Array.from({ length: 100 }, () => quant(base + (r2() - 0.5) * 0.3)); };
    const recs: CostRecord[] = [];
    for (let i = 1; i <= 24; i++) { const off = chunk(5.02, i), on = chunk(5.08, i + 500); recs.push({ rep: i, arm: ARM_OFF, cpu: off, total: off }, { rep: i, arm: ARM_ON, cpu: on, total: on }); }
    const c = columnStat(recs, 'cpu', 0.1);
    expect(Math.abs(c.delta.mean - 0.06)).toBeLessThan(0.02);
    expect(Math.abs(c.off.median * 10 - Math.round(c.off.median * 10))).toBeLessThan(1e-6); // the displayed median still sits on the grid
  });
});

describe('gfx-ab cost mode: arguments', () => {
  it('the defaults: lights and shadows, the five standard scenes, a non-classic preset', () => {
    const o = parseCostArgs([]);
    expect(o.keys).toEqual(['lights', 'shadows']);
    expect(o.scenes).toEqual([...STANDARD_SCENES]);
    expect(STANDARD_SCENES).toEqual(['eastham-square', 'eastham-square-night', 'holtburg-town-view', 'inn-a9b4', 'dungeon-1']);
    expect(o.preset).toBe('high');
    expect(o.reps).toBeGreaterThanOrEqual(6);
  });

  it('refuses a key that is not an effect, classic as the switching preset, too few reps, and a control outside the run', () => {
    expect(() => parseCostArgs(['--effects', 'lights,nope'])).toThrow(/unknown effect key 'nope'/);
    expect(() => parseCostArgs(['--preset', 'classic'])).toThrow(/classic switches every effect off/);
    expect(() => parseCostArgs(['--reps', '3'])).toThrow(/>= 6/);
    expect(() => parseCostArgs(['--effects', 'lights', '--expect-diff', 'shadows@eastham-square'])).toThrow(/not in --effects/);
    expect(() => parseCostArgs(['--scenes', 'dungeon-1', '--expect-diff', 'lights@eastham-square'])).toThrow(/not in --scenes/);
    expect(() => parseCostArgs(['--expect-diff', 'lights'])).toThrow(/<key>@<scene>/);
    expect(() => parseCostArgs(['--throttle', '4'])).toThrow(/unknown option/); // the three-era options are gone
  });

  it('parses controls of both kinds', () => {
    const o = parseCostArgs(['--effects', 'lights,smoothing', '--scenes', 'eastham-square-night,eastham-square', '--expect-diff', 'lights@eastham-square-night', '--expect-none', 'smoothing@eastham-square', '--label', 'f0']);
    expect(o.expectations).toEqual([{ key: 'lights', scene: 'eastham-square-night', reads: 'diff' }, { key: 'smoothing', scene: 'eastham-square', reads: 'none' }]);
    expect(o.label).toBe('f0');
  });

  it('every effect key a user can name is a key of the Graphics contract (a new key needs no edit here)', () => {
    expect(EFFECT_KEYS).toEqual(Object.keys(NO_EFFECTS));
    const o: CostOptions = parseCostArgs(['--effects', EFFECT_KEYS.join(',')]);
    expect(o.keys).toHaveLength(EFFECT_KEYS.length);
  });
});

describe('gfx-ab grade twin state (the timed frames must have been graded)', () => {
  const c = (o: Partial<GradeCounts>): GradeCounts => ({ none: 0, inline: 0, pending: 0, failed: 0, staged: 0, ...o });
  const pageOf = (answers: Array<GradeCounts | null>): { page: BuildPage; waited: () => number } => {
    let i = 0, t = 0;
    const page = { evaluate: async () => answers[Math.min(i++, answers.length - 1)], waitForTimeout: async (ms: number) => { t += ms; }, close: async () => undefined } as unknown as BuildPage;
    return { page, waited: () => t };
  };

  it('the ON arm passes only when every frame was inline; pending, failed or staged frames fail it', () => {
    expect(gradeArmProblem(true, c({ inline: 130 }))).toBeNull();
    expect(gradeArmProblem(true, c({ inline: 120, pending: 10 }))).toMatch(/not all inline.*pending 10/);
    expect(gradeArmProblem(true, c({ inline: 100, failed: 30 }))).toMatch(/failed 30/);
    expect(gradeArmProblem(true, c({ staged: 130 }))).toMatch(/staged 130/);
    expect(gradeArmProblem(true, c({}))).toMatch(/no frames/);
  });

  it('the OFF arm passes only when no frame was graded or waiting on twins', () => {
    expect(gradeArmProblem(false, c({ none: 130 }))).toBeNull();
    expect(gradeArmProblem(false, c({ none: 120, staged: 10 }))).toBeNull();
    expect(gradeArmProblem(false, c({ none: 120, inline: 10 }))).toMatch(/graded or waiting/);
    expect(gradeArmProblem(false, c({ pending: 3 }))).toMatch(/graded or waiting/);
  });

  it('a build without the report asserts nothing and waits for nothing', async () => {
    expect(gradeArmProblem(true, null)).toBeNull();
    const p = pageOf([null]);
    expect(await readGradeFrames(p.page)).toBeNull();
    expect(await waitGradeInline(p.page)).toBeNull();
    expect(p.waited()).toBe(0);
  });

  it('waits through pending frames and returns once a poll interval drew inline only', async () => {
    const p = pageOf([c({ none: 5 }), c({ none: 5, pending: 7 }), c({ none: 5, pending: 7 }), c({ none: 5, pending: 9, inline: 3 }), c({ none: 5, pending: 9, inline: 10 })]);
    expect(await waitGradeInline(p.page, 30000, 250)).toBe(1000);
    expect(p.waited()).toBe(1000);
  });

  it('throws on a failed twin and on twins that never link', async () => {
    await expect(waitGradeInline(pageOf([c({}), c({ pending: 2 }), c({ pending: 2, failed: 4 })]).page)).rejects.toThrow(/failed to link/);
    await expect(waitGradeInline(pageOf([c({}), c({ pending: 1 })]).page, 1000, 250)).rejects.toThrow(/not ready after 1000 ms/);
  });

  it('the drawn counts (what beginFrame bound and packed) catch a stale grade flag the decision counts cannot: decided none, drawn graded', () => {
    const sticky = c({ none: 130, drawnGraded: 130, drawnTwinsNoSize: 0, drawnPlain: 0 });
    expect(gradeArmProblem(false, sticky)).toMatch(/decided plain but drawn through the twins.*graded 130/);
    expect(gradeArmProblem(false, c({ none: 130, drawnGraded: 0, drawnTwinsNoSize: 0, drawnPlain: 130 }))).toBeNull();
    expect(gradeArmProblem(false, c({ none: 130 }))).toBeNull(); // a build without the drawn report asserts only the decision
    expect(gradeArmProblem(true, c({ inline: 130, drawnGraded: 130, drawnTwinsNoSize: 0, drawnPlain: 0 }))).toBeNull();
    expect(gradeArmProblem(true, c({ inline: 130, drawnGraded: 100, drawnTwinsNoSize: 0, drawnPlain: 30 }))).toMatch(/inline by decision but not all drawn graded/);
    expect(gradeArmProblem(true, c({ inline: 130, drawnGraded: 130, drawnTwinsNoSize: 5, drawnPlain: 0 }))).toMatch(/not all drawn graded/);
  });

  it('reads and diffs the drawn report when the page has one', async () => {
    const mk = (g: number, p: number) => ({ none: 0, inline: g, pending: 0, failed: 0, staged: 0, drawn: { graded: g, twinsNoSize: 0, plain: p } });
    let i = 0; const answers = [mk(10, 5), mk(40, 5)];
    const page = { evaluate: async () => answers[Math.min(i++, 1)], waitForTimeout: async () => undefined, close: async () => undefined } as unknown as BuildPage;
    const a = await readGradeFrames(page), b = await readGradeFrames(page);
    expect(a).toMatchObject({ drawnGraded: 10, drawnPlain: 5 });
    expect(diffGradeCounts(a!, b!)).toEqual({ none: 0, inline: 30, pending: 0, failed: 0, staged: 0, drawnGraded: 30, drawnTwinsNoSize: 0, drawnPlain: 0 });
  });

  it('diffs counters field by field', () => {
    expect(diffGradeCounts(c({ none: 1, inline: 2 }), c({ none: 4, inline: 12, staged: 1 }))).toEqual(c({ none: 3, inline: 10, staged: 1 }));
  });
});

describe('code-path arms (the grass shadow receiver): pseudo keys', () => {
  it('--effects takes them beside the effect keys, and an unknown name is still refused', async () => {
    const { COST_KEYS, PSEUDO_KEYS, isPseudo } = await import('../tools/lib/gfx-ab-cost.ts');
    expect(parseCostArgs(['--effects', 'grassShadowRecv,grassUnderShadow,lights']).keys).toEqual(['grassShadowRecv', 'grassUnderShadow', 'lights']);
    expect(() => parseCostArgs(['--effects', 'grassShadowRecvv'])).toThrow(/unknown effect key/);
    expect(Object.keys(PSEUDO_KEYS).every((k) => isPseudo(k) && COST_KEYS.includes(k))).toBe(true);
    expect(EFFECT_KEYS.some((k) => isPseudo(k))).toBe(false);
    expect(parseCostArgs(['--effects', 'grassShadowRecv', '--expect-none', 'grassShadowRecv@eastham-square', '--scenes', 'eastham-square']).expectations).toHaveLength(1);
  });

  it('grassShadowRecv: both arms carry the SAME effect vector (grass and shadows on, everything else off) and differ by the page hook alone', () => {
    const off = armEffects('grassShadowRecv', false), on = armEffects('grassShadowRecv', true);
    expect(on).toEqual(off);
    expect(Object.keys(on).filter((k) => (on as unknown as Record<string, boolean>)[k]).sort()).toEqual(['grass', 'shadows']);
    const jsOff = switchEffectJs('grassShadowRecv', false), jsOn = switchEffectJs('grassShadowRecv', true);
    expect(jsOff).toContain('a.knobs.grassShadow = false');
    expect(jsOn).toContain('a.knobs.grassShadow = true');
    const strip = (js: string): string => js.replace(/a\.knobs\.grassShadow = (true|false)/, 'a.knobs.grassShadow = H');
    expect(strip(jsOff)).toBe(strip(jsOn)); // nothing but the hook's value differs between the arms
  });

  it('grassPatches: the same effect vector in both arms (grass and shadows), the arms differ by the grass style alone (5 against the shipped 8), and both compile the receiver', () => {
    expect(armEffects('grassPatches', false)).toEqual({ ...NO_EFFECTS, grass: true, shadows: true });
    expect(armEffects('grassPatches', true)).toEqual(armEffects('grassPatches', false));
    const jsOff = switchEffectJs('grassPatches', false), jsOn = switchEffectJs('grassPatches', true);
    expect(jsOff).toContain('a.knobs.grassStyle = 5');
    expect(jsOn).toContain('a.knobs.grassStyle = 8');
    expect(jsOff.replace('a.knobs.grassStyle = 5', 'a.knobs.grassStyle = 8')).toBe(jsOn);
    expect([grassRecvAsk('grassPatches', false), grassRecvAsk('grassPatches', true)]).toEqual([true, true]);
  });

  it('grassShadowRecvNoShadow keeps the sun shadows OFF in both arms; grassUnderShadow flips grass alone with the knob back on the effect', () => {
    expect(armEffects('grassShadowRecvNoShadow', true)).toEqual({ ...NO_EFFECTS, grass: true });
    expect(armEffects('grassShadowRecvNoShadow', false)).toEqual(armEffects('grassShadowRecvNoShadow', true));
    expect(armEffects('grassUnderShadow', true)).toEqual({ ...NO_EFFECTS, grass: true, shadows: true });
    expect(armEffects('grassUnderShadow', false)).toEqual({ ...NO_EFFECTS, shadows: true });
    expect(switchEffectJs('grassUnderShadow', true)).toContain('a.knobs.grassShadow = null');
    expect(switchEffectJs('grassUnderShadow', false)).toContain('a.knobs.grassShadow = null');
  });

  it('a plain effect key is unchanged: its switch carries no hook, and the vector is the key alone', () => {
    expect(switchEffectJs('lights', true)).not.toContain('knobs');
    expect(armEffects('lights', true)).toEqual({ ...NO_EFFECTS, lights: true });
  });

  it('checkSwitch accepts the pseudo key\'s own vector and refuses another effect leaking in', () => {
    const v = armEffects('grassShadowRecv', true);
    expect(() => checkSwitch({ ok: true, active: 'high', effects: v }, 'grassShadowRecv', true)).not.toThrow();
    expect(() => checkSwitch({ ok: true, active: 'high', effects: { ...v, lights: true } }, 'grassShadowRecv', true)).toThrow(/effect lights/);
    expect(() => checkSwitch({ ok: true, active: 'high', effects: { ...v, shadows: false } }, 'grassShadowRecv', false)).toThrow(/effect shadows/);
  });

  it('each arm names the compiled receiver flag it must show: the keys that flip the receiver ask on/off, the grass-off arm asks nothing, a plain key asks nothing', () => {
    expect(grassRecvAsk('grassShadowRecv', true)).toBe(true);
    expect(grassRecvAsk('grassShadowRecv', false)).toBe(false);
    expect(grassRecvAsk('grassShadowRecvNoShadow', true)).toBe(true);
    expect(grassRecvAsk('grassShadowRecvNoShadow', false)).toBe(false);
    expect(grassRecvAsk('grassUnderShadow', true)).toBe(true);
    expect(grassRecvAsk('grassUnderShadow', false)).toBeNull();
    expect(grassRecvAsk('lights', true)).toBeNull();
  });

  const read = (patch: Partial<{ drawing: boolean; instances: number; failure: string | null; recv: boolean | null }> = {}) => ({ drawing: true, instances: 9409, failure: null, recv: true, ...patch });

  it('grassArmProblem fails unless the grass draws AND the compiled flag equals the ask (drawing from the OLD programs is not the arm)', () => {
    expect(grassArmProblem(read({ recv: true }), true)).toBeNull();
    expect(grassArmProblem(read({ recv: false }), false)).toBeNull();
    expect(grassArmProblem(read({ recv: false }), true)).toMatch(/flag is false but this arm asks for true/);
    expect(grassArmProblem(read({ recv: true }), false)).toMatch(/flag is true but this arm asks for false/);
    expect(grassArmProblem(read({ recv: null }), true)).toMatch(/does not report the compiled receiver flag/);
    expect(grassArmProblem(read({ drawing: false }), true)).toMatch(/not drawing/);
    expect(grassArmProblem(read({ instances: 0 }), false)).toMatch(/not drawing/);
    expect(grassArmProblem(read({ failure: 'link failed' }), true)).toMatch(/link failed/);
    expect(grassArmProblem(null, true)).toMatch(/no acgl2Info/);
    expect(grassArmProblem(read({ recv: null }), null)).toBeNull(); // no ask: drawing is enough
  });

  it('waitGrassDrawing polls through the old set (drawing, wrong flag) and returns when the flag matches; it throws when it never does', async () => {
    let i = 0; const seq = [read({ recv: false }), read({ recv: false }), read({ recv: true })];
    const page = { evaluate: async () => seq[Math.min(i++, seq.length - 1)], waitForTimeout: async () => undefined, close: async () => undefined } as unknown as BuildPage;
    const got = await waitGrassDrawing(page, true, 5000, 1);
    expect(got.recv).toBe(true);
    expect(i).toBe(3);
    const stuck = { evaluate: async () => read({ recv: false }), waitForTimeout: async () => new Promise<void>((r) => setTimeout(r, 2)), close: async () => undefined } as unknown as BuildPage;
    await expect(waitGrassDrawing(stuck, true, 20, 1)).rejects.toThrow(/flag is false but this arm asks for true/);
  });

  it('a cost run on a pseudo key waits for each arm\'s compiled flag, checks it after every chunk, and prints it in the line', async () => {
    const r = await run('grassShadowRecv', { grass: {} }, 6);
    expect(r.result.grassRecv).toMatchObject({ on: true, off: false });
    expect(r.result.grassRecv!.chunks).toBe(14); // (6 reps + the warm rep) x 2 arms
    expect(costLine(r.result)).toContain('compiled receiver flag: ON arm true, OFF arm false, verified before and after 14 chunks');
    const under = await run('grassUnderShadow', { grass: {} }, 4);
    expect(under.result.grassRecv).toMatchObject({ on: true, off: null });
    expect(costLine(under.result)).toContain('OFF arm n/a (no grass)');
  });

  it('a run whose flag leaves the asked state during a chunk (a set that swapped back) throws, naming the arm; ', async () => {
    await expect(run('grassShadowRecv', { grass: { recvStuckAfterChunk: 3 } }, 6)).rejects.toThrow(/grassShadowRecv rep \d (on|off) chunk: the compiled receiver flag is false but this arm asks for true/);
  });
});
