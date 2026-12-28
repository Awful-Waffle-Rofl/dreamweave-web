/**
 * Particle records on the card, the GL side (packages/acgl2/src/particles/GpuStore.ts) on the fake context, and the `particleGpu` program text:
 *   - blocks, generations and the birth queue;
 *   - the capability gate and the self-check refusing;
 *   - one upload and one scatter draw a frame for all births, one header upload, and every switch the pass touches put back;
 *   - growth, refusal past the largest size, a freed block, a lost context;
 *   - nothing allocated per frame;
 *   - without `particleGpu` the particle program is today's text.
 * What the programs compute on a real driver is tools/acgl2-gl-smoke.ts's parity scenario.
 */
import { describe, expect, it } from 'vitest';
import { ParticleEmitterSim } from '@ac/world-geom/particleKinematics.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { PARTICLE_HEAD_UNIT, PARTICLE_REC_UNIT } from '../packages/acgl2/src/gl/Units.js';
import * as G from '../packages/acgl2/src/particles/GpuRecords.js';
import * as S from '../packages/acgl2/src/particles/GpuStore.js';
import { particleFragment, particleVertex } from '../packages/acgl2/src/shaders/particle.js';
import { createFakeGl, type FakeGlOptions } from './_harness/acgl2FakeGl.ts';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const seeded = (seed: number): (() => number) => { let s = seed >>> 0; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; };

function makeSim(maxParticles: number, live = maxParticles, seed = 3): ParticleEmitterSim {
  const sim = new ParticleEmitterSim({
    emitterType: 1, particleType: 2, birthrate: 0.01, maxParticles, initialParticles: live, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
    offsetDir: { x: 0, y: 0, z: 1 }, minOffset: 0.2, maxOffset: 1, a: { x: 1, y: 2, z: 3 }, minA: 1, maxA: 1, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
    startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0, hwGfxObjId: 1, gfxObjId: 0,
  } as unknown as ParticleEmitterInfo, seeded(seed), { x: 0, y: 0, z: 0 });
  sim.setFrameOrigin(10, 20, 30);
  sim.burst();
  return sim;
}

const PLAN: G.GpuPlan = { reason: G.GPU_OK, mesh: 0, mode: 1, degrades: null, drawnLevels: 1, sortX: 0, sortY: 0, sortZ: 0 };

function rigStore(options: S.GpuStoreOptions = {}, fakeOptions: FakeGlOptions = {}) {
  const fake = createFakeGl(fakeOptions);
  const cache = new GlStateCache(fake.gl);
  const store = new S.GpuStore(fake.gl, cache, options);
  const view = new G.GpuHeaderInput();
  return { fake, gl: fake.gl, cache, store, view };
}
type Rig = ReturnType<typeof rigStore>;

/** The calls of one frame that writes `list` and flushes. */
function frame(r: Rig, list: Array<[S.GpuEmitter, ParticleEmitterSim]>): { headers: number[]; calls: Array<{ name: string; args: unknown[] }> } {
  const from = r.fake.log.length;
  r.store.beginFrame();
  const headers = list.map(([e, sim], i) => r.store.write(e, sim, i + 1, PLAN, r.view));
  r.store.flush();
  return { headers, calls: r.fake.since(from) };
}
const named = (calls: Array<{ name: string; args: unknown[] }>, name: string): Array<{ name: string; args: unknown[] }> => calls.filter((c) => c.name === name);
/** The scatter draw's record count (0: none). */
const scattered = (calls: Array<{ name: string; args: unknown[] }>): number => named(calls, 'drawArraysInstanced').reduce((n, c) => n + (c.args[3] as number), 0);

describe('blocks, generations, the birth queue', () => {
  it('blocks are powers of two, at least 8', () => {
    expect([0, 1, 8, 9, 64, 65, 240].map(S.blockSize)).toEqual([8, 8, 8, 16, 64, 128, 256]);
  });

  it('a freed block goes to the same size again; no room is -1', () => {
    const a = new S.BlockAllocator(48);
    const x = a.alloc(8), y = a.alloc(16), z = a.alloc(8);
    expect([x, y, z, a.top, a.inUse]).toEqual([0, 8, 24, 32, 32]);
    a.free(y, 16);
    expect(a.alloc(8)).toBe(32); // a 16 is not split
    expect(a.alloc(16)).toBe(8);
    expect(a.alloc(16)).toBe(-1);
    expect(a.alloc(8)).toBe(40);
    expect(a.alloc(8)).toBe(-1);
    expect(a.inUse).toBe(48);
  });

  it('one counter, never 0', () => {
    const c = new S.GenerationCounter();
    expect([c.take(), c.take()]).toEqual([1, 2]);
    c.value = 0xffffffff;
    expect(c.take()).toBe(1);
  });

  it('the queue grows and keeps what it holds', () => {
    const q = new S.BirthQueue(2);
    for (let i = 0; i < 9; i++) { const at = q.reserve(100 + i); q.f32[at] = i + 0.5; }
    expect(q.count).toBe(9);
    for (let i = 0; i < 9; i++) expect([q.u32[i * S.BIRTH_WORDS], q.f32[i * S.BIRTH_WORDS + 1]]).toEqual([100 + i, i + 0.5]);
  });
});

describe('the gate and the self-check', () => {
  it('a passing context is usable and the check leaves nothing counted or drawn over', () => {
    const r = rigStore();
    expect([r.store.usable, r.store.reason]).toEqual([true, '']);
    expect(r.store.stats).toEqual({ births: 0, bytes: 0, slotsInUse: 0, capacity: S.STORE_SLOTS_START, refused: 0, grown: 0 });
    // two scatter draws of one record each (the check record, then zeros over it) and the fetching point
    expect(named(r.fake.log, 'drawArraysInstanced').map((c) => c.args.join(','))).toEqual([`${r.gl.POINTS},0,6,1`, `${r.gl.POINTS},0,6,1`]);
    expect(named(r.fake.log, 'drawArrays')).toHaveLength(1);
  });

  it.each([
    ['too few texture units', { maxCombinedUnits: 17 }, /MAX_COMBINED_TEXTURE_IMAGE_UNITS 17 < 18/],
    ['a record that reads back wrong', { readPixelsBytes: [0, 0, 0, 0] }, /read back wrong/],
    ['a program that does not link', { failLinkContaining: 'i_slot' }, /scatter link failed/],
    ['a check program that does not link', { failLinkContaining: 'v_ok' }, /self-check link failed/],
  ] as Array<[string, FakeGlOptions, RegExp]>)('%s: not usable, with a reason, and every write turned down', (_name, options, reason) => {
    const r = rigStore({}, options);
    expect(r.store.usable).toBe(false);
    expect(r.store.reason).toMatch(reason);
    const got = frame(r, [[new S.GpuEmitter(), makeSim(8)]]);
    expect(got.headers).toEqual([-1]);
    expect(got.calls).toEqual([]);
    expect(r.fake.created('texture').length).toBeGreaterThanOrEqual(r.fake.deleted('texture').length);
    expect(r.fake.deleted('texture').length).toBe(r.fake.created('texture').length);
  });
});

describe('a frame', () => {
  it('all births in one upload and one draw, all headers in one upload; a second frame sends only what is new', () => {
    const r = rigStore();
    const a: [S.GpuEmitter, ParticleEmitterSim] = [new S.GpuEmitter(), makeSim(12, 5)], b: [S.GpuEmitter, ParticleEmitterSim] = [new S.GpuEmitter(), makeSim(8, 3, 9)];
    const first = frame(r, [a, b]);
    expect(first.headers).toEqual([0, 1]);
    expect(scattered(first.calls)).toBe(8);
    expect(named(first.calls, 'drawArraysInstanced')).toHaveLength(1);
    const uploads = named(first.calls, 'bufferSubData');
    expect(uploads).toHaveLength(1);
    expect(uploads[0].args[4]).toBe(8 * S.BIRTH_WORDS);
    const slots = Array.from({ length: 8 }, (_, i) => (uploads[0].args[2] as Uint32Array)[i * S.BIRTH_WORDS]).sort((x, y) => x - y);
    expect(slots).toEqual([0, 1, 2, 3, 4, 16, 17, 18]); // two blocks of 16 and 8, each particle in its slot
    const head = named(first.calls, 'texSubImage2D');
    expect(head).toHaveLength(1);
    expect(head[0].args.slice(2, 6)).toEqual([0, 0, G.HEADER_ROW_TEXELS, 1]);
    const words = head[0].args[8] as Uint32Array;
    expect([words[G.HDR_BASE], words[G.HEADER_WORDS + G.HDR_BASE]]).toEqual([0, 16]);
    expect([words[G.HDR_GEN], words[G.HEADER_WORDS + G.HDR_GEN]]).toEqual([1, 2]);
    expect(r.store.stats).toMatchObject({ births: 8, slotsInUse: 24 });

    const idle = frame(r, [a, b]);
    expect(named(idle.calls, 'drawArraysInstanced')).toHaveLength(0);
    expect(named(idle.calls, 'texSubImage2D')).toHaveLength(1);
    a[1].advance(0.02); a[1].stepActive();
    expect(scattered(frame(r, [a, b]).calls)).toBe(1);
  });

  it('every switch the scatter pass touches is put back', () => {
    const r = rigStore();
    const gl = r.gl, cache = r.cache;
    const program = gl.createProgram()!, vao = gl.createVertexArray()!, fb = gl.createFramebuffer()!;
    cache.useProgram(program); cache.bindVertexArray(vao); cache.bindDrawFramebuffer(fb); cache.viewport(3, 4, 640, 480);
    cache.setBlend(true); cache.setDepthTest(true); cache.depthMask(true); cache.setCull(true); cache.setStencilTest(true); cache.setScissorTest(true);
    cache.colorMask(true, false, true, false);
    const got = frame(r, [[new S.GpuEmitter(), makeSim(8)]]);
    expect(scattered(got.calls)).toBe(8);
    // while it draws: the pass's own state
    const at = got.calls.findIndex((c) => c.name === 'drawArraysInstanced');
    const before = got.calls.slice(0, at), after = got.calls.slice(at + 1);
    const last = (calls: typeof before, name: string): string => named(calls, name).at(-1)!.args.join(',');
    expect(named(before, 'disable').map((c) => c.args[0])).toEqual(expect.arrayContaining([gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE, gl.STENCIL_TEST, gl.SCISSOR_TEST, gl.RASTERIZER_DISCARD]));
    expect(last(before, 'colorMask')).toBe('true,true,true,true');
    expect(last(before, 'viewport')).toBe(`0,0,${G.RECORD_ROW_TEXELS},${Math.ceil(S.STORE_SLOTS_START / G.SLOTS_PER_ROW)}`);
    // afterwards: the caller's
    for (const cap of [gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE, gl.STENCIL_TEST, gl.SCISSOR_TEST]) expect(gl.isEnabled(cap), `capability 0x${cap.toString(16)}`).toBe(true);
    expect(last(after, 'depthMask')).toBe('true');
    expect(gl.getParameter(gl.COLOR_WRITEMASK)).toEqual([true, false, true, false]);
    expect(gl.getParameter(gl.CURRENT_PROGRAM)).toBe(program);
    expect(gl.getParameter(gl.VERTEX_ARRAY_BINDING)).toBe(vao);
    expect(last(after, 'viewport')).toBe('3,4,640,480');
    expect(named(after, 'bindFramebuffer').at(-1)!.args[1]).toBe(fb);
    expect(cache.drawFramebuffer).toBe(fb);
  });

  it('with a forgotten shadow: the framebuffer the context had comes back, the viewport is issued again by the next draw', () => {
    const r = rigStore();
    r.cache.invalidate();
    const got = frame(r, [[new S.GpuEmitter(), makeSim(8)]]);
    expect(named(got.calls, 'bindFramebuffer').at(-1)!.args[1]).toBe(null);
    const from = r.fake.log.length;
    r.cache.viewport(0, 0, G.RECORD_ROW_TEXELS, Math.ceil(S.STORE_SLOTS_START / G.SLOTS_PER_ROW)); // the pass's own box: still issued
    expect(named(r.fake.since(from), 'viewport')).toHaveLength(1);
    expect(r.gl.getParameter(r.gl.VERTEX_ARRAY_BINDING)).toBe(null);
  });

  it('bind puts the two textures on their units', () => {
    const r = rigStore();
    frame(r, [[new S.GpuEmitter(), makeSim(8)]]);
    r.cache.invalidate();
    const from = r.fake.log.length;
    r.store.bind();
    const units = named(r.fake.since(from), 'activeTexture').map((c) => (c.args[0] as number) - r.gl.TEXTURE0);
    expect(units).toEqual([PARTICLE_REC_UNIT, PARTICLE_HEAD_UNIT]);
    expect(named(r.fake.since(from), 'bindTexture')).toHaveLength(2);
  });
});

describe('growth, release, a lost context', () => {
  it('a growth in the middle of a frame sends the records written before it again, into the new texture', () => {
    const r = rigStore({ slots: 16, maxSlots: 64 });
    const list = [makeSim(8, 8, 1), makeSim(8, 4, 2), makeSim(16, 10, 3)].map((sim) => [new S.GpuEmitter(), sim] as [S.GpuEmitter, ParticleEmitterSim]);
    const got = frame(r, list);
    expect(got.headers).toEqual([0, 1, 2]);
    expect(r.store.stats).toMatchObject({ grown: 1, capacity: 32, slotsInUse: 32 });
    expect(scattered(got.calls)).toBe(8 + 4 + (8 + 4) + 10); // the first two twice
    expect(named(got.calls, 'texStorage2D').filter((c) => c.args[2] === r.gl.RGBA32UI)).toHaveLength(1);
    expect(named(got.calls, 'framebufferTexture2D')).toHaveLength(1);
    // an emitter left out of the frame that grew sends everything at its next write
    const late: [S.GpuEmitter, ParticleEmitterSim] = [new S.GpuEmitter(), makeSim(16, 2, 4)];
    frame(r, [late]);
    expect(r.store.stats).toMatchObject({ grown: 2, capacity: 64 });
    expect(scattered(frame(r, list).calls)).toBe(8 + 4 + 10);
    expect(scattered(frame(r, list).calls)).toBe(0);
  });

  it('past the largest size an emitter is refused and counted; a freed block is taken again, under a new generation', () => {
    const r = rigStore({ slots: 16, maxSlots: 16 });
    const a = new S.GpuEmitter(), b = new S.GpuEmitter(), c = new S.GpuEmitter();
    const got = frame(r, [[a, makeSim(8)], [b, makeSim(8)], [c, makeSim(8)]]);
    expect(got.headers).toEqual([0, 1, -1]);
    expect(r.store.stats).toMatchObject({ refused: 1, grown: 0, slotsInUse: 16 });
    expect(c.base).toBe(-1);
    const old = a.generation;
    r.store.release(a);
    r.store.release(a);
    expect(r.store.stats.slotsInUse).toBe(8);
    const again = frame(r, [[c, makeSim(8, 3, 5)]]);
    expect(again.headers).toEqual([0]);
    expect(c.base).toBe(0);
    expect(c.generation).toBeGreaterThan(old);
    expect(c.generation).toBeGreaterThan(b.generation);
    expect(scattered(again.calls)).toBe(3);
  });

  it('a lost context: the GL objects are made again and every live particle is sent again', () => {
    const r = rigStore();
    const e = new S.GpuEmitter(), sim = makeSim(12, 7);
    frame(r, [[e, sim]]);
    const generation = e.generation, base = e.base;
    r.store.contextLost();
    r.cache.invalidate();
    const got = frame(r, [[e, sim]]);
    expect(got.headers).toEqual([0]);
    expect(named(got.calls, 'createTexture')).toHaveLength(2);
    expect(named(got.calls, 'createProgram')).toHaveLength(1);
    expect(scattered(got.calls)).toBe(7);
    expect([e.base, e.generation]).toEqual([base, generation]);
  });

  it('dispose deletes what it made and turns writes down', () => {
    const r = rigStore();
    frame(r, [[new S.GpuEmitter(), makeSim(8)]]);
    r.store.dispose();
    for (const kind of ['texture', 'program', 'framebuffer', 'vao', 'buffer']) expect(r.fake.deleted(kind).length, kind).toBe(r.fake.created(kind).length);
    expect(frame(r, [[new S.GpuEmitter(), makeSim(8)]]).headers).toEqual([-1]);
  });
});

describe('the upload keeps to what it needs', () => {
  it('more headers than the first texture holds: a taller one is made before the upload', () => {
    const r = rigStore();
    const perRow = G.HEADERS_PER_ROW, rows = Math.ceil(700 / perRow);
    expect(rows).toBeGreaterThan(4); // the first texture's height
    const list = Array.from({ length: 700 }, (_, i) => [new S.GpuEmitter(), makeSim(8, 1, i + 1)] as [S.GpuEmitter, ParticleEmitterSim]);
    const got = frame(r, list);
    expect(got.headers.filter((h) => h < 0)).toEqual([]);
    const made = got.calls.findIndex((c) => c.name === 'texStorage2D' && c.args[2] === r.gl.RGBA32UI && c.args[3] === G.HEADER_ROW_TEXELS);
    const sent = got.calls.findIndex((c) => c.name === 'texSubImage2D');
    expect(made).toBeGreaterThanOrEqual(0);
    expect(made).toBeLessThan(sent);
    expect(got.calls[made].args[4]).toBeGreaterThanOrEqual(rows);
    expect(got.calls[sent].args[5]).toBe(rows);
  });

  it('a left-over unpack state is put back before the header upload, and the upload goes to the header unit', () => {
    const r = rigStore();
    const e = new S.GpuEmitter(), sim = makeSim(8);
    frame(r, [[e, sim]]);
    r.gl.pixelStorei(r.gl.UNPACK_FLIP_Y_WEBGL, true);
    r.cache.invalidate();
    frame(r, [[e, sim]]); // the header texture is on its unit again
    r.gl.pixelStorei(r.gl.UNPACK_FLIP_Y_WEBGL, true);
    r.cache.invalidate();
    r.cache.bindTexture2D(PARTICLE_HEAD_UNIT, null);
    const second = frame(r, [[e, sim]]);
    const at = second.calls.findIndex((c) => c.name === 'texSubImage2D');
    const before = second.calls.slice(0, at);
    expect(before.filter((c) => c.name === 'pixelStorei' && c.args[0] === r.gl.UNPACK_FLIP_Y_WEBGL).map((c) => c.args[1])).toEqual([false]);
    // another pass leaves another unit active while the header texture stays bound on its own
    r.cache.activeTexture(0);
    const third = frame(r, [[e, sim]]);
    const upload = third.calls.findIndex((c) => c.name === 'texSubImage2D');
    const units = third.calls.slice(0, upload).filter((c) => c.name === 'activeTexture').map((c) => (c.args[0] as number) - r.gl.TEXTURE0);
    expect(units[units.length - 1]).toBe(PARTICLE_HEAD_UNIT);
  });

  it('the first write leaves no vertex array bound', () => {
    const r = rigStore();
    r.store.contextLost(); // so the first write makes the objects again, its vertex array too
    r.store.beginFrame();
    r.store.write(new S.GpuEmitter(), makeSim(8), 1, PLAN, r.view);
    expect(r.gl.getParameter(r.gl.VERTEX_ARRAY_BINDING)).toBe(null);
  });

  it('an emitter released in the middle of a frame is not sent again by a growth after it', () => {
    const r = rigStore({ slots: 16, maxSlots: 64 });
    const gone = new S.GpuEmitter(), goneSim = makeSim(8, 8, 1);
    r.store.beginFrame();
    r.store.write(gone, goneSim, 1, PLAN, r.view);
    r.store.release(gone);
    const from = r.fake.log.length;
    r.store.write(new S.GpuEmitter(), makeSim(16, 10, 2), 2, PLAN, r.view);
    r.store.write(new S.GpuEmitter(), makeSim(16, 10, 3), 3, PLAN, r.view); // does not fit: grows
    r.store.flush();
    expect(r.store.stats.grown).toBeGreaterThan(0);
    const calls = r.fake.since(from);
    const upload = named(calls, 'bufferSubData')[0];
    const n = (upload.args[4] as number) / S.BIRTH_WORDS;
    const slots = Array.from({ length: n }, (_, i) => (upload.args[2] as Uint32Array)[i * S.BIRTH_WORDS]);
    expect(Math.max(...slots)).toBeLessThan(r.store.stats.capacity);
  });
});

describe('allocation', () => {
  it('a warm frame of 20 emitters, births and headers included, allocates nothing', () => {
    const r = rigStore();
    const list = Array.from({ length: 20 }, (_, i) => [new S.GpuEmitter(), makeSim(16, 12, i + 1)] as [S.GpuEmitter, ParticleEmitterSim]);
    for (let k = 0; k < 3; k++) { for (const [e] of list) e.uploaded = 0; frame(r, list); }
    r.fake.setQuiet(true);
    const step = (): void => {
      r.cache.invalidate(); // as the page does each frame
      r.view.camX += 0.001;
      r.store.beginFrame();
      for (let i = 0; i < list.length; i++) { const e = list[i][0]; e.uploaded = 0; r.store.write(e, list[i][1], i + 1, PLAN, r.view); }
      r.store.flush();
    };
    try {
      expect(positiveControl({ frames: 300 }).bytesPerFrame).toBeGreaterThan(100);
      // what forgetting the shadow and setting the unpack state again costs on its own (the cache's pixel store map), which the frame pays once whoever uploads
      const base = allocPerFrame(() => { r.cache.invalidate(); r.cache.unpackDefaults(); }, { frames: 300, warmup: 3000, warmupCap: 12_000 });
      const got = allocPerFrame(step, { frames: 300, warmup: 3000, warmupCap: 12_000 });
      expect(got.bytesPerFrame - base.bytesPerFrame, `${describeAlloc(got)} over ${describeAlloc(base)}`).toBeLessThan(12); // under one boxed double
      expect(r.store.stats.births).toBeGreaterThan(100_000);
    } finally { r.fake.setQuiet(false); }
  }, 120_000);
});

describe('the particle program text', () => {
  const sets = [{ partsPerRow: 256, surfacesPerRow: 512 }, { partsPerRow: 16, surfacesPerRow: 32, linearTex: true }];

  it('without particleGpu (absent or false) it is today\'s program', () => {
    for (const p of sets) {
      expect(particleVertex({ ...p, particleGpu: false })).toBe(particleVertex(p));
      expect(particleVertex(p)).not.toContain('particleRec');
      expect(particleVertex(p)).toContain('vec3 rel = qrot(i_quat, a_pos * i_posScale.w) + i_posScale.xyz;');
    }
  });

  it('with it, the vertex stage reads the record store when u_draw.x > 0 and the fragment stage is the same', () => {
    for (const p of sets) {
      const gpu = particleVertex({ ...p, particleGpu: true });
      expect(gpu).toContain('uniform highp usampler2D u_particleRec;');
      expect(gpu).toContain('if (u_draw.x > 0 && !particleRecord(u_draw.x - 1, gl_InstanceID, posScale, quat, alpha))');
      expect(gpu).toContain('v_alpha = alpha;');
      expect(particleFragment({ ...p, particleGpu: true })).toBe(particleFragment(p));
    }
  });
});
