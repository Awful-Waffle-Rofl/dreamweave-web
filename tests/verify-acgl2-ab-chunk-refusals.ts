/**
 * The A/B chunk task (tools/lib/acgl2-ab-lib.ts chunkTaskJs) run in node:vm over a fake page: every refusal comes before the first mutation of the page, so a refused chunk leaves the pose blend and
 * the acgl2 knobs (stopAfter, gpuProbe, post) as it found them; the per-pass GPU timer (gpuPass) is switched on only after those mutations, is undone with them when it cannot be switched on, and is
 * switched off again by a chunk that fails (it stays on after a good chunk: the records are drained by a later evaluate); gpuTimer and gpuPass are exclusive.
 */
import { describe, expect, it } from 'vitest';
import { chunkTaskJs, ACGL2_ARM } from '../tools/lib/acgl2-ab-lib.ts';
import { makePage, runInPage } from './_harness/chunkVm.ts';

const PASS = { mode: 'passes', capacity: 64 } as const;

describe('a refused chunk leaves the page as it found it', () => {
  const untouched = (p: ReturnType<typeof makePage>, pose: { value: boolean }): void => {
    expect(pose.value).toBe(false);
    expect(p.knobs).toEqual({ post: 'orig', stopAfter: 'main', gpuProbe: 'x' });
    expect(p.calls).toEqual([]); // the game loop never ran
  };

  it('gpuPass asked for on a page that has none', () => {
    const pose = { value: false };
    const p = makePage({ poseBlend: pose });
    const r = runInPage(chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true, gpuPass: PASS }), p.win);
    expect(r.ok).toBe(false);
    expect(r.why).toMatch(/gpuPass is missing/);
    untouched(p, pose);
  });

  it('gpuPass that cannot be switched on: the knobs and the pose blend the chunk had already set are put back, and nothing is left on', () => {
    const pose = { value: false };
    const log: string[] = [];
    const p = makePage({ poseBlend: pose, gpuPass: { enables: false, log } });
    const r = runInPage(chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true, postKnob: 'depth', gpuPass: PASS }), p.win);
    expect(r.ok).toBe(false);
    expect(r.why).toMatch(/per-pass GPU timer is unavailable: fake timer unavailable/);
    expect(log).toEqual(['enable(true)']); // asked once, refused, never drained and nothing to switch off
    untouched(p, pose);
  });

  it('postKnob on a page with no knobs', () => {
    const pose = { value: false };
    const p = makePage({ poseBlend: pose, knobs: null });
    const r = runInPage(chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true, postKnob: 'depth' }), p.win);
    expect(r.ok).toBe(false);
    expect(r.why).toMatch(/no acgl2 knobs/);
    expect(pose.value).toBe(false);
    expect(p.calls).toEqual([]);
  });

  it('gpuTimer on a context without the timer-query extension', () => {
    const pose = { value: false };
    const p = makePage({ poseBlend: pose, timer: false });
    const r = runInPage(chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true, gpuTimer: true }), p.win);
    expect(r.ok).toBe(false);
    expect(r.why).toMatch(/EXT_disjoint_timer_query_webgl2/);
    untouched(p, pose);
  });

  it('control: the same chunk with a working timer does run, mutate the page during the frames and put pose blend and the post knob back', () => {
    const pose = { value: false };
    const log: string[] = [];
    const p = makePage({ poseBlend: pose, gpuPass: { log } });
    const r = runInPage(chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true, postKnob: 'depth', gpuPass: PASS }), p.win);
    expect(r.ok).toBe(true);
    expect(p.calls).toHaveLength(3); // 1 warm + 2 measured frames
    expect(p.calls[0]).toBe('loop post=depth'); // the knob was in force while the frames ran
    expect(pose.value).toBe(false);
    expect(p.knobs!.post).toBe('orig');
  });
});

describe('the per-pass GPU timer around a chunk', () => {
  it('is switched on after the setup, drained once before the frames, and left on after a good chunk', () => {
    const log: string[] = [];
    const p = makePage({ gpuPass: { log } });
    const r = runInPage(chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true, gpuPass: PASS }), p.win);
    expect(r.ok).toBe(true);
    expect(log).toEqual(['enable(true)', 'drain']);
  });

  it('is switched off again when the chunk throws, and the page is put back', () => {
    const pose = { value: false };
    const log: string[] = [];
    const p = makePage({ poseBlend: pose, loopThrows: true, throwAt: 2, gpuPass: { log } });
    expect(() => runInPage(chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true, postKnob: 'depth', gpuPass: PASS }), p.win)).toThrow(/loop failed/);
    expect(log).toEqual(['enable(true)', 'drain', 'enable(false)']);
    expect(pose.value).toBe(false);
    expect(p.knobs!.post).toBe('orig');
  });
});

describe('gpuTimer and gpuPass are exclusive', () => {
  it('chunkTaskJs refuses the pair before building any page code', () => {
    expect(() => chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true, gpuTimer: true, gpuPass: PASS })).toThrow(/cannot be combined/);
  });
  it('each alone is accepted', () => {
    expect(() => chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true, gpuTimer: true })).not.toThrow();
    expect(() => chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true, gpuPass: PASS })).not.toThrow();
  });
});
