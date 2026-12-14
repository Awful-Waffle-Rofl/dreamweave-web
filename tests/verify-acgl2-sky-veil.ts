/**
 * acgl2 Veil and clear nights (C4-vl): DreamWeave's `sky` Enhanced layer (the night sky) drawn by acgl2. Real `SkyVeil` and `SkyPass` over the fake GL, and the real `SkyVeilAdopter`
 * reading the three-free `skyVeil` record (a synthetic cube and star catalog).
 *
 * Pinned: what `SkyVeil` hands the GL (the cube, the sphere, the stars: once, then nothing per frame), where `SkyPass` draws it (in the star dome object's place, the dome object
 * itself skipped; nothing while inactive; a dome object that is not the star dome still draws), the shader constants against the host's, the adopter's verdicts
 * (off / taken / refused, once-per-target-and-version copies) and the knob; clear nights' cloud factor reaches the cloud layers' opacity uniform.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, ModelLib, RECOMMENDED_DYNAMIC_PARTS, SkyPass, SkyVeil, particleHostOf, type SkyFrameInput } from '../packages/acgl2/src/index.js';
import * as sh from '../packages/acgl2/src/shaders/skyVeil.js';
import { SkyVeilAdopter, type SkyVeilTarget } from '../packages/renderer/src/dreamweave/acgl2/skyVeilAdopter.js';
import * as K from '../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import { writeVeilFrame } from '../packages/renderer/src/dreamweave/gfx/sky/veil.js';
import { createSkyVeilRecord, setSkyVeilData, veilSphere, type SkyVeilRecord } from '@ac/world-geom/records/skyVeil.js';
import type { DayGroup } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import type { DatFileSource } from '../packages/dat-parser/src/RangedDat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const S_DOME = 0x08000001;
const TEX_DOME = 0x06000001;
const DOME = K.REPLACED_GFX_IDS[0];
const OTHER = 0x01000999; // a static overlay that is NOT the star dome

function surfaceBytes(type: number, tex: number): Uint8Array {
  const d = new DataView(new ArrayBuffer(24));
  d.setUint32(0, type, true); d.setUint32(4, tex, true); d.setUint32(8, 0, true);
  d.setFloat32(12, 0, true); d.setFloat32(16, 0, true); d.setFloat32(20, 1, true);
  return new Uint8Array(d.buffer);
}

const STARS = 5;
/** A record holding a synthetic cube and star catalog (the Veil standing in, unless `on` is cleared). */
function synthetic(): SkyVeilRecord {
  const dir = new Float32Array(STARS * 3), color = new Float32Array(STARS * 3), sigma = new Float32Array(STARS), halo = new Float32Array(STARS);
  for (let i = 0; i < STARS; i++) { dir[i * 3] = 0; dir[i * 3 + 1] = 0; dir[i * 3 + 2] = 1; color[i * 3] = 0.5; color[i * 3 + 1] = 0.5; color[i * 3 + 2] = 0.5; sigma[i] = 1; halo[i] = i & 1; }
  const size = 2;
  const faces = [0, 1, 2, 3, 4, 5].map((f) => new Uint8Array(size * size * 4).fill(10 + f));
  const r = createSkyVeilRecord();
  expect(setSkyVeilData(r, faces, size, { count: STARS, dir, color, sigma, halo })).toBe(true);
  return r;
}

interface Rig { a: Acgl2; fake: ReturnType<typeof createFakeGl>; sky: SkyPass }
/** A SkyPass over a one-object day group: the object is a static overlay (no arc, no scroll) whose gfx is `gfx`. */
function rig(gfx: number, scrollX = 0): Rig {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
  expect(a.finishPrograms()).toBeNull();
  const files = new Map<number, Uint8Array>([[S_DOME, surfaceBytes(0x2, TEX_DOME)]]);
  const portal: DatFileSource = { getFileData: (id: number) => (files.get(id)?.buffer as ArrayBuffer | undefined) ?? null, hasFile: (id: number) => files.has(id) };
  const lib = new ModelLib({ portal }, a.arena!, a.textures!, a.surfaces!);
  a.world!.store = lib;
  const dec = lib.decoder as unknown as Record<string, unknown>;
  dec.getRGBA = () => ({ data: new Uint8Array(4 * 4 * 4).fill(9), width: 4, height: 4 });
  const quad = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0];
  const mesh = lib.addCellObject({
    positions: new Float32Array(quad), normals: new Float32Array(12).map((_, i) => (i % 3 === 2 ? 1 : 0)), uvs: new Float32Array(8),
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]), surfaceIndices: [0, 0],
  }, [S_DOME]);
  const rec = { objId: gfx, parts: [{ gfxId: gfx, chain: mesh.chain, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: 0, refs: 0 };
  const host = lib as unknown as Record<string, unknown>;
  host.objectFor = (id: number) => (id === gfx ? rec : null);
  host.retainObject = () => undefined; host.releaseObject = () => undefined;
  host.arcEdgeFadeSurfaces = () => [];
  const key = (begin: number) => ({ begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [] });
  const so = { beginTime: 0, endTime: 1, beginAngle: 0, endAngle: 0, texVelocityX: scrollX, texVelocityY: 0, defaultGFXObjectId: gfx, defaultPESObjectId: 0, properties: 0 };
  const group = { chanceOfOccur: 1, dayName: 'Synth', skyObjects: [so], skyTime: [key(0), key(1)] } as unknown as DayGroup;
  const sky = new SkyPass(particleHostOf(a, lib), [group]);
  return { a, fake, sky };
}

const INPUT: SkyFrameInput = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: false };
const CAM = new Float64Array([0, 0, 0]);
const beginFrame = (r: Rig): void => r.a.beginFrame({ view: new Float64Array(16), proj: new Float32Array(16), cameraPos: CAM, env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null }, degMul: 0, outputSrgb: true, frameNo: 1 });

/** Hand a `SkyVeil` everything the record holds, as the adopter does. */
function feed(v: SkyVeil, r: SkyVeilRecord): void {
  const st = r.stars!, sp = veilSphere();
  expect(v.setCube(r.faces!, r.cubeSize)).toBe(true);
  expect(v.setSphere(sp.positions, sp.indices)).toBe(true);
  expect(v.setStars(st.dir, st.color, st.sigma, st.halo, st.count)).toBe(true);
  v.domeGfx.push(DOME);
  v.setState(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), 0.75, 2, 64);
}

const sphereIdxCount = (): number => veilSphere().indices.length;
const calls = (r: Rig, from: number, name: string): Array<{ name: string; args: unknown[] }> => r.fake.since(from).filter((c) => c.name === name);

describe('SkyVeil data', () => {
  it('refuses a malformed cube, sphere or star catalog and says so', () => {
    const v = new SkyVeil();
    expect(v.setCube([new Uint8Array(16)], 2)).toBe(false);
    expect(v.setCube([0, 1, 2, 3, 4, 5].map(() => new Uint8Array(15)), 2)).toBe(false);
    expect(v.setSphere(new Float32Array(9), new Uint32Array([0, 1, 5]))).toBe(false); // index past the vertices
    expect(v.setSphere(new Float32Array(9), new Uint32Array([0, 1]))).toBe(false);    // not whole triangles
    expect(v.setStars(new Float32Array(3), new Float32Array(3), new Float32Array(1), new Float32Array(1), 2)).toBe(false); // short arrays
    expect(v.hasData).toBe(false);
  });
});

describe('SkyPass with the Veil', () => {
  it('stands the sphere and the stars in for the star dome object (the dome object does not draw); the GPU data goes up once', () => {
    const r = rig(DOME);
    const o = synthetic();
    feed(r.sky.veil, o);
    r.sky.update(INPUT, CAM); beginFrame(r);
    const from0 = r.fake.log.length;
    r.sky.draw(0);
    const plain = calls(r, from0, 'drawElements');
    expect(plain).toHaveLength(1);
    expect(plain[0].args[1]).toBe(6); // the dome's own quad: the Veil is not active yet
    r.sky.veil.active = true;
    const from = r.fake.log.length;
    expect(r.sky.draw(0)).toBeGreaterThan(0);
    const el = calls(r, from, 'drawElements'), pts = calls(r, from, 'drawArrays');
    expect(el.map((c) => c.args[1])).toEqual([sphereIdxCount()]); // the sphere's indices, and NOT the dome quad's 6
    expect(pts).toHaveLength(1);
    expect(pts[0].args[0]).toBe(r.fake.gl.POINTS);
    expect(pts[0].args[2]).toBe(STARS);
    expect(calls(r, from, 'texImage2D')).toHaveLength(6); // the cube: one image per face, first draw only
    const from2 = r.fake.log.length;
    r.sky.draw(0);
    expect(calls(r, from2, 'texImage2D')).toHaveLength(0);
    expect(calls(r, from2, 'bufferData')).toHaveLength(0);
    // blend and uniforms
    const names = r.fake.since(from2).map((c) => c.name);
    expect(names).toContain('uniformMatrix3fv');
    expect(names).toContain('uniform2fv');
    r.sky.veil.active = false;
    const from3 = r.fake.log.length;
    r.sky.draw(0);
    expect(calls(r, from3, 'drawElements').map((c) => c.args[1])).toEqual([6]); // handed back: the retail dome draws again
    expect(calls(r, from3, 'drawArrays')).toHaveLength(0);
  });

  it('only the star dome object is replaced: another static overlay draws as before', () => {
    const r = rig(OTHER);
    feed(r.sky.veil, synthetic());
    r.sky.veil.active = true;
    r.sky.update(INPUT, CAM); beginFrame(r);
    const from = r.fake.log.length;
    r.sky.draw(0);
    expect(calls(r, from, 'drawElements').map((c) => c.args[1])).toEqual([6]);
    expect(calls(r, from, 'drawArrays')).toHaveLength(0);
  });

  it('an active Veil with no data draws the dome object (nothing is lost)', () => {
    const r = rig(DOME);
    r.sky.veil.active = true;
    r.sky.update(INPUT, CAM); beginFrame(r);
    const from = r.fake.log.length;
    r.sky.draw(0);
    expect(calls(r, from, 'drawElements').map((c) => c.args[1])).toEqual([6]);
  });

  it('the cube is uploaded with the unpack state reset (three leaves FLIP_Y set per texture)', () => {
    const r = rig(DOME);
    feed(r.sky.veil, synthetic());
    r.sky.veil.active = true;
    r.sky.update(INPUT, CAM); beginFrame(r);
    r.sky.draw(0); // drains the arena, texture and surface uploads
    r.sky.contextLost(); // the cube goes again on the next draw
    const g = r.fake.gl as unknown as { UNPACK_FLIP_Y_WEBGL: number; UNPACK_PREMULTIPLY_ALPHA_WEBGL: number; pixelStorei(p: number, v: number | boolean): void };
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, true); g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    const from = r.fake.log.length;
    r.sky.draw(0);
    const state = new Map<number, unknown>([[g.UNPACK_FLIP_Y_WEBGL, true], [g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true]]);
    let seen = false;
    for (const c of r.fake.since(from)) {
      if (c.name === 'pixelStorei') state.set(c.args[0] as number, c.args[1]);
      else if (c.name === 'texImage2D') { seen = true; expect(state.get(g.UNPACK_FLIP_Y_WEBGL)).toBe(false); expect(state.get(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL)).toBe(false); }
    }
    expect(seen).toBe(true);
  });
});

describe('the Veil shaders', () => {
  it('carry the host\'s tone constants (a retune on the three side must come here too)', () => {
    expect(sh.SKY_VEIL_TONE_GAIN).toBe(K.TONE_GAIN);
    expect(sh.SKY_VEIL_TONE_GAMMA).toBe(K.TONE_GAMMA);
    expect(sh.SKY_VEIL_STAR_PEAK).toBe(K.VEIL_STAR_PEAK);
    expect(sh.SKY_VEIL_GLOW_ENCODE_MAX).toBe(K.GLOW_ENCODE_MAX);
    expect(sh.SKY_VEIL_GLOW_ENCODE_GAMMA).toBe(K.GLOW_ENCODE_GAMMA);
    expect(sh.SKY_VEIL_HORIZON).toEqual(K.BASE_SKY_HORIZON);
    expect(sh.SKY_VEIL_ZENITH).toEqual(K.BASE_SKY_ZENITH);
    expect(sh.SKY_VEIL_ALT_SPAN).toBe(K.BASE_SKY_ALT_SPAN);
    expect(sh.SKY_VEIL_POWER).toBe(K.BASE_SKY_POWER);
    expect(sh.SKY_VEIL_HALO_MUL).toBe(K.SPLAT_HALO_MUL);
    expect(sh.SKY_VEIL_HALO_WEIGHT).toBe(K.SPLAT_HALO_WEIGHT);
    expect(sh.SKY_VEIL_RADIUS_MUL).toBe(K.SPLAT_RADIUS_MUL);
    expect(sh.SKY_VEIL_MIN_SIGMA_DEV).toBe(K.SPLAT_MIN_SIGMA_DEV);
    expect(sh.SKY_VEIL_CORE_RADIUS_MUL).toBe(K.SPLAT_CORE_RADIUS_MUL);
    expect(sh.SKY_VEIL_DISCARD_BELOW).toBe(K.SPLAT_DISCARD_BELOW);
    expect(sh.SKY_VEIL_CULL_ALT_DEG).toBe(K.VEIL_CULL_ALT_DEG);
  });
});

describe('SkyVeilAdopter', () => {
  const fakeTarget = (): SkyVeilTarget & { cubes: number; spheres: number; stars: number; state: unknown[] } => {
    const t = {
      active: false, cloudScale: 1, domeGfx: [] as number[], hasCube: false, hasSphere: false, hasStars: false, cubes: 0, spheres: 0, stars: 0, state: [] as unknown[],
      setCube() { t.cubes++; t.hasCube = true; return true; },
      setSphere() { t.spheres++; t.hasSphere = true; return true; },
      setStars() { t.stars++; t.hasStars = true; return true; },
      setState(rot: ArrayLike<number>, opacity: number, pr: number, mp: number) { t.state = [Array.from(rot), opacity, pr, mp]; },
    };
    return t;
  };
  const standing = (): SkyVeilRecord => { const r = synthetic(); r.on = true; r.opacity = 0.6; r.pixelRatio = 1.5; r.maxPointSize = 48; r.rot.set([1, 0, 0, 0, 0, 1, 0, 1, 0]); return r; };

  it('takes the Veil the record says stands in this frame and copies the data once per target and data version', () => {
    const r = standing();
    const ad = new SkyVeilAdopter(r);
    const t = fakeTarget();
    expect(ad.frame(t)).toBe('taken');
    expect(t.active).toBe(true);
    expect([t.cubes, t.spheres, t.stars]).toEqual([1, 1, 1]);
    expect(t.domeGfx).toEqual([...K.REPLACED_GFX_IDS]);
    expect(t.state).toEqual([[1, 0, 0, 0, 0, 1, 0, 1, 0], 0.6, 1.5, 48]);
    expect(ad.frame(t)).toBe('taken');
    expect([t.cubes, t.spheres, t.stars]).toEqual([1, 1, 1]); // not copied again
    expect(t.domeGfx).toHaveLength(K.REPLACED_GFX_IDS.length);
    setSkyVeilData(r, r.faces!, r.cubeSize, r.stars!); // a rebuild: a new data version
    expect(ad.frame(t)).toBe('taken');
    expect([t.cubes, t.spheres, t.stars]).toEqual([2, 2, 2]);
  });

  it('hands the shader the column-major matrix fdf0e334 uploaded (golden from the three path), not the record\'s row-major array (C4-vl-n)', () => {
    // Golden values: THREE.Matrix3().set(<veilMatrixElements(t) row-major>).elements as fdf0e334's createVeilObjects.update gave the ShaderMaterial uniform (Math.fround'd),
    // computed from that code at fdf0e334's veilMatrix body (three 0.186). None of these matrices is symmetric: the earlier pin's [1,0,0,0,0,1,0,1,0] equals its own transpose and hid the bug.
    const GOLD: Array<[number, number[]]> = [
      [0.9533, [0.957258939743042, -0.19353418052196503, 0.21494148671627045, -0.21494148671627045, 0.02125345915555954, 0.9763956665992737, 0.19353418052196503, 0.9808632731437683, 0.02125345915555954]],
      [0.25, [6.123234262925839e-17, 0.6691306233406067, -0.7431448101997375, 0.7431448101997375, 0.4972609579563141, 0.4477357566356659, -0.6691306233406067, 0.5522642135620117, 0.4972609579563141]],
      [0.7, [-0.30901700258255005, -0.6363810300827026, 0.7067727446556091, -0.7067727446556091, 0.6509230136871338, 0.27707672119140625, 0.6363810300827026, 0.4139062762260437, 0.6509230136871338]],
    ];
    for (const [tod, want] of GOLD) {
      const r = synthetic();
      r.on = true;
      writeVeilFrame(r, { timeOfDay: tod, opacity: 1, pixelRatio: 1, maxPointSize: 64 });
      const t = fakeTarget();
      expect(new SkyVeilAdopter(r).frame(t)).toBe('taken');
      const got = t.state[0] as number[];
      expect(got.map((v) => Math.fround(v))).toEqual(want.map((v) => Math.fround(v)));
    }
  });

  it('is off while the record says the Veil does not stand in (sealed, no dome, fogged, building), and when the knob hands no target', () => {
    const r = standing();
    const ad = new SkyVeilAdopter(r);
    const t = fakeTarget();
    r.on = false;
    expect(ad.frame(t)).toBe('off');
    expect(t.active).toBe(false);
    r.on = true;
    expect(ad.frame(t)).toBe('taken');
    expect(ad.frame(null)).toBe('off');
    expect(t.active).toBe(false); // handed back at once
  });

  it('refuses data it cannot mirror (no data held, or the target says no) and draws the retail dome', () => {
    const r = standing();
    const t = fakeTarget();
    const refusing = { ...fakeTarget(), setCube: () => false };
    expect(new SkyVeilAdopter(r).frame(refusing as unknown as SkyVeilTarget)).toBe('refused');
    expect(refusing.active).toBe(false);
    r.faces = null; r.stars = null;
    expect(new SkyVeilAdopter(r).frame(t)).toBe('refused');
    expect(t.active).toBe(false);
  });

  it('a new target (a rebuilt SkyPass) gets the data again', () => {
    const ad = new SkyVeilAdopter(standing());
    const a = fakeTarget(), b = fakeTarget();
    ad.frame(a); ad.frame(b);
    expect(b.cubes).toBe(1);
    expect(b.stars).toBe(1);
  });

  it('clear nights: the record\'s cloud factor reaches the target whether or not the Veil stands in, and release puts it back to 1', () => {
    const r = standing();
    const ad = new SkyVeilAdopter(r);
    const t = fakeTarget();
    r.cloudScale = 0.05;
    expect(ad.frame(t)).toBe('taken');
    expect(t.cloudScale).toBe(0.05);
    r.on = false; r.cloudScale = 0.45;
    expect(ad.frame(t)).toBe('off');
    expect([t.active, t.cloudScale]).toEqual([false, 0.45]); // the Veil is not in, the clouds are still thinned
    ad.release();
    expect(t.cloudScale).toBe(1);
    expect(ad.frame(null)).toBe('off');
  });
});

describe('clear nights in the sky pass: a cloud layer\'s opacity is thinned by SkyVeil.cloudScale', () => {
  /** The (opacity, fog) pair of every u_skyParams-shaped uniform4f of one draw, for a rig whose single object scrolls (a cloud layer) or not. */
  const paramsOf = (scroll: number, scale: number, fog: boolean): number[][] => {
    const r = rig(OTHER, scroll);
    r.sky.veil.cloudScale = scale;
    r.sky.update({ ...INPUT, fogOverrideActive: fog }, CAM); beginFrame(r);
    const from = r.fake.log.length;
    r.sky.draw(0);
    return calls(r, from, 'uniform4f').map((c) => (c.args as number[]).slice(1));
  };
  const opacities = (rows: number[][]): number[] => rows.map((x) => x[2]);

  it('a scrolling non-weather layer draws at the factor; the same object at factor 1 is retail', () => {
    const retail = paramsOf(0.01, 1, false), thin = paramsOf(0.01, 0.25, false);
    expect(retail.length).toBe(thin.length);
    const diff = retail.map((x, i) => [x, thin[i]]).filter(([a, b]) => a.some((v, k) => v !== b[k]));
    expect(diff).toHaveLength(1); // exactly one uniform call differs: the params
    const [a, b] = diff[0];
    expect(b[2]).toBeCloseTo(a[2] * 0.25, 6);
    expect([b[0], b[1], b[3]]).toEqual([a[0], a[1], a[3]]); // luminosity, diffuse and the fog flag are untouched
  });

  it('a layer that does not scroll (not a cloud), and any layer under the fog override, stay retail', () => {
    expect(paramsOf(0, 0.25, false)).toEqual(paramsOf(0, 1, false));
    expect(paramsOf(0.01, 0.25, true)).toEqual(paramsOf(0.01, 1, true));
  });
});
