/**
 * acgl2 sky (A4.5), the draw: `SkyPass` on the fake GL with hand-built day-group models. What each pass DRAWS and in what GL STATE: pass 0 the before-world objects in
 * index order, pass 1 the after-world (props & 1) ones; depth test and depth write off; the base sky opaque, an arc additive, a cloud layer alpha, a DAT additive
 * surface additive; fog off unless the environs override is on; the weather and outside gates; the lighting and scroll uniforms; no allocation per frame.
 * The per-object STATE (what is drawn, Emissive, rotation, position) is pinned against the three.js renderer in tests/verify-acgl2-sky-frame.ts.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, SkyPass, particleHostOf, ModelLib, type SkyFrameInput } from '../packages/acgl2/src/index.js';
import type { DayGroup } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { SKY_EDGE_FADE_INNER, fitSkyPlanarUv, skyCloudScroll, skyEdgeWindow, skyWrapUnit } from '@ac/world-geom';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig } from './_harness/acgl2WorldRig.ts';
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

function build(mutate?: (g: DayGroup) => void) {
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
  const grp = group();
  mutate?.(grp);
  const sky = new SkyPass(particleHostOf(r.a, lib), [grp]);
  const input: SkyFrameInput = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 3.5, follow: false };
  const cam = new Float64Array([100, 50, 100]);
  // Frame block and data textures: a real beginFrame through the rig's frame (no world content), so the uniform block is written.
  return { r, sky, input, cam, recs };
}

interface Pass { /** u_skyBlendAdd (both programs: the coverage rule's "this draw blends additively") as it stood at each draw. */ blendAdds: number[]; /** u_skyUv (all four values) as it stood at each draw. */ uvAtDraw: number[][]; /** u_skyUv.w as it stood at each draw (the edge fade flag the batch was drawn with). */ fades: number[]; /** u_gradeAdd (the vivid grade twin's "this draw blends additively") as it stood at each draw. */ adds: number[]; firstIndices: number[]; blends: Array<[number, number] | null>; depthTest: boolean | null; depthMask: boolean | null; params: number[][]; uvs: number[][]; draws: number }

/** Run `draw(pass)` and read what the GL saw: the draws' first indices, the blend each used, the last depth test and mask, and the uniform values set. */
function observe(t: ReturnType<typeof build>, pass: 0 | 1): Pass {
  const { r, sky } = t;
  const gl = r.fake.gl as unknown as { BLEND: number; DEPTH_TEST: number };
  const from = r.fake.log.length;
  sky.draw(pass);
  const calls = r.fake.since(from);
  const out: Pass = { blendAdds: [], uvAtDraw: [], fades: [], adds: [], firstIndices: [], blends: [], depthTest: null, depthMask: null, params: [], uvs: [], draws: 0 };
  let blend: [number, number] | null = null;
  let fadeNow = 0;
  let addNow = -1;
  let blendAddNow = -1;
  let uvNow: number[] = [];
  for (const c of calls) {
    if (c.name === 'enable' && c.args[0] === gl.DEPTH_TEST) out.depthTest = true;
    else if (c.name === 'disable' && c.args[0] === gl.DEPTH_TEST) out.depthTest = false;
    else if (c.name === 'depthMask') out.depthMask = c.args[0] as boolean;
    else if (c.name === 'disable' && c.args[0] === gl.BLEND) blend = null;
    else if (c.name === 'enable' && c.args[0] === gl.BLEND) blend = [-1, -1];
    else if (c.name === 'blendFuncSeparate') blend = [c.args[0] as number, c.args[1] as number];
    else if (c.name === 'uniform1f' && (c.args[0] as { name?: string } | null)?.name === 'u_gradeAdd') addNow = c.args[1] as number;
    else if (c.name === 'uniform1f' && (c.args[0] as { name?: string } | null)?.name === 'u_skyBlendAdd') blendAddNow = c.args[1] as number;
    else if (c.name === 'uniform4f') {
      const name = (c.args[0] as { name: string }).name;
      if (name === 'u_skyParams') out.params.push(c.args.slice(1) as number[]);
      else if (name === 'u_skyUv') { out.uvs.push(c.args.slice(1) as number[]); fadeNow = c.args[4] as number; uvNow = c.args.slice(1) as number[]; }
    } else if (c.name === 'drawElements') { out.firstIndices.push((c.args[3] as number) / 4); out.fades.push(fadeNow); out.adds.push(addNow); out.blendAdds.push(blendAddNow); out.uvAtDraw.push(uvNow); out.blends.push(blend); out.draws++; }
  }
  return out;
}

/** The plain sky program declares no `u_gradeAdd` (only its vivid grade twin does), so the fake answers null for it; hand the pass a live location, as the twin gives, so the writes are observable. */
function withGradeAddLocation(t: ReturnType<typeof build>): void {
  const gl = t.r.fake.gl as unknown as { getUniformLocation(p: unknown, n: string): unknown };
  const real = gl.getUniformLocation.bind(gl);
  gl.getUniformLocation = (p, n) => (n === 'u_gradeAdd' ? { kind: 'uniformLocation', program: p, name: n } : real(p, n));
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

  it('a static overlay (the star dome: no arc, no scroll, driven by a replace row) alpha-composites over the base sky, never additive, with the opacity its transparent column drives (review F4)', () => {
    const t = build((g) => {
      g.skyObjects.push({ beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: GFX[2], defaultPESObjectId: 0, properties: 0 }); // index 5, on the cloud's alpha mesh
      for (const k of g.skyTime) k.skyObjReplace.push({ objectIndex: 5, gfxObjId: 0, rotate: 0, transparent: 40, luminosity: 0, maxBright: 0 });
    });
    t.sky.update(t.input, t.cam);
    const p0 = observe(t, 0);
    const gl = t.r.fake.gl as unknown as { SRC_ALPHA: number; ONE: number; ONE_MINUS_SRC_ALPHA: number };
    expect(p0.draws).toBe(4); // base, sun, cloud, the overlay
    expect(p0.blends[3]).toEqual([gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA]);
    expect(p0.blends[3]).not.toEqual([gl.SRC_ALPHA, gl.ONE]);
    expect(p0.params[3][2]).toBeCloseTo(0.6, 6); // opacity = 1 - 40 / 100
    expect(p0.params[0][2]).toBe(1);             // the base sky never takes a translucency
  });

  it('the era cadence (fdf0e334 parity): the timeline state (replace columns, the arc window) is evaluated at timelineTimeOfDay, the arc angle at the live timeOfDay every frame; omitted, both are the live phase', () => {
    const overlay = (g: DayGroup): void => {
      g.skyObjects.push({ beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: GFX[2], defaultPESObjectId: 0, properties: 0 }); // index 5
      g.skyTime[0].skyObjReplace.push({ objectIndex: 5, gfxObjId: 0, rotate: 0, transparent: 0, luminosity: 0, maxBright: 0 });
      g.skyTime[1].skyObjReplace.push({ objectIndex: 5, gfxObjId: 0, rotate: 0, transparent: 80, luminosity: 0, maxBright: 0 });
    };
    // the replace column: halfway between the two keyframes at the timeline phase 0.25 (transparent 40), whatever the live phase
    const t = build(overlay);
    t.input.timeOfDay = 0.5; t.input.timelineTimeOfDay = 0.25;
    t.sky.update(t.input, t.cam);
    expect(observe(t, 0).params[3][2]).toBeCloseTo(0.6, 6);
    // omitted: the live phase 0.5 is the second keyframe's own value (transparent 80)
    const u = build(overlay);
    u.input.timeOfDay = 0.5; u.sky.update(u.input, u.cam);
    expect(observe(u, 0).params[3][2]).toBeCloseTo(0.2, 6);
    // the arc window (the sun, 0.25 - 0.75) is the timeline's: before it at the timeline phase 0.2 the sun is hidden although the live phase 0.5 is inside it
    const w = build();
    w.input.timeOfDay = 0.5; w.input.timelineTimeOfDay = 0.2;
    w.sky.update(w.input, w.cam);
    expect(w.sky.evaluator!.visible[1]).toBe(0);
    expect(w.sky.evaluator!.rotZ[1]).toBeCloseTo(90 * Math.PI / 180, 9); // the angle is the live phase's: 10 + (170 - 10) * 0.5 = 90 degrees
    // an object past its window at the live phase holds its last angle until the timeline hides it (the 1999 hold)
    const h = build();
    h.input.timeOfDay = 0.5; h.input.timelineTimeOfDay = 0.5; h.sky.update(h.input, h.cam);
    expect(h.sky.evaluator!.visible[1]).toBe(1);
    h.input.timeOfDay = 0.8; h.sky.update(h.input, h.cam); // live: past the window; timeline: still at the last tick
    expect(h.sky.evaluator!.visible[1]).toBe(1);
    expect(h.sky.evaluator!.rotZ[1]).toBeCloseTo(90 * Math.PI / 180, 9);
    h.input.timelineTimeOfDay = 0.8; h.sky.update(h.input, h.cam); // the tick arrives
    expect(h.sky.evaluator!.visible[1]).toBe(0);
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

  it('follow: the texel over a fixed world point does not change when the viewer walks 50 m on each axis (the deleted three raycast test, at the shader hand-off: the drawn model and u_skyUv)', () => {
    // The EoL cloud dome (client_portal.dat, AC axes (x, y, z) -> the arena's Y up (x, z, y)), rotated by a real replace row's heading (37 degrees about the vertical).
    const VERTS: ReadonlyArray<readonly [number, number, number, number, number]> = [
      [5044.6, -5044.6, 487.5, 3.5089, 3.5089], [-5044.6, -5044.6, 487.5, 1.4911, 3.5089], [0, 0, 780, 2.5, 2.5], [10087.7, -10087.7, -400, 4.5175, 4.5175],
      [-10087.7, -10087.7, -400, 0.4825, 4.5175], [5044.6, 5044.6, 487.5, 3.5089, 1.4911], [10087.7, 10087.7, -400, 4.5175, 0.4825], [-5044.6, 5044.6, 487.5, 1.4911, 1.4911],
      [-10087.7, 10087.7, -400, 0.4825, 0.4825],
    ];
    const TRIS = [[0, 1, 2], [3, 4, 1], [1, 0, 3], [5, 6, 3], [3, 0, 5], [5, 0, 2], [7, 8, 6], [6, 5, 7], [7, 5, 2], [1, 4, 8], [8, 7, 1], [1, 7, 2]];
    const positions = Float32Array.from(VERTS.flatMap(([x, y, z]) => [x, z, y]));
    const uvs = Float32Array.from(VERTS.flatMap(([, , , u, v]) => [u, v]));
    const t = build((g) => { for (const k of g.skyTime) k.skyObjReplace.push({ objectIndex: 2, gfxObjId: 0, rotate: 37, transparent: 0, luminosity: -1, maxBright: -1 }); });
    (t.r.meshes[2] as { geom?: unknown }).geom = { positions, uvs };
    const EPS = [1.13, 0, 0.61]; // the group's offset (the camera-relative scene point of a world point W is (W - cam) / 4 + EPS)
    const frame = (cam: number[]): { m: number[]; off: number[] } => {
      t.cam[0] = cam[0]; t.cam[1] = cam[1]; t.cam[2] = cam[2];
      t.sky.update({ ...t.input, follow: true }, t.cam);
      return { m: models(t, 0)[2], off: observe(t, 0).uvAtDraw[2] };
    };
    const hit = (m: number[], dir: number[]): { q: number[]; uv: [number, number] } | null => {
      const P = (i: number): number[] => { const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2]; return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]; };
      const sub = (a: number[], b: number[]): number[] => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
      const cross = (a: number[], b: number[]): number[] => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
      const dot = (a: number[], b: number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      for (const [i0, i1, i2] of TRIS) {
        const a = P(i0), b = P(i1), c = P(i2);
        const e1 = sub(b, a), e2 = sub(c, a), h = cross(dir, e2), det = dot(e1, h);
        if (Math.abs(det) < 1e-12) continue;
        const sv = sub([0, 0, 0], a), u = dot(sv, h) / det;
        if (u < 0 || u > 1) continue;
        const q = cross(sv, e1), v = dot(dir, q) / det;
        if (v < 0 || u + v > 1) continue;
        const tt = dot(e2, q) / det;
        if (tt <= 0) continue;
        const w = 1 - u - v;
        return { q: [dir[0] * tt, dir[1] * tt, dir[2] * tt], uv: [w * uvs[i0 * 2] + u * uvs[i1 * 2] + v * uvs[i2 * 2], w * uvs[i0 * 2 + 1] + u * uvs[i1 * 2 + 1] + v * uvs[i2 * 2 + 1]] };
      }
      return null;
    };
    const wrapDiff = (a: number, b: number): number => { const d = skyWrapUnit(a - b); return d > 0.5 ? d - 1 : d; };
    for (const cam1 of [[100, 60, 120], [32532, 94, 34461]]) {
      const f1 = frame(cam1);
      const h1 = hit(f1.m, [0.1, 1, 0.05])!;
      expect(h1).not.toBeNull();
      const world = [0, 1, 2].map((k) => cam1[k] + (h1.q[k] - EPS[k]) * 4); // the unscaled world point this ray found
      const texel1 = [h1.uv[0] + f1.off[0], h1.uv[1] + f1.off[1]];
      let walked = 0;
      for (const d of [[50, 0, 0], [0, 0, 50], [-50, 0, 50]]) {
        const cam2 = [cam1[0] + d[0], cam1[1], cam1[2] + d[2]];
        const f2 = frame(cam2);
        const dir2 = [0, 1, 2].map((k) => (world[k] - cam2[k]) / 4 + EPS[k]);
        const h2 = hit(f2.m, dir2)!;
        expect(h2).not.toBeNull();
        const world2 = [0, 1, 2].map((k) => cam2[k] + (h2.q[k] - EPS[k]) * 4);
        expect(Math.hypot(world2[0] - world[0], world2[2] - world[2])).toBeLessThan(1); // the ray found (about) the same world point...
        // ...and the same texel there (1e-4 texture units = 0.5 m; without the parallax it is off by 0.01 = 50 m)
        expect(Math.abs(wrapDiff(h2.uv[0] + f2.off[0], texel1[0]))).toBeLessThan(1e-4);
        expect(Math.abs(wrapDiff(h2.uv[1] + f2.off[1], texel1[1]))).toBeLessThan(1e-4);
        // the control: the bare scroll (no parallax term) would have moved the texel
        const bare = [skyCloudScroll(3.5, 0.01), skyCloudScroll(3.5, 0.02)];
        if (Math.abs(wrapDiff(h2.uv[0] + bare[0], h1.uv[0] + bare[0])) > 1e-3 || Math.abs(wrapDiff(h2.uv[1] + bare[1], h1.uv[1] + bare[1])) > 1e-3) walked++;
      }
      expect(walked).toBe(3);
    }
  });

  it('u_gradeAdd (the vivid grade twin\'s additive flag) follows the blend the draw really used, not the surface: an arc on a NON-additive surface and a DAT additive batch both 1, base sky and alpha batches 0', () => {
    const t = build();
    withGradeAddLocation(t);
    t.sky.update(t.input, t.cam);
    const p0 = observe(t, 0);
    expect(p0.blends.map((b) => b !== null && b[1] === 1)).toEqual([false, true, false]); // base (opaque), the sun arc (SRC_ALPHA, ONE), the cloud (alpha): the blends the draws used...
    expect(p0.adds).toEqual([0, 1, 0]);                                                      // ...and the flag the twin was given, the sun arc's surface having no additive bit (PIPE_MESH_ALPHA)
    const p1 = observe(t, 1);
    expect(p1.adds).toEqual([1, 0]); // the rain sheet: its DAT additive batch, then its alpha batch (an object that is not an arc takes the flag from its batch)
    expect(p1.blends.map((b) => b !== null && b[1] === 1)).toEqual([true, false]);
  });

  it('u_skyBlendAdd (the coverage rule, declared by the plain program too) follows the blend the draw really used: an arc on a NON-additive surface 1, a DAT additive batch 1, base sky and alpha batches 0, every draw, every pass', () => {
    const t = build(); // the plain program: no u_gradeAdd location, and still the coverage flag
    t.sky.update(t.input, t.cam);
    const p0 = observe(t, 0);
    expect(p0.blends.map((b) => b !== null && b[1] === 1)).toEqual([false, true, false]);
    expect(p0.blendAdds).toEqual([0, 1, 0]); // base sky, the sun arc on a PIPE_MESH_ALPHA (non-additive) surface, the cloud layer
    expect(observe(t, 1).blendAdds).toEqual([1, 0]); // the rain sheet: its DAT additive batch, then its alpha batch
    expect(observe(t, 0).blendAdds).toEqual([0, 1, 0]); // written again in the next draw (unknown at its start)
  });

  it('with the plain sky program (no u_gradeAdd: only the vivid twin declares it) the pass issues no write for it at all, so the key-off call sequence is what it was', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    const from = t.r.fake.log.length;
    const p0 = observe(t, 0);
    expect(p0.adds).toEqual([-1, -1, -1]); // never written
    expect(t.r.fake.since(from).filter((c) => c.name === 'uniform1f' && c.args[0] === null).length).toBe(0);
  });

  it('u_gradeAdd is written again for the next draw call even when the last one ended on 1 (a probe face, a second pass)', () => {
    const t = build();
    withGradeAddLocation(t);
    t.sky.update(t.input, t.cam);
    expect(observe(t, 0).adds).toEqual([0, 1, 0]);
    expect(observe(t, 0).adds).toEqual([0, 1, 0]);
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

  it('a target whose alpha is read as coverage (DrawTarget.coverage, the god rays): the sky and the alpha list leave the alpha alone, the opaque list and its leaves write it; any other target gets it from every pass', () => {
    const masks = (rays: boolean) => {
      const t = wired(), a = t.r.a, log = t.r.fake.log;
      const s0 = t.r.w.addBlock(blockId(0, 0)), m = matrix(100, 48, 140); // in front of `frame`'s camera, which looks along +z
      t.r.w.addPart(s0, addChain(t.r, [addMesh(t.r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { radius: 2 })]), m, m[12], m[13], m[14]);
      const tgt = { framebuffer: null, width: 800, height: 600, coverage: rays };
      a.beginFrame({ ...frame([100, 50, 100]), sky: t.input, multiPassAlpha: true } as never);
      /** The colour mask at every colour draw of a step: 'rgb' or 'rgba' (a depth-only draw writes neither and is left out). */
      const step = (run: () => void): string[] => {
        const from = log.length, out: string[] = [];
        let mask: unknown[] = [true, true, true, true];
        for (let i = from - 1; i >= 0; i--) if (log[i]!.name === 'colorMask') { mask = log[i]!.args; break; }
        run();
        for (const c of log.slice(from)) { if (c.name === 'colorMask') mask = c.args; else if (/^drawElements/.test(c.name) && mask[0] === true) out.push(mask[3] === true ? 'rgba' : 'rgb'); }
        return out;
      };
      const res = { sky0: step(() => a.drawSky(tgt, 0)), opaque: step(() => a.drawOpaque(tgt)), sky1: step(() => a.drawSky(tgt, 1)), alpha: step(() => a.drawAlpha(tgt)) };
      const lastMask = log.filter((c) => c.name === 'colorMask').pop()!.args;
      expect(lastMask).toEqual([true, true, true, true]); // nothing after the world inherits a held alpha
      return res;
    };
    const canvas = masks(false), rays = masks(true);
    expect(canvas.sky0.length * canvas.opaque.length * canvas.sky1.length * canvas.alpha.length).toBeGreaterThan(0); // control: every step draws something
    for (const k of ['sky0', 'opaque', 'sky1', 'alpha'] as const) {
      expect(new Set(canvas[k]), `canvas ${k}`).toEqual(new Set(['rgba']));
      expect(rays[k].length, `rays ${k}`).toBe(canvas[k].length);
      expect(new Set(rays[k]), `rays ${k}`).toEqual(new Set([k === 'opaque' ? 'rgba' : 'rgb']));
    }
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
