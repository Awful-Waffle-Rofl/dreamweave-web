/**
 * One case per gate of the link queue: the gated entry point is driven while a link is unfinished on the fake GL's "extension absent" model, which records and throws on any
 * call that asks the context. Removing a gate must fail its case. Each case starts from a fully linked core, then holds one link in flight.
 */
import { describe, expect, it, vi } from 'vitest';
import { Acgl2, ProgramSet, Particles, particleHostOf, RECOMMENDED_DYNAMIC_PARTS, type ModelLib } from '../packages/acgl2/src/index.js';
import { LINK_STUCK_MS, linkQueueFor, type LinkTimers } from '../packages/acgl2/src/gl/LinkQueue.js';
import { readLocationsAhead, uniformOf } from '../packages/acgl2/src/gl/Locations.js';
import { TextureArrays } from '../packages/acgl2/src/gl/TextureArrays.js';
import { DoorwayQueries } from '../packages/acgl2/src/draw/DoorwayQueries.js';
import { SoftDepth } from '../packages/acgl2/src/draw/SoftDepth.js';
import { GpuStore } from '../packages/acgl2/src/particles/GpuStore.js';
import { SCATTER_VERTEX } from '../packages/acgl2/src/shaders/particleGpu.js';
import { SkyProbe, type SkyProbeOwner } from '../packages/acgl2/src/sky/SkyProbe.js';
import { createGodRaysStage, createGodRaysInput } from '../packages/acgl2/src/post/GodRaysStage.js';
import { ViewportOffscreen } from '../packages/acgl2/src/world/ViewportOffscreen.js';
import { PboRowSampler, type SamplerGL } from '../packages/renderer/src/dreamweave/perf/blackFrameSampler.ts';
import { readMaxPointSize } from '../packages/renderer/src/dreamweave/gfx/sky/index.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** How long the blocking link takes: under the queue's stuck limit, so advancing past it releases it the normal way. */
const BLOCK_MS = 5000;
/** Links a constructor waits for on purpose: the driver self-checks and the particle record store's two programs. */
const selfCheck = (sources: readonly string[]): boolean => sources.includes(SCATTER_VERTEX) || sources.some((s) => s.includes('uniform Check') || s.includes('gl_Position = vec4(0.0, 0.0, 0.0, 1.0)') || s.includes('checkWord'));
const isBlocker = (sources: readonly string[]): boolean => sources.includes('BLOCKER');

function clock() {
  let now = 1000, seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: LinkTimers = { now: () => now, set: (fn, ms) => { pending.set(++seq, { at: now + ms, fn }); return seq; }, clear: (h) => { pending.delete(h as number); } };
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of pending) if (next === null || e[1].at < next[1].at) next = e;
      if (next === null || next[1].at > end) break;
      pending.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].fn();
    }
    now = end;
  };
  return { timers, advance, now: () => now };
}

function setup(ms: (sources: readonly string[]) => number = (s) => (isBlocker(s) ? BLOCK_MS : 10)) {
  const c = clock();
  const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'], linkModel: { now: c.now, ms, exempt: selfCheck } });
  const queue = linkQueueFor(fake.gl, { timers: c.timers, parallel: false });
  return { c, fake, gl: fake.gl, queue };
}

/** A linked core on the queue; `block()` puts one link in flight (a "long" one by the cost table), `release()` lets it finish. */
function core() {
  const s = setup();
  const a = new Acgl2({ gl: s.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, linkQueue: true });
  s.c.advance(60000);
  expect(a.coreReady).toBe(true);
  const block = (): void => {
    s.queue.submit({
      name: 'land', linked: () => {}, abandon: () => {},
      issue: () => { const gl = s.gl, p = gl.createProgram()!, sh = gl.createShader(gl.VERTEX_SHADER)!; gl.shaderSource(sh, 'BLOCKER'); gl.attachShader(p, sh); gl.linkProgram(p); },
    });
    s.c.advance(0);
    expect(s.queue.inFlight).toBe(true);
    expect(s.fake.linksInFlight()).toBeGreaterThan(0);
  };
  const release = (): void => { s.c.advance(BLOCK_MS + 100); expect(s.queue.inFlight).toBe(false); };
  return { ...s, a, block, release, any: a as any };
}

const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const PERSPECTIVE = new Float32Array([1, 0, 0, 0, 0, 1.5, 0, 0, 0, 0, -1.001, -1, 0, 0, -1.0005, 0]);

describe('the link queue\'s gates, one by one', () => {
  it('the shadow map is not made', () => {
    const r = core();
    r.block();
    expect(r.a.drawShadowCasters(1024, IDENTITY)).toBeLessThanOrEqual(0);
    expect(r.fake.violations).toEqual([]);
  });

  it('the world uploads are held behind a long link', () => {
    const r = core();
    const flush = vi.spyOn(r.a.textures!, 'flush');
    r.block();
    r.a.settleUploads();
    expect(flush).not.toHaveBeenCalled();
    r.release();
    r.a.settleUploads();
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('uniform locations read ahead are not asked for again', () => {
    const r = core();
    const source = 'uniform float u_ahead;\nvoid main() { gl_Position = vec4(u_ahead); }';
    const program = r.gl.createProgram()!, shader = r.gl.createShader(r.gl.VERTEX_SHADER)!;
    r.gl.shaderSource(shader, source); r.gl.attachShader(program, shader); r.gl.linkProgram(program);
    r.fake.loseLinks(); // counted as finished: this link is only here to give the program a uniform
    readLocationsAhead(r.gl, program, source);
    r.block();
    expect(uniformOf(r.gl, program, 'u_ahead')).toBeTruthy();
    expect(r.fake.violations).toEqual([]);
  });

  it('doorway queries rest: no poll, no new query', () => {
    const r = core();
    const dq = new DoorwayQueries(r.gl as never);
    const cam = [0, 0, 0, 0, 0, 1];
    dq.beginFrame(cam);
    if (dq.begin(1)) dq.end(); // one query waiting for its result
    r.block();
    dq.beginFrame(cam);
    expect(dq.begin(2)).toBe(false);
    expect(r.fake.violations).toEqual([]);
  });

  it('doorway probes are not drawn (their pass asks what is enabled)', () => {
    const r = core();
    r.any.doorwayQueries = { active: true };
    r.block();
    r.any.runDoorwayProbes({ doorwayProbes: [], probeCount: 1, sortProbes: () => {} });
    expect(r.fake.violations).toEqual([]);
  });

  it('particles with records waiting sit the frame out (their flush reads the viewport)', () => {
    const r = core();
    const p = new Particles(particleHostOf(r.a, {} as ModelLib), { getFileData: () => null }) as any;
    p.opaqueN = 1; p.recordsPending = true;
    r.any.particleStore ??= { flush: () => {}, stats: { births: 0 } };
    r.block();
    expect(p.prepareDraw(0)).toBe(false);
    expect(r.fake.violations).toEqual([]);
  });

  it('the particle record store is not rebuilt', () => {
    const r = core();
    const store = new GpuStore(r.gl, r.a.cache, { slots: 64, maxSlots: 256 });
    expect(store.usable, 'the control: the store passed its own check').toBe(true);
    store.contextLost();
    r.block();
    store.beginFrame();
    expect(r.fake.violations).toEqual([]);
  });

  it('the soft glow depth snapshot is not made', () => {
    const r = core();
    const soft = new SoftDepth(r.gl, r.a.cache) as any;
    soft.fade[0] = 1;
    r.block();
    expect(soft.capture(null, 64, 32, PERSPECTIVE)).toBe(false);
    expect(r.fake.violations).toEqual([]);
    r.release();
    const checks = r.fake.count('checkFramebufferStatus');
    soft.capture(null, 64, 32, PERSPECTIVE);
    expect(r.fake.count('checkFramebufferStatus'), 'the control: once the link is done it gets as far as asking').toBeGreaterThan(checks);
  });

  it('the target\'s sample count is not asked', () => {
    const r = core();
    r.block();
    expect(r.any.targetSamples({ framebuffer: null, width: 64, height: 32 })).toBe(0);
    expect(r.fake.violations).toEqual([]);
    r.release();
    expect(r.any.targetSamples({ framebuffer: null, width: 64, height: 32 }), 'not cached as single-sampled').toBe(4);
  });

  it('the water sky probe draws no face', () => {
    const r = core();
    const owner = { gl: r.gl, cache: r.a.cache, programs: {}, sky: { veil: { active: false } }, skyGradient: null, executor: null } as unknown as SkyProbeOwner;
    const probe = new SkyProbe(owner, { size: 16, periodS: 1 });
    r.block();
    expect(probe.step({ sky: { dayGroup: 0, cloudUvTime: 0, timeOfDay: 0 }, cameraPos: new Float64Array(3) } as never, {} as never, 32)).toBe(false);
    expect(r.fake.violations).toEqual([]);
  });

  /** The post chain with one stage of the wanted colour format, its composites linked. */
  function chain() {
    const r = core();
    const wanted = { hdr: false };
    r.a.post.register({ id: 'probe', order: 50, enabled: () => true, get hdr() { return wanted.hdr; }, render: () => {} } as never);
    r.a.post.active(); // queues the composites
    r.c.advance(1000);
    expect(r.a.post.active()).toBe(true);
    return { ...r, wanted };
  }

  it('a post target of a checked format rebuilt during a link asks neither its samples nor its status', () => {
    const r = chain();
    r.a.post.begin(64, 32, false);
    const post = r.a.post as any;
    r.block();
    expect(r.a.post.active()).toBe(true);
    r.a.post.begin(128, 64, false);
    expect(post.gpu.samples).toBe(4);
    expect(r.fake.violations).toEqual([]);
  });

  it('a post format never checked is not built during a link: the canvas draws, and it is built with its samples afterwards', () => {
    const r = chain();
    r.a.post.begin(64, 32, false);
    r.wanted.hdr = true;
    r.block();
    expect(r.a.post.active()).toBe(false);
    expect(r.fake.violations).toEqual([]);
    r.release();
    expect(r.a.post.active()).toBe(true);
    r.a.post.begin(64, 32, false);
    expect((r.a.post as any).gpu).toMatchObject({ format: 'rgba16f', samples: 4 });
  });

  it('god ray targets are not made: the picture passes through', () => {
    const r = core();
    const input = createGodRaysInput();
    input.strength = 1;
    const stage = createGodRaysStage(() => input);
    const log = (): void => {};
    stage.prepare!(r.gl, log);
    r.c.advance(1000);
    expect(stage.prepare!(r.gl, log)).toBe(true);
    r.block();
    stage.render({ gl: r.gl, width: 64, height: 32, color: null, depth: null, target: null, hdr: false, drawFullscreen: () => {} } as never);
    expect(r.fake.violations).toEqual([]);
  });

  it('an offscreen view target is made without asking its status or the limits', () => {
    const r = core();
    r.block();
    const off = new ViewportOffscreen(r.gl, r.a.cache, 16, 16);
    expect(r.fake.violations).toEqual([]);
    off.dispose();
  });

  it('an offscreen read is refused, and the queue says so once nothing is in flight', () => {
    const r = core();
    const off = new ViewportOffscreen(r.gl, r.a.cache, 16, 16);
    let told = 0;
    r.queue.onMissedRead(() => { told++; });
    r.block();
    expect(off.read(new Uint8Array(16 * 16 * 4))).toBe(false);
    expect(off.read(new Uint8Array(16 * 16 * 4))).toBe(false);
    expect(r.fake.violations).toEqual([]);
    expect(told).toBe(0);
    r.release();
    expect(told).toBe(1);
  });

  /** The tunnel's viewport, having drawn its first frame. */
  function tunnelView() {
    const r = core();
    r.any.lib = { batches: null, meshes: [], chains: [] }; // the set only asks that a model library exists (attachDats in a host)
    const vp = r.a.viewports!.create({ rect: { x: 0, y: 0, width: 64, height: 32 } }) as any;
    vp.yieldsToLinks = true;
    vp.drewOnce = true;
    const upload = vi.spyOn(r.a.arena!, 'upload');
    return { ...r, vp, upload };
  }

  it('the tunnel viewport holds its shared uploads behind a long link', () => {
    const r = tunnelView();
    r.block();
    r.vp.render({ framebuffer: null });
    expect(r.upload).not.toHaveBeenCalled();
    expect(r.fake.violations).toEqual([]);
  });

  it('after a lost context the tunnel viewport uploads again, link or no link', () => {
    const r = tunnelView();
    r.vp.contextLost();
    r.block();
    r.vp.render({ framebuffer: null });
    expect(r.upload).toHaveBeenCalled();
  });

  it('a texture array grows without the copy probe (it asks a framebuffer status)', () => {
    const r = core();
    const arrays = new TextureArrays(r.gl, r.a.cache, r.a.caps, { startLayers: 1 });
    const image = (): Uint8Array => new Uint8Array(8 * 8 * 4).fill(1);
    r.block(); // before the first texture is made: that is when the probe is asked
    arrays.acquire('one', { width: 8, height: 8 }, image());
    arrays.flush();
    arrays.acquire('two', { width: 8, height: 8 }, image());
    arrays.acquire('three', { width: 8, height: 8 }, image());
    arrays.flush();
    expect(r.fake.violations).toEqual([]);
  });

  it('the GPU pass timer reads no result', () => {
    const r = core();
    const timer = r.any.gpuTimer;
    timer.on = true; timer.ext = { GPU_DISJOINT_EXT: 1 }; timer.inflight = [{ queries: [{}], names: ['x'], bad: false }];
    r.block();
    timer.poll();
    expect(r.fake.violations).toEqual([]);
    timer.on = false; timer.inflight = [];
  });

  it('the black-frame sampler queues no read', () => {
    const r = core();
    const skipped: number[] = [];
    const sampler = new PboRowSampler(r.gl as unknown as SamplerGL, () => {}, (n) => skipped.push(n));
    r.block();
    expect(sampler.issue(1, 64, 32)).toBe(false);
    expect(skipped).toEqual([1]);
    expect(r.fake.violations).toEqual([]);
  });

  it('the black-frame sampler reads no result back', () => {
    const r = core();
    const sampler = new PboRowSampler(r.gl as unknown as SamplerGL, () => {}, () => {});
    expect(sampler.issue(1, 64, 32)).toBe(true);
    r.block();
    sampler.poll();
    expect(r.fake.violations).toEqual([]);
  });

  it('the star point-size limit is not asked', () => {
    const r = core();
    r.block();
    expect(readMaxPointSize({ getContext: () => r.gl } as never)).toBeNull();
    expect(r.fake.violations).toEqual([]);
  });
});

describe('a queue that cannot go on', () => {
  it('a fence that never signals stops being waited for after LINK_STUCK_MS', () => {
    const s = setup(() => 1e9);
    let linked = 0;
    s.queue.submit({ name: 'land', issue: () => { s.gl.linkProgram(s.gl.createProgram()!); }, linked: () => { linked++; }, abandon: () => {} });
    s.c.advance(LINK_STUCK_MS - 100);
    expect(linked).toBe(0);
    s.c.advance(200);
    expect(linked).toBe(1);
    expect(s.queue.busy).toBe(false);
  });

  it('a job that throws settles as a failure, and the next one still links', () => {
    const s = setup();
    const seen: string[] = [];
    s.queue.submit({ name: 'land', issue: () => {}, linked: () => { throw new Error('read'); }, abandon: () => {}, failed: (why) => seen.push(why) });
    s.queue.submit({ name: 'cell', issue: () => { throw new Error('issue'); }, linked: () => { seen.push('linked cell'); }, abandon: () => {}, failed: (why) => seen.push(why) });
    s.queue.submit({ name: 'sky', issue: () => {}, linked: () => { seen.push('linked sky'); }, abandon: () => {} });
    const warn = console.warn; console.warn = () => {};
    try { s.c.advance(1000); } finally { console.warn = warn; }
    expect(seen).toEqual([expect.stringContaining('read'), expect.stringContaining('issue'), 'linked sky']);
  });

  it('a feature program whose job throws does not hold readiness for ever', () => {
    const r = core();
    const original = (ProgramSet.prototype as any).issue;
    const spy = vi.spyOn(ProgramSet.prototype as any, 'issue').mockImplementation(function (this: unknown, ...args: unknown[]) {
      if ((args[0] as { src: { name: string } }).src.name === 'landWater2') throw new Error('boom');
      return original.apply(this, args);
    });
    const warn = console.warn; console.warn = () => {};
    try {
      r.a.prepare({ sway: false, detailFade: false, softGlow: false, water: 2, grass: null, godRays: false });
      r.c.advance(5000);
    } finally { console.warn = warn; spy.mockRestore(); }
    expect(r.a.readiness().programsReady).toBe(true);
  });

  it('each program\'s first usable time is recorded, with the queue on or off', () => {
    const r = core();
    expect(Object.keys(r.a.programReadyAt)).toEqual(expect.arrayContaining(['mesh', 'land']));
    const fake = createFakeGl();
    const off = new Acgl2({ gl: fake.gl });
    off.finishPrograms();
    expect(Object.keys(off.programReadyAt)).toEqual(expect.arrayContaining(['mesh', 'land']));
  });
});
