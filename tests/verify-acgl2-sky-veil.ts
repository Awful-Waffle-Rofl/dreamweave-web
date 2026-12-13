/**
 * acgl2 Veil (M6): DreamWeave's `sky` Enhanced layer (the night sky) drawn by acgl2. Real `SkyVeil` and `SkyPass` over the fake GL, and the real `SkyVeilAdopter` reading
 * three's own `createVeilObjects` (a synthetic cube and star catalog).
 *
 * Pinned: what `SkyVeil` hands the GL (the cube, the sphere, the stars: once, then nothing per frame), where `SkyPass` draws it (in the star dome object's place, the dome object
 * itself skipped; nothing while inactive; a dome object that is not the star dome still draws), the shader constants against the host's, the adopter's verdicts
 * (off / taken / refused, once-per-object copies, the debug probes) and the knob.
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { Acgl2, ModelLib, RECOMMENDED_DYNAMIC_PARTS, SkyPass, SkyVeil, particleHostOf, type SkyFrameInput } from '../packages/acgl2/src/index.js';
import * as sh from '../packages/acgl2/src/shaders/skyVeil.js';
import { SkyVeilAdopter, type SkyVeilTarget } from '../packages/renderer/src/dreamweave/acgl2/skyVeilAdopter.js';
import { acgl2SkyVeilFromSearch } from '../packages/renderer/src/dreamweave/acgl2/switch.js';
import * as K from '../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import { createVeilObjects, type VeilObjects } from '../packages/renderer/src/dreamweave/gfx/sky/veil.js';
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
function synthetic(): VeilObjects {
  const dir = new Float32Array(STARS * 3), color = new Float32Array(STARS * 3), sigma = new Float32Array(STARS), halo = new Float32Array(STARS);
  for (let i = 0; i < STARS; i++) { dir[i * 3] = 0; dir[i * 3 + 1] = 0; dir[i * 3 + 2] = 1; color[i * 3] = 0.5; color[i * 3 + 1] = 0.5; color[i * 3 + 2] = 0.5; sigma[i] = 1; halo[i] = i & 1; }
  const size = 2;
  const faces = [0, 1, 2, 3, 4, 5].map((f) => new Uint8Array(size * size * 4).fill(10 + f));
  return createVeilObjects({ count: STARS, dir, color, sigma, halo }, faces, size);
}

interface Rig { a: Acgl2; fake: ReturnType<typeof createFakeGl>; sky: SkyPass }
/** A SkyPass over a one-object day group: the object is a static overlay (no arc, no scroll) whose gfx is `gfx`. */
function rig(gfx: number): Rig {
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
  const so = { beginTime: 0, endTime: 1, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: gfx, defaultPESObjectId: 0, properties: 0 };
  const group = { chanceOfOccur: 1, dayName: 'Synth', skyObjects: [so], skyTime: [key(0), key(1)] } as unknown as DayGroup;
  const sky = new SkyPass(particleHostOf(a, lib), [group]);
  return { a, fake, sky };
}

const INPUT: SkyFrameInput = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: false };
const CAM = new Float64Array([0, 0, 0]);
const beginFrame = (r: Rig): void => r.a.beginFrame({ view: new Float64Array(16), proj: new Float32Array(16), cameraPos: CAM, env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null }, degMul: 0, outputSrgb: true, frameNo: 1 });

/** Hand a `SkyVeil` everything three's objects hold, as the adopter does. */
function feed(v: SkyVeil, o: VeilObjects): void {
  const sg = o.sphere.geometry, pg = o.points.geometry;
  expect(v.setCube(((o.cube.images as unknown as Array<{ image: { data: Uint8Array } }>).map((i) => i.image.data)), 2)).toBe(true);
  expect(v.setSphere(sg.getAttribute('position').array as Float32Array, sg.getIndex()!.array as Uint32Array)).toBe(true);
  expect(v.setStars(pg.getAttribute('position').array as Float32Array, pg.getAttribute('aColor').array as Float32Array, pg.getAttribute('aSigma').array as Float32Array, pg.getAttribute('aHalo').array as Float32Array, STARS)).toBe(true);
  v.domeGfx.push(DOME);
  v.setState(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), 0.75, 2, 64);
}

const sphereIdxCount = (o: VeilObjects): number => o.sphere.geometry.getIndex()!.count;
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
    expect(el.map((c) => c.args[1])).toEqual([sphereIdxCount(o)]); // the sphere's indices, and NOT the dome quad's 6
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
      active: false, domeGfx: [] as number[], hasCube: false, hasSphere: false, hasStars: false, cubes: 0, spheres: 0, stars: 0, state: [] as unknown[],
      setCube() { t.cubes++; t.hasCube = true; return true; },
      setSphere() { t.spheres++; t.hasSphere = true; return true; },
      setStars() { t.stars++; t.hasStars = true; return true; },
      setState(rot: ArrayLike<number>, opacity: number, pr: number, mp: number) { t.state = [Array.from(rot), opacity, pr, mp]; },
    };
    return t;
  };

  it('takes the Veil three stands in this frame and copies the data once per object', () => {
    const o = synthetic();
    o.update({ timeOfDay: 0.25, opacity: 0.6, renderOrder: 3, pixelRatio: 1.5, maxPointSize: 48 });
    o.root.visible = true;
    const ad = new SkyVeilAdopter({ root: () => o.root });
    const t = fakeTarget();
    expect(ad.frame(t)).toBe('taken');
    expect(t.active).toBe(true);
    expect([t.cubes, t.spheres, t.stars]).toEqual([1, 1, 1]);
    expect(t.domeGfx).toEqual([...K.REPLACED_GFX_IDS]);
    expect(t.state[1]).toBe(0.6); expect(t.state[2]).toBe(1.5); expect(t.state[3]).toBe(48);
    expect(t.state[0]).toEqual(Array.from(((o.sphere.material as THREE.ShaderMaterial).uniforms.uVeilRot.value as THREE.Matrix3).elements));
    expect(ad.frame(t)).toBe('taken');
    expect([t.cubes, t.spheres, t.stars]).toEqual([1, 1, 1]); // not copied again
    expect(t.domeGfx).toHaveLength(K.REPLACED_GFX_IDS.length);
  });

  it('is off while three keeps the Veil hidden (not stood in: sealed, no dome, fogged, building), and when the knob hands no target', () => {
    const o = synthetic();
    const ad = new SkyVeilAdopter({ root: () => o.root });
    const t = fakeTarget();
    expect(ad.frame(t)).toBe('off'); // root.visible is three's own decision: false here
    expect(t.active).toBe(false);
    o.root.visible = true;
    expect(ad.frame(t)).toBe('taken');
    expect(ad.frame(null)).toBe('off');
    expect(t.active).toBe(false); // handed back at once
    expect(new SkyVeilAdopter({ root: () => null }).frame(t)).toBe('off');
  });

  it('refuses under gfx-ab\'s probes (three keeps drawing the magenta) and for data it cannot read', () => {
    const o = synthetic();
    o.root.visible = true;
    const ad = new SkyVeilAdopter({ root: () => o.root });
    const t = fakeTarget();
    o.update({ timeOfDay: 0, opacity: 1, renderOrder: 0, pixelRatio: 1, probe: true });
    expect(ad.frame(t)).toBe('refused');
    expect(t.active).toBe(false);
    o.update({ timeOfDay: 0, opacity: 1, renderOrder: 0, pixelRatio: 1, probeStars: true });
    expect(ad.frame(t)).toBe('refused');
    o.update({ timeOfDay: 0, opacity: 1, renderOrder: 0, pixelRatio: 1 });
    expect(ad.frame(t)).toBe('taken');
    const refusing = { ...fakeTarget(), setCube: () => false };
    expect(new SkyVeilAdopter({ root: () => o.root }).frame(refusing as unknown as SkyVeilTarget)).toBe('refused');
  });

  it('a new target (a rebuilt SkyPass) gets the data again', () => {
    const o = synthetic();
    o.root.visible = true;
    const ad = new SkyVeilAdopter({ root: () => o.root });
    const a = fakeTarget(), b = fakeTarget();
    ad.frame(a); ad.frame(b);
    expect(b.cubes).toBe(1);
    expect(b.stars).toBe(1);
  });
});

describe('the knob', () => {
  it('?acgl2skyveil=0 (also off, false, no) turns the port off; the default is on', () => {
    expect(acgl2SkyVeilFromSearch('')).toBe(true);
    for (const v of ['0', 'off', 'False', 'no']) expect(acgl2SkyVeilFromSearch(`?acgl2skyveil=${v}`)).toBe(false);
    for (const v of ['1', 'on', 'TRUE', 'yes']) expect(acgl2SkyVeilFromSearch(`?acgl2skyveil=${v}`)).toBe(true);
  });
});
