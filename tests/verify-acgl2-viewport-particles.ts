/**
 * @ac/acgl2 particles in the second viewport (A4.8b): an emitter started on a viewport object's handle is posed from the viewport's band, laid out for the
 * viewport's camera and drawn by the viewport's own render, after its objects, and never by the world's pass (and a world emitter never by the viewport's).
 * No dats: hand-built models on the fake GL (tests/_harness/acgl2ViewportRig.ts); the real-pixel counterpart is the "viewport particles" scenario of
 * tools/acgl2-gl-smoke.ts.
 *
 * Retail (decomp 11.4186): CreatureMode::AddObject @ 004556d0 -> CPhysicsObj::AddObjectToSingleCell @ 005149e0 puts the object in creature_cell; an emitter's
 * particles are CPhysicsParts filed in the cells of the emitter's object (ParticleEmitter::EmitParticle @ 0051d010 -> CPhysicsObj::AddPartToShadowCells @ 00510e00,
 * the object parented to its owner by ParticleEmitter::SetParenting @ 0051c190); CreatureMode::Render @ 004529d0 draws creature_cell through
 * RenderDeviceD3D::DrawObjCell @ 005a1a40 -> DrawPartCell @ 005a07a0, one list for the object's parts and the particles, with `degrades_disabled` set (level 0).
 */
import { describe, expect, it } from 'vitest';
import {
  PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, Particles, Viewport, creatureEntryInto, particleHostOf, type ModelLib, type ViewportHost,
} from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { addChain, addMesh, makeRec, matrix } from './_harness/acgl2WorldRig.ts';
import { ALPHA_GFX, OPAQUE_GFX, callsOf, viewportRig } from './_harness/acgl2ViewportRig.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const RECT = { x: 40, y: 30, width: 200, height: 100 };
const HW = 0x01000777;
const f32 = Math.fround;

/** Still particles (type 1) at the parent origin, scale 2, translucency 0.25 (so alpha unless `fade` is false), three of them. */
function info(over: Record<string, unknown> = {}): ParticleEmitterInfo {
  return {
    emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 3, initialParticles: 3, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
    offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0,
    c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0, startScale: 2, finalScale: 2, scaleRand: 0, startTrans: 0.25, finalTrans: 0.25, transRand: 0, isParentLocal: 0,
    hwGfxObjId: HW, gfxObjId: 0, ...over,
  } as unknown as ParticleEmitterInfo;
}

/** A viewport rig with a world particle manager whose HW GfxObj is one mesh of `pipelines` (and optionally a second, coarser level), routed to the viewports made here. */
function setup(pipelines: number[] = [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA], twoLevels = false) {
  const v = viewportRig();
  const r = v.r;
  const mesh = addMesh(r, pipelines, { slotBase: 8 });
  const coarse = addMesh(r, pipelines, { slotBase: 12 });
  // Three levels: get_max_degrade_distance takes the second-to-last level's max_dist from 3 levels up (1e9 here), so the world never degrades the emitter out.
  const chain = twoLevels
    ? addChain(r, [mesh, coarse, coarse], [
      { gfxObjId: 1, degradeMode: 1, minDist: 0, idealDist: 5, maxDist: 5 },
      { gfxObjId: 2, degradeMode: 1, minDist: 0, idealDist: 1e9, maxDist: 1e9 },
      { gfxObjId: 3, degradeMode: 1, minDist: 0, idealDist: 1e9, maxDist: 1e9 },
    ] as never)
    : addChain(r, [mesh]);
  const rec = makeRec(HW, [chain]);
  const pLib = {
    batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: (id: number) => (id === HW ? rec : null), retainObject() { /* none */ }, releaseObject() { /* none */ },
  } as unknown as ModelLib;
  const vps: Viewport[] = [];
  const main: Particles = new Particles({
    ...particleHostOf(r.a, pLib),
    scopeFor: (h: number) => { for (const vp of vps) if (vp.owns(h)) return vp.particleLayer(); return null; },
  }, { getFileData: () => null });
  const host: ViewportHost = { ...v.host, get vao() { return r.a.arena!.vertexArray; }, particles: main }; // a spread would freeze the `vao` getter's value (null before the arena exists)
  const make = (rect = RECT, init: Partial<ConstructorParameters<typeof Viewport>[1]> = {}): Viewport => {
    const vp = new Viewport(host, { rect, ...init });
    vps.push(vp);
    return vp;
  };
  return { v, r, main, make, mesh, coarse, firstOf: (m: number) => r.batches.first[r.meshes[m].batchStart] };
}

const entry = (x: number, y: number, z: number): Float64Array => creatureEntryInto(new Float64Array(16), [x, y, z], 0);
const instancedDraws = (log: readonly { name: string }[]): number => log.filter((c) => c.name === 'drawElementsInstanced').length;
const worldCam = (x: number, y: number, z: number): { cameraPos: Float64Array; degMul: number } => ({ cameraPos: new Float64Array([x, y, z]), degMul: 0 });

describe('acgl2 viewport particles (A4.8b): an emitter on a viewport handle draws in the viewport, not in the world', () => {
  it('the emitter starts on the viewport layer (not the world list), and the viewport draws its three particles for ITS camera', () => {
    const s = setup([PIPE_MESH_ALPHA]);
    const vp = s.make();
    vp.setCamera([0, -2.7, 0.88], 0);
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    expect(h).toBeGreaterThanOrEqual(0);
    vp.objects.setPose(h, entry(0, 0, 0));
    const eh = s.main.start(info(), h, -1, { x: 0, y: 0, z: 0 }, { rng: () => 0.5, inLandCell: true });
    expect(eh).toBeGreaterThan(0);
    s.main.beginFrame(worldCam(0, 0, 0));
    expect(s.main.stats.emitters).toBe(0); // the world's own list holds nothing
    expect(s.main.layerCount).toBe(1);
    const layer = vp.particlesIfAny!;
    expect(s.main.emitterOf(eh)).toBe(layer.emitterOf(eh)); // stop / destroy / emitterOf find it through the world manager
    s.main.update(0.016);
    const log = s.r.fake.log;
    const from = log.length;
    vp.render(TARGET, 0);
    expect(layer.stats).toMatchObject({ emitters: 1, particles: 3, instances: 3, degradedOut: 0, waiting: 0 });
    const calls = log.slice(from);
    expect(instancedDraws(calls)).toBe(1); // one instanced draw: the alpha batch of the three particles
    const d = calls.find((c) => c.name === 'drawElementsInstanced')!;
    expect(d.args[4]).toBe(3);
    // camera-relative to the VIEWPORT camera: the object at AC (0,0,0) is render (0,0,0); the camera AC (0,-2.7,0.88) is render (0, 0.88, -2.7)
    const data = layer.instanceData;
    for (let i = 0; i < 3; i++) {
      const o = i * 9;
      expect(data[o]).toBeCloseTo(0, 6);
      expect(data[o + 1]).toBeCloseTo(-0.88, 6);
      expect(data[o + 2]).toBeCloseTo(2.7, 6);
      expect(Array.from(data.subarray(o + 3, o + 9))).toEqual([2, 0, 0, 0, 1, f32(0.75)]);
    }
    // the instance bytes reached the buffer the draw reads
    const up = calls.filter((c) => c.name === 'bufferSubData' && c.args[2] instanceof Float32Array && (c.args[2] as Float32Array).length === layer.instanceData.length);
    expect(up).toHaveLength(1);
  });

  it('the world pass never draws a viewport emitter, and the viewport never draws a world emitter', () => {
    const s = setup([PIPE_MESH_OPAQUE]);
    const vp = s.make();
    vp.setCamera([0, -2.7, 0.88], 0);
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    vp.objects.setPose(h, entry(0, 0, 0));
    s.main.start(info({ startTrans: 0, finalTrans: 0 }), h, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    // a world emitter on a matrix parent in the same manager
    s.main.start(info({ startTrans: 0, finalTrans: 0, maxParticles: 2, initialParticles: 2 }), { matrix: matrix(100, 5, -40) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    s.main.update(0.016);

    // world: beginFrame lays out only the world emitter (2 particles), and its draws carry 2 instances, never the viewport's 3
    s.main.beginFrame(worldCam(90, 5, -40));
    expect(s.main.stats).toMatchObject({ emitters: 1, particles: 2, instances: 2 });
    const wFrom = s.r.fake.log.length;
    s.main.draw(0); s.main.draw(1);
    const wDraws = s.r.fake.log.slice(wFrom).filter((c) => c.name === 'drawElementsInstanced');
    expect(wDraws.map((c) => c.args[4])).toEqual([2]);

    // viewport: only its own 3 particles (opaque batch), none of the world's
    const vFrom = s.r.fake.log.length;
    vp.render(TARGET, 0);
    const vDraws = s.r.fake.log.slice(vFrom).filter((c) => c.name === 'drawElementsInstanced');
    expect(vDraws.map((c) => c.args[4])).toEqual([3]);
    expect(vp.particlesIfAny!.stats.particles).toBe(3);
    // the viewport's layout did not disturb the world's frame
    expect(s.main.stats).toMatchObject({ emitters: 1, particles: 2, instances: 2 });
    expect(s.main.instanceCount).toBe(2);
  });

  it('opaque particles draw after the viewport\'s own objects; alpha particles merge into its alpha list by distance (far first)', () => {
    const s = setup([PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA]);
    const vp = s.make();
    vp.setCamera([0, -10, 0], 0); // camera 10 m south of the origin, looking north
    const near = vp.objects.create({ setupId: ALPHA_GFX }); // an alpha object 6 m from the camera
    const far = vp.objects.create({ setupId: ALPHA_GFX });  // and one 14 m
    const obj = vp.objects.create({ setupId: OPAQUE_GFX });
    vp.objects.setPose(near, entry(0, -4, 0));
    vp.objects.setPose(far, entry(0, 4, 0));
    vp.objects.setPose(obj, entry(0, 0, 0));
    // fading emitter at the origin (10 m): its opaque batch goes through the alpha pipeline too (faded part), so every particle record is alpha, at 10 m
    s.main.start(info(), obj, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    s.main.update(0.016);
    const from = s.r.fake.log.length;
    vp.render(TARGET, 0);
    const calls = s.r.fake.log.slice(from).filter((c) => c.name === 'drawElements' || c.name === 'drawElementsInstanced');
    // objects: the opaque one (drawElements), then the alpha list back to front: far object (14 m), the particles (10 m, instanced), the near object (6 m)
    expect(calls.map((c) => c.name)).toEqual(['drawElements', 'drawElements', 'drawElementsInstanced', 'drawElementsInstanced', 'drawElements']);
    // two particle records (the mesh's opaque batch faded to alpha, and its alpha batch) sit between the far and the near object
  });

  it('an unposed or hidden owner HOLDS its emitter (nothing drawn); a pose brings it back; removing the owner ends it', () => {
    const s = setup([PIPE_MESH_ALPHA]);
    const vp = s.make();
    vp.setCamera([0, -2.7, 0.88], 0);
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    const eh = s.main.start(info({ lifespan: 0.5 }), h, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true }); // before the first pose, as the feed fires hooks at creation
    expect(eh).toBeGreaterThan(0);
    const layer = vp.particlesIfAny!;
    s.main.update(0.016);
    vp.render(TARGET, 0);
    expect(layer.stats).toMatchObject({ emitters: 1, waiting: 1, instances: 0 });
    vp.objects.setPose(h, entry(0, 0, 0));
    s.main.update(0.016);
    vp.render(TARGET, 0);
    expect(layer.stats).toMatchObject({ waiting: 0, instances: 3 });
    vp.objects.hide(h);
    s.main.update(0.016);
    vp.render(TARGET, 0);
    expect(layer.stats).toMatchObject({ waiting: 1, instances: 0 });
    vp.objects.setPose(h, entry(0, 0, 0));
    vp.objects.remove(h);
    s.main.update(0.016);
    s.main.stop(eh); // StopParticle on a handle of the layer reaches it through the world manager
    for (let i = 0; i < 8; i++) s.main.update(0.2); // the live particles (0.5 s) play out and the emitter is removed
    vp.render(TARGET, 0);
    expect(layer.stats.emitters).toBe(0);
    expect(s.main.emitterOf(eh)).toBeUndefined();
  });

  it('stop plays the live particles out; destroy removes at once; both by the handle `start` returned', () => {
    const s = setup([PIPE_MESH_ALPHA]);
    const vp = s.make();
    vp.setCamera([0, -2.7, 0.88], 0);
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    vp.objects.setPose(h, entry(0, 0, 0));
    const a = s.main.start(info(), h, -1, null, { inLandCell: true });
    const b = s.main.start(info(), h, -1, null, { inLandCell: true });
    expect(new Set([a, b]).size).toBe(2); // one handle sequence across the world and its layers
    expect(s.main.stop(a)).toBe(true);
    expect(s.main.destroy(b)).toBe(true);
    expect(s.main.destroy(b)).toBe(false);
    s.main.update(0.016);
    vp.render(TARGET, 0);
    expect(vp.particlesIfAny!.stats.emitters).toBe(1); // a: stopped, its particles still alive
    expect(s.main.stop(999999)).toBe(false);
  });

  it('level 0 and no distance cut: degrades_disabled and an examination object (CreatureMode::Render @ 004529d0, ShouldDrawParticles @ 0050fe60)', () => {
    const s = setup([PIPE_MESH_ALPHA], true);
    const vp = s.make();
    vp.setCamera([0, -80, 0], 0); // 80 m: beyond the chain's first level (5 m) and the 50 m degrade distance, so a world emitter takes the coarse mesh
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    vp.objects.setPose(h, entry(0, 0, 0));
    s.main.start(info({ startScale: 1, finalScale: 1 }), h, -1, null, { inLandCell: true });
    s.main.update(0.016);
    vp.render(TARGET, 0);
    const layer = vp.particlesIfAny!;
    expect(layer.stats.instances).toBe(3);
    expect(layer.recordInfo(1, 0).first).toBe(s.firstOf(s.mesh)); // level 0's mesh
    // the same emitter in the world, same distance: the coarse level
    s.main.start(info({ startScale: 1, finalScale: 1 }), { matrix: matrix(0, 0, 0) }, -1, null, { inLandCell: false });
    s.main.beginFrame(worldCam(0, 0, -80));
    expect(s.main.recordInfo(1, 0).first).toBe(s.firstOf(s.coarse));
  });

  it('an emitter 150 m from the viewport camera still draws (the world would degrade it out at 100 m)', () => {
    const s = setup([PIPE_MESH_ALPHA]);
    const vp = s.make();
    vp.setCamera([0, -150, 0], 0);
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    vp.objects.setPose(h, entry(0, 0, 0));
    s.main.start(info(), h, -1, null, { inLandCell: true });
    s.main.update(0.016);
    vp.render(TARGET, 0);
    expect(vp.particlesIfAny!.stats).toMatchObject({ instances: 3, degradedOut: 0 });
    s.main.start(info(), { matrix: matrix(0, 0, 0) }, -1, null, { inLandCell: false });
    s.main.beginFrame(worldCam(0, 0, -150));
    s.main.update(0.016); // ShouldDrawParticles reads the viewer one frame late
    s.main.beginFrame(worldCam(0, 0, -150));
    expect(s.main.stats).toMatchObject({ degradedOut: 1, instances: 0 });
  });

  it('lifecycle: destroying the viewport drops its layer and emitters; a viewport with no emitter issues no particle GL', () => {
    const s = setup([PIPE_MESH_ALPHA]);
    const vp = s.make();
    const plain = s.make();
    plain.setCamera([0, -2.7, 0.88], 0);
    const ph = plain.objects.create({ setupId: OPAQUE_GFX });
    plain.objects.setPose(ph, entry(0, 0, 0));
    const from = s.r.fake.log.length;
    plain.render(TARGET, 0);
    expect(plain.particlesIfAny).toBeNull(); // render never creates a layer
    expect(callsOf(s.r.fake.log.slice(from), 'vertexAttribDivisor')).toHaveLength(0);
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    vp.objects.setPose(h, entry(0, 0, 0));
    const eh = s.main.start(info(), h, -1, null, { inLandCell: true });
    expect(s.main.layerCount).toBe(1);
    vp.dispose();
    expect(s.main.layerCount).toBe(0);
    expect(s.main.emitterOf(eh)).toBeUndefined();
  });
});
