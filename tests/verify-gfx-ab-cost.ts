/**
 * gfx-ab cost mode (tools/lib/gfx-ab-cost.ts): the whole per-effect run over a FAKE page, no browser. The fake plays a build in which one effect key either costs
 * something and changes the picture (a consumed key) or does nothing (a key no host feature reads yet), so both controls of F0 are exercised: a consumed key must read as a
 * difference, an unconsumed one as no difference, and the switch the run makes must be the one the page has IN FORCE.
 */
import { describe, expect, it } from 'vitest';
import type { BuildPage } from '../tools/lib/acgl2-verify-run.ts';
import {
  ARM_OFF, ARM_ON, COST_COLUMNS, EFFECT_KEYS, STANDARD_SCENES, armEffects, checkSwitch, columnStat, controlFailures, costExitCode, costLine, formatCostReport, pairedDeltas,
  parseCostArgs, pixelCheck, fxSettled, waitFxSettled, snapChanged, readsOf, runKeyCost, switchEffectJs, tCritical975, type CostOptions, type CostRecord, type CostResult, type CostRun,
} from '../tools/lib/gfx-ab-cost.ts';
import { vsyncLock } from '../tools/lib/gfx-ab-cost.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';

const W = 8, H = 4;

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
  /** The SNAP_JS answers, one per ask (default: nobody else, steady counts). */
  snaps?: Array<{ others: number[] | null; fx: { emitters: number; scripts: number; detached: number } | null }>;
}

/** A page that answers the four things the cost run asks: the switch, a timed chunk, the acgl2 state read, a capture chunk. It records every switch in order. */
function fakePage(key: string, f: FakeOpts = {}) {
  const r = rng(7);
  let on = false;
  const switches: boolean[] = [];
  const clocks: string[] = [];
  const noise = (): number => ((r() + r() + r() + r()) - 2) * (f.noiseSd ?? 0.05);
  const page: BuildPage = {
    async evaluate(js: string): Promise<unknown> {
      if (js.includes('setEffects')) {
        const m = /g\.setEffects\((\{[^}]*\})/.exec(js)!;
        const vec = JSON.parse(m[1]) as Record<string, boolean>;
        on = vec[key] === true;
        switches.push(on);
        return { ok: true, active: f.classic ? 'classic' : 'high', effects: f.ignoreSwitch ? { ...NO_EFFECTS } : vec };
      }
      if (js.includes('getAllObjects')) return f.snaps && f.snaps.length ? f.snaps.shift()! : { others: [], fx: { emitters: 2, scripts: 0, detached: 0 } };
      if (js.includes('clockMs: performance.now()')) return { clockMs: 1234.5, dateMs: 99 };
      if (js.includes('acgl2Info')) return { failure: null, built: true, enabled: true };
      if (js.includes('if (true) {')) { // the capture chunk
        clocks.push(/const t0 = (\S+) \?\?/.exec(js)![1]);
        const b = new Uint8Array(W * H * 4).fill(100);
        if (on && f.changesPixels) for (let i = 0; i < 12; i++) b[i * 4] = 200;
        return { ok: true, cpu: [1], total: [2], capture: { w: W, h: H, same: true, repeatOver: 0, b64: Buffer.from(b).toString('base64') } };
      }
      const n = Number(/for \(let i = 0; i < (\d+); i\+\+\) one\(true\)/.exec(js)![1]);
      const cpu: number[] = [], total: number[] = [];
      for (let i = 0; i < n; i++) {
        const c = 6 + (on ? f.dCpu ?? 0 : 0) + noise(); // total about 12.3 ms: between the 90 and 75 Hz periods, so the vsync guard stays quiet
        cpu.push(c); total.push(c + 6.3 + (on ? f.dSync ?? 0 : 0) + noise());
      }
      return { ok: true, cpu, total };
    },
    async waitForTimeout() { /* nothing to wait for */ },
    async close() { /* nothing */ },
  };
  return { page, switches, clocks };
}

const OPTS = { reps: 12, chunk: 20, warm: 2, settleMs: 0, pixelThreshold: 4, toleranceMs: 0.1 };
const run = (key: string, f: FakeOpts, reps = OPTS.reps) => {
  const p = fakePage(key, f);
  return runKeyCost(p.page, 'eastham-square', key as keyof typeof NO_EFFECTS, { ...OPTS, reps }, Number.POSITIVE_INFINITY).then((r) => ({ ...r, switches: p.switches, clocks: p.clocks }));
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
    // 4 reps x 2 arms of chunks, then 2 capture switches (off, on), then the final off. Williams order for two arms: off,on then on,off.
    expect(switches.slice(0, 8)).toEqual([false, true, true, false, false, true, true, false]);
    expect(switches.slice(8)).toEqual([false, true, false, false]); // the capture frames: off, on, off again; then the final off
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
    scene, key, reps: 12, chunk: 20, reads, why: 'x', retakes: 0, flagged: false, pixels: { n: 0, share: 0, threshold: 4, w: 1, h: 1, floor: 0, differs: false },
    columns: Object.fromEntries(COST_COLUMNS.map((c) => [c, { off: { n: 1, median: 1, p95: 1 }, on: { n: 1, median: 1, p95: 1 }, delta: { mean: 0, se: 0, half: 0, reps: 12 }, moved: false }])) as CostResult['columns'],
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
    const { result, clocks } = await run('lights', { changesPixels: true, snaps: [S([]), S([9]), S([9]), S([9])] });
    expect(result.retakes).toBe(1);
    expect(result.flagged).toBe(false);
    expect(clocks).toHaveLength(6); // two sets of three frames (off, on, off again)
    expect(costLine(result)).toContain('1 retake(s)');
    expect(formatCostReport({ results: [result], stopped: null }, { label: 't', expectations: [] })).toContain('retakes fired for another character\'s login/logout effect: 1');
  });
  it('a player standing still in view is fine: no retake, and nothing waits for the scene to be empty', async () => {
    const { result, clocks } = await run('lights', { snaps: [S([7]), S([7])] });
    expect(result.retakes).toBe(0);
    expect(clocks).toHaveLength(3);
  });
  it('after 2 retakes the shot is kept and flagged, never failed', async () => {
    const { result, clocks } = await run('lights', { snaps: [S([]), S([1]), S([1]), S([2]), S([2]), S([3])] });
    expect(result.retakes).toBe(2);
    expect(result.flagged).toBe(true);
    expect(clocks).toHaveLength(9);
    expect(costLine(result)).toContain('FLAGGED');
  });
  it('every capture of a key freezes time at the SAME instant (one clock reading handed to all three frames)', async () => {
    const { clocks } = await run('lights', {});
    expect(clocks).toEqual(['1234.5', '1234.5', '1234.5']);
  });
});

describe('gfx-ab cost mode: vsync guard and capture drift', () => {
  const arm = (median: number, p95: number) => ({ n: 100, median, p95 });
  const cols = (offT: ReturnType<typeof arm>, onT: ReturnType<typeof arm>) => {
    const c = { off: arm(2, 3), on: arm(2, 3), delta: { mean: 0, se: 0, half: 0, reps: 9 }, moved: false };
    return { cpu: c, sync: c, total: { ...c, off: offT, on: onT } } as unknown as Parameters<typeof vsyncLock>[0];
  };
  it('totals pinned to the 60 Hz interval in both arms are VSYNC-LOCKED, and the result is never judged', async () => {
    expect(vsyncLock(cols(arm(16.67, 17.0), arm(16.7, 17.1)))).toMatch(/vsync-locked/);
    // end to end: a page whose every frame takes one refresh interval, with a key that changes the picture
    const p = fakePage('lights', { changesPixels: true });
    const slow = { ...p.page, evaluate: async (js: string) => { const r = await p.page.evaluate(js) as { total?: number[]; cpu?: number[] }; if (r && r.total && r.cpu && r.cpu.length > 1) r.total = r.total.map(() => 16.7); return r; } };
    const r = await runKeyCost(slow, 'eastham-square', 'lights', { ...OPTS }, Number.POSITIVE_INFINITY);
    expect(r.result.reads).toBe('locked');
    expect(costLine(r.result)).toContain('VSYNC-LOCKED, NOT JUDGED');
    expect(costExitCode({ results: [r.result], stopped: null }, { expectations: [] })).toBe(3);
    expect(controlFailures([r.result], [{ key: 'lights', scene: 'eastham-square', reads: 'diff' }])[0]).toContain('VSYNC-LOCKED');
  });
  it('a real total (6 ms), one arm on a period, or a wide spread are not locks', () => {
    expect(vsyncLock(cols(arm(6.1, 7.5), arm(6.1, 7.6)))).toBeNull();
    expect(vsyncLock(cols(arm(16.67, 17.0), arm(9, 10)))).toBeNull();
    expect(vsyncLock(cols(arm(16.67, 19.5), arm(16.7, 19.5)))).toBeNull();
  });
  it('drift of the OFF state across a switch raises the floor: a key that changes nothing but sees that drift reads no difference', async () => {
    const buf = (n: number) => { const b = new Uint8Array(W * H * 4).fill(10); for (let i = 0; i < n; i++) b[i * 4] = 100; return Buffer.from(b).toString('base64'); };
    const f = (n: number) => ({ w: W, h: H, b64: buf(n) });
    expect(pixelCheck(f(0), f(5), 4).differs).toBe(true);
    expect(pixelCheck(f(0), f(5), 4, f(5)).differs).toBe(false); // off drifted by 5 px by itself
    expect(pixelCheck(f(0), f(12), 4, f(5)).differs).toBe(true);
  });
});

describe('gfx-ab cost mode: the PR-body line', () => {
  it('names the scene, the key, CPU / total / sync (GPU proxy) as off -> on with p95 and the paired change, the pixels and the reading', async () => {
    const { result } = await run('lights', { dCpu: 0.6, dSync: 1.2, changesPixels: true });
    const line = costLine({ ...result, scene: 'eastham-square-night' });
    expect(line).toMatch(/^eastham-square-night lights on vs off, 12 paired reps x 20 frames: CPU \d+\.\d\d -> \d+\.\d\d ms \(\+0\.\d\d \+\/- \d\.\d\d; p95 /);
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

  it('pixelCheck: a count over the threshold above each arm\'s own repeat floor differs; at or under the floor it does not; a size mismatch is not compared', () => {
    const buf = (v: number, n = 0) => { const b = new Uint8Array(W * H * 4).fill(v); for (let i = 0; i < n; i++) b[i * 4] = v + 50; return Buffer.from(b).toString('base64'); };
    expect(pixelCheck({ w: W, h: H, b64: buf(10) }, { w: W, h: H, b64: buf(10, 3) }, 4)).toMatchObject({ n: 3, differs: true, floor: 0 });
    expect(pixelCheck({ w: W, h: H, b64: buf(10), repeatOver: 3 }, { w: W, h: H, b64: buf(10, 3) }, 4).differs).toBe(false);
    expect(pixelCheck({ w: W, h: H, b64: buf(10) }, { w: W, h: H + 1, b64: buf(10) }, 4)).toMatchObject({ n: null, differs: false });
  });

  it('readsOf: a moved column or differing pixels is a difference, neither is none', () => {
    const cols = Object.fromEntries(COST_COLUMNS.map((c) => [c, { off: { n: 1, median: 1, p95: 1 }, on: { n: 1, median: 1, p95: 1 }, delta: { mean: 0, se: 0, half: 0, reps: 9 }, moved: false }])) as CostResult['columns'];
    const px = { n: 0, share: 0, threshold: 4, w: 1, h: 1, floor: 0, differs: false };
    expect(readsOf(cols, px).reads).toBe('none');
    expect(readsOf({ ...cols, cpu: { ...cols.cpu, moved: true } }, px).reads).toBe('difference');
    expect(readsOf(cols, { ...px, n: 5, differs: true }).reads).toBe('difference');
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
