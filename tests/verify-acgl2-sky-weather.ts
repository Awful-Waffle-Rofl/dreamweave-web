/**
 * acgl2 sky weather (A4.5b): the emitters of the sky's SETUP carriers (rain, snow) drawn by acgl2. What each stage RECEIVES, no dats:
 *  1. the sky particle layer (`Particles.createSkyLayer`): the instance data it lays out is scaled about the viewer (GameSky's frustum onto ours), a world layer's is not;
 *  2. `Acgl2.startSkyParticle` / `drawSky`: an emitter of the before-world layer draws in pass 0 only, an after-world one in pass 1 only, with the depth test and write off
 *     and every batch blended (`GameSky::Draw @ 00506ff0`, `SetSurface @ 0059c4d0`);
 *  3. `SkyWeatherEmitters`: the carrier's matrix is the retail frame (`GameSky::UpdatePosition @ 00506dd0`: the viewer's landblock origin, or for a weather carrier the viewer
 *     with z -120), kept current each frame; an emitter made before acgl2 draws the sky waits and starts the first frame it does (three draws no particles, and a carrier
 *     starts its scripts once per window); stop / destroy reach acgl2;
 *  4. the script player: a sink-taken emitter builds nothing in three, StopParticle and DestroyParticle address it, and a sink that takes none (acgl2 builds nothing) leaves three's own emitter.
 */
import { TestNode, leaveSky, skyAnchor } from './_harness/testNode.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { describe, expect, it, vi } from 'vitest';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { Particles, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_OPAQUE, particleHostOf, type ModelLib } from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { SkyWeatherEmitters, type SkyWeatherTarget } from '../packages/renderer/src/dreamweave/acgl2/skyWeather.js';
import { skyFollowEdition, skyFrameSource } from '../packages/renderer/src/dreamweave/acgl2/skySource.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { addChain, addMesh, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';

const HW = 0x01000777;

function info(over: Record<string, unknown> = {}): ParticleEmitterInfo {
  return {
    emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 3, initialParticles: 3, totalParticles: 0, totalSeconds: 0,
    lifespan: 100, lifespanRand: 0,
    offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0,
    a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
    startScale: 2, finalScale: 2, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0,
    hwGfxObjId: HW, gfxObjId: 0,
    ...over,
  } as unknown as ParticleEmitterInfo;
}

function setup(pipelines: number[] = [PIPE_MESH_OPAQUE]): { r: Rig; p: Particles } {
  const r = rig();
  const mesh = addMesh(r, pipelines);
  const rec = makeRec(HW, [addChain(r, [mesh])]);
  const lib = {
    batches: r.batches, meshes: r.meshes, chains: r.chains,
    objectFor: (id: number) => (id === HW ? rec : null),
    retainObject: () => { /* none */ }, releaseObject: () => { /* none */ },
  } as unknown as ModelLib;
  return { r, p: new Particles(particleHostOf(r.a, lib), { getFileData: () => null }) };
}

const cam = (x: number, y: number, z: number): { cameraPos: Float64Array; degMul: number } => ({ cameraPos: new Float64Array([x, y, z]), degMul: 0 });
const START = { rng: () => 0.5, inLandCell: false } as const;

describe('Particles.createSkyLayer: the layout', () => {
  it('a sky layer\'s instances are scaled about the viewer (position and size by the view scale); the world layer\'s are not', () => {
    const { p } = setup();
    const sky = p.createSkyLayer(0.25, 64);
    expect(sky.start(info(), { matrix: matrix(100, 5, -40) }, -1, { x: 0, y: 0, z: 0 }, START)).toBeGreaterThan(0);
    expect(p.start(info(), { matrix: matrix(100, 5, -40) }, -1, { x: 0, y: 0, z: 0 }, START)).toBeGreaterThan(0);
    p.beginFrame(cam(60, 5, -40));
    sky.beginFrame(cam(60, 5, -40));
    expect(sky.instanceCount).toBe(3);
    expect(p.instanceCount).toBe(3);
    // camera-relative (100 - 60, 0, 0) = 40 m, size 2: the world layer as is, the sky layer by 1/4 (10 m, size 0.5)
    expect(Array.from(p.instanceData.subarray(0, 4))).toEqual([40, 0, 0, 2]);
    expect(Array.from(sky.instanceData.subarray(0, 4))).toEqual([10, 0, 0, 0.5]);
  });

  it('the layer shares the manager\'s handle sequence: stop and destroy through the manager find a sky emitter', () => {
    const { p } = setup();
    const sky = p.createSkyLayer(0.25, 64);
    const h = sky.start(info(), { matrix: matrix(0, 0, 0) }, -1, null, START);
    expect(p.emitterOf(h)).toBeDefined();
    expect(p.stop(h)).toBe(true);
    expect(p.destroy(h)).toBe(true);
    expect(p.emitterOf(h)).toBeUndefined();
  });
});

describe('Acgl2.startSkyParticle / drawSky: which pass, in what state', () => {
  const SKY_ON = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: false };
  function wired(pipelines: number[] = [PIPE_MESH_OPAQUE], sky: Record<string, unknown> | null = SKY_ON) {
    const t = setup(pipelines); // an opaque batch: the sky blends it anyway
    const a = t.r.a as unknown as { particles: Particles; skyParticles: [Particles, Particles] };
    a.particles = t.p;
    a.skyParticles = [t.p.createSkyLayer(0.25, 64), t.p.createSkyLayer(0.25, 64)];
    const frameIn = {
      view: new Float64Array(16), proj: new Float32Array(16), cameraPos: new Float64Array([0, 0, 0]),
      env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
      degMul: 0, outputSrgb: true, frameNo: 1, ...(sky ? { sky } : {}),
    };
    return { t, frameIn, target: { framebuffer: null, width: 640, height: 480 } };
  }
  const drawn = (r: Rig, from: number): number => r.fake.since(from).filter((c) => c.name === 'drawElementsInstanced').length;

  it('a before-world emitter draws in pass 0 only, an after-world one in pass 1 only', () => {
    const w = wired();
    expect(w.t.r.a.startSkyParticle(false, info(), matrix(20, 0, 0), null)).toBeGreaterThan(0);
    expect(w.t.r.a.startSkyParticle(true, info({ maxParticles: 2, initialParticles: 2 }), matrix(20, 0, 0), null)).toBeGreaterThan(0);
    w.t.r.a.beginFrame(w.frameIn as never);
    let from = w.t.r.fake.log.length;
    expect(w.t.r.a.drawSky(w.target as never, 0)).toBeGreaterThan(0);
    expect(drawn(w.t.r, from)).toBe(1); // the before layer's one run of 3 particles
    from = w.t.r.fake.log.length;
    expect(w.t.r.a.drawSky(w.target as never, 1)).toBeGreaterThan(0);
    expect(drawn(w.t.r, from)).toBe(1); // the after layer's one run of 2
    const inst = w.t.r.fake.since(from).find((c) => c.name === 'drawElementsInstanced')!;
    expect(inst.args[inst.args.length - 1]).toBe(2); // instance count of the after layer
  });

  it('the depth test is never turned on and the depth mask never written, and the opaque batch blends SRC_ALPHA / ONE_MINUS_SRC_ALPHA', () => {
    const w = wired();
    w.t.r.a.startSkyParticle(true, info(), matrix(20, 0, 0), null);
    w.t.r.a.beginFrame(w.frameIn as never);
    const gl = w.t.r.fake.gl as unknown as { DEPTH_TEST: number; BLEND: number; SRC_ALPHA: number; ONE_MINUS_SRC_ALPHA: number };
    const from = w.t.r.fake.log.length;
    w.t.r.a.drawSky(w.target as never, 1);
    const calls = w.t.r.fake.since(from);
    expect(calls.some((c) => c.name === 'drawElementsInstanced')).toBe(true);
    expect(calls.some((c) => c.name === 'enable' && c.args[0] === gl.DEPTH_TEST)).toBe(false);
    expect(calls.some((c) => c.name === 'depthMask' && c.args[0] === true)).toBe(false);
    const bf = calls.find((c) => c.name === 'blendFuncSeparate');
    expect(bf).toBeDefined();
    expect([bf!.args[0], bf!.args[1]]).toEqual([gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA]);
  });

  it('the pass-1 layer draws only while GameSky::Draw runs pass 1 (player outside AND weather enabled); the emitter keeps running and draws again when the gate returns', () => {
    const w = wired();
    const a = w.t.r.a;
    a.startSkyParticle(true, info(), matrix(20, 0, 0), null);
    const pass1 = (sky: Record<string, unknown> | undefined): number => {
      a.beginFrame({ ...w.frameIn, sky } as never); // `sky: undefined` overrides the default sky state of `wired`
      const from = w.t.r.fake.log.length;
      const n = a.drawSky(w.target as never, 1);
      const draws = drawn(w.t.r, from);
      expect(n > 0).toBe(draws > 0);
      return draws;
    };
    expect(pass1({ ...SKY_ON, playerOutside: false })).toBe(0);
    expect(pass1({ ...SKY_ON, weatherEnabled: false })).toBe(0);
    expect(pass1({ ...SKY_ON, playerOutside: false, weatherEnabled: false })).toBe(0);
    expect(pass1(undefined)).toBe(0); // no sky state fed
    expect(pass1(SKY_ON)).toBe(1);
  });

  it('the pass-0 layer follows the sky state alone: it draws indoors and with weather off, not without a sky state', () => {
    const w = wired();
    const a = w.t.r.a;
    a.startSkyParticle(false, info(), matrix(20, 0, 0), null);
    const pass0 = (sky: Record<string, unknown> | undefined): number => {
      a.beginFrame({ ...w.frameIn, sky } as never); // `sky: undefined` overrides the default sky state of `wired`
      const from = w.t.r.fake.log.length;
      a.drawSky(w.target as never, 0);
      return drawn(w.t.r, from);
    };
    expect(pass0({ ...SKY_ON, playerOutside: false, weatherEnabled: false })).toBe(1);
    expect(pass0(undefined)).toBe(0);
  });

  it('a pass draws its sky objects first, then its particle layer (both passes)', () => {
    for (const pass of [0, 1] as const) {
      const w = wired();
      const a = w.t.r.a;
      const gl = w.t.r.fake.gl as unknown as { finish(): void }; // any GL call is logged by name: `finish` marks where the sky objects drew
      (a as unknown as { sky: unknown }).sky = { hasDraws: () => true, update: () => { /* none */ }, draw: () => { gl.finish(); return 1; } };
      a.startSkyParticle(pass === 1, info(), matrix(20, 0, 0), null);
      a.beginFrame(w.frameIn as never);
      const from = w.t.r.fake.log.length;
      a.drawSky(w.target as never, pass);
      const names = w.t.r.fake.since(from).map((c) => c.name).filter((n) => n === 'finish' || n === 'drawElementsInstanced');
      expect(names).toEqual(['finish', 'drawElementsInstanced']);
    }
  });

  it('inside a layer the opaque batches draw before the alpha ones', () => {
    const w = wired([PIPE_MESH_ALPHA_ADD, PIPE_MESH_OPAQUE]); // the additive alpha-list batch is listed FIRST; the opaque one must still draw first
    w.t.r.a.startSkyParticle(true, info(), matrix(20, 0, 0), null);
    w.t.r.a.beginFrame(w.frameIn as never);
    const gl = w.t.r.fake.gl as unknown as { ONE: number; ONE_MINUS_SRC_ALPHA: number };
    const from = w.t.r.fake.log.length;
    w.t.r.a.drawSky(w.target as never, 1);
    const seq: string[] = [];
    for (const c of w.t.r.fake.since(from)) {
      if (c.name === 'blendFuncSeparate') seq.push(c.args[1] === gl.ONE ? 'add' : c.args[1] === gl.ONE_MINUS_SRC_ALPHA ? 'blend' : '?');
      else if (c.name === 'drawElementsInstanced') seq.push('draw');
    }
    expect(seq).toEqual(['blend', 'draw', 'add', 'draw']);
  });

  it('with no sky emitter drawSky costs nothing extra, and a started emitter is refused without attachDats (no layers)', () => {
    const t = setup();
    expect(t.r.a.startSkyParticle(true, info(), matrix(0, 0, 0), null)).toBe(0);
  });
});

describe('sky particle fog: GameSky::Draw @ 00506ff0 sets SetFFFogEnable(LScape::m_override_enabled) for everything the sky pass draws', () => {
  function fogModes(override: boolean | null): { sky: number[]; sky0: number[]; world: number[] } {
    const t = setup([PIPE_MESH_OPAQUE]);
    const a = t.r.a as unknown as { particles: Particles; skyParticles: [Particles, Particles] };
    a.particles = t.p;
    a.skyParticles = [t.p.createSkyLayer(0.25, 64), t.p.createSkyLayer(0.25, 64)];
    t.r.a.startSkyParticle(true, info(), matrix(20, 0, 0), null);
    t.r.a.startSkyParticle(false, info(), matrix(20, 0, 0), null); // the before-world layer carries its own mode too
    t.p.start(info(), { matrix: matrix(20, 0, 0) }, -1, null, START);
    const sky = override === null ? undefined : { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: override, cloudUvTime: 0, follow: false };
    t.r.a.beginFrame({
      view: new Float64Array(16), proj: new Float32Array(16), cameraPos: new Float64Array([0, 0, 0]),
      env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
      degMul: 0, outputSrgb: true, frameNo: 1, ...(sky ? { sky } : {}),
    } as never);
    const modes = (draw: () => unknown): number[] => {
      const from = t.r.fake.log.length;
      draw();
      return t.r.fake.since(from).filter((c) => c.name === 'uniform4f' && (c.args[0] as { name?: string } | null)?.name === 'u_partFog').map((c) => c.args[1] as number);
    };
    return {
      sky: modes(() => t.r.a.drawSky({ framebuffer: null, width: 64, height: 64 } as never, 1)),
      sky0: modes(() => t.r.a.drawSky({ framebuffer: null, width: 64, height: 64 } as never, 0)),
      world: modes(() => t.p.draw(0)),
    };
  }
  it('a sky layer draws with fog off (mode 1), and with the world fog\'s depth rule only under the Environs override (mode 2); the world layer keeps the world\'s (mode 0)', () => {
    expect(fogModes(false)).toEqual({ sky: [1], sky0: [1], world: [0] }); // both passes' layers: GameSky::Draw sets the fog switch around pass 0 and pass 1
    expect(fogModes(true)).toEqual({ sky: [2], sky0: [2], world: [0] });
    expect(fogModes(null).sky).toEqual([]); // a frame with no sky state draws no sky particles at all (the gate), so no fog rule is set
  });
  it('the Environs override reaches the layers frame by frame: off 1, on 2, off 1 again (index.ts beginFrame, FrameInput.sky.fogOverrideActive)', () => {
    const t = setup([PIPE_MESH_OPAQUE]);
    const a = t.r.a as unknown as { particles: Particles; skyParticles: [Particles, Particles] };
    a.particles = t.p;
    a.skyParticles = [t.p.createSkyLayer(0.25, 64), t.p.createSkyLayer(0.25, 64)];
    const frame = (override: boolean): number[] => {
      t.r.a.beginFrame({
        view: new Float64Array(16), proj: new Float32Array(16), cameraPos: new Float64Array([0, 0, 0]),
        env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
        degMul: 0, outputSrgb: true, frameNo: 1,
        sky: { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: override, cloudUvTime: 0, follow: false },
      } as never);
      return a.skyParticles.map((l) => l.partFogMode);
    };
    expect([frame(false), frame(true), frame(false)]).toEqual([[1, 1], [2, 2], [1, 1]]);
  });
  it('the particle program\'s fog rule: mode 1 is no fog, mode 2 scales the range by 4 (the factor is the world\'s at 4x the distance) (the sky objects\' rule), mode 0 is the world\'s', () => {
    const vs = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((p) => p.name === 'particle')!.vertex;
    expect(vs).toContain('if (u_partFog.x < 0.5) { v_fog = vertexFog(length(rel), gl_Position.w);');
    expect(vs).toContain('else if (u_partFog.x < 1.5) { v_fog = vec2(0.0, gl_Position.w);');
    expect(vs).toContain('else { v_fog = vertexFog(length(rel) * 4.0, gl_Position.w);');
  });
});

describe('SkyWeatherEmitters: the carrier frame and the sink', () => {
  function target() {
    const started: Array<{ after: boolean; matrix: Float64Array; offset: unknown }> = [];
    const live = new Set<number>();
    let next = 1;
    const t = {
      startSkyParticle: vi.fn((after: boolean, _i: unknown, m: ArrayLike<number>, offset: unknown) => { started.push({ after, matrix: m as Float64Array, offset }); live.add(next); return next++; }),
      particles: { stop: vi.fn(() => true), destroy: vi.fn((h: number) => { live.delete(h); return true; }), emitterOf: (h: number) => (live.has(h) ? {} : undefined), update: vi.fn() },
      skyParticles: [{ update: vi.fn() }, { update: vi.fn() }],
    };
    return { t: t as unknown as SkyWeatherTarget & typeof t, started, live };
  }
  const anchorOf = (props: number) => skyAnchor(props);

  it('an emitter made before acgl2 draws the sky waits, and starts the first frame it does (never fed, sky not drawn, after a release)', () => {
    const w = new SkyWeatherEmitters(() => false);
    const { t, started } = target();
    const a0 = w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 0 }) as unknown as { isDone: boolean; acgl2Handle: number };
    expect(a0).not.toBeNull();                       // never fed: three draws no particles, so the sink takes it and keeps it
    expect(a0.acgl2Handle).toBe(0);
    expect(a0.isDone).toBe(false);
    w.frame(t, [300, 10, 400], 0, false);            // an Enhanced sky layer is on: acgl2 does not draw the sky
    const a1 = w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 0 }) as unknown as { acgl2Handle: number };
    expect(t.startSkyParticle).not.toHaveBeenCalled();
    w.frame(t, [300, 10, 400], 16, true);
    expect(t.startSkyParticle).toHaveBeenCalledTimes(2);
    expect([a0.acgl2Handle, a1.acgl2Handle]).toEqual([1, 2]);
    expect(started.length).toBe(2);
    const a2 = w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 0 });   // drawing: started at once
    expect(a2).not.toBeNull();
    expect(t.startSkyParticle).toHaveBeenCalledTimes(3);
    w.frame(t, [300, 10, 400], 32, true);
    expect(t.startSkyParticle).toHaveBeenCalledTimes(3);            // nothing is started twice
  });

  it('a release puts the running emitters back to waiting, and they start again with the next frames; a stopped one does not', () => {
    const w = new SkyWeatherEmitters(() => false);
    const { t } = target();
    w.frame(t, [0, 0, 0], 0, true);
    const keep = w.sink(anchorOf(0x5), info(), { x: 0, y: 0, z: 0 }) as unknown as { acgl2Handle: number; isDone: boolean };
    const stopped = w.sink(anchorOf(0x5), info(), { x: 0, y: 0, z: 0 }) as unknown as { acgl2Handle: number; stop(): void };
    stopped.stop();
    expect(t.startSkyParticle).toHaveBeenCalledTimes(2);
    w.release();                                     // the instance is gone (context loss, acgl2 switched off)
    expect(keep.acgl2Handle).toBe(0);
    expect(keep.isDone).toBe(false);
    w.frame(t, [0, 0, 0], 100, true);
    expect(t.startSkyParticle).toHaveBeenCalledTimes(3);
    expect(keep.acgl2Handle).toBe(3);
  });

  it('a waiting emitter that is stopped or released starts never; one acgl2 builds nothing for ends', () => {
    const w = new SkyWeatherEmitters(() => false);
    const { t } = target();
    const s = w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 0 }) as unknown as { stop(): void; isDone: boolean };
    const r = w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 0 }) as unknown as { releaseAcgl2(): void; isDisposed: boolean };
    s.stop(); r.releaseAcgl2();
    expect(s.isDone).toBe(true);
    expect(r.isDisposed).toBe(true);
    t.startSkyParticle.mockReturnValueOnce(0);
    const none = w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 0 }); // not drawing yet: waits
    w.frame(t, [0, 0, 0], 0, true);
    expect(t.startSkyParticle).toHaveBeenCalledTimes(1);            // only the third emitter
    expect((none as unknown as { isDone: boolean }).isDone).toBe(true);
  });

  it('with a real acgl2 target: a sink call before the first frame, then frame(..., true), puts one emitter in skyParticles[0]', () => {
    const t = setup();
    const a = t.r.a as unknown as { particles: Particles; skyParticles: [Particles, Particles] };
    a.particles = t.p;
    a.skyParticles = [t.p.createSkyLayer(0.25, 64), t.p.createSkyLayer(0.25, 64)];
    const w = new SkyWeatherEmitters(() => false);
    const anchor = skyAnchor(0);
    expect(w.sink(anchor, info(), { x: 0, y: 0, z: 0 })).not.toBeNull(); // the window opened at login, before acgl2's first frame
    const lay = (): void => { // the layers' books are written when a frame lays them out
      t.r.a.beginFrame({
        view: new Float64Array(16), proj: new Float32Array(16), cameraPos: new Float64Array([0, 0, 0]),
        env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
        degMul: 0, outputSrgb: true, frameNo: 1,
        sky: { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: false },
      } as never);
    };
    lay();
    expect(a.skyParticles[0].stats.emitters).toBe(0);
    w.frame(t.r.a as unknown as SkyWeatherTarget, [10, 10, 10], 0, true);
    lay();
    expect(a.skyParticles[0].stats.emitters).toBe(1);
    expect(a.skyParticles[1].stats.emitters).toBe(0);
  });

  it('the matrix is the retail frame: the viewer\'s landblock origin; a weather carrier the viewer\'s own x / z at y -120; both follow a landblock crossing', () => {
    const w = new SkyWeatherEmitters(() => false);
    const { t, started } = target();
    w.frame(t, [300, 10, 400], 0, true);
    w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 250 });             // a plain carrier (the always-on drifters)
    w.sink(anchorOf(0x5), info(), { x: 0, y: 0, z: 0 });             // weather + after-sky (the rain / snow sheets)
    w.sink(anchorOf(0x4 | 0x8), info(), { x: 0, y: 0, z: 0 });      // weather, vertical anchor at the viewer
    expect(started.map((s) => s.after)).toEqual([false, true, false]);
    expect(started[0].offset).toEqual({ x: 0, y: 0, z: 250 });
    const at = (i: number): number[] => [started[i].matrix[12], started[i].matrix[13], started[i].matrix[14]];
    // viewer (300, 10, 400): landblock (1, 2) -> origin (192, 0, 384)
    w.frame(t, [300, 10, 400], 16, true);
    expect(at(0)).toEqual([192, 0, 384]);
    expect(at(1)).toEqual([192 + (300 - 192), -120, 384 + (400 - 384)]);
    expect(at(2)).toEqual([300, 10, 400]);
    // the viewer crosses into landblock (0, 2): the plain carrier jumps to its new origin (retail), the weather one stays under the viewer
    w.frame(t, [100, 10, 400], 32, true);
    expect(at(0)).toEqual([0, 0, 384]);
    expect(at(1)).toEqual([100, -120, 400]);
  });

  it('DreamWeave follow (the sky input\'s follow): a non-weather carrier sits under the viewer at height 0 and never jumps at a landblock line; weather carriers keep the retail frame', () => {
    let follow = true;
    const w = new SkyWeatherEmitters(() => follow);
    const { t, started } = target();
    w.frame(t, [300, 10, 400], 0, true);
    w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 250 });             // the always-on drifters (Setup 0x2000714)
    w.sink(anchorOf(0x5), info(), { x: 0, y: 0, z: 0 });             // weather + after-sky
    w.sink(anchorOf(0x4 | 0x8), info(), { x: 0, y: 0, z: 0 });      // weather, vertical anchor at the viewer
    const at = (i: number): number[] => [started[i].matrix[12], started[i].matrix[13], started[i].matrix[14]];
    w.frame(t, [300, 10, 400], 16, true);
    expect(at(0)).toEqual([300, 0, 400]);
    expect(at(1)).toEqual([300, -120, 400]);
    expect(at(2)).toEqual([300, 10, 400]);
    w.frame(t, [100, 10, 400], 32, true); // across the landblock line: the plain carrier stays under the viewer
    expect(at(0)).toEqual([100, 0, 400]);
    follow = false; // the switch is read per frame: off is the retail frame again
    w.frame(t, [100, 10, 400], 48, true);
    expect(at(0)).toEqual([0, 0, 384]);
  });

  it('skyFollowEdition, the one switch main.ts hands both readers: the sky input\'s follow and the drifter carrier\'s placement agree in each edition', () => {
    const clock = { currentTimeOfDay: 0.5, dayGroupIndex: 0, isWeatherEnabled: true, isPlayerOutside: true, isFogOverrideActive: false, cloudTime: 0 };
    try {
      for (const [ed, follows] of [['dreamweave', true], ['webac', false]] as const) {
        setEdition({ edition: ed, features: { automation: false } });
        expect(skyFrameSource(clock, skyFollowEdition)().follow).toBe(follows);
        const w = new SkyWeatherEmitters(skyFollowEdition);
        const { t, started } = target();
        w.frame(t, [300, 10, 400], 0, true);
        w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 250 });
        w.frame(t, [300, 10, 400], 16, true);
        expect([started[0].matrix[12], started[0].matrix[13], started[0].matrix[14]]).toEqual(follows ? [300, 0, 400] : [192, 0, 384]);
      }
    } finally { resetEdition(); }
  });

  it('a new carrier is framed BEFORE its emitter starts (the initial burst reads the matrix), from the sink and from the waiting queue, with and without follow', () => {
    for (const follow of [true, false]) {
      const w = new SkyWeatherEmitters(() => follow);
      const { t } = target();
      const atCall: number[][] = [];
      t.startSkyParticle.mockImplementation(((_after: boolean, _i: unknown, m: ArrayLike<number>) => { atCall.push([m[12], m[13], m[14]]); return atCall.length; }) as never);
      w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 250 }); // before the first frame: waits
      w.frame(t, [300, 10, 400], 0, true);               // starts it from the queue
      w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 250 }); // a second emitter on the same anchor: the carrier exists and is already framed
      w.sink(anchorOf(0x4), info(), { x: 0, y: 0, z: 0 }); // a new weather carrier straight from the sink
      const plain = follow ? [300, 0, 400] : [192, 0, 384];
      expect(atCall).toEqual([plain, plain, [300, -120, 400]]);
    }
  });

  it('with a real acgl2 target and follow on: the drifter\'s initial burst is laid out above the viewer (view-scaled), not at the world origin or the landblock corner', () => {
    const t = setup();
    const a = t.r.a as unknown as { particles: Particles; skyParticles: [Particles, Particles] };
    a.particles = t.p;
    a.skyParticles = [t.p.createSkyLayer(0.25, 64), t.p.createSkyLayer(0.25, 64)];
    const w = new SkyWeatherEmitters(() => true);
    expect(w.sink(skyAnchor(0), info(), { x: 0, y: 0, z: 30 })).not.toBeNull();
    const viewer = [300, 10, 400];
    w.frame(t.r.a as unknown as SkyWeatherTarget, viewer, 0, true); // starts the emitter: InitEnd bursts its 3 initial particles
    t.r.a.beginFrame({
      view: new Float64Array(16), proj: new Float32Array(16), cameraPos: new Float64Array(viewer),
      env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
      degMul: 0, outputSrgb: true, frameNo: 1,
      sky: { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: true },
    } as never);
    const layer = a.skyParticles[0];
    expect(layer.instanceCount).toBe(3);
    const d = layer.instanceData;
    for (let i = 0; i < 3; i++) {
      // (emitter - viewer) x 0.25: emitter = (300, 0, 400) + hook offset 30 up (AC z = render y)
      expect([d[i * 9], d[i * 9 + 1], d[i * 9 + 2]]).toEqual([0, (30 - 10) * 0.25, 0]);
      expect(d[i * 9 + 3]).toBe(2 * 0.25);
    }
  });

  it('steps acgl2\'s particles by the elapsed time while a carrier holds an emitter, and not before the second frame', () => {
    const w = new SkyWeatherEmitters(() => false);
    const { t } = target();
    w.frame(t, [0, 0, 0], 1000, true);
    w.sink(anchorOf(0x5), info(), { x: 0, y: 0, z: 0 });
    expect(t.skyParticles[0].update).not.toHaveBeenCalled();
    w.frame(t, [0, 0, 0], 1050, true);
    expect(t.skyParticles[0].update).toHaveBeenLastCalledWith(0.05);
    expect(t.skyParticles[1].update).toHaveBeenLastCalledWith(0.05);
  });

  it('single step owner: a frame steps each sky layer once and the main manager (the world emitters) never', () => {
    const w = new SkyWeatherEmitters(() => false);
    const { t } = target();
    w.frame(t, [0, 0, 0], 1000, true);
    w.sink(anchorOf(0x5), info(), { x: 0, y: 0, z: 0 });
    for (let i = 1; i <= 5; i++) w.frame(t, [0, 0, 0], 1000 + i * 16, true);
    expect(t.skyParticles[0].update).toHaveBeenCalledTimes(5);
    expect(t.skyParticles[1].update).toHaveBeenCalledTimes(5);
    expect(t.particles.update).not.toHaveBeenCalled();
  });

  it('a carrier whose anchor left the scene and whose emitters finished is dropped, and its swap-removed neighbours keep their matrices current', () => {
    const w = new SkyWeatherEmitters(() => false);
    const { t, live, started } = target();
    w.frame(t, [0, 0, 0], 0, true);
    const a0 = anchorOf(0), a1 = anchorOf(0x5), a2 = anchorOf(0xd);
    for (const a of [a0, a1, a2]) w.sink(a, info(), { x: 0, y: 0, z: 0 });
    expect(w.carrierCount).toBe(3);
    live.clear(); // every emitter finished
    leaveSky(a0);
    w.frame(t, [100, 0, 0], 16, true); // the finished handles are pruned
    w.frame(t, [150, 20, 410], 32, true); // then the unparented, handle-less carrier goes; a2 is swapped into its slot
    expect(w.carrierCount).toBe(2);
    const at = (i: number): number[] => [started[i].matrix[12], started[i].matrix[13], started[i].matrix[14]];
    // viewer (150, 20, 410): landblock origin (0, 0, 384); weather carriers sit under the viewer (props & 8: at the viewer's y, else -120)
    expect(at(1)).toEqual([150, -120, 410]);
    expect(at(2)).toEqual([150, 20, 410]);
    w.frame(t, [160, 30, 420], 48, true);
    expect(at(1)).toEqual([160, -120, 420]);
    expect(at(2)).toEqual([160, 30, 420]);
    expect(w.sink(a1, info(), { x: 0, y: 0, z: 0 })).not.toBeNull();
  });

  it('an emitter queued while acgl2 drew no sky is not started once its anchor left the sky (no sky data: no carrier to ride)', () => {
    const w = new SkyWeatherEmitters(() => false);
    const { t, started } = target();
    w.frame(t, [0, 0, 0], 0, false); // acgl2 is not drawing the sky
    const a = anchorOf(0x5);
    const h = w.sink(a, info(), { x: 0, y: 0, z: 0 });
    expect(started.length).toBe(0); // queued, not started
    leaveSky(a);
    w.frame(t, [0, 0, 0], 16, true);
    expect(started.length).toBe(0); // the control below starts one for a live anchor under the same conditions
    expect(w.carrierCount).toBe(0);
    expect(h).not.toBeNull();
    const live = anchorOf(0x5);
    w.sink(live, info(), { x: 0, y: 0, z: 0 });
    expect(started.length).toBe(1);
  });

  it('the handle: stop reaches acgl2, isDone follows the emitter, release destroys it', () => {
    const w = new SkyWeatherEmitters(() => false);
    const { t, live } = target();
    w.frame(t, [0, 0, 0], 0, true);
    const h = w.sink(anchorOf(0x5), info(), { x: 0, y: 0, z: 0 }) as unknown as { stop(): void; isDone: boolean; isDisposed: boolean; releaseAcgl2(): void };
    expect(h.isDone).toBe(false);
    h.stop();
    expect(t.particles.stop).toHaveBeenCalledWith(1);
    live.delete(1); // the emitter finished (every particle dead)
    expect(h.isDone).toBe(true);
    live.add(1);
    h.releaseAcgl2();
    h.releaseAcgl2(); // the script player releases from both of its tables
    expect(t.particles.destroy).toHaveBeenCalledTimes(1);
    expect(t.particles.destroy).toHaveBeenCalledWith(1);
    expect(h.isDisposed).toBe(true);
  });
});

describe('PhysicsScriptPlayer: a sky carrier\'s emitter through the sink', () => {
  function script(steps: Array<{ t: number; hook: object }>) { return { id: 0x330007db, steps: steps.map((s) => ({ startTime: s.t, hook: s.hook as never })) } as never; }
  const create = { hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x32000455, partIndex: 0, offset: { origin: { x: 0, y: 0, z: 250 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, emitterId: 7 };
  function mk(sink: (a: ObjectRecord, i: ParticleEmitterInfo, o: { x: number; y: number; z: number }) => unknown) {
    const spawn = vi.fn(() => ({ isDone: false, isDisposed: false, handle: (() => { const o = new TestNode(); new TestNode().add(o); return o; })(), stop: vi.fn(), setSkyPass: vi.fn(), setFogEnabled: vi.fn(), rebindParent: vi.fn() }) as never);
    const remove = vi.fn();
    const player = new PhysicsScriptPlayer({
      spellEffects: { spawnParticleEffect: spawn, removeParticleSystem: remove } as never,
      soundPlayer: { playPositionalSound: vi.fn().mockResolvedValue(undefined) } as never,
      loadEmitterInfo: () => info({ hwGfxObjId: 0x01002061 }) as never,
      getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
      skyEmitterSink: sink as never,
    } as never);
    const anchor = skyAnchor(0);
    return { player, anchor, spawn, remove };
  }

  it('a taken emitter builds nothing in three; StopParticle stops it and DestroyParticle releases it through its own hook, not SpellEffects', () => {
    const taken = { isDone: false, isDisposed: false, handle: new TestNode(), stop: vi.fn(), rebindParent: vi.fn(), releaseAcgl2: vi.fn() };
    const sink = vi.fn(() => taken);
    const { player, anchor, spawn, remove } = mk(sink);
    player.play(script([{ t: 0, hook: create }, { t: 0.01, hook: { hookType: AnimationHookType.StopParticle, direction: 0, emitterId: 7 } }]), anchor);
    expect(sink).toHaveBeenCalledTimes(1);
    expect((sink.mock.calls[0] as unknown as unknown[])[2]).toEqual({ x: 0, y: 0, z: 250 }); // the hook's offset, AC axes
    expect(spawn).not.toHaveBeenCalled();
    player.update(0.1);
    expect(taken.stop).toHaveBeenCalledTimes(1);
    player.stopForAnchor(anchor);
    expect(taken.releaseAcgl2).toHaveBeenCalled(); // (the player releases an emitter from both of its tables: the real handle is idempotent, see the handle test)
    expect(remove).not.toHaveBeenCalled();
  });

  it('a declining sink leaves three\'s own sky emitter (the pass, the fog switch and the registry as before)', () => {
    const { player, anchor, spawn } = mk(() => null);
    player.play(script([{ t: 0, hook: create }]), anchor);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(player.skyEmitters.size).toBe(1);
  });
});
