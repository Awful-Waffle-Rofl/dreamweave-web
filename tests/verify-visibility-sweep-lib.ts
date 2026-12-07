/**
 * tools/lib/visibility-sweep-lib.ts: the page-side staged census (pre-pass ordering, the reason ladder, the controls, the pixel controls) and the
 * Node-side aggregation, pose selection and control judging.
 *
 * The page source runs UNCHANGED against a real THREE.WebGLRenderer on the stub context with a depth model behind it (tests/_harness/depthModelGl.ts):
 * three decides the draw order and turns the sweep's material changes into depthFunc / depthMask / colorMask calls, the model tests every draw against
 * a depth buffer with those calls and answers the occlusion queries. Only rasterisation is modelled. The real-GPU behaviour is checked by the live
 * run's per-pose controls (an opaque depth-writer pair, a back-face pair, the census's own controls).
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createDepthModelRig, type DepthModelRig, type DrawModel } from './_harness/depthModelGl.ts';
import {
  REASON, REASON_SRC, SWEEP_PAGE_SRC, SUBSYSTEM_SRC, judgeControls, judgePixel,
  type ControlRead, type SweepCapture,
} from '../tools/lib/visibility-sweep-lib.ts';

interface Api { capture(seq?: number): Promise<SweepCapture>; candidates(spec: unknown): unknown; dispose(): void; state: Record<string, unknown> }
type Install = (renderer: unknown, scene: unknown, next: () => Promise<void>, subsystemSrc: string, reasonSrc: string, options: unknown, deps: unknown) => Promise<Api>;
const compile = (src: string): Install => new Function(`return (${src})`)() as Install;

async function setup(rig: DepthModelRig, opts: Record<string, unknown> = {}, pageSrc = SWEEP_PAGE_SRC, reasonSrc = REASON_SRC): Promise<Api> {
  return compile(pageSrc)(rig.renderer, rig.scene, () => rig.frame(), SUBSYSTEM_SRC, reasonSrc, { shadowFrames: 1, pixel: false, ...opts }, { RenderTarget: THREE.WebGLRenderTarget });
}

interface Seen { code: number; naive: number; flags: number }
const byName = (cap: SweepCapture): Map<string, Seen> => {
  const m = new Map<string, Seen>();
  for (const r of cap.round.rows) m.set(cap.newObjects[r[0]].n, { code: r[2], naive: r[4], flags: r[3] });
  return m;
};

const mut = (src: string, from: string, to: string): string => {
  const n = src.split(from).length - 1;
  if (n !== 1) throw new Error(`mutation target must occur exactly once, found ${n}: ${from.slice(0, 60)}`);
  return src.replace(from, to);
};

/** Object A drawn BEFORE its fully covering occluder B (renderOrder), both at the same pixels. */
function coveredBehindOccluder(rig: DepthModelRig): void {
  rig.mesh('server_1_A', { depth: 0.5 }, 1);
  rig.mesh('server_2_B', { depth: 0.2 }, 2);
}

describe('the depth pre-pass: an object drawn before its occluder', () => {
  it('reads 0 in the final image with the pre-pass, and the old per-draw census method (stage N) read it as visible', async () => {
    const rig = createDepthModelRig();
    coveredBehindOccluder(rig);
    const api = await setup(rig);
    const seen = byName(await api.capture());
    expect(seen.get('server_1_A')!.naive, 'naive (the old census): A was drawn first, the buffer was empty').toBe(1);
    expect(seen.get('server_1_A')!.code, 'final image: A is hidden by B').toBe(REASON.objects);
    expect(seen.get('server_2_B')!.code).toBe(REASON.visible);
    expect(seen.get('server_2_B')!.naive).toBe(1);
    api.dispose();
  });

  it('depth-writes every opaque draw (colour off) before the first final-stage query, and queries with depthWrite off and depthFunc EQUAL', async () => {
    const rig = createDepthModelRig();
    coveredBehindOccluder(rig);
    const api = await setup(rig);
    await api.capture();
    const eq = rig.draws.filter((d) => d.inQuery && d.depthFunc === 'EQUAL' && d.name.startsWith('server_'));
    expect(eq.map((d) => d.name).sort()).toEqual(['server_1_A', 'server_2_B']);
    for (const d of eq) { expect(d.depthMask, `${d.name} query depth write`).toBe(false); expect(d.colorMask, `${d.name} query colour write`).toBe(false); }
    const firstEq = rig.draws.indexOf(eq[0]);
    // the pre-pass: out of any query, depth on, colour off, and it comes before the first EQUAL query for BOTH objects
    const pre = rig.draws.map((d, i) => ({ d, i })).filter(({ d, i }) => i < firstEq && !d.inQuery && d.depthMask && !d.colorMask && (d.name === 'server_1_A' || d.name === 'server_2_B'));
    expect(pre.map((p) => p.d.name).sort()).toContain('server_1_A');
    expect(pre.map((p) => p.d.name).sort()).toContain('server_2_B');
    api.dispose();
  });

  it('transparent, alphaTest and alpha-to-coverage draws write no pre-pass depth: they do not hide what is behind them, and are tested against the opaque depth as-is', async () => {
    const rig = createDepthModelRig();
    rig.mesh('server_1_opaque', { depth: 0.5 }, 1);
    rig.mesh('server_2_glass', { depth: 0.1 }, 2, new THREE.MeshBasicMaterial({ transparent: true, depthWrite: true }));
    rig.mesh('server_3_cutout', { depth: 0.05 }, 3, new THREE.MeshBasicMaterial({ alphaTest: 0.5 }));
    rig.mesh('server_4_a2c', { depth: 0.04 }, 4, new THREE.MeshBasicMaterial({ alphaToCoverage: true }));
    const api = await setup(rig);
    const seen = byName(await api.capture());
    expect(seen.get('server_1_opaque')!.code, 'the opaque draw is not hidden by draws that write no pre-pass depth').toBe(REASON.visible);
    for (const n of ['server_2_glass', 'server_3_cutout', 'server_4_a2c']) expect(seen.get(n)!.code, n).toBe(REASON.visible);
    // none of them is an equal-depth candidate
    expect(rig.draws.filter((d) => d.inQuery && d.depthFunc === 'EQUAL' && d.name.startsWith('server_')).map((d) => d.name)).toEqual(['server_1_opaque']);
    api.dispose();
  });

  it('MUTATION: with the pre-pass removed the final stage reads the wrong thing (the tests above would fail)', async () => {
    const noPrepass = (src: string): string => mut(src, "if (d.elig) run(m, false, true, undefined, undefined, camera, scene, geometry, ob, group);\n      else if (d.sw) run(m, false, m.depthWrite, undefined, undefined, camera, scene, geometry, ob, group);\n    } else if (mode === 'FQ')", "if (false) run(m, false, true, undefined, undefined, camera, scene, geometry, ob, group);\n      else if (d.sw) run(m, false, m.depthWrite, undefined, undefined, camera, scene, geometry, ob, group);\n    } else if (mode === 'FQ')");
    // (1) EQUAL against an empty buffer: even the occluder reads 0, so the occluder-is-visible assertion fails
    const rig1 = createDepthModelRig();
    coveredBehindOccluder(rig1);
    const api1 = await setup(rig1, {}, noPrepass(SWEEP_PAGE_SRC));
    const s1 = byName(await api1.capture());
    expect(s1.get('server_2_B')!.code, 'mutant 1: the nearest draw reads 0').not.toBe(REASON.visible);
    api1.dispose();
    // (2) no pre-pass and no EQUAL either: this is the old census, and the covered draw samples
    const rig2 = createDepthModelRig();
    coveredBehindOccluder(rig2);
    const src2 = mut(noPrepass(SWEEP_PAGE_SRC), "queried(d, 'f', false, d.elig ? EQUAL : undefined, undefined, camera, scene, geometry, group);", "queried(d, 'f', false, undefined, undefined, camera, scene, geometry, group);");
    const api2 = await setup(rig2, {}, src2);
    const s2 = byName(await api2.capture());
    expect(s2.get('server_1_A')!.code, 'mutant 2: the covered draw is classified visible, the old census answer').toBe(REASON.visible);
    api2.dispose();
  });
});

describe('the reason ladder: one object per bucket', () => {
  function bucketScene(rig: DepthModelRig): void {
    // depth order near to far: vis 0.1, occF 0.2, objF 0.3, bldg 0.4, objE 0.5, terrain 0.6, objD 0.7. renderOrder scrambles the draw order.
    rig.mesh('server_vis', { depth: 0.1 }, 7);
    rig.mesh('server_occ_front', { depth: 0.2 }, 3);
    rig.mesh('server_objf_hidden_by_objects', { depth: 0.3 }, 6);
    rig.mesh('bldginst_5', { depth: 0.4 }, 1);
    rig.mesh('server_obje_hidden_by_building', { depth: 0.5 }, 5);
    rig.mesh('terrainpool', { depth: 0.6 }, 2);
    rig.mesh('server_objd_hidden_by_terrain', { depth: 0.7 }, 4);
    // a: far outside the frustum but submitted (frustumCulled off); b: a speck under a pixel; c: a back face with face culling on
    const a = rig.mesh('server_out_of_frustum', { depth: 0.0, cover: false }); a.position.set(1000, 0, 0); a.frustumCulled = false; a.updateMatrixWorld();
    const b = rig.mesh('server_speck', { depth: 0.0, cover: false }); b.geometry = new THREE.BoxGeometry(0.001, 0.001, 0.001); b.frustumCulled = false;
    rig.mesh('server_back_face', { depth: 0.0, back: true });
  }
  it('names the first stage that reads zero', async () => {
    const rig = createDepthModelRig();
    bucketScene(rig);
    const api = await setup(rig);
    const seen = byName(await api.capture());
    const code = (n: string): number => seen.get(n)!.code;
    expect(code('server_vis')).toBe(REASON.visible);
    expect(code('server_occ_front')).toBe(REASON.objects);
    expect(code('server_objf_hidden_by_objects')).toBe(REASON.objects);
    expect(code('bldginst_5'), 'a building is not tested against buildings; terrain does not hide it').toBe(REASON.objects);
    expect(code('server_obje_hidden_by_building')).toBe(REASON.buildings);
    expect(code('terrainpool'), 'terrain is not tested against terrain').toBe(REASON.objects);
    expect(code('server_objd_hidden_by_terrain')).toBe(REASON.terrain);
    expect(code('server_out_of_frustum')).toBe(REASON.frustum);
    expect(code('server_speck')).toBe(REASON.subpixel);
    expect(code('server_back_face')).toBe(REASON.noRaster);
    api.dispose();
  });

  it('keeps controls out of the rows, counts the codes, and every control reads what it must', async () => {
    const rig = createDepthModelRig();
    bucketScene(rig);
    const api = await setup(rig);
    const cap = await api.capture();
    expect(cap.round.rows.every((r) => !cap.newObjects[r[0]].n.startsWith('vc_control_'))).toBe(true);
    expect(cap.round.codes.reduce((a, b) => a + b, 0)).toBe(cap.round.rows.length);
    expect(judgeControls(cap.round.controls)).toEqual([]);
    expect(cap.round.controls.vc_control_pp_far).toEqual({ n: 1, f: 0, c: 1 });
    expect(cap.round.controls.vc_control_pp_near).toEqual({ n: 1, f: 1, c: 1 });
    expect(cap.round.fidelity.mismatch).toBe(0);
    expect(cap.round.unresolved).toBe(0);
    expect(cap.glErrors).toBe(0);
    api.dispose();
  });

  it('MUTATION: a ladder that tests the buildings stage before the terrain stage mislabels the terrain case', () => {
    const rig = createDepthModelRig();
    bucketScene(rig);
    const swapped = mut(REASON_SRC, '  if (i.t === 0) return 4;\n  if (i.b === 0) return 5;', '  if (i.b === 0) return 5;\n  if (i.t === 0) return 4;');
    return setup(rig, {}, SWEEP_PAGE_SRC, swapped).then(async (api) => {
      const seen = byName(await api.capture());
      // objD is behind terrain AND behind the building: the swapped ladder calls it a building case. The real ladder says terrain (test above).
      expect(seen.get('server_objd_hidden_by_terrain')!.code).toBe(REASON.buildings);
      api.dispose();
    });
  });

  it('MUTATION: dropping the no-raster stage makes the back face read as hidden by objects', async () => {
    const rig = createDepthModelRig();
    bucketScene(rig);
    const dropped = mut(REASON_SRC, '  if (i.c === 0) return 3;\n', '');
    const api = await setup(rig, {}, SWEEP_PAGE_SRC, dropped);
    const seen = byName(await api.capture());
    expect(seen.get('server_back_face')!.code).not.toBe(REASON.noRaster);
    api.dispose();
  });
});

describe('the sweep leaves the renderer as it found it', () => {
  it('restores material state, render and renderBufferDirect, the render target and the info counters; the scene has no control meshes after', async () => {
    const rig = createDepthModelRig();
    const a = rig.mesh('server_1_A', { depth: 0.5 }, 1);
    rig.mesh('server_2_B', { depth: 0.2 }, 2);
    const m = a.material as THREE.MeshBasicMaterial;
    const before = { c: m.colorWrite, w: m.depthWrite, f: m.depthFunc, t: m.depthTest, children: rig.scene.children.length };
    const rbd = rig.renderer.renderBufferDirect, render = rig.renderer.render;
    const api = await setup(rig);
    expect(rig.renderer.render).not.toBe(render);
    await api.capture();
    expect(rig.scene.children.length).toBe(before.children);
    expect({ c: m.colorWrite, w: m.depthWrite, f: m.depthFunc, t: m.depthTest }).toEqual({ c: before.c, w: before.w, f: before.f, t: before.t });
    expect(rig.renderer.getRenderTarget()).toBeNull();
    api.dispose();
    expect(rig.renderer.renderBufferDirect).toBe(rbd);
    expect(rig.renderer.render).toBe(render);
  });

  it('a second capture reports only the objects it has not reported before', async () => {
    const rig = createDepthModelRig();
    rig.mesh('server_1_A', { depth: 0.5 }, 1);
    const api = await setup(rig);
    const first = await api.capture();
    rig.mesh('server_2_late', { depth: 0.2 }, 2);
    const second = await api.capture();
    expect(first.newObjects.some((o) => o.n === 'server_2_late')).toBe(false);
    expect(second.newObjects.map((o) => o.n)).toEqual(expect.arrayContaining(['server_2_late']));
    expect(second.newObjects.some((o) => o.n === 'server_1_A')).toBe(false);
    api.dispose();
  });
});

describe('pixel controls', () => {
  /** The model's colour winner per region, as an image: one pixel per region, the object name folded into a byte. */
  function fakeReadback(rig: DepthModelRig): void {
    const regions = ['c', 'tr', 'br', 'bl'];
    (rig.renderer as unknown as { readRenderTargetPixels: (...a: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
      const o = out as Uint8Array;
      o.fill(0);
      regions.forEach((r, i) => { const n = rig.image.get(r) ?? ''; let h = 0; for (let k = 0; k < n.length; k++) h = (h * 31 + n.charCodeAt(k)) & 255; o[i * 4] = h; o[i * 4 + 1] = n.length; });
    };
  }
  it('hiding a visible mesh changes the image, hiding a zero-sample mesh does not, and a repeat render is identical', async () => {
    const rig = createDepthModelRig();
    fakeReadback(rig);
    rig.mesh('server_vis', { depth: 0.1 }, 3);
    rig.mesh('server_hidden', { depth: 0.3 }, 1);
    rig.mesh('server_behind', { depth: 0.5 }, 2);
    // the winner of region c is the nearest colour-writing draw, and hiding it exposes the next one
    const api = await setup(rig, { pixel: true });
    const cap = await api.capture();
    const px = cap.round.pixel!;
    expect(px.deterministic).toBe(0);
    expect(px.positive!.name).toBe('server_vis');
    expect(px.positive!.diff).toBeGreaterThan(0);
    expect(px.positive!.draws, 'a hidden object submits no draw').toBe(0);
    expect(px.negative!.diff).toBe(0);
    expect(judgePixel(px)).toEqual([]);
    api.dispose();
  });
  it('judgePixel names every failure', () => {
    expect(judgePixel(null)).toEqual([]);
    expect(judgePixel({ deterministic: 5, positive: { name: 'a', diff: 0, draws: 0 }, negative: { name: 'b', diff: 3, draws: 0 }, notes: [] }).length).toBe(3);
  });
});

describe('judgeControls', () => {
  const ok = (): Record<string, ControlRead> => ({
    vc_control_offscreen: { n: 0, f: 0, c: 0 }, vc_control_fullscreen: { n: 1, f: 1, c: 1 }, vc_control_depthpass: { n: 1, f: 1, c: 1 }, vc_control_depthoccluder: { n: 1, f: 1, c: 1 },
    vc_control_depthoccluded: { n: 0, f: 1, c: 1 }, vc_control_stencilfail: { n: 0, f: 0, c: 0 }, vc_control_pp_far: { n: 1, f: 0, c: 1 }, vc_control_pp_near: { n: 1, f: 1, c: 1 },
    vc_control_face_a: { n: 1, f: 1, c: 1 }, vc_control_face_b: { n: 0, f: 0, c: 0 },
  });
  it('accepts a healthy set (either face quad may be the one that rasterises)', () => {
    expect(judgeControls(ok())).toEqual([]);
    const flipped = ok(); flipped.vc_control_face_a = { n: 0, f: 0, c: 0 }; flipped.vc_control_face_b = { n: 1, f: 1, c: 1 };
    expect(judgeControls(flipped)).toEqual([]);
  });
  it('fails a covered pre-pass control that samples, a face pair that agrees, and a missing control', () => {
    const a = ok(); a.vc_control_pp_far.f = 1;
    expect(judgeControls(a)).toEqual(['vc_control_pp_far stage f: wanted 0 got 1']);
    const b = ok(); b.vc_control_face_b = { n: 1, f: 1, c: 1 };
    expect(judgeControls(b).length).toBe(1);
    const c = ok(); delete c.vc_control_stencilfail;
    expect(judgeControls(c)).toEqual(['vc_control_stencilfail: not drawn']);
  });
});
