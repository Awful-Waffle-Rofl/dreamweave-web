/**
 * acgl2 sky (A4.5), the draw: `SkyPass` on the fake GL with hand-built day-group models. What each pass DRAWS and in what GL STATE: pass 0 the before-world objects in
 * index order, pass 1 the after-world (props & 1) ones; depth test and depth write off; the base sky opaque, an arc additive, a cloud layer alpha, a DAT additive
 * surface additive; fog off unless the environs override is on; the weather and outside gates; the lighting and scroll uniforms; no allocation per frame.
 * The per-object STATE (what is drawn, Emissive, rotation, position) is pinned against the three.js renderer in tests/verify-acgl2-sky-frame.ts.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_OPAQUE, SkyPass, particleHostOf, ModelLib, type SkyFrameInput } from '../packages/acgl2/src/index.js';
import type { DayGroup } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { SKY_EDGE_FADE_INNER, fitSkyPlanarUv, skyCloudScroll, skyEdgeWindow, skyWrapUnit } from '@ac/world-geom';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { addChain, addMesh, makeRec, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const GFX = [0x01000a00, 0x01000a01, 0x01000a02, 0x01000a03, 0x01000a04];
const SURF0 = 0x08000000;

function group(): DayGroup {
  const o = (gfx: number, over: Partial<DayGroup['skyObjects'][number]>): DayGroup['skyObjects'][number] => ({
    beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: gfx, defaultPESObjectId: 0, properties: 0, ...over,
  });
  const key = (begin: number, lum: number): DayGroup['skyTime'][number] => ({
    begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0,
    skyObjReplace: [{ objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: -1, luminosity: lum, maxBright: 0 }],
  });
  return {
    chanceOfOccur: 1, dayName: 'Synth',
    skyObjects: [
      o(GFX[0], {}),                                                  // 0 the base sky (its replace has transparent -1)
      o(GFX[1], { beginAngle: 10, endAngle: 170, beginTime: 0.25, endTime: 0.75 }), // 1 the sun: an arc
      o(GFX[2], { texVelocityX: 0.01, texVelocityY: 0.02 }),          // 2 a cloud layer: scrolls
      o(GFX[3], { properties: 0x5, texVelocityY: -2 }),               // 3 the rain sheet: weather + after-sky
      o(0x02000714, { properties: 0x4 }),                             // 4 a Setup: a script carrier, never drawn here
    ],
    skyTime: [key(0, 100), key(0.5, 100)],
  };
}

function build() {
  const r = rig();
  // one mesh per sky object: base opaque, sun alpha, cloud alpha, rain with one DAT additive batch and one alpha batch
  const meshes = [
    addMesh(r, [PIPE_MESH_OPAQUE], { slotBase: 0 }),
    addMesh(r, [PIPE_MESH_ALPHA], { slotBase: 10 }),
    addMesh(r, [PIPE_MESH_ALPHA], { slotBase: 20 }),
    addMesh(r, [PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA], { slotBase: 30 }),
  ];
  const recs = meshes.map((m, k) => makeRec(GFX[k], [addChain(r, [m])]));
  const lib = {
    batches: r.batches, meshes: r.meshes, chains: r.chains,
    objectFor: (id: number) => recs[GFX.indexOf(id)] ?? null,
    // the sun arc's one surface has a non-black border here; every batch's slot belongs to the surface 0x08000000 + slot
    arcEdgeFadeSurfaces: (id: number) => (id === GFX[1] ? [SURF0 + 10] : []),
    slotSurface: (slot: number) => ({ surfaceId: SURF0 + slot }),
    retainObject() { r.refs.retained++; }, releaseObject() { r.refs.released++; },
  } as unknown as ModelLib;
  const sky = new SkyPass(particleHostOf(r.a, lib), [group()]);
  const input: SkyFrameInput = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 3.5, follow: false };
  const cam = new Float64Array([100, 50, 100]);
  // Frame block and data textures: a real beginFrame through the rig's frame (no world content), so the uniform block is written.
  return { r, sky, input, cam, recs };
}

interface Pass { /** u_skyUv (all four values) as it stood at each draw. */ uvAtDraw: number[][]; /** u_skyUv.w as it stood at each draw (the edge fade flag the batch was drawn with). */ fades: number[]; firstIndices: number[]; blends: Array<[number, number] | null>; depthTest: boolean | null; depthMask: boolean | null; params: number[][]; uvs: number[][]; draws: number }

/** Run `draw(pass)` and read what the GL saw: the draws' first indices, the blend each used, the last depth test and mask, and the uniform values set. */
function observe(t: ReturnType<typeof build>, pass: 0 | 1): Pass {
  const { r, sky } = t;
  const gl = r.fake.gl as unknown as { BLEND: number; DEPTH_TEST: number };
  const from = r.fake.log.length;
  sky.draw(pass);
  const calls = r.fake.since(from);
  const out: Pass = { uvAtDraw: [], fades: [], firstIndices: [], blends: [], depthTest: null, depthMask: null, params: [], uvs: [], draws: 0 };
  let blend: [number, number] | null = null;
  let fadeNow = 0;
  let uvNow: number[] = [];
  for (const c of calls) {
    if (c.name === 'enable' && c.args[0] === gl.DEPTH_TEST) out.depthTest = true;
    else if (c.name === 'disable' && c.args[0] === gl.DEPTH_TEST) out.depthTest = false;
    else if (c.name === 'depthMask') out.depthMask = c.args[0] as boolean;
    else if (c.name === 'disable' && c.args[0] === gl.BLEND) blend = null;
    else if (c.name === 'enable' && c.args[0] === gl.BLEND) blend = [-1, -1];
    else if (c.name === 'blendFuncSeparate') blend = [c.args[0] as number, c.args[1] as number];
    else if (c.name === 'uniform4f') {
      const name = (c.args[0] as { name: string }).name;
      if (name === 'u_skyParams') out.params.push(c.args.slice(1) as number[]);
      else if (name === 'u_skyUv') { out.uvs.push(c.args.slice(1) as number[]); fadeNow = c.args[4] as number; uvNow = c.args.slice(1) as number[]; }
    } else if (c.name === 'drawElements') { out.firstIndices.push((c.args[3] as number) / 4); out.fades.push(fadeNow); out.uvAtDraw.push(uvNow); out.blends.push(blend); out.draws++; }
  }
  return out;
}

describe('SkyPass - what each pass draws and in what state', () => {
  it('pass 0 draws the before-world objects in index order, pass 1 the after-sky ones; a Setup sky object draws nothing', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    t.r.a.beginFrame({ view: new Float64Array(16), proj: new Float32Array(16), cameraPos: t.cam, env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null }, degMul: 0, outputSrgb: true, frameNo: 1 });
    const p0 = observe(t, 0);
    const p1 = observe(t, 1);
    // the arena gives each mesh's batches their own index ranges, in the order the meshes were added; objects 0, 1, 2 then (pass 1) 3's two batches
    const starts = t.r.meshes.map((m) => t.r.batches.first[m.batchStart]);
    expect(p0.firstIndices).toEqual([starts[0], starts[1], starts[2]]);
    expect(p1.firstIndices).toEqual([starts[3], t.r.batches.first[t.r.meshes[3].batchStart + 1]]);
    expect(t.sky.stats.objects).toBe(5);
    expect(t.sky.stats.modelled).toBe(4); // the Setup has no model
  });

  it('the sky never reads or writes depth, and blends per the renderer: base opaque, arc additive, cloud alpha, a DAT additive surface additive', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    const p0 = observe(t, 0);
    const p1 = observe(t, 1);
    // the cache starts with depth test off: the pass must never turn it on, and never leave the depth mask on
    for (const p of [p0, p1]) { expect(p.depthTest).not.toBe(true); expect(p.depthMask).not.toBe(true); }
    const gl = t.r.fake.gl as unknown as { SRC_ALPHA: number; ONE: number; ONE_MINUS_SRC_ALPHA: number };
    expect(p0.blends[0]).toBeNull();                                               // the base sky: no blend
    expect(p0.blends[1]).toEqual([gl.SRC_ALPHA, gl.ONE]);                          // the sun: an arc
    expect(p0.blends[2]).toEqual([gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA]);          // a cloud layer
    expect(p1.blends[0]).toEqual([gl.SRC_ALPHA, gl.ONE]);                          // the rain sheet's DAT additive surface
    expect(p1.blends[1]).toEqual([gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA]);          // its alpha surface
  });

  it('fog is off for the sky unless the environs override is active (GameSky::Draw SetFFFogEnable(m_override_enabled)), per draw, as a uniform', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    expect(observe(t, 0).params.every((p) => p[3] === 0)).toBe(true);
    t.sky.update({ ...t.input, fogOverrideActive: true }, t.cam);
    const on = observe(t, 0);
    expect(on.params.length).toBeGreaterThan(0);
    expect(on.params.every((p) => p[3] === 1)).toBe(true);
  });

  it('the gates: weather off hides the rain sheet; a player indoors keeps pass 0 and drops pass 1', () => {
    const t = build();
    t.sky.update({ ...t.input, weatherEnabled: false }, t.cam);
    expect(observe(t, 0).draws).toBe(3);
    expect(observe(t, 1).draws).toBe(0);
    t.sky.update({ ...t.input, playerOutside: false }, t.cam);
    expect(observe(t, 0).draws).toBe(3);
    expect(observe(t, 1).draws).toBe(0);
    t.sky.update(t.input, t.cam);
    expect(observe(t, 1).draws).toBe(2); // positive control: both back on
  });

  it('the lighting and scroll reach the shader: Emissive from the replace (0..1), Diffuse 1, opacity 1, the cloud and rain scroll offsets, clamp only on the base sky', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    const p0 = observe(t, 0);
    expect(p0.params[0].slice(0, 3)).toEqual([1, 1, 1]);   // the base sky: luminosity 100 * 0.01
    expect(p0.params[1][0]).toBe(-1);                       // the sun: no SetLuminosity, the Surface's own
    expect(p0.uvs[0][2]).toBe(1);                           // clamp: the base sky box only
    expect(p0.uvs[1][2]).toBe(0);
    expect(p0.uvs[2].slice(0, 2)).toEqual([(3.5 * 0.01) % 1, (3.5 * 0.02) % 1]);
    expect(observe(t, 1).uvs[0].slice(0, 2)).toEqual([0, (3.5 * -2) % 1]);
  });

  it('the day group changing rebuilds the set and gives the old models back; an empty group index draws nothing', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    expect(t.r.refs.retained).toBe(4);
    t.sky.update({ ...t.input, dayGroup: -1 }, t.cam);
    expect(t.r.refs.released).toBe(4);
    expect(observe(t, 0).draws).toBe(0);
  });
});

describe('SkyPass placement hand-off: the u_skyModel the shader gets', () => {
  /** The u_skyModel matrices (16 floats each) the last `draw(pass)` set, in draw order. */
  const models = (t: ReturnType<typeof build>, pass: 0 | 1): number[][] => {
    const from = t.r.fake.log.length;
    t.sky.draw(pass);
    return t.r.fake.since(from).filter((c) => c.name === 'uniformMatrix4fv' && (c.args[0] as { name?: string }).name === 'u_skyModel').map((c) => Array.from(c.args[2] as ArrayLike<number>));
  };
  it('a non-weather object sits at its landblock corner minus the viewer (x and z not swapped), a weather object at the viewer; 1/4 scale, plus the group offset', () => {
    const t = build();
    // viewer x 100 (landblock 0, corner 0) and z 400 (landblock 2, corner 384): x and z differ, so a swapped hand-off cannot pass
    t.cam[0] = 100; t.cam[1] = 50; t.cam[2] = 400;
    t.sky.update(t.input, t.cam);
    const p0 = models(t, 0);
    expect(p0.length).toBe(3);
    const near = (a: number, b: number): void => { expect(a).toBeCloseTo(b, 4); };
    // object 0 (base sky: no rotation, scale 1/4)
    near(p0[0][0], 0.25); near(p0[0][5], 0.25); near(p0[0][10], 0.25);
    near(p0[0][12], (0 - 100) * 0.25 + 1.13); near(p0[0][13], (0 - 50) * 0.25); near(p0[0][14], (384 - 400) * 0.25 + 0.61);
    // the weather sheet (props & 4, y -120 without props & 8): on the viewer horizontally
    const p1 = models(t, 1);
    expect(p1.length).toBe(1);
    near(p1[0][12], 1.13); near(p1[0][13], (-120 - 50) * 0.25); near(p1[0][14], 0.61);
  });
});

describe('SkyPass DreamWeave sky (follow): what the shader receives', () => {
  const models = (t: ReturnType<typeof build>, pass: 0 | 1): number[][] => {
    const from = t.r.fake.log.length;
    t.sky.draw(pass);
    return t.r.fake.since(from).filter((c) => c.name === 'uniformMatrix4fv' && (c.args[0] as { name?: string }).name === 'u_skyModel').map((c) => Array.from(c.args[2] as ArrayLike<number>));
  };
  it('follow: a non-weather object sits under the viewer (translation = the group offset only), and a landblock crossing does not move it; without follow it jumps 192 m', () => {
    const t = build();
    const at = (x: number, follow: boolean): number[] => { t.cam[0] = x; t.cam[1] = 50; t.cam[2] = 400; t.sky.update({ ...t.input, follow }, t.cam); return models(t, 0)[0]; };
    const a = at(191.9, true), b = at(192.1, true);
    expect(a[12]).toBeCloseTo(1.13, 4); expect(a[14]).toBeCloseTo(0.61, 4); expect(a[13]).toBeCloseTo(-12.5, 4);
    expect(b[12]).toBeCloseTo(a[12], 6); expect(b[14]).toBeCloseTo(a[14], 6);
    const c = at(191.9, false), d = at(192.1, false);
    expect(Math.abs(d[12] - c[12])).toBeGreaterThan(40); // retail: the corner of the viewer's landblock changes, the whole set jumps
  });

  it('follow: a cloud layer\'s texture offset is its scroll plus the parallax from its mesh\'s planar UV fit; without follow, or with no fit, the bare scroll', () => {
    const t = build();
    const positions = Float32Array.from([-100, 0, -100, 100, 0, -100, 100, 0, 100, -100, 0, 100]);
    const uvs = Float32Array.from([0.1, 0.2, 0.9, 0.2, 0.9, 0.8, 0.1, 0.8]); // u = 0.004 x + 0.5, v = 0.003 z + 0.5
    (t.r.meshes[2] as { geom?: unknown }).geom = { positions, uvs };
    const fit = fitSkyPlanarUv(positions, uvs)!;
    expect(fit).not.toBeNull();
    t.cam[0] = 100; t.cam[1] = 50; t.cam[2] = 400;
    const scrollU = skyCloudScroll(3.5, 0.01), scrollV = skyCloudScroll(3.5, 0.02);
    t.sky.update({ ...t.input, follow: true }, t.cam);
    const withFollow = observe(t, 0).uvAtDraw[2];
    expect(withFollow[0]).toBeCloseTo(skyWrapUnit(scrollU + fit.ux * 100 + fit.uz * 400), 6);
    expect(withFollow[1]).toBeCloseTo(skyWrapUnit(scrollV + fit.vx * 100 + fit.vz * 400), 6);
    expect(Math.abs(withFollow[0] - scrollU)).toBeGreaterThan(1e-3); // the control: the parallax term is not nothing
    t.sky.update({ ...t.input, follow: false }, t.cam);
    const retail = observe(t, 0).uvAtDraw[2];
    expect(retail[0]).toBeCloseTo(scrollU, 6); expect(retail[1]).toBeCloseTo(scrollV, 6);
  });

  it('follow: only the arc whose texture border is not black gets the edge fade (u_skyUv.w); without follow none does', () => {
    const t = build();
    t.sky.update({ ...t.input, follow: true }, t.cam);
    expect(observe(t, 0).fades).toEqual([0, 1, 0]); // base sky, the sun arc (its one surface), the cloud layer
    t.sky.update({ ...t.input, follow: false }, t.cam);
    expect(observe(t, 0).fades).toEqual([0, 0, 0]);
  });

  /** Moon B's shape: ONE arc object, two batches over two surfaces (a disc, a halo): only the halo's surface has a bright border. */
  function buildMoon(fadedSlot = 41) {
    const r = rig();
    const m = addMesh(r, [PIPE_MESH_ALPHA, PIPE_MESH_ALPHA], { slotBase: 40 }); // batch 0 = slot 40 (the disc), batch 1 = slot 41 (the halo)
    const rec = makeRec(GFX[1], [addChain(r, [m])]);
    const haloSurface = SURF0 + fadedSlot; // the surface whose texture border is bright: the halo (slot 41) in Moon B
    const lib = {
      batches: r.batches, meshes: r.meshes, chains: r.chains,
      objectFor: () => rec,
      arcEdgeFadeSurfaces: (id: number) => (id === GFX[1] ? [haloSurface] : []),
      slotSurface: (slot: number) => ({ surfaceId: SURF0 + slot }),
      retainObject() { /* none */ }, releaseObject() { /* none */ },
    } as unknown as ModelLib;
    const moon = group();
    moon.skyObjects = [moon.skyObjects[1]];
    const sky = new SkyPass(particleHostOf(r.a, lib), [moon]);
    return { r, sky, input: { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: true } as SkyFrameInput, cam: new Float64Array([100, 50, 100]), recs: [rec] } as ReturnType<typeof build>;
  }

  it('the edge fade is decided per SURFACE: the halo batch of a two-surface arc (Moon B) draws with it, its disc batch without', () => {
    const t = buildMoon();
    t.sky.update(t.input, t.cam);
    expect(observe(t, 0).fades).toEqual([0, 1]); // disc, then halo: the disc is never faded
    t.sky.update({ ...t.input, follow: false }, t.cam);
    expect(observe(t, 0).fades).toEqual([0, 0]); // retail edition: neither
    t.sky.update(t.input, t.cam);
    expect(observe(t, 0).fades).toEqual([0, 1]); // and back: the flag is per draw, not left over from the last object
  });

  it('the fade flag resets between batches: a Moon B variant with the FADED surface first draws [1, 0] (the second batch must not inherit the first one\'s flag)', () => {
    const t = buildMoon(40);
    t.sky.update(t.input, t.cam);
    expect(observe(t, 0).fades).toEqual([1, 0]);
  });
});

describe('Acgl2.attachDats twice', () => {
  const STUB = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: { terrainInfo: { landSurfaces: { texMerge: null } } } } as never;
  it('disposes the old particles and sky, into the library that retained them (before the library is replaced), and builds new ones', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats(STUB);
    const oldSky = a.sky!, oldParticles = a.particles!, oldLib = a.lib!;
    expect(oldSky).not.toBeNull(); expect(oldParticles).not.toBeNull(); expect(oldLib).not.toBeNull();
    const seen: Array<[string, boolean]> = []; // [which, was the library still the OLD one (identity: two fresh libraries are deeply equal)]
    const skyDispose = oldSky.dispose.bind(oldSky);
    oldSky.dispose = () => { seen.push(['sky', a.lib === oldLib]); skyDispose(); };
    const partDispose = oldParticles.dispose.bind(oldParticles);
    oldParticles.dispose = () => { seen.push(['particles', a.lib === oldLib]); partDispose(); };
    a.attachDats(STUB);
    expect(seen).toEqual([['particles', true], ['sky', true]]); // each saw the OLD library when it released
    expect(a.sky).not.toBe(oldSky);
    expect(a.particles).not.toBe(oldParticles);
    expect(a.lib).not.toBe(oldLib);
  });
});

describe('Acgl2 wiring: FrameInput.sky -> beginFrame -> drawSky -> SkyPass', () => {
  const target = { framebuffer: null, width: 800, height: 600 };
  const frameIn = (t: ReturnType<typeof build>, sky?: SkyFrameInput) => ({
    view: new Float64Array(16), proj: new Float32Array(16), cameraPos: t.cam,
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo: 1, ...(sky ? { sky } : {}),
  });
  const wired = () => { const t = build(); (t.r.a as unknown as { sky: SkyPass }).sky = t.sky; return t; };

  it('before beginFrame, or with no FrameInput.sky, drawSky draws nothing', () => {
    const t = wired();
    expect(t.r.a.drawSky(target, 0)).toBe(0); // no frame begun
    t.r.a.beginFrame(frameIn(t) as never); // a frame without a sky: the pass was never evaluated
    expect(t.r.a.drawSky(target, 0)).toBe(0);
    expect(t.r.a.drawSky(target, 1)).toBe(0);
  });

  it('a FrameInput.sky is evaluated by beginFrame and drawn by drawSky: pass 0 three objects, pass 1 the weather sheet (two batches), through the real Acgl2', () => {
    const t = wired();
    t.r.a.beginFrame(frameIn(t, t.input) as never);
    const from = t.r.fake.log.length;
    expect(t.r.a.drawSky(target, 0)).toBe(3);
    expect(t.r.fake.count('drawElements', from)).toBe(3);
    expect(t.sky.stats.drawn[0]).toBe(3);
    expect(t.r.a.drawSky(target, 1)).toBe(2);
    expect(t.sky.stats.drawn[1]).toBe(1);
  });

  it('a SEALED cell frame (mode 2, no landscape) draws no sky in either pass and issues no GL work; an indoor view WITH the landscape (mode 1) draws pass 0 (retail GameSky::Draw runs only inside LScape::draw)', () => {
    const t = wired();
    const none = { ids: new Uint32Array(0), count: 0, has: () => false };
    const cellFrame = (mode: 0 | 1 | 2, landscape: boolean) => ({ mode, frameNo: 1, landscape, drawn: none, rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: none, pool: none });
    t.r.a.setCellFrame(cellFrame(2, false) as never);
    t.r.a.beginFrame(frameIn(t, t.input) as never);
    const from = t.r.fake.log.length;
    expect(t.r.a.drawSky(target, 0), 'sealed: pass 0').toBe(0);
    expect(t.r.a.drawSky(target, 1), 'sealed: pass 1').toBe(0);
    expect(t.r.fake.since(from).length, 'sealed: no GL work').toBe(0);
    t.r.a.setCellFrame(cellFrame(1, true) as never);
    t.r.a.beginFrame(frameIn(t, t.input) as never);
    expect(t.r.a.drawSky(target, 0), 'indoor view with the landscape: the sky draws').toBe(3);
    t.r.a.clearCellFrame();
    t.r.a.beginFrame(frameIn(t, t.input) as never);
    expect(t.r.a.drawSky(target, 0), 'no cell frame (outdoors): the sky draws').toBe(3);
  });

  it('a pass with nothing to draw (indoors: pass 1) issues no GL work at all', () => {
    const t = wired();
    t.r.a.beginFrame(frameIn(t, { ...t.input, playerOutside: false }) as never);
    const from = t.r.fake.log.length;
    expect(t.r.a.drawSky(target, 1)).toBe(0);
    expect(t.r.fake.since(from).length).toBe(0);
  });
});

describe('SkyPass - a frame allocates nothing once warm', () => {
  // Both editions: the retail path (follow false) and the DreamWeave path (follow true, with a planar UV fit on the cloud layer's mesh, so the parallax and the per-batch edge fade run).
  for (const follow of [false, true]) it(`follow ${follow}: update allocates nothing; update + both passes stay under a regression bound, and the probe sees a positive control`, () => {
    const t = build();
    if (follow) {
      const positions = Float32Array.from([-100, 0, -100, 100, 0, -100, 100, 0, 100, -100, 0, 100]);
      const uvs = Float32Array.from([0.1, 0.2, 0.9, 0.2, 0.9, 0.8, 0.1, 0.8]);
      (t.r.meshes[2] as { geom?: unknown }).geom = { positions, uvs };
    }
    t.input.follow = follow;
    t.r.a.beginFrame({ view: new Float64Array(16), proj: new Float32Array(16), cameraPos: t.cam, env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null }, degMul: 0, outputSrgb: true, frameNo: 1 });
    const clock = new Float64Array(1);
    const step = (): void => {
      clock[0] += 0.016; t.input.timeOfDay = (t.input.timeOfDay + 0.0001) % 1; t.input.cloudUvTime = clock[0]; t.cam[0] = 100 + clock[0];
      t.sky.update(t.input, t.cam); t.sky.draw(0); t.sky.draw(1);
    };
    for (let i = 0; i < 6; i++) step(); // real fake-GL frames first: uploads, first binds, the pipelines
    t.r.fake.setQuiet(true);
    try {
      // The evaluator alone (no GL): the doubles go in through the typed array, so `update` allocates nothing (the 16 B per frame the time argument cost is gone).
      const bump = (): void => { clock[0] += 0.016; t.input.timeOfDay = (t.input.timeOfDay + 0.0001) % 1; t.input.cloudUvTime = clock[0]; t.cam[0] = 100 + clock[0]; };
      const u = allocPerFrame(() => { bump(); t.sky.update(t.input, t.cam); }, { frames: 2000, warmup: 20000 });
      console.log(`acgl2 sky update only (follow ${follow}): ${describeAlloc(u)}`);
      expect(u.bytesPerFrame).toBeGreaterThan(-1); // the probe subtracts an empty-body median, so zero reads a hair either side of 0
      expect(u.bytesPerFrame).toBeLessThan(8);
      // Update + both passes on the fake GL: what remains is the doubles the fake's shared no-op boxes at the uniform calls (about 16 B per drawn object, 4 objects).
      const r = allocPerFrame(step, { frames: 2000, warmup: 20000 });
      console.log(`acgl2 sky frame (follow ${follow}): ${describeAlloc(r)}`);
      expect(r.bytesPerFrame).toBeGreaterThan(-1);
      expect(r.bytesPerFrame).toBeLessThan(96);
      expect(positiveControl().bytesPerFrame).toBeGreaterThan(r.bytesPerFrame);
    } finally { t.r.fake.setQuiet(false); }
  }, 180_000);
});

describe('ModelLib.arcEdgeFadeSurfaces (the real method, decoder stubbed): which surfaces of a GfxObj have a visible bright border', () => {
  const surfaceFile = (tex: number): ArrayBuffer => {
    const d = new DataView(new ArrayBuffer(24));
    d.setUint32(0, 0x2, true); d.setUint32(4, tex, true); d.setUint32(8, 0, true); // Base1Image, texture, no palette
    d.setFloat32(12, 0, true); d.setFloat32(16, 0, true); d.setFloat32(20, 1, true);
    return d.buffer;
  };
  /** A 8x8 image: black inside, `ring` on the outermost ring (every channel), with alpha `alpha` on the ring and 255 inside. */
  const image = (ring: number, alpha = 255): { data: Uint8Array; width: number; height: number } => {
    const n = 8, data = new Uint8Array(n * n * 4);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const k = (y * n + x) * 4, edge = x === 0 || y === 0 || x === n - 1 || y === n - 1;
      data[k] = data[k + 1] = data[k + 2] = edge ? ring : 0; data[k + 3] = edge ? alpha : 255;
    }
    return { data, width: n, height: n };
  };
  const TEX = (k: number): number => 0x06000100 + k;
  const SURF = (k: number): number => 0x08000100 + k;
  // surface k has a texture whose ring is RINGS[k] (surface 6: a ring of 200 that is fully transparent; surface 7: no texture file; surface 8: its decode throws)
  const RINGS = [0, 2, 3, 12, 255, 0, 200];
  function lib(gfx: Record<number, number[]>): ModelLib {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    const files = new Map<number, ArrayBuffer>();
    for (let k = 0; k < 9; k++) if (k !== 7) files.set(SURF(k), surfaceFile(TEX(k)));
    const m = new ModelLib({ portal: { getFileData: (id: number) => files.get(id) ?? null, hasFile: (id: number) => files.has(id) } as never }, a.arena!, a.textures!, a.surfaces!);
    (m as unknown as { loadGfx(id: number): unknown }).loadGfx = (id: number) => (gfx[id] ? { surfaces: gfx[id] } : null);
    (m.decoder as unknown as { getRGBA(tex: number): unknown }).getRGBA = (tex: number) => {
      const k = tex - TEX(0);
      if (k === 8) throw new Error('decode failed');
      return image(RINGS[k] ?? 0, k === 6 ? 0 : 255);
    };
    return m;
  }

  it('a surface counts when its border (alpha > 0) is above 2: borders 0 and 2 do not, 3 and 12 do; an unreadable, undecodable or transparent border does not', () => {
    const m = lib({ 1: [SURF(0), SURF(1), SURF(2), SURF(3), SURF(4), SURF(5), SURF(6), SURF(7), SURF(8)], 2: [0] });
    expect(m.arcEdgeFadeSurfaces(1)).toEqual([SURF(2), SURF(3), SURF(4)]);
    expect(m.arcEdgeFadeSurfaces(2)).toEqual([]);   // surface id 0
    expect(m.arcEdgeFadeSurfaces(99)).toEqual([]);  // no such GfxObj
  });

  it('Moon B shape: a disc surface (border 0) and a halo surface (border 12) in ONE GfxObj fade only the halo; the same surface listed twice appears once', () => {
    const m = lib({ 5: [SURF(0), SURF(3), SURF(3)] });
    expect(m.arcEdgeFadeSurfaces(5)).toEqual([SURF(3)]);
  });
});

describe('the sky fragment shader carries the edge window the JavaScript window describes', () => {
  // The compiled sky program's source, from the exported shader module (the same string the GL compiles): the radial window's two constants and the smoothstep.
  const frag = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((p) => p.name === 'sky')!.fragment;
  it('edgeT = clamp((2 |uv - 0.5| - INNER) / (1 - INNER), 0, 1) and the weight 1 - smoothstep(edgeT), with INNER = SKY_EDGE_FADE_INNER', () => {
    const m = /float edgeT = clamp\(\(length\(v_uv - vec2\(0\.5\)\) \* 2\.0 - ([0-9.]+)\) \/ ([0-9.]+), 0\.0, 1\.0\);/.exec(frag);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeCloseTo(SKY_EDGE_FADE_INNER, 12);
    expect(Number(m![2])).toBeCloseTo(1 - SKY_EDGE_FADE_INNER, 12);
    expect(frag).toContain('texel.rgb *= 1.0 - edgeT * edgeT * (3.0 - 2.0 * edgeT);');
    // the formula the shader text states, evaluated, is skyEdgeWindow (the function pinned against three's skyQuadEdge.ts)
    const inner = Number(m![1]), width = Number(m![2]);
    for (const [x, y] of [[0, 0], [64, 64], [100, 64], [117, 64], [127, 127], [64, 5], [20, 20]]) {
      const r = Math.hypot(x + 0.5 - 64, y + 0.5 - 64) / 64, t = Math.min(1, Math.max(0, (r - inner) / width));
      expect(1 - t * t * (3 - 2 * t)).toBeCloseTo(skyEdgeWindow(x, y, 128, 128), 12);
    }
  });
});
