/** V0 - the chain-tax measurement (tools/lib/chain-tax.ts): what each arm must have run, the paired statistics, and that the chunk task carries the knob and the timer. */
import { describe, expect, it } from 'vitest';
import { armConfigProblem, armCol, deltaCol, parseArms, formatChainScene, type ChainRecord, type PostReading } from '../tools/lib/chain-tax.ts';
import { chunkTaskJs, ACGL2_ARM } from '../tools/lib/acgl2-ab-lib.ts';

const reading = (o: Partial<PostReading['info']> & { knob: string; inline: boolean }): PostReading => ({
  info: { active: true, format: 'rgba16f', stages: ['grade'], depthTexture: false, samples: 4, width: 64, height: 32, lastPasses: 2, ...o }, gradeInline: o.inline, knob: o.knob,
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
