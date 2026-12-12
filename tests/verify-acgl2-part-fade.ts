/**
 * @ac/acgl2 per-part translucency and luminosity (A4.0). Pins, against the retail rules in packages/acgl2/src/world/PartFade.ts (CPhysicsPart::SetTranslucency
 * @ 0050e670, CMaterial::SetTranslucencySimple @ 005396f0, D3DPolyRender::DrawMesh @ 0059d4a0, SetSurface @ 0059c4d0, RenderMeshSubset @ 0059ca10):
 *   - the pure rules (flag bits, material alpha, the emissive choice) with values hand-derived from those functions, and the shipped GLSL helper run
 *     numerically against the same table;
 *   - what the draw-list fill RECEIVES for a faded part: which list each batch row goes to and with which pipeline, in the landscape walk and in the
 *     env-cell walk, and that a part at translucency 1 draws nothing and does not count as drawn;
 *   - what the shader receives: the part row's texel 3 (z = translucency, w = luminosity) after the API calls, before and after the first pose;
 *   - agreement with the three.js client's own part fade (ObjectTranslucency.setPartTranslucency) for the same inputs: visible or not, material opacity,
 *     depth write, alpha test and blend factors, per authored surface kind.
 * Pixels are tools/acgl2-gl-smoke.ts (the `part fade` scenarios); the allocation probe is tests/verify-acgl2-part-fade-alloc.ts.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { classifySurface, SURFACE_ALPHA, SURFACE_CLIP, SURFACE_IMMEDIATE } from '../packages/world-geom/src/index.js';
import {
  PART_FADED, PART_UNDRAWN, PIPE_CELL, PIPE_CELL_ALPHA, PIPE_CELL_CLIP, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, REC_INTS,
  emissiveOf, fadeBitsOf, fadedPipeline, partAlphaOf, ServerObjects, type ServerObjectLib,
} from '../packages/acgl2/src/index.js';
import { GLSL_PART_ALPHA, GLSL_PART_EMISSIVE } from '../packages/acgl2/src/shaders/common.js';
import { meshFragment, meshVertex } from '../packages/acgl2/src/shaders/mesh.js';
import { cellFragment } from '../packages/acgl2/src/shaders/cell.js';
import { setPartTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { addChain, addMesh, blockId, frame, makeRec, rig, matrix, type Rig } from './_harness/acgl2WorldRig.ts';
import { glslFunction } from './_harness/glslEval.ts';

const cellId = (bx: number, by: number, c: number): number => ((bx << 24) | (by << 16) | c) >>> 0;
const PARAMS = { partsPerRow: 256, surfacesPerRow: 512 };

/** Records of a list as [pipeline, bucket, part, slot, first, count] rows. */
function rows(list: Int32Array, n: number): number[][] {
  const out: number[][] = [];
  for (let k = 0; k < n; k++) out.push(Array.from(list.subarray(k * REC_INTS, k * REC_INTS + REC_INTS)));
  return out;
}
const pipelinesOf = (r: number[][]): number[] => r.map((x) => x[0]);

describe('part fade: the retail rules as pure functions', () => {
  it('flag bits: CPhysicsPart::SetTranslucency at 1 sets the no-draw bit; has_alpha is "1 - t < 1" in single precision', () => {
    expect(fadeBitsOf(0)).toBe(0);
    expect(fadeBitsOf(1e-9)).toBe(0); // Math.fround(1 - 1e-9) === 1: CheckAlphaValues @ 005396a0 sees 1.0 in all four alphas, so has_alpha stays 0
    expect(fadeBitsOf(1e-4)).toBe(PART_FADED);
    expect(fadeBitsOf(0.5)).toBe(PART_FADED);
    expect(fadeBitsOf(0.999999)).toBe(PART_FADED);
    expect(fadeBitsOf(1)).toBe(PART_UNDRAWN);
    expect(fadeBitsOf(1.5)).toBe(PART_UNDRAWN);
  });

  it('material alpha is the single-precision 1 - t that SetTranslucencySimple stores', () => {
    expect(partAlphaOf(0)).toBe(1);
    expect(partAlphaOf(0.5)).toBe(0.5);
    expect(partAlphaOf(0.3)).toBe(Math.fround(0.7));
    expect(partAlphaOf(1)).toBe(0);
  });

  it('the shader\'s part alpha term (the shipped GLSL partAlpha, evaluated) is 1 - t, equal to partAlphaOf to single precision', () => {
    const alpha = glslFunction(GLSL_PART_ALPHA) as (t: number) => number;
    for (const t of [0, 0.25, 0.5, 0.3, 0.9, 1]) {
      expect(alpha(t), `t ${t}`).toBeCloseTo(partAlphaOf(t), 6);
      expect(alpha(t), `t ${t}`).toBeCloseTo(1 - t, 12);
    }
    expect(alpha(0.5) * 0.8).toBeCloseTo(0.4, 12); // texel alpha 0.8 under part translucency 0.5: the product the fragment writes
  });

  it('emissive: a surface with luminosity above 0 wins over the part; the part is used otherwise; -1 is no material (0)', () => {
    // (surface, part) -> RenderMeshSubset @ 0059ca10: `0 < surface.luminosity` overwrites the material's Emissive.rgb for that subset
    const table: Array<[number, number, number]> = [
      [0, -1, 0], [0, 0, 0], [0, 0.5, 0.5], [0, 1, 1],
      [0.25, -1, 0.25], [0.25, 0, 0.25], [0.25, 0.5, 0.25], [0.25, 1, 0.25],
      [1, 0.5, 1],
    ];
    const glsl = glslFunction(GLSL_PART_EMISSIVE);
    for (const [s, p, want] of table) {
      expect(emissiveOf(s, p), `ts (${s}, ${p})`).toBe(want);
      expect(glsl(s, p), `glsl (${s}, ${p})`).toBe(want);
    }
  });

  it('the shaders read the part texel the way PartFade says: mesh and cell carry v_part and call partEmissive; alpha takes (1 - z)', () => {
    const mv = meshVertex(PARAMS), mf = meshFragment(PARAMS), cf = cellFragment(PARAMS);
    expect(mv).toContain('v_part = g_partMeta.zw');
    for (const f of [mf, cf]) {
      expect(f).toContain('float partEmissive(');
      expect(f).toContain('partEmissive(s0.w, v_part.y)');
      expect(f.replace(/\s+/g, ' ')).toContain('texel.a * (1.0 - s1.x) * partAlpha(v_part.x)');
    }
    expect(mf).not.toContain('v_part.y >= 0.0'); // the old "part overrides the surface" rule
    expect(cf).not.toContain('v_part.y >= 0.0');
  });

  it('fadedPipeline: opaque and clip rows become the plain alpha blend (mesh and cell); every other pipeline keeps its own blend', () => {
    expect(fadedPipeline(PIPE_MESH_OPAQUE)).toBe(PIPE_MESH_ALPHA);
    expect(fadedPipeline(PIPE_MESH_CLIP)).toBe(PIPE_MESH_ALPHA);
    expect(fadedPipeline(PIPE_CELL)).toBe(PIPE_CELL_ALPHA);
    expect(fadedPipeline(PIPE_MESH_ALPHA)).toBe(PIPE_MESH_ALPHA);
    expect(fadedPipeline(PIPE_MESH_ALPHA_ADD)).toBe(PIPE_MESH_ALPHA_ADD);
  });

  it('the list a faded row goes to is world-geom classifySurface with materialHasAlpha (DrawMesh @ 0059d4a0, s_AlphaDelayMask 14)', () => {
    const base = { alphaDelayMask: 14, multiPassAlpha: false, immediateMode: false, detailSurfaceActive: false };
    // masks: 0 opaque, 2 alpha, 4 translucent, 8 clip (ConstructMesh's isStippledOrAlphaedMask tags)
    expect(classifySurface(0, { ...base, materialHasAlpha: false })).toBe(SURFACE_IMMEDIATE);
    expect(classifySurface(0, { ...base, materialHasAlpha: true })).toBe(SURFACE_ALPHA); // opaque row of a faded part -> alpha list
    expect(classifySurface(8, { ...base, materialHasAlpha: true })).toBe(SURFACE_CLIP); // clip row stays in the clip list
    expect(classifySurface(2, { ...base, materialHasAlpha: true })).toBe(SURFACE_ALPHA);
    expect(classifySurface(4, { ...base, materialHasAlpha: true })).toBe(SURFACE_ALPHA);
  });
});

/** An object of one chain whose mesh has an opaque, a clip and an alpha batch, plus a second part. Returns the rig, the handle and the rows. */
function scene(): { r: Rig; h: number; first: number; chain: number } {
  const r = rig();
  r.w.addBlock(blockId(0, 0));
  const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { radius: 3 })]);
  const h = r.w.dyn!.addObject(makeRec(7, [chain, chain], { indices: [4, 9] })); // Setup part indices 4 and 9, rows first and first + 1
  const o = { first: -1, count: -1 };
  expect(r.w.dyn!.rowsOf(h, o)).toBe(true);
  return { r, h, first: o.first, chain };
}

const cam = frame([50, 5, -30]);
const partRows = (r: Rig, part: number): number[][] => [...rows(r.w.opaqueList, r.w.opaqueCount), ...rows(r.w.alphaList, r.w.alphaCount)].filter((x) => x[2] === part);

describe('part fade: what the draw-list fill receives (landscape walk)', () => {
  it('an unfaded part: opaque and clip rows in the op list with their own pipelines, the alpha row in the alpha list', () => {
    const { r, h, first } = scene();
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    r.w.cull(cam);
    expect(pipelinesOf(rows(r.w.opaqueList, r.w.opaqueCount).filter((x) => x[2] === first))).toEqual([PIPE_MESH_OPAQUE, PIPE_MESH_CLIP]);
    expect(pipelinesOf(rows(r.w.alphaList, r.w.alphaCount).filter((x) => x[2] === first))).toEqual([PIPE_MESH_ALPHA]);
    expect(r.w.flags[first] & (PART_FADED | PART_UNDRAWN)).toBe(0);
  });

  it('a faded part: the opaque row moves to the alpha list, the clip row stays in the clip segment as the alpha pipeline, the alpha row is unchanged', () => {
    const { r, h, first } = scene();
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    expect(r.w.dyn!.setPartTranslucency(h, 4, 0.5)).toBe(true);
    r.w.cull(cam);
    expect(r.w.flags[first] & PART_FADED).toBe(PART_FADED);
    const op = rows(r.w.opaqueList, r.w.opaqueCount).filter((x) => x[2] === first);
    const al = rows(r.w.alphaList, r.w.alphaCount).filter((x) => x[2] === first);
    expect(pipelinesOf(op)).toEqual([PIPE_MESH_ALPHA]); // the clip batch, drawn with the alpha state: no test, no depth write
    expect(pipelinesOf(al).sort()).toEqual([PIPE_MESH_ALPHA, PIPE_MESH_ALPHA]); // the opaque batch and the alpha batch
    expect(new Set([...op, ...al].map((x) => x[4])).size).toBe(3); // three distinct batches (first-index values differ per triangle): none lost, none doubled
    // the clip row keeps the clip segment's place: after the opaque rows of the sibling part (an opaque row has a lower rank), not before them
    const order = rows(r.w.opaqueList, r.w.opaqueCount);
    const clipAt = order.findIndex((x) => x[2] === first), opaqueAt = order.findIndex((x) => x[2] === first + 1 && x[0] === PIPE_MESH_OPAQUE);
    expect(opaqueAt).toBeGreaterThanOrEqual(0);
    expect(clipAt).toBeGreaterThan(opaqueAt);
    // the sibling part (Setup index 9) is not faded
    expect(pipelinesOf(partRows(r, first + 1)).sort()).toEqual([PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA].sort());
  });

  it('translucency 1: nothing is drawn for the part and it is not counted as drawn; back below 1 it returns', () => {
    const { r, h, first } = scene();
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    r.w.dyn!.setPartTranslucency(h, -1, 1);
    r.w.cull(cam);
    expect(partRows(r, first)).toEqual([]);
    expect(partRows(r, first + 1)).toEqual([]);
    expect(r.w.stats.partsDrawn).toBe(0);
    expect(r.w.dyn!.drawnLastFrameOf(h)).toBe(true); // visibility, not "emitted a record": a host that skips the animation of an undrawn object must still tick a fade-in from t = 1
    r.w.dyn!.setPartTranslucency(h, 4, 0.25);
    r.w.cull(cam);
    expect(partRows(r, first).length).toBe(3);
    expect(partRows(r, first + 1)).toEqual([]);
    expect(r.w.stats.partsDrawn).toBe(1);
    expect(r.w.dyn!.drawnLastFrameOf(h)).toBe(true);
    r.w.dyn!.setPartTranslucency(h, -1, 0);
    r.w.cull(cam);
    expect(r.w.stats.partsDrawn).toBe(2);
    expect(r.w.flags[first] & (PART_FADED | PART_UNDRAWN)).toBe(0);
  });

  it('a tiny translucency that leaves 1 - t at 1.0 in single precision is NOT faded (has_alpha stays 0), as in retail', () => {
    const { r, h, first } = scene();
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    r.w.dyn!.setPartTranslucency(h, 4, 1e-9);
    r.w.cull(cam);
    expect(pipelinesOf(rows(r.w.opaqueList, r.w.opaqueCount).filter((x) => x[2] === first))).toEqual([PIPE_MESH_OPAQUE, PIPE_MESH_CLIP]);
  });
});

describe('part fade: what the draw-list fill receives (env-cell walk)', () => {
  it('a faded part in a drawn cell: the opaque row goes to the alpha list and the clip row to the cell clip segment, both as PIPE_CELL_ALPHA; undrawn at 1', () => {
    const r = rig();
    const slot = r.w.ensureCellBlock(blockId(3, 3));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { radius: 2 })]);
    const A = cellId(3, 3, 0x0100);
    expect(r.w.openCell(A, slot)).toBe(true);
    const h = r.w.dyn!.addObject(makeRec(8, [chain]));
    r.w.dyn!.setObjectPose(h, matrix(3 * 192 + 6, 0, 3 * 192 + 6), null, [A]);
    r.w.setCellDraw(1, false, [A], 1);
    const f = frame([3 * 192 + 6, 5, 3 * 192 - 30]);
    const split = (): { op: number[]; al: number[] } => ({ op: pipelinesOf(rows(r.w.opaqueList, r.w.opaqueCount).filter((x) => x[2] === 0)), al: pipelinesOf(rows(r.w.alphaList, r.w.alphaCount).filter((x) => x[2] === 0)) });
    r.w.cull(f);
    expect(split()).toEqual({ op: [PIPE_CELL, PIPE_CELL_CLIP], al: [PIPE_CELL_ALPHA] }); // control: the unfaded part, same walk
    r.w.dyn!.setPartTranslucency(h, -1, 0.5);
    r.w.cull(f);
    expect(split()).toEqual({ op: [PIPE_CELL_ALPHA], al: [PIPE_CELL_ALPHA, PIPE_CELL_ALPHA] });
    r.w.dyn!.setPartTranslucency(h, -1, 1);
    r.w.cull(f);
    expect(split()).toEqual({ op: [], al: [] });
    expect(r.w.stats.partsDrawn).toBe(0);
  });
});

describe('part fade: what the shader receives (part row texel 3)', () => {
  it('z = translucency and w = luminosity, written after the first pose when they were set before it, and rewritten in place when changed', () => {
    const { r, h, first } = scene();
    const sh = (): Float32Array => r.a.parts!.tex.shadow;
    r.w.dyn!.setPartTranslucency(h, 4, 0.5); r.w.dyn!.setPartLuminosity(h, 4, 0.75); // before the object has ever been posed: nothing to write yet
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    expect([sh()[first * 16 + 14], sh()[first * 16 + 15]]).toEqual([0.5, 0.75]);
    expect([sh()[(first + 1) * 16 + 14], sh()[(first + 1) * 16 + 15]]).toEqual([0, -1]); // the other part keeps the defaults
    r.a.parts!.tex.resetFrameStats();
    r.w.dyn!.setPartTranslucency(h, -1, 0.25);
    expect([sh()[first * 16 + 14], sh()[(first + 1) * 16 + 14]]).toEqual([0.25, 0.25]);
    r.w.dyn!.setPartLuminosity(h, 4, -5); // a negative value clears it
    expect(sh()[first * 16 + 15]).toBe(-1);
    r.w.dyn!.setObjectPose(h, matrix(51, 0, 50)); // a move keeps them
    expect([sh()[first * 16 + 14], sh()[first * 16 + 15]]).toEqual([0.25, -1]);
  });

  it('a removed object frees the values: the next object in the same rows starts at the defaults', () => {
    const { r, h, first, chain } = scene();
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    r.w.dyn!.setPartTranslucency(h, -1, 1); r.w.dyn!.setPartLuminosity(h, -1, 1);
    expect(r.w.dyn!.removeObject(h)).toBe(true);
    const h2 = r.w.dyn!.addObject(makeRec(9, [chain, chain]));
    r.w.dyn!.setObjectPose(h2, matrix(50, 0, 50));
    const sh = r.a.parts!.tex.shadow;
    expect([sh[first * 16 + 14], sh[first * 16 + 15], r.w.flags[first] & (PART_FADED | PART_UNDRAWN)]).toEqual([0, -1, 0]);
  });

  it('addressing: a Setup part index, -1 for all; an unknown part, a dead handle and NaN are refused', () => {
    const { r, h } = scene();
    const dyn = r.w.dyn!;
    expect(dyn.setPartTranslucency(h, 0, 0.5)).toBe(false); // Setup indices are 4 and 9; the position 0 is not one
    expect(dyn.setPartTranslucency(h, 9, 0.5)).toBe(true);
    expect([dyn.partTranslucencyOf(h, 4), dyn.partTranslucencyOf(h, 9)]).toEqual([0, 0.5]);
    expect(dyn.setPartTranslucency(h, 4, NaN)).toBe(false);
    expect(dyn.setPartTranslucency(h, 4, 7)).toBe(true); // clamped to 1
    expect(dyn.partTranslucencyOf(h, 4)).toBe(1);
    expect(dyn.setPartLuminosity(h, 4, 3)).toBe(true);
    expect(dyn.partLuminosityOf(h, 4)).toBe(1);
    dyn.removeObject(h);
    expect(dyn.setPartTranslucency(h, -1, 0.5)).toBe(false);
    expect(Number.isNaN(dyn.partTranslucencyOf(h, 4))).toBe(true);
  });

  it('the server-objects layer forwards to the band: setTranslucency / setLuminosity by handle', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const rec = makeRec(11, [chain]);
    const lib = {
      setupOf: () => ({ parts: [0x01000001], placementFrames: new Map([[0x65, { frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }], hooks: [] }]]), defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map() }),
      objectFor: () => rec, objectForParts: () => rec,
    } as unknown as ServerObjectLib;
    const so = new ServerObjects(r.w.dyn!, lib);
    const h = so.create({ setupId: 0x02000001 });
    expect(h).toBeGreaterThanOrEqual(0);
    expect(so.setTranslucency(h, -1, 0.5)).toBe(true);
    expect(so.setLuminosity(h, 0, 0.5)).toBe(true);
    expect(so.setTranslucency(h + 1000, -1, 0.5)).toBe(false);
    so.setPose(h, matrix(50, 0, 50));
    const sh = r.a.parts!.tex.shadow;
    expect([sh[14], sh[15]]).toEqual([0.5, 0.5]);
  });
});

describe('part fade: agreement with the three.js client (ObjectTranslucency.setPartTranslucency)', () => {
  /** An authored surface kind: the three material and the acgl2 batch pipeline it corresponds to. */
  const KINDS: Array<{ name: string; make: () => THREE.MeshLambertMaterial; pipeline: number; blending: THREE.Blending }> = [
    { name: 'opaque', make: () => new THREE.MeshLambertMaterial(), pipeline: PIPE_MESH_OPAQUE, blending: THREE.NormalBlending },
    { name: 'clip (alpha test)', make: () => new THREE.MeshLambertMaterial({ alphaTest: 0.5 }), pipeline: PIPE_MESH_CLIP, blending: THREE.NormalBlending },
    { name: 'alpha blend', make: () => new THREE.MeshLambertMaterial({ transparent: true, opacity: 0.6 }), pipeline: PIPE_MESH_ALPHA, blending: THREE.NormalBlending },
    { name: 'additive', make: () => new THREE.MeshLambertMaterial({ transparent: true, blending: THREE.AdditiveBlending }), pipeline: PIPE_MESH_ALPHA_ADD, blending: THREE.AdditiveBlending },
  ];

  it.each([0.25, 0.5, 0.9])('t = %f: depth write off, alpha test off, the same blend factors, opacity = authored x (1 - t)', (t) => {
    for (const k of KINDS) {
      const part = new THREE.Group(); part.name = 'part_0';
      const mat = k.make();
      const authoredOpacity = mat.opacity;
      part.add(new THREE.Mesh(new THREE.BufferGeometry(), mat));
      const root = new THREE.Group(); root.add(part);
      setPartTranslucency(part, t);
      const m = (part.children[0] as THREE.Mesh).material as THREE.MeshLambertMaterial;
      // three: the faded part's material
      expect(m.depthWrite, k.name).toBe(false);
      expect(m.alphaTest, k.name).toBe(0);
      expect(m.transparent, k.name).toBe(true);
      expect(m.blending, k.name).toBe(k.blending);
      expect(m.opacity, k.name).toBeCloseTo(authoredOpacity * partAlphaOf(t), 6);
      // acgl2: the pipeline the faded row draws with is the alpha pipeline of the same blend (its table entry has no depth write, no test, that blend)
      const p = fadedPipeline(k.pipeline);
      expect(p, k.name).toBe(k.blending === THREE.AdditiveBlending ? PIPE_MESH_ALPHA_ADD : PIPE_MESH_ALPHA);
    }
  });

  it('t = 1: three does not draw the part; acgl2 flags it undrawn. t = 0: three restores the authored material; acgl2 has no flag', () => {
    const part = new THREE.Group(); part.name = 'part_0';
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial());
    part.add(mesh);
    new THREE.Group().add(part);
    setPartTranslucency(part, 1);
    expect(mesh.visible).toBe(false);
    expect(fadeBitsOf(1)).toBe(PART_UNDRAWN);
    setPartTranslucency(part, 0);
    expect(mesh.visible).toBe(true);
    expect(fadeBitsOf(0)).toBe(0);
  });
});
