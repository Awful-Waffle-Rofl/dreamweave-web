/**
 * U0b - the host frame (dreamweave/acgl2/frame.ts) brackets the per-pass GPU timer's frame: `gpuFrameBegin` right before the frame's clear (so a whole-frame reference query spans the clear
 * too) and `gpuFrameEnd` in the finally, after the overlay, also when a pass throws. An Acgl2 without the two methods (a fake, an older core) gets no call and no failure. The page handle
 * (`__ac.acgl2.gpuPass`) turns the timer on and off, sets its mode and ring, and drains what landed.
 */
import { describe, expect, it } from 'vitest';
import { createFakeGl } from './_harness/acgl2FakeGl.js';
import { Acgl2FrameError, drawAcgl2Frame, type Acgl2FrameApi } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { makeGpuPassHandle, type GpuPassTimerLike } from '../packages/renderer/src/dreamweave/acgl2/gpuPassHandle.ts';
import type { GpuPassRecord, GpuTimerMode, GpuTimerStats } from '../packages/acgl2/src/gl/GpuPassTimer.ts';

const W = 64, H = 32;
const fogOff = { on: false, color: new Float32Array(3), near: 0, far: 0 };

function rig(o: { bracket?: boolean; throwIn?: 'drawOpaque' } = {}) {
  const fake = createFakeGl({ canvasSamples: 0 });
  const push = (name: string): void => { fake.log.push({ name: `acgl2.${name}`, args: [] }); };
  const acgl2: Acgl2FrameApi = {
    invalidateGlState: () => push('invalidate'),
    beginFrame: () => push('beginFrame'),
    drawOpaque: () => { push('drawOpaque'); if (o.throwIn === 'drawOpaque') throw new Error('boom'); },
    drawAlpha: () => push('drawAlpha'),
  };
  if (o.bracket !== false) { acgl2.gpuFrameBegin = () => push('gpuFrameBegin'); acgl2.gpuFrameEnd = () => push('gpuFrameEnd'); }
  const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = W; v.y = H; return v; }, getContext: () => fake.gl };
  const draw = () => drawAcgl2Frame({ world, background: null, acgl2, sky: false, input: () => ({ frame: 1 }) as never, now: () => 0, fog: fogOff as never, overlay: () => push('overlay') });
  const steps = (): string[] => fake.log.map((c) => c.name).filter((n) => n.startsWith('acgl2.') || n === 'clear');
  return { fake, draw, steps };
}

describe('the host frame brackets the GPU timer', () => {
  it('gpuFrameBegin comes before the clear and gpuFrameEnd after the overlay, once each', () => {
    const r = rig();
    r.draw();
    expect(r.steps()).toEqual(['acgl2.gpuFrameBegin', 'clear', 'acgl2.invalidate', 'acgl2.beginFrame', 'acgl2.drawOpaque', 'acgl2.drawAlpha', 'acgl2.overlay', 'acgl2.gpuFrameEnd']);
  });

  it('a pass that throws still ends the bracket, and the frame is reported as the failure it is', () => {
    const r = rig({ throwIn: 'drawOpaque' });
    expect(() => r.draw()).toThrow(Acgl2FrameError);
    const s = r.steps();
    expect(s.filter((n) => n === 'acgl2.gpuFrameBegin')).toHaveLength(1);
    expect(s.filter((n) => n === 'acgl2.gpuFrameEnd')).toHaveLength(1);
    expect(s.indexOf('acgl2.gpuFrameEnd')).toBeGreaterThan(s.indexOf('acgl2.drawOpaque'));
  });

  it('an acgl2 with no bracket methods: the same frame without them, no failure', () => {
    const a = rig({ bracket: false });
    a.draw();
    expect(a.steps()).toEqual(['clear', 'acgl2.invalidate', 'acgl2.beginFrame', 'acgl2.drawOpaque', 'acgl2.drawAlpha', 'acgl2.overlay']);
  });

  it('no acgl2 at all: nothing is called (the frame is the clear alone)', () => {
    const r = rig();
    drawAcgl2Frame({ world: { getDrawingBufferSize: (v) => { v.x = W; v.y = H; return v; }, getContext: () => r.fake.gl }, background: null, acgl2: null, sky: false, input: () => ({}) as never, now: () => 0, fog: fogOff as never });
    expect(r.steps()).toEqual(['clear']);
  });
});

describe('the page handle', () => {
  function fakeTimer() {
    const log: string[] = [];
    let on = false;
    const recs: GpuPassRecord[] = [{ frame: 1, kind: 'passes', ms: { opaque: 2 }, sumMs: 2, frameMs: null }];
    const t: GpuPassTimerLike = {
      setEnabled: (v) => { log.push(`enable:${v}`); on = v; return on; },
      setMode: (m: GpuTimerMode) => { log.push(`mode:${m}`); },
      setCapacity: (n) => { log.push(`capacity:${n}`); },
      poll: () => { log.push('poll'); },
      latest: () => recs[recs.length - 1] ?? null,
      drain: (out) => { const n = recs.length; out.push(...recs.splice(0)); return n; },
      stats: () => ({ enabled: on }) as GpuTimerStats,
      hostFrame: 0,
      sink: null,
    };
    return { t, log };
  }

  it('enable applies the mode and the ring before it turns the timer on, and answers whether it is on', () => {
    const { t, log } = fakeTimer();
    const h = makeGpuPassHandle(t);
    expect(h.enable(true, { mode: 'alternate', capacity: 128 })).toBe(true);
    expect(log).toEqual(['mode:alternate', 'capacity:128', 'enable:true']);
    expect(h.stats().enabled).toBe(true);
    expect(h.enable(false)).toBe(false);
  });

  it('drain hands back what landed once, latest reads the newest', () => {
    const { t } = fakeTimer();
    const h = makeGpuPassHandle(t);
    expect(h.latest()!.ms).toEqual({ opaque: 2 });
    expect(h.drain().map((r) => r.frame)).toEqual([1]);
    expect(h.drain()).toEqual([]);
  });
});
