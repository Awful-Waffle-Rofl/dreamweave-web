/** A clock, a fake context with the link model and an acgl2 world frame for one graphics preset: the program plan and the early-program tests share it. */
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, type ProgramPlanInput } from '../../packages/acgl2/src/index.js';
import type { GrassInput } from '../../packages/acgl2/src/index.js';
import { linkQueueFor, type LinkTimers } from '../../packages/acgl2/src/gl/LinkQueue.js';
import { FAR_DEFAULTS } from '../../packages/acgl2/src/far/contract.js';
import { GRASS_DEFAULTS, GRASS_DEFAULT_STYLE, grassInputForStyle } from '../../packages/acgl2/src/grass/contract.js';
import { RAIN_DEFAULTS } from '../../packages/acgl2/src/rain/contract.js';
import { drawAcgl2Frame, type Acgl2FrameApi } from '../../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { enhancedActive } from '../../packages/renderer/src/dreamweave/acgl2/detailFadeHost.ts';
import { softGlowOn } from '../../packages/renderer/src/dreamweave/acgl2/softGlowHost.ts';
import { GFX_STORAGE_KEY, presetEffects } from '../../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import type { GfxPreset } from '../../packages/renderer/src/dreamweave/gfx/contract.ts';
import { waterLevelOf } from '../../packages/world-geom/src/records/water.js';
import { GRADE_PRESETS } from '../../packages/world-geom/src/records/grade.js';
import { createFakeGl, type FakeGlOptions } from './acgl2FakeGl.ts';
import { programText } from './acgl2Looks.ts';

/** A clock and timers that only move when told to; `run` also lets promises settle between timers. */
export function linkClock() {
  let now = 1000, seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: LinkTimers = {
    now: () => now,
    set: (fn, ms) => { pending.set(++seq, { at: now + ms, fn }); return seq; },
    clear: (h) => { pending.delete(h as number); },
  };
  const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
  /** Run the timers due within `ms`, in order. `throttle`: a hidden tab runs no timer sooner than this after it was asked. `stop`: return as soon as it answers true. */
  const run = async (ms: number, o: { each?: () => void; throttle?: number; stop?: () => boolean } = {}): Promise<void> => {
    const end = now + ms;
    for (;;) {
      await tick();
      if (o.stop?.()) return;
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of pending) if (next === null || e[1].at < next[1].at) next = e;
      if (next === null) break;
      const at = Math.max(next[1].at, o.throttle ? now + o.throttle : next[1].at);
      if (at > end) break;
      pending.delete(next[0]);
      now = Math.max(now, at);
      next[1].fn();
      o.each?.();
    }
    now = end;
  };
  return { timers, run };
}

/** The constructor's own driver checks: they link and wait on purpose, with nothing of the queue's in flight. */
export const selfCheck = (sources: readonly string[]): boolean => sources.some((s) => s.includes('uniform Check') || s.includes('gl_Position = vec4(0.0, 0.0, 0.0, 1.0)') || s.includes('checkWord') || s.includes('o_data = v_data'));

export function fakeContext(mode: 'queued' | 'parallel', opts: FakeGlOptions = {}, linkMs = 60) {
  const c = linkClock();
  const fake = createFakeGl({
    canvasSamples: 4,
    extensions: mode === 'parallel' ? ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] : ['EXT_color_buffer_float'],
    ...(mode === 'queued' ? { linkModel: { now: c.timers.now, ms: () => linkMs, exempt: selfCheck } } : {}),
    ...opts,
  });
  if (mode === 'queued') linkQueueFor(fake.gl, { timers: c.timers, parallel: false });
  return { c, fake };
}

export type FakeContext = ReturnType<typeof fakeContext>;

/** Every program linked from log entry `from` on, as `vertex + fragment` texts (the self-checks left out). */
export function linkedTexts(x: FakeContext, from = 0): string[] {
  return x.fake.log.slice(from).filter((c) => c.name === 'linkProgram').map((c) => programText(x.fake, c.args[0])).filter((t) => !selfCheck(t)).map((t) => t.join('\n----\n'));
}

export const specText = (s: { vertex: string; fragment: string }): string => `${s.vertex}\n----\n${s.fragment}`;

/** A browser's storage holding one graphics choice; writing to it is a failure. */
export const storageWith = (preset: GfxPreset) => ({
  getItem: (k: string) => (k === GFX_STORAGE_KEY ? JSON.stringify({ chosen: preset, overrides: {} }) : null),
  setItem: (k: string) => { throw new Error(`the graphics settings were written (${k})`); },
}) as unknown as Storage;

/** The instance the host builds after Play for `input` (install.ts `build`), its `prepare`, and world frames drawn as that preset draws them until nothing is left linking. */
export async function takeOver(x: FakeContext, preset: GfxPreset, input: ProgramPlanInput, o: { onCore?: (why: string | null) => void } = {}): Promise<Acgl2> {
  const a = new Acgl2({ gl: x.fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, linkQueue: true, look: input.look, oneCopy: input.oneCopy, particleRecords: true });
  if (a.linksAsync) a.onCoreReady((why) => o.onCore?.(why)); else a.finishPrograms();
  a.prepare(input.features);
  const draw = frames(x, a, preset, input);
  await x.c.run(60000, { each: draw });
  // Frames go on once nothing is left linking: a failed copy and a raised look start further links a frame at a time.
  for (let i = 0; i < 6; i++) { draw(); draw(); await x.c.run(60000); }
  return a;
}

/** One world frame of `preset`, as install.ts feeds it. */
export function frames(x: FakeContext, a: Acgl2, preset: GfxPreset, input: ProgramPlanInput): () => void {
  const e = preset === 'classic' ? presetEffects('classic') : presetEffects(preset);
  const water = waterLevelOf(e);
  let grass: GrassInput | undefined;
  if (input.features.grass !== null) {
    const g = { ...GRASS_DEFAULTS, timeSec: 0, receiveShadow: input.features.grass.receiver };
    grassInputForStyle(GRASS_DEFAULT_STYLE, g);
    grass = g;
  }
  const identity = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const inp = {
    view: identity, proj: new Float32Array(identity), cameraPos: new Float64Array(3),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo: 1,
    ...(e.foliage ? { sway: { timeSec: 1, strength: 1, range: 60 } } : {}),
    detailFade: enhancedActive(e), softGlow: softGlowOn(e) ? 1 : 0,
    ...(water > 0 ? { water: { level: water, time: 1, skyH: [0.5, 0.6, 0.7], skyZ: [0.2, 0.3, 0.5] } } : {}),
    ...(grass ? { grass } : {}), ...(input.features.farScenery ? { farScenery: { ...FAR_DEFAULTS } } : {}), ...(input.features.rain ? { rain: { ...RAIN_DEFAULTS } } : {}),
  } as never;
  const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => x.fake.gl };
  const fog = { on: false, color: new Float32Array(3), near: 0, far: 0 };
  const godRays = { x: 0.5, y: 0.5, strength: 1, aspect: 2, reach: 1, tint: new Float32Array([1, 1, 1]), decay: 0.9, skyShare: 0.5 };
  return () => {
    a.post.grade = e.grade;
    a.post.gradeParams = e.grade && e.vividGrade ? GRADE_PRESETS.vivid : null;
    if (e.godRays) (a.post as { godRays?: unknown }).godRays = godRays;
    if (!a.coreReady || !a.readiness().programsReady) return; // the tunnel covers the world until then
    drawAcgl2Frame({ world, background: null, acgl2: a as unknown as Acgl2FrameApi, sky: false, input: () => inp, now: () => 0, fog: fog as never, post: a.post });
  };
}
