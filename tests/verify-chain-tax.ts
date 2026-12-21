/** V0 - the chain-tax measurement (tools/lib/chain-tax.ts): what each arm must have run, the paired statistics, and that the chunk task carries the knob and the timer. */
import { describe, expect, it } from 'vitest';
import { armConfigProblem, armCol, deltaCol, parseArms, formatChainScene, type ChainRecord, type PostReading } from '../tools/lib/chain-tax.ts';
import { chunkTaskJs, ACGL2_ARM } from '../tools/lib/acgl2-ab-lib.ts';

const reading = (o: Partial<PostReading['info']> & { knob: string; inline: boolean }): PostReading => ({
  info: { active: true, format: 'rgba16f', stages: ['grade'], depthTexture: false, samples: 4, width: 64, height: 32, lastPasses: 2, frames: 0, ...o }, gradeInline: o.inline, knob: o.knob,
});

describe('armConfigProblem', () => {
  it('none is the inline grade with the chain off', () => {
    expect(armConfigProblem('none', reading({ knob: 'none', inline: true, active: false, stages: [], format: 'rgba16f' }))).toBeNull();
    expect(armConfigProblem('none', reading({ knob: 'none', inline: false, active: true }))).toMatch(/inline/);
  });
  it('depth needs a separate grade stage, RGBA16F and a depth texture', () => {
    expect(armConfigProblem('depth', reading({ knob: 'depth', inline: false, depthTexture: true }))).toBeNull();
    expect(armConfigProblem('depth', reading({ knob: 'depth', inline: false, depthTexture: false }))).toMatch(/depth/);
    expect(armConfigProblem('depth', reading({ knob: 'depth', inline: true, depthTexture: true }))).toMatch(/inline/);
    expect(armConfigProblem('depth', reading({ knob: 'depth', inline: false, depthTexture: true, format: 'rgba8' }))).toMatch(/rgba16f/);
    expect(armConfigProblem('depth', reading({ knob: 'target', inline: false, depthTexture: true }))).toMatch(/knob/);
  });
  it('identity must have run the identity stage; no page chain is a problem', () => {
    expect(armConfigProblem('identity', reading({ knob: 'identity', inline: false, stages: ['grade', 'identity'] }))).toBeNull();
    expect(armConfigProblem('identity', reading({ knob: 'identity', inline: false }))).toMatch(/identity/);
    expect(armConfigProblem('none', null)).toMatch(/no post chain/);
  });
  it('parseArms needs none first', () => {
    expect(parseArms('none,depth,identity')).toEqual(['none', 'depth', 'identity']);
    expect(() => parseArms('depth,none')).toThrow();
    expect(() => parseArms('none')).toThrow();
    expect(() => parseArms('none,bogus')).toThrow();
  });
});

const rec = (rep: number, arm: 'none' | 'depth', ms: number, gpu: number | null): ChainRecord => ({ rep, arm, cpu: [ms, ms], total: [ms + 1, ms + 1], gpu: gpu === null ? null : [gpu, gpu], depthTex: arm === 'depth' });

describe('paired statistics', () => {
  const rs: ChainRecord[] = [1, 2, 3, 4].flatMap((rep) => [rec(rep, 'none', 5 + rep * 0.1, 2), rec(rep, 'depth', 7 + rep * 0.1, 3.5)]);
  it('the delta is the paired per-rep difference of chunk means, per column', () => {
    expect(deltaCol(rs, 'depth', 'none', 'cpu')!.mean).toBeCloseTo(2, 10);
    expect(deltaCol(rs, 'depth', 'none', 'total')!.mean).toBeCloseTo(2, 10);
    expect(deltaCol(rs, 'depth', 'none', 'gpu')!.mean).toBeCloseTo(1.5, 10);
    expect(deltaCol(rs, 'depth', 'none', 'cpu')!.half).toBeCloseTo(0, 10);
  });
  it('a chunk with no GPU reading is left out of the GPU column only', () => {
    const r2 = [...rs, rec(5, 'none', 5, null), rec(5, 'depth', 7, null)];
    expect(armCol(r2, 'none', 'gpu')!.chunks).toBe(4);
    expect(armCol(r2, 'none', 'cpu')!.chunks).toBe(5);
    expect(deltaCol(r2, 'depth', 'none', 'gpu')!.reps).toBe(4);
  });
  it('the report names every arm, column and the depth-texture counts', () => {
    const text = formatChainScene({ scene: 's', viewport: { w: 10, h: 5 }, options: { arms: ['none', 'depth'], reps: 4, chunk: 2, warm: 1, liveTime: false }, records: rs, configs: {}, stopped: null });
    expect(text).toContain('depth-none: +2.00');
    expect(text).toContain('gpu   depth-none: +1.50');
    expect(text).toContain('none 0/4, depth 4/4');
  });
});

describe('the chunk task carries the arm', () => {
  it('sets the post knob and times the GPU only when asked', () => {
    const plain = chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true });
    const arm = chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true, postKnob: 'depth', gpuTimer: true });
    expect(plain).not.toBe(arm);
    expect(arm).toContain('"depth"');
    expect(arm).toContain('EXT_disjoint_timer_query_webgl2');
    expect(() => new Function(arm)).not.toThrow(); // parses as a function body (a return inside is legal there)
  });
});

// ---- the chunk task and the reader, run in node:vm ------------------------------------------------------------------------------------------------------

import { makePage, runInPage } from './_harness/chunkVm.ts';
import { readGpuQueriesJs } from '../tools/lib/acgl2-ab-lib.ts';
import { runChainTax, gpuDiscarded, gpuPairedReps } from '../tools/lib/chain-tax.ts';

const chunk = (arm: 'none' | 'depth', extra: Record<string, unknown> = {}) => chunkTaskJs(ACGL2_ARM, 2, 3, { timedOnly: true, postKnob: arm, gpuTimer: true, ...extra });

describe('the chunk task sets and restores acgl2.knobs.post', () => {
  it('the loop sees the arm and the knob is back afterwards', () => {
    const p = makePage({ timer: true });
    const out = runInPage(chunk('depth'), p.win);
    expect(out.ok).toBe(true);
    expect(p.calls.every((c) => c === 'loop post=depth')).toBe(true);
    expect(p.knobs!.post).toBe('orig');
  });
  it('and when the loop throws', () => {
    const p = makePage({ timer: true, loopThrows: true });
    expect(() => runInPage(chunk('depth'), p.win)).toThrow(/loop failed/);
    expect(p.knobs!.post).toBe('orig');
  });
  it('a missing timer extension or missing knobs is refused before any page mutation (pose blend, knobs)', () => {
    const noTimer = makePage({ timer: false });
    const r = runInPage(chunk('depth'), noTimer.win);
    expect(r.ok).toBe(false);
    expect(noTimer.win.acDebug.setPoseBlend()).toBe(false);
    expect(noTimer.knobs).toEqual({ post: 'orig', stopAfter: 'main', gpuProbe: 'x' });
    const noKnobs = makePage({ timer: true, knobs: null });
    expect(runInPage(chunk('depth'), noKnobs.win).ok).toBe(false);
    expect(noKnobs.win.acDebug.setPoseBlend()).toBe(false);
  });
});

describe('the GPU timer window', () => {
  it('flushes right after begin, and closes every query even when the loop throws', () => {
    const p = makePage({ timer: true });
    runInPage(chunk('depth'), p.win);
    const seq = p.timer.calls.filter((c) => c === 'begin' || c === 'flush' || c === 'end');
    expect(seq.slice(0, 3)).toEqual(['begin', 'flush', 'end']);
    expect(seq.filter((c) => c === 'begin')).toHaveLength(3);
    expect(seq.filter((c) => c === 'end')).toHaveLength(3);
    const t = makePage({ timer: true, loopThrows: true, throwAt: 4 }); // 2 warm frames, then the 2nd measured frame throws inside its timer window
    expect(() => runInPage(chunk('depth'), t.win)).toThrow();
    expect(t.timer.calls.filter((c) => c === 'begin')).toHaveLength(2);
    expect(t.timer.calls.filter((c) => c === 'begin').length).toBe(t.timer.calls.filter((c) => c === 'end').length);
    expect(t.timer.deleted).toBe(t.timer.created); // a chunk that died before the stash leaves no query behind
  });
  it('capture and gpuTimer together are refused', () => {
    expect(() => chunkTaskJs(ACGL2_ARM, 1, 1, { gpuTimer: true, capture: true })).toThrow(/cannot be combined/);
  });
});

describe('readGpuQueriesJs', () => {
  const stash = (o: { disjoint?: boolean; available?: boolean }) => {
    const p = makePage({ timer: true });
    runInPage(chunk('depth'), p.win);
    p.timer.disjoint = o.disjoint === true; p.timer.available = o.available !== false;
    return p;
  };
  it('returns the per-frame ms and deletes every query', async () => {
    const p = stash({});
    const r = await runInPage(readGpuQueriesJs(), p.win);
    expect(r.gpu).toEqual([2, 2, 2]);
    expect(p.timer.deleted).toBe(p.timer.created);
    expect(p.win.__chainQueries).toBeUndefined();
  });
  it('is null when the GPU was disjoint, and still deletes every query', async () => {
    const p = stash({ disjoint: true });
    const r = await runInPage(readGpuQueriesJs(), p.win);
    expect(r.gpu).toBeNull();
    expect(p.timer.deleted).toBe(p.timer.created);
  });
  it('is null when a result never lands, and still deletes every query', async () => {
    const p = stash({ available: false });
    const r = await runInPage(readGpuQueriesJs(), p.win);
    expect(r.gpu).toBeNull();
    expect(p.timer.deleted).toBe(p.timer.created);
  });
});

// ---- runChainTax over a fake page ---------------------------------------------------------------------------------------------------------------------------

type Fake = { inlineForDepth?: boolean; framesForDepth?: number; disjointEvery?: number; depthTexForDepth?: boolean };
function fakePage(f: Fake) {
  let n = 0;
  return {
    async evaluate(js: string): Promise<unknown> {
      if (js.includes('effects.grade')) return true;
      if (js.includes('delete window.__chainQueries')) { n++; return { ok: true, gpu: f.disjointEvery && n % f.disjointEvery === 0 ? null : [1, 1, 1], disjoint: false, landed: true }; }
      const depth = js.includes('kn.post = "depth"');
      const inline = depth ? f.inlineForDepth === true : true;
      return { ok: true, cpu: [1, 1, 1], total: [2, 2, 2], post: {
        info: { active: depth, format: depth ? 'rgba16f' : null, stages: depth ? ['grade'] : [], depthTexture: depth && f.depthTexForDepth !== false, samples: 4, width: 4, height: 2, frames: 100 + (depth ? f.framesForDepth ?? 5 : 0), lastPasses: depth ? 2 : 0 },
        gradeInline: inline, knob: depth ? 'depth' : 'none', framesBefore: 100 } };
    },
    async waitForTimeout() { /* */ },
  };
}
const opts = { arms: ['none', 'depth'] as Array<'none' | 'depth'>, reps: 2, chunk: 3, warm: 2, liveTime: false };

describe('runChainTax arm proof', () => {
  it('positive control: a depth arm that really ran the separate grade, with the frames advanced, is accepted', async () => {
    const r = await runChainTax(fakePage({}) as never, 's', opts, Infinity);
    expect(r.records).toHaveLength(4);
  });
  it('rejects a depth arm whose grade was inline', async () => {
    await expect(runChainTax(fakePage({ inlineForDepth: true }) as never, 's', opts, Infinity)).rejects.toThrow(/inline/);
  });
  it('rejects a depth arm whose chain did not draw the chunk frames', async () => {
    await expect(runChainTax(fakePage({ framesForDepth: 4 }) as never, 's', opts, Infinity)).rejects.toThrow(/drew 4 frames/);
  });
  it('rejects a depth arm with no depth texture', async () => {
    await expect(runChainTax(fakePage({ depthTexForDepth: false }) as never, 's', opts, Infinity)).rejects.toThrow(/depth texture/);
  });
  it('counts discarded GPU chunks and pairs the statistics over the reps present in every arm', async () => {
    const r = await runChainTax(fakePage({ disjointEvery: 3 }) as never, 's', { ...opts, reps: 6 }, Infinity);
    const d = gpuDiscarded(r.records, opts.arms);
    expect(d.none.discarded + d.depth.discarded).toBeGreaterThan(0);
    const pr = gpuPairedReps(r.records, opts.arms);
    expect(pr.size).toBeLessThan(6);
    for (const rep of pr) expect(r.records.filter((x) => x.rep === rep && x.gpu !== null)).toHaveLength(2);
    const text = formatChainScene(r);
    expect(text).toContain('GPU chunks discarded');
    for (const a of opts.arms) expect(text).toMatch(new RegExp(`gpu\\s+${a}\\s.*\\(${pr.size} chunks\\)`)); // the GPU statistics are over the paired reps only
  });
  it('armConfigProblem: the not-advanced case and a chain that ran under two passes', () => {
    const base = { info: { active: true, format: 'rgba16f' as const, stages: ['grade'], depthTexture: true, samples: 4, width: 4, height: 2, lastPasses: 2, frames: 105 }, gradeInline: false, knob: 'depth', framesBefore: 100 };
    expect(armConfigProblem('depth', base, true, 5)).toBeNull();
    expect(armConfigProblem('depth', base, true, 6)).toMatch(/drew 5 frames/);
    // a grade-only chain in a scene with no markers: the direct grade is the one pass, the composite is skipped
    expect(armConfigProblem('depth', { ...base, info: { ...base.info, lastPasses: 1 } }, true, 5)).toBeNull();
    // two stages must run at least two passes
    expect(armConfigProblem('identity', { ...base, knob: 'identity', info: { ...base.info, stages: ['grade', 'identity'], lastPasses: 1 } }, true, 5)).toMatch(/at least 2/);
    expect(armConfigProblem('identity', { ...base, knob: 'identity', info: { ...base.info, stages: ['grade', 'identity'], lastPasses: 2 } }, true, 5)).toBeNull();
    // no grade stage in the preset: an arm that is not required to carry it
    expect(armConfigProblem('depth', { ...base, info: { ...base.info, stages: [] } }, false, 5)).toBeNull();
    expect(armConfigProblem('depth', { ...base, info: { ...base.info, stages: [] } }, true, 5)).toMatch(/grade stage/);
  });
});
