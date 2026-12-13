/**
 * acgl2 detail textures (A4.6), dat-free: what the programs RECEIVE for the "Environment Detail Textures" option - the detail sampler and its units, the
 * tilings in the Frame block (zero = off), which parts carry the building mark, and the equation's JS mirror pinned against the three.js path's own
 * derivation. The GLSL itself is not executed here (vitest never compiles it); `tools/acgl2-gl-smoke.ts` reads real pixels back against the mirror, and
 * `tests/verify-acgl2-detail-dat.ts` repeats the wiring over the real region and a real Holtburg landblock.
 *
 * What each kind of assertion here is: the `toContain` checks on the generated GLSL are WIRING pins (which tiling member a program reads), not behaviour;
 * the behaviour is the last describe (the fold's equation against an independent emulation of retail's two draws) and, for the GLSL itself, the GL smoke.
 *
 * Retail facts the expectations come from (decomp, build 11.4186): `LScape::SetDetailTexturing` @ 00506b40, `RenderDeviceD3D::DrawBuilding` @ 0059f2a0 /
 * `DrawEnvCell` @ 0059f170, `D3DPolyRender::RenderMeshSubset` @ 0059ca10, `ACRender::SetDetailSurfaceInternal` @ 006b6280, `Render::UpdateFromPreferences`
 * @ 0054d850 (landscape detail forced off).
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  Acgl2, BatchTable, DetailTextures, FRAME_BYTES, FRAME_FLOATS, FRAME_OFFSET, GlStateCache, LIGHT_SET_OBJECT_BASE, MAX_LIGHT_SETS, PART_BUILDING, PART_DETAIL_BUILDING,
  PIPE_MESH_OPAQUE, TEX_UNIT_DETAIL_BUILDING, TEX_UNIT_DETAIL_ENV, lightSetValue, packFrame, programSources,
  type ChainRec, type FrameInput, type MeshArena, type ModelStore,
} from '../packages/acgl2/src/index.js';
import { PART_SCENERY } from '../packages/acgl2/src/world/World.js';
import { retailDetailColor } from '../packages/acgl2/src/shaders/detailMirror.js';
import { retailDetailModulation } from '../packages/renderer/src/models/DetailTexturing.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';
import { ANISO_PNAME, createFakeGl } from './_harness/acgl2FakeGl.ts';

const TEXTURE0 = 0x84c0;
const TEXTURE_2D = 0x0de1;

/** A 16 x 16 image whose pixels are all different (so a wrong row order or a wrong level shows). */
function image(w = 16, h = 16, a = 90): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([(i * 7) & 255, (i * 13) & 255, (i * 29) & 255, a], i * 4);
  return { width: w, height: h, data };
}

describe('acgl2 detail textures: the GPU object', () => {
  function rig(extensions: string[] = []) {
    const fake = createFakeGl({ extensions, maxAnisotropy: 16 });
    const cache = new GlStateCache(fake.gl);
    return { fake, cache, det: new DetailTextures(fake.gl, cache) };
  }
  /** The texture bound to a unit after the log (activeTexture then bindTexture on TEXTURE_2D, last one wins). */
  function boundOn(fake: ReturnType<typeof createFakeGl>, unit: number): unknown {
    let active = 0; let tex: unknown = undefined;
    for (const c of fake.log) {
      if (c.name === 'activeTexture') active = c.args[0] as number;
      if (c.name === 'bindTexture' && c.args[0] === TEXTURE_2D && active === TEXTURE0 + unit) tex = c.args[1];
    }
    return tex;
  }

  it('two kinds naming one image share one GL texture, each bound on its own unit, with every mip level uploaded (gamma-averaged chain, repeat wrap, trilinear)', () => {
    const { fake, det } = rig();
    const img = image();
    det.set('building', { gid: 0x5001787, tiling: 4 }, img);
    det.set('environment', { gid: 0x5001787, tiling: 5 }, img);
    expect([det.tiling('building'), det.tiling('environment')]).toEqual([4, 5]);
    det.flush();
    expect(det.texturesCreated).toBe(1);
    const tex = det.texture('building');
    expect(tex).not.toBeNull();
    expect(det.texture('environment')).toBe(tex);
    expect(boundOn(fake, TEX_UNIT_DETAIL_BUILDING)).toBe(tex);
    expect(boundOn(fake, TEX_UNIT_DETAIL_ENV)).toBe(tex);
    const ft = fake.textures.find((t) => t === (tex as never))!;
    expect([ft.storage?.[0], ft.storage?.[1], ft.storage?.[3], ft.storage?.[4]]).toEqual([TEXTURE_2D, 5, 16, 16]); // 16 -> 1: 5 levels
    expect(ft.uploads.map((u) => [u.level, u.w, u.h])).toEqual([[0, 16, 16], [1, 8, 8], [2, 4, 4], [3, 2, 2], [4, 1, 1]]);
    const gl = fake.gl;
    expect(ft.params[String(gl.TEXTURE_WRAP_S)]).toBe(gl.REPEAT);
    expect(ft.params[String(gl.TEXTURE_WRAP_T)]).toBe(gl.REPEAT);
    expect(ft.params[String(gl.TEXTURE_MIN_FILTER)]).toBe(gl.LINEAR_MIPMAP_LINEAR);
    expect(ft.params[String(gl.TEXTURE_MAG_FILTER)]).toBe(gl.LINEAR);
    det.flush();
    expect(det.texturesCreated).toBe(1); // nothing is uploaded twice
  });

  it('two different images make two textures, one per unit', () => {
    const { fake, det } = rig();
    det.set('building', { gid: 1, tiling: 2 }, image(8, 8));
    det.set('environment', { gid: 2, tiling: 2 }, image(8, 8, 50));
    det.flush();
    expect(det.texturesCreated).toBe(2);
    expect(boundOn(fake, TEX_UNIT_DETAIL_BUILDING)).toBe(det.texture('building'));
    expect(boundOn(fake, TEX_UNIT_DETAIL_ENV)).toBe(det.texture('environment'));
    expect(det.texture('building')).not.toBe(det.texture('environment'));
  });

  it('a kind with no image, a zero tiling or a mis-sized image is OFF: tiling 0 and its unit holds nothing', () => {
    const { fake, det } = rig();
    det.set('building', { gid: 1, tiling: 4 }, image(8, 8));
    det.set('environment', null, null);
    det.flush();
    expect(det.tiling('environment')).toBe(0);
    expect(det.texture('environment')).toBeNull();
    expect(boundOn(fake, TEX_UNIT_DETAIL_ENV)).toBeNull();
    det.set('building', { gid: 1, tiling: 0 }, image(8, 8));
    expect(det.tiling('building')).toBe(0);
    det.set('building', { gid: 3, tiling: 4 }, { width: 8, height: 8, data: new Uint8Array(10) });
    expect(det.tiling('building')).toBe(0);
    det.flush();
    expect(boundOn(fake, TEX_UNIT_DETAIL_BUILDING)).toBeNull();
  });

  it('a lost context uploads the kept chains again into new textures', () => {
    const { det } = rig();
    det.set('building', { gid: 1, tiling: 4 }, image(8, 8));
    det.flush();
    const first = det.texture('building');
    det.contextLost();
    expect(det.texture('building')).toBeNull();
    det.flush();
    expect(det.texture('building')).not.toBeNull();
    expect(det.texture('building')).not.toBe(first);
    expect(det.texturesCreated).toBe(2);
  });

  it('anisotropy follows the other textures: the level asked for, clamped to the device, set once per texture', () => {
    const { fake, det } = rig(['EXT_texture_filter_anisotropic']);
    det.set('building', { gid: 1, tiling: 4 }, image(8, 8));
    det.setAnisotropy(64);
    det.flush();
    const t = fake.textures.find((x) => x === (det.texture('building') as never))!;
    expect(t.params[String(ANISO_PNAME)]).toBe(16);
    det.setAnisotropy(4);
    det.flush();
    expect(t.params[String(ANISO_PNAME)]).toBe(4);
  });
});

describe('acgl2 detail textures: what the programs receive', () => {
  it('the Frame block carries the building and environment tilings (floats 36 and 37); omitted = 0', () => {
    expect(FRAME_FLOATS).toBe(40);
    expect(FRAME_BYTES).toBe(160);
    expect([FRAME_OFFSET.detailBuilding, FRAME_OFFSET.detailEnvironment]).toEqual([36, 37]);
    const base = { view: new Float64Array(16), proj: new Float32Array(16), sunDir: [0, 1, 0], sunColor: [1, 1, 1], ambient: [1, 1, 1], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0 };
    const out = new Float32Array(FRAME_FLOATS).fill(9);
    packFrame(out, { ...base, detailBuilding: 4, detailEnvironment: 6 });
    expect([out[36], out[37], out[38], out[39]]).toEqual([4, 6, 0, 0]);
    packFrame(out, base);
    expect([out[36], out[37]]).toEqual([0, 0]);
  });

  it('only the mesh and cell programs declare the detail sampler; every program declares the same Frame block (land and punch never read the detail member)', () => {
    const srcs = programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true });
    const samplerIn = (name: string): boolean => {
      const s = srcs.find((x) => x.name === name)!;
      return s.fragment.includes('uniform sampler2D u_detail;') || s.vertex.includes('uniform sampler2D u_detail;');
    };
    expect(srcs.map((s) => s.name).sort()).toEqual(['cell', 'cellMulti', 'horizon', 'land', 'marker', 'mesh', 'meshMulti', 'particle', 'punch', 'punchMulti', 'shadow', 'sky', 'skygrad', 'veil', 'veilstars']);
    for (const n of ['mesh', 'meshMulti', 'cell', 'cellMulti']) expect(samplerIn(n), n).toBe(true);
    for (const n of ['land', 'punch', 'punchMulti']) expect(samplerIn(n), n).toBe(false);
    for (const s of srcs) {
      expect(s.vertex.includes('vec4 u_detailTiling;'), `${s.name} vertex block`).toBe(true);
      if (!s.name.startsWith('punch')) expect(s.fragment.includes('vec4 u_detailTiling;'), `${s.name} fragment block`).toBe(true); // punch writes no colour: no Frame block there
    }
    // The land program never reads a detail member, so landscape can not be detailed (retail EoL forces landscape detail off).
    const land = srcs.find((x) => x.name === 'land')!;
    expect(land.vertex.replace('vec4 u_detailTiling;', '').includes('u_detailTiling')).toBe(false);
    expect(land.fragment.replace('vec4 u_detailTiling;', '').includes('u_detailTiling')).toBe(false);
    // mesh reads the building tiling (x) behind the building mark, cell the environment tiling (y) for structure only
    const mesh = srcs.find((x) => x.name === 'mesh')!.vertex;
    const cell = srcs.find((x) => x.name === 'cell')!.vertex;
    expect(mesh).toContain(`abs( g_partMeta.y - ${PART_DETAIL_BUILDING}.0 ) < 0.5 ? u_detailTiling.x : 0.0`);
    expect(cell).toContain('u_detailTiling.y');
    expect(cell).toContain(`g_partMeta.y < ${LIGHT_SET_OBJECT_BASE - 1}.0`);
  });

  it('the cell program tells a stab from the cell structure by the same light-set ranges the world writes; the building mark sits in neither', () => {
    const structureMax = lightSetValue(MAX_LIGHT_SETS - 1, false);
    const stabMin = lightSetValue(-1, true);
    expect(structureMax).toBeLessThan(LIGHT_SET_OBJECT_BASE - 1);
    expect(stabMin).toBe(LIGHT_SET_OBJECT_BASE - 1);
    expect(PART_DETAIL_BUILDING).toBeGreaterThan(lightSetValue(MAX_LIGHT_SETS - 1, true));
    expect(PART_DETAIL_BUILDING).toBeGreaterThan(structureMax);
  });

  it('each program\'s u_detail sampler is set to its own unit when the programs link: mesh to the building unit, cell to the environment unit', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl, executor: { multidraw: false } });
    expect(a.finishPrograms()).toBeNull();
    const sets = fake.log.filter((c) => c.name === 'uniform1i' && (c.args[0] as { name?: string }).name === 'u_detail');
    const unitOf = (name: string): number | undefined => {
      const h = a.programs!.get(name).handle;
      return sets.find((c) => (c.args[0] as { program: unknown }).program === h)?.args[1] as number | undefined;
    };
    expect(unitOf('mesh')).toBe(TEX_UNIT_DETAIL_BUILDING);
    expect(unitOf('cell')).toBe(TEX_UNIT_DETAIL_ENV);
    expect(TEX_UNIT_DETAIL_BUILDING).not.toBe(TEX_UNIT_DETAIL_ENV);
    expect(sets.length).toBe(2); // land and punch have no detail sampler
  });
});

describe('acgl2 detail textures: the option and the part marks through the real Acgl2 / World', () => {
  interface Rig { a: Acgl2; fake: ReturnType<typeof createFakeGl>; w: NonNullable<Acgl2['world']>; chain: number }
  function rig(): Rig {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    const batches = new BatchTable();
    const meshes: Array<{ batchStart: number; batchEnd: number; ordered: boolean; cx: number; cy: number; cz: number; radius: number; triangles: number }> = [];
    const chains: ChainRec[] = [];
    const geom = { positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), uvs: new Float32Array(6), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [0] };
    const rec = a.arena!.add(geom as Parameters<MeshArena['add']>[0], () => ({ slot: 0, list: 'opaque' as const }));
    batches.push(PIPE_MESH_OPAQUE, 0, 0, rec.batches[0].firstIndex, rec.batches[0].count);
    meshes.push({ batchStart: 0, batchEnd: 1, ordered: false, cx: 0, cy: 0, cz: 0, radius: 1, triangles: 1 });
    chains.push({ gfxId: 0x01000001, degrades: null, levelMesh: Int32Array.from([0]), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 0, key: 0, refs: 0, dead: false });
    const store: ModelStore = { batches, meshes, chains };
    a.world!.store = store;
    return { a, fake, w: a.world!, chain: 0 };
  }
  const matrix = (x: number, y: number, z: number): Float64Array => new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
  const metaY = (r: Rig, part: number): number => r.a.parts!.tex.shadow[part * 16 + 13];

  function frame(over: Partial<FrameInput> = {}): FrameInput {
    const cam: [number, number, number] = [96, 0, 60];
    const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -cam[0], -cam[1], -cam[2], 1]);
    view[2] = 0; view[10] = -1; view[14] = cam[2];
    const f = 1 / Math.tan((60 * Math.PI) / 360), near = 0.5, far = 2000, asp = 1.5;
    const proj = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
    return {
      view, proj, cameraPos: new Float64Array(cam),
      env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
      degMul: 0, outputSrgb: true, frameNo: 1, ...over,
    };
  }
  const frameBytes = (r: Rig): Float32Array => {
    const b = r.fake.bufferBytes(r.a.ubos!.frameBuffer)!;
    return new Float32Array(b.buffer, b.byteOffset, FRAME_FLOATS);
  };
  const target = { framebuffer: null, width: 64, height: 64 };

  it('a building shell part carries the building mark in its part row; statics, scenery and a part freed and reused do not', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const b = r.w.addPart(slot, r.chain, matrix(96, 0, 100), 96, 0, 100, PART_BUILDING);
    const s = r.w.addPart(slot, r.chain, matrix(96, 0, 110), 96, 0, 110, 0);
    const sc = r.w.addPart(slot, r.chain, matrix(96, 0, 120), 96, 0, 120, PART_SCENERY);
    expect(metaY(r, b)).toBe(PART_DETAIL_BUILDING);
    expect(metaY(r, s)).toBe(-1);
    expect(metaY(r, sc)).toBe(-1);
    // moving it (a second `set` of the row) keeps the mark
    r.a.parts!.set(b, matrix(97, 0, 100), [0, 0, 0], slot);
    expect(metaY(r, b)).toBe(PART_DETAIL_BUILDING);
    // the freed row starts from the defaults for its next owner
    r.w.clearObjects(slot);
    const reuse = r.w.addPart(slot, r.chain, matrix(96, 0, 130), 96, 0, 130, 0);
    expect(reuse).toBeGreaterThanOrEqual(0);
    expect(metaY(r, reuse)).toBe(-1);
  });

  it('the option reaches the Frame block: on = the region tilings, off = 0, a kind without an image = 0 whatever the option says', () => {
    const r = rig();
    r.a.detail!.set('building', { gid: 1, tiling: 4 }, image());
    r.a.detail!.set('environment', null, null);
    const slot = r.w.addBlock(0x00000000);
    r.w.addPart(slot, r.chain, matrix(96, 0, 100), 96, 0, 100, PART_BUILDING);
    r.a.beginFrame(frame({ detailTexturing: true }));
    expect([frameBytes(r)[36], frameBytes(r)[37]]).toEqual([4, 0]);
    r.a.beginFrame(frame({ detailTexturing: false }));
    expect([frameBytes(r)[36], frameBytes(r)[37]]).toEqual([0, 0]);
    r.a.beginFrame(frame()); // a host that never heard of the option: off (the pre-A4.6 output)
    expect([frameBytes(r)[36], frameBytes(r)[37]]).toEqual([0, 0]);
    r.a.detail!.set('environment', { gid: 1, tiling: 7 }, image());
    r.a.beginFrame(frame({ detailTexturing: true }));
    expect([frameBytes(r)[36], frameBytes(r)[37]]).toEqual([4, 7]);
  });

  it('drawing binds the detail image to the building and environment units and puts the real part marks and tilings where the program reads them', () => {
    const r = rig();
    r.a.detail!.set('building', { gid: 1, tiling: 4 }, image());
    r.a.detail!.set('environment', { gid: 1, tiling: 4 }, image());
    const slot = r.w.addBlock(0x00000000);
    const b = r.w.addPart(slot, r.chain, matrix(96, 0, 100), 96, 0, 100, PART_BUILDING);
    const s = r.w.addPart(slot, r.chain, matrix(100, 0, 100), 100, 0, 100, 0);
    const from = r.fake.log.length;
    r.a.beginFrame(frame({ detailTexturing: true }));
    r.a.drawOpaque(target);
    const calls = r.fake.since(from);
    let active = 0; const bound = new Map<number, unknown>();
    for (const c of calls) {
      if (c.name === 'activeTexture') active = c.args[0] as number;
      if (c.name === 'bindTexture' && c.args[0] === TEXTURE_2D) bound.set(active - TEXTURE0, c.args[1]);
    }
    expect(bound.get(TEX_UNIT_DETAIL_BUILDING)).toBe(r.a.detail!.texture('building'));
    expect(bound.get(TEX_UNIT_DETAIL_ENV)).toBe(r.a.detail!.texture('environment'));
    expect(r.a.detail!.texture('building')).not.toBeNull();
    expect(frameBytes(r)[36]).toBe(4);
    // the part rows the program samples: the building part marked, the static not; both were drawn
    expect(metaY(r, b)).toBe(PART_DETAIL_BUILDING);
    expect(metaY(r, s)).toBe(-1);
    expect(r.w.stats.partsDrawn).toBe(2);
    expect(r.w.opaqueCount).toBeGreaterThan(0);
  });

  it('with the option off the draw issues the same calls as before the feature on a world with no detail image, and binds nothing to the detail units', () => {
    const r = rig(); // no image set: both kinds off
    const slot = r.w.addBlock(0x00000000);
    r.w.addPart(slot, r.chain, matrix(96, 0, 100), 96, 0, 100, PART_BUILDING);
    r.a.beginFrame(frame({ detailTexturing: true }));
    const from = r.fake.log.length;
    r.a.drawOpaque(target);
    expect(frameBytes(r)[36]).toBe(0);
    let active = 0; let detailTextures = 0;
    for (const c of r.fake.since(from)) {
      if (c.name === 'activeTexture') active = c.args[0] as number;
      if (c.name === 'bindTexture' && c.args[0] === TEXTURE_2D && c.args[1] !== null && (active === TEXTURE0 + TEX_UNIT_DETAIL_BUILDING || active === TEXTURE0 + TEX_UNIT_DETAIL_ENV)) detailTextures++;
    }
    expect(detailTextures).toBe(0);
    expect(r.a.detail!.texturesCreated).toBe(0);
  });
});

describe('acgl2 detail textures: the host builder carries the option', () => {
  function builder(on: (() => boolean) | undefined): FrameInputBuilder {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    mirrorCameraX(camera);
    const sun = new THREE.DirectionalLight(); scene.add(sun);
    return new FrameInputBuilder({ scene, camera, sun, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1, detailTexturing: on });
  }
  it('FrameInput.detailTexturing is the option, re-read on every build; a source without it reads false', () => {
    let opt = true;
    const b = builder(() => opt);
    expect(b.build(true).detailTexturing).toBe(true);
    opt = false;
    expect(b.build(true).detailTexturing).toBe(false);
    expect(builder(undefined).build(true).detailTexturing).toBe(false);
  });
});

describe('acgl2 detail textures: the equation', () => {
  // Deterministic spread of inputs (a fixed LCG, not Math.random: the gameplay-random scan reads this tree).
  let seed = 12345;
  const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

  it('matches the three.js path\'s derivation of retail\'s second draw (`retailDetailModulation`) for unfogged opaque pixels, over 400 random pixels', () => {
    for (let i = 0; i < 400; i++) {
      const texel: [number, number, number] = [rnd(), rnd(), rnd()];
      const light: [number, number, number] = [rnd(), rnd(), rnd()];
      const d: [number, number, number, number] = [rnd(), rnd(), rnd(), rnd()];
      const want = retailDetailModulation(texel, light, d);
      const got = retailDetailColor(texel, light, 0, 0, [0, 0, 0], d, 0, 0);
      for (let c = 0; c < 3; c++) expect(got[c]).toBeCloseTo(want[c], 12);
    }
  });

  it('hand-derived values: a known pixel, the fog mix of source and destination, the alpha test of the second draw, the emissive term', () => {
    // texel (0.8, 0.5, 0.2), light 0.5, detail (0.6, 0.4, 0.2, 0.2): dst = (0.4, 0.25, 0.1); src = (0.3, 0.2, 0.1)
    // out = src * dst + dst * (1 - 0.2) = (0.12 + 0.32, 0.05 + 0.2, 0.01 + 0.08) = (0.44, 0.25, 0.09)
    const d: [number, number, number, number] = [0.6, 0.4, 0.2, 0.2];
    const out = retailDetailColor([0.8, 0.5, 0.2], [0.5, 0.5, 0.5], 0, 0, [0, 0, 0], d, 0, 0);
    expect(out[0]).toBeCloseTo(0.44, 12); expect(out[1]).toBeCloseTo(0.25, 12); expect(out[2]).toBeCloseTo(0.09, 12);
    // fog 0.5 toward (1, 0, 0): dst = (0.7, 0.125, 0.05), src = (0.65, 0.1, 0.05); out = src * dst + dst * 0.8
    const fogged = retailDetailColor([0.8, 0.5, 0.2], [0.5, 0.5, 0.5], 0, 0.5, [1, 0, 0], d, 0, 0);
    expect(fogged[0]).toBeCloseTo(Math.min(1, 0.65 * 0.7 + 0.7 * 0.8), 12); // 1.015 clamps to 1
    expect(fogged[1]).toBeCloseTo(0.1 * 0.125 + 0.125 * 0.8, 12);
    expect(fogged[2]).toBeCloseTo(0.05 * 0.05 + 0.05 * 0.8, 12);
    // fully fogged: dst = src = the fog colour: out = fog * fog + fog * (1 - a), not the fog colour itself (retail fogs the second draw's source too)
    const full = retailDetailColor([0.8, 0.5, 0.2], [0.5, 0.5, 0.5], 0, 1, [0.5, 0.5, 0.5], d, 0, 0);
    expect(full[0]).toBeCloseTo(0.25 + 0.4, 12);
    // alpha-tested subset (pass 1): detail alpha 0.2 against a reference of 0.3 fails the second draw's test -> the base pixel; against 0.2 it passes (>=)
    const base = [0.4, 0.25, 0.1];
    const failed = retailDetailColor([0.8, 0.5, 0.2], [0.5, 0.5, 0.5], 0, 0, [0, 0, 0], d, 0.3, 1);
    for (let c = 0; c < 3; c++) expect(failed[c]).toBeCloseTo(base[c], 12);
    const passed = retailDetailColor([0.8, 0.5, 0.2], [0.5, 0.5, 0.5], 0, 0, [0, 0, 0], d, 0.2 - 1e-9, 1);
    expect(passed[0]).toBeCloseTo(0.44, 12);
    // the opaque pass has no test: the same reference does nothing there
    const opaque = retailDetailColor([0.8, 0.5, 0.2], [0.5, 0.5, 0.5], 0, 0, [0, 0, 0], d, 0.3, 0);
    expect(opaque[0]).toBeCloseTo(0.44, 12);
    // emissive lifts the clamped light before both factors: light 0.4 + 0.3 = 0.7 -> dst = texel * 0.7
    const emi = retailDetailColor([1, 1, 1], [0.4, 0.4, 0.4], 0.3, 0, [0, 0, 0], d, 0, 0);
    expect(emi[0]).toBeCloseTo(0.42 * 0.7 + 0.7 * 0.8, 12);
  });
});

describe('acgl2 detail textures: the fold against an independent emulation of retail\'s two draws', () => {
  // The emulation follows the fixed-function pipeline the decomp describes, step by step, and shares NO code with `retailDetailColor` or the GLSL:
  //   draw 1 (SetSurface @ 0059c4d0): stage 0 MODULATE(texture, diffuse), fog on the colour, blend ONE / ZERO (opaque) into the framebuffer.
  //   draw 2 (RenderMeshSubset @ 0059ca10 + SetDetailSurfaceInternal @ 006b6280): stage 0 MODULATE(detail, diffuse) for colour and alpha, fog on the colour,
  //     alpha test GREATEREQUAL ref when the subset is alpha-tested, blend SRCBLEND DESTCOLOR (9) / DESTBLEND INVSRCALPHA (6), LESSEQUAL depth (passes).
  // Blend mode numbers are the decomp's BlendMode enum (1 ZERO, 2 ONE, 6 INVSRCALPHA, 9 DESTCOLOR).
  type C3 = [number, number, number];
  const sat = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
  const fogTo = (c: C3, fogColor: C3, f: number): C3 => [0, 1, 2].map((i) => c[i] * (1 - f) + fogColor[i] * f) as C3; // D3D linear fog: lerp(fogColor, colour, 1 - f)
  function factor(mode: number, src: C3, srcA: number, dst: C3): C3 {
    switch (mode) {
      case 1: return [0, 0, 0];
      case 2: return [1, 1, 1];
      case 6: return [1 - srcA, 1 - srcA, 1 - srcA];
      case 9: return [dst[0], dst[1], dst[2]];
      default: throw new Error(`blend mode ${mode}`);
    }
  }
  function emulate(texel: C3, light: C3, emissive: number, fog: number, fogColor: C3, detail: [number, number, number, number], alphaTestRef: number | null): C3 {
    const diffuse = light.map((v) => sat(v + emissive)) as C3;                     // lit vertex colour, emissive included, saturated
    // draw 1
    const base = fogTo(texel.map((t, i) => sat(t * diffuse[i])) as C3, fogColor, fog);
    let fb: C3 = base;                                                             // ONE / ZERO: the framebuffer becomes the fogged base colour
    // draw 2
    const src = fogTo([0, 1, 2].map((i) => sat(detail[i] * diffuse[i])) as C3, fogColor, fog);
    const srcA = sat(detail[3] * 1);                                               // diffuse alpha is 1
    if (alphaTestRef !== null && !(detail[3] >= alphaTestRef)) return fb;          // the pixel fails the second draw's alpha test: nothing is blended
    const sf = factor(9, src, srcA, fb), df = factor(6, src, srcA, fb);
    fb = [0, 1, 2].map((i) => sat(src[i] * sf[i] + fb[i] * df[i])) as C3;
    return fb;
  }
  // A fixed LCG, not Math.random (the gameplay-random scan reads this tree).
  let seed = 987654;
  const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

  it('retailDetailColor equals the emulated two draws over 1500 random pixels: opaque and alpha-tested, fogged and not, emissive on and off', () => {
    let tested = 0, failedTest = 0;
    for (let i = 0; i < 1500; i++) {
      const texel: C3 = [rnd(), rnd(), rnd()], light: C3 = [rnd(), rnd(), rnd()], fogColor: C3 = [rnd(), rnd(), rnd()];
      const d: [number, number, number, number] = [rnd(), rnd(), rnd(), rnd()];
      const emissive = i % 3 === 0 ? rnd() * 0.5 : 0, fog = i % 2 === 0 ? 0 : rnd();
      const clip = i % 5 === 0, ref = 0.2 + rnd() * 0.5;
      const want = emulate(texel, light, emissive, fog, fogColor, d, clip ? ref : null);
      const got = retailDetailColor(texel, light, emissive, fog, fogColor, d, ref, clip ? 1 : 0);
      for (let c = 0; c < 3; c++) expect(got[c], `pixel ${i} channel ${c}`).toBeCloseTo(want[c], 12);
      if (clip) { tested++; if (!(d[3] >= ref)) failedTest++; }
    }
    expect(tested).toBeGreaterThan(200);
    expect(failedTest).toBeGreaterThan(30); // the alpha-test rejection branch was exercised, not just the pass branch
  });

  it('golden: hand-derived from the emulation steps for one fogged, alpha-tested pixel, and the framebuffer is returned unchanged when the test fails', () => {
    // texel (0.6, 0.4, 0.2), light 0.5 + emissive 0.1 -> diffuse 0.6; base = (0.36, 0.24, 0.12); fog 0.25 toward (1, 1, 1): fb = (0.52, 0.43, 0.34)
    // detail (0.5, 0.25, 0.75, a 0.8): src = (0.3, 0.15, 0.45) fogged = (0.475, 0.3625, 0.5875); out = src * fb + fb * (1 - 0.8)
    const out = emulate([0.6, 0.4, 0.2], [0.5, 0.5, 0.5], 0.1, 0.25, [1, 1, 1], [0.5, 0.25, 0.75, 0.8], 0.5);
    expect(out[0]).toBeCloseTo(0.475 * 0.52 + 0.52 * 0.2, 12);
    expect(out[1]).toBeCloseTo(0.3625 * 0.43 + 0.43 * 0.2, 12);
    expect(out[2]).toBeCloseTo(0.5875 * 0.34 + 0.34 * 0.2, 12);
    expect(out[0]).toBeCloseTo(0.351, 6); // the number itself, so a wrong emulation step cannot hide behind both sides sharing it
    const rejected = emulate([0.6, 0.4, 0.2], [0.5, 0.5, 0.5], 0.1, 0.25, [1, 1, 1], [0.5, 0.25, 0.75, 0.4], 0.5);
    expect(rejected[0]).toBeCloseTo(0.52, 12);
    expect(retailDetailColor([0.6, 0.4, 0.2], [0.5, 0.5, 0.5], 0.1, 0.25, [1, 1, 1], [0.5, 0.25, 0.75, 0.4], 0.5, 1)[0]).toBeCloseTo(0.52, 12);
  });
});
