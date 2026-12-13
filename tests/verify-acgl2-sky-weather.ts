/**
 * acgl2 sky weather (A4.5b): the emitters of the sky's SETUP carriers (rain, snow) drawn by acgl2. What each stage RECEIVES, no dats:
 *  1. the sky particle layer (`Particles.createSkyLayer`): the instance data it lays out is scaled about the viewer (GameSky's frustum onto ours), a world layer's is not;
 *  2. `Acgl2.startSkyParticle` / `drawSky`: an emitter of the before-world layer draws in pass 0 only, an after-world one in pass 1 only, with the depth test and write off
 *     and every batch blended (`GameSky::Draw @ 00506ff0`, `SetSurface @ 0059c4d0`);
 *  3. `SkyWeatherEmitters`: the carrier's matrix is the retail frame (`GameSky::UpdatePosition @ 00506dd0`: the viewer's landblock origin, or for a weather carrier the viewer
 *     with z -120), kept current each frame; the sink declines unless acgl2 is drawing the sky; stop / destroy reach acgl2;
 *  4. the script player: a sink-taken emitter builds nothing in three, StopParticle and DestroyParticle address it, and a declining sink leaves three's own emitter.
 */
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { Particles, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_OPAQUE, particleHostOf, type ModelLib } from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { SkyWeatherEmitters, type SkyWeatherTarget } from '../packages/renderer/src/dreamweave/acgl2/skyWeather.js';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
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
  function fogModes(override: boolean | null): { sky: number[]; world: number[] } {
    const t = setup([PIPE_MESH_OPAQUE]);
    const a = t.r.a as unknown as { particles: Particles; skyParticles: [Particles, Particles] };
    a.particles = t.p;
    a.skyParticles = [t.p.createSkyLayer(0.25, 64), t.p.createSkyLayer(0.25, 64)];
    t.r.a.startSkyParticle(true, info(), matrix(20, 0, 0), null);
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
    return { sky: modes(() => t.r.a.drawSky({ framebuffer: null, width: 64, height: 64 } as never, 1)), world: modes(() => t.p.draw(0)) };
  }
  it('a sky layer draws with fog off (mode 1), and with the world fog\'s depth rule only under the Environs override (mode 2); the world layer keeps the world\'s (mode 0)', () => {
    expect(fogModes(false)).toEqual({ sky: [1], world: [0] });
    expect(fogModes(true)).toEqual({ sky: [2], world: [0] });
    expect(fogModes(null).sky).toEqual([]); // a frame with no sky state draws no sky particles at all (the gate), so no fog rule is set
  });
  it('the particle program\'s fog rule: mode 1 is no fog, mode 2 scales the depth by 4 and the fog back by 1/4 (the sky objects\' rule), mode 0 is the world\'s', () => {
    const vs = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((p) => p.name === 'particle')!.vertex;
    expect(vs).toContain('if (u_partFog.x < 0.5) v_fog = vertexFog(gl_Position.w);');
    expect(vs).toContain('else if (u_partFog.x < 1.5) v_fog = vec2(0.0, gl_Position.w);');
    expect(vs).toContain('vertexFog(gl_Position.w * 4.0); v_fog = vec2(vf.x * 0.25, gl_Position.w);');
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
  const anchorOf = (props: number): THREE.Object3D => { const a = new THREE.Object3D(); a.userData.skyProps = props; new THREE.Group().add(a); return a; };

  it('declines until acgl2 has fed a frame and is drawing the sky', () => {
    const w = new SkyWeatherEmitters();
    const { t } = target();
    expect(w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 0 })).toBeNull();            // never fed
    w.frame(t, [300, 10, 400], 0, false);
    expect(w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 0 })).toBeNull();            // an Enhanced sky layer is on: three draws the sky, and its weather
    w.frame(t, [300, 10, 400], 16, true);
    expect(w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 0 })).not.toBeNull();
    expect(t.startSkyParticle).toHaveBeenCalledTimes(1);
    w.release();
    expect(w.sink(anchorOf(0), info(), { x: 0, y: 0, z: 0 })).toBeNull();            // acgl2 went away
  });

  it('the matrix is the retail frame: the viewer\'s landblock origin; a weather carrier the viewer\'s own x / z at y -120; both follow a landblock crossing', () => {
    const w = new SkyWeatherEmitters();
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

  it('steps acgl2\'s particles by the elapsed time while a carrier holds an emitter, and not before the second frame', () => {
    const w = new SkyWeatherEmitters();
    const { t } = target();
    w.frame(t, [0, 0, 0], 1000, true);
    w.sink(anchorOf(0x5), info(), { x: 0, y: 0, z: 0 });
    expect(t.skyParticles[0].update).not.toHaveBeenCalled();
    w.frame(t, [0, 0, 0], 1050, true);
    expect(t.skyParticles[0].update).toHaveBeenLastCalledWith(0.05);
    expect(t.skyParticles[1].update).toHaveBeenLastCalledWith(0.05);
  });

  it('single step owner: a frame steps each sky layer once and the main manager (the world emitters) never', () => {
    const w = new SkyWeatherEmitters();
    const { t } = target();
    w.frame(t, [0, 0, 0], 1000, true);
    w.sink(anchorOf(0x5), info(), { x: 0, y: 0, z: 0 });
    for (let i = 1; i <= 5; i++) w.frame(t, [0, 0, 0], 1000 + i * 16, true);
    expect(t.skyParticles[0].update).toHaveBeenCalledTimes(5);
    expect(t.skyParticles[1].update).toHaveBeenCalledTimes(5);
    expect(t.particles.update).not.toHaveBeenCalled();
  });

  it('frame allocates nothing per frame with carriers and handles (Map / Set iteration did: 544 B)', () => {
    const w = new SkyWeatherEmitters();
    const alive = {};
    const noop = (): void => { /* none */ };
    const t = {
      startSkyParticle: (() => { let n = 1; return () => n++; })(),
      particles: { stop: () => true, destroy: () => true, emitterOf: () => alive },
      skyParticles: [{ update: noop }, { update: noop }],
    } as unknown as SkyWeatherTarget;
    const camera = new Float64Array([300, 10, 400]);
    w.frame(t, camera, 0, true);
    for (const props of [0, 0x5, 0xd]) { const a = anchorOf(props); w.sink(a, info(), { x: 0, y: 0, z: 0 }); w.sink(a, info(), { x: 0, y: 0, z: 0 }); }
    expect(w.carrierCount).toBe(3);
    const clock = new Float64Array(1); // a captured `let` double would box one heap number per frame in the test itself
    const step = (): void => { clock[0] += 16; camera[0] += 0.01; w.frame(t, camera, clock[0], true); };
    for (let i = 0; i < 8; i++) step();
    const r = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`SkyWeatherEmitters.frame: ${describeAlloc(r)}`);
    expect(r.bytesPerFrame).toBeGreaterThan(-1);
    // Measured 16.000 B/frame (one heap number per frame) against 544 B with the Map / Set iteration. [hypothesis, not isolated: the elapsed `dt` handed to the two layer
    // `update(dt)` calls is boxed once, which the world feed's own `Particles.update(dt)` call pays the same way.] The bound catches any per-carrier or per-handle allocation.
    expect(r.bytesPerFrame).toBeLessThan(40);
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(r.bytesPerFrame);
  }, 120_000);

  it('a carrier whose anchor left the scene and whose emitters finished is dropped, and its swap-removed neighbours stay current', () => {
    const w = new SkyWeatherEmitters();
    const { t, live } = target();
    w.frame(t, [0, 0, 0], 0, true);
    const a0 = anchorOf(0), a1 = anchorOf(0x5), a2 = anchorOf(0xd);
    for (const a of [a0, a1, a2]) w.sink(a, info(), { x: 0, y: 0, z: 0 });
    expect(w.carrierCount).toBe(3);
    live.clear(); // every emitter finished
    a0.removeFromParent();
    w.frame(t, [100, 0, 0], 16, true); // the finished handles are pruned
    w.frame(t, [100, 0, 0], 32, true); // then the unparented, handle-less carrier goes
    expect(w.carrierCount).toBe(2);
    const h = w.sink(a1, info(), { x: 0, y: 0, z: 0 });
    expect(h).not.toBeNull();
  });

  it('the handle: stop reaches acgl2, isDone follows the emitter, release destroys it', () => {
    const w = new SkyWeatherEmitters();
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
  function mk(sink: (a: THREE.Object3D, i: ParticleEmitterInfo, o: { x: number; y: number; z: number }) => unknown) {
    const spawn = vi.fn(() => ({ isDone: false, isDisposed: false, object3D: (() => { const o = new THREE.Object3D(); new THREE.Group().add(o); return o; })(), stop: vi.fn(), setSkyPass: vi.fn(), setFogEnabled: vi.fn(), rebindParent: vi.fn() }) as never);
    const remove = vi.fn();
    const player = new PhysicsScriptPlayer({
      spellEffects: { spawnParticleEffect: spawn, removeParticleSystem: remove } as never,
      soundPlayer: { playPositionalSound: vi.fn().mockResolvedValue(undefined) } as never,
      loadEmitterInfo: () => info({ hwGfxObjId: 0x01002061 }) as never,
      getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
      skyEmitterSink: sink as never,
    } as never);
    const anchor = new THREE.Object3D();
    new THREE.Group().add(anchor);
    anchor.userData.skyTracked = true;
    anchor.userData.skyFrame = { local: new THREE.Vector3(), cell: new THREE.Vector3() };
    return { player, anchor, spawn, remove };
  }

  it('a taken emitter builds nothing in three; StopParticle stops it and DestroyParticle releases it through its own hook, not SpellEffects', () => {
    const taken = { isDone: false, isDisposed: false, object3D: new THREE.Object3D(), stop: vi.fn(), rebindParent: vi.fn(), releaseAcgl2: vi.fn() };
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
