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
  REASON, REASON_SRC, RESCUE_CAP, SWEEP_PAGE_SRC, SUBSYSTEM_SRC, FLAG, judgeCapture, judgeControls, judgePass, judgePixel, judgeSuspects, pixelTolerated,
  type ControlRead, type SweepCapture, type SweepRound, type PixelControls,
} from '../tools/lib/visibility-sweep-lib.ts';

/** The rig's readback is a handful of pixels: any change counts (the production tolerance is 16 px at 10/255, tested apart). */
const TINY = { n: 0, d: 0 };
interface Api { capture(seq?: number): Promise<SweepCapture>; candidates(spec: unknown): unknown; dispose(): void; state: Record<string, unknown> }
type Install = (renderer: unknown, scene: unknown, next: () => Promise<void>, subsystemSrc: string, reasonSrc: string, options: unknown, deps: unknown) => Promise<Api>;
const compile = (src: string): Install => new Function(`return (${src})`)() as Install;

async function setup(rig: DepthModelRig, opts: Record<string, unknown> = {}, pageSrc = SWEEP_PAGE_SRC, reasonSrc = REASON_SRC, deps: Record<string, unknown> = {}, next: () => Promise<void> = () => rig.frame()): Promise<Api> {
  return compile(pageSrc)(rig.renderer, rig.scene, next, SUBSYSTEM_SRC, reasonSrc, { shadowFrames: 1, pixel: false, tolN: 0, tolD: 0, ...opts }, { RenderTarget: THREE.WebGLRenderTarget, ...deps });
}

interface Seen { code: number; naive: number; flags: number; why: number }
const byName = (cap: SweepCapture): Map<string, Seen> => {
  const m = new Map<string, Seen>();
  for (const r of cap.round.rows) m.set(cap.newObjects[r[0]].n, { code: r[2], naive: r[4], flags: r[3], why: r[6] ?? 0 });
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
    // EQUAL against an empty buffer reads 0 for everything; the LEQUAL cross-check then calls all of them visible precision suspects, so the covered draw is no longer found
    expect(s1.get('server_1_A')!.code, 'mutant 1: the covered draw is no longer found').not.toBe(REASON.objects);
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
  it('WHY: a back face reads back-facing, a forced out-of-frustum draw reads frustumCulled=false; with the why stage off nothing is asked', async () => {
    const rig = createDepthModelRig();
    bucketScene(rig);
    const api = await setup(rig);
    const cap = await api.capture();
    const whyOf = (n: string): number | undefined => { const r = cap.round.rows.find((x) => cap.newObjects[x[0]].n === n); return r ? r[6] : undefined; };
    expect(whyOf('server_back_face')).toBe(1);
    expect(whyOf('server_out_of_frustum')).toBe(11);
    expect(whyOf('server_vis'), 'a visible draw has no why').toBe(0);
    api.dispose();
    const rig2 = createDepthModelRig();
    bucketScene(rig2);
    const off = await setup(rig2, { why: false });
    const cap2 = await off.capture();
    expect(cap2.round.rows.find((x) => cap2.newObjects[x[0]].n === 'server_back_face')![6], 'not asked').toBe(0);
    off.dispose();
  });
  it('WHY 3 vs 5: a stencil-Never draw that the naive stage also found empty is stencil (3); a draw the naive stage sampled would be the suspect 5', async () => {
    const mk = async (src: string) => {
      const rig = createDepthModelRig();
      rig.mesh('server_vis', { depth: 0.1 }, 3);
      const m = rig.mesh('server_stencilled', { depth: 0.3, px: 'tr' }, 4) as THREE.Mesh;
      const mat = m.material as THREE.Material;
      mat.stencilWrite = true; mat.stencilFunc = THREE.NeverStencilFunc; mat.stencilRef = 1;
      const api = await setup(rig, {}, src);
      const cap = await api.capture();
      api.dispose();
      return cap.round.rows.find((x) => cap.newObjects[x[0]].n === 'server_stencilled')!;
    };
    const base = await mk(SWEEP_PAGE_SRC);
    expect(base[2], 'noRaster').toBe(REASON.noRaster);
    expect(base[6], 'stencil').toBe(3);
    const mutant = mut(SWEEP_PAGE_SRC, "why = d.n > 0 ? 5 :", "why = d.n >= 0 ? 5 :");
    expect((await mk(mutant))[6], 'mutant: the naive-sampled branch decides').toBe(5);
  });
  it('MUTATION: leaving the face cull on in the why stage reads the back face as geometry (4), not back-facing (1)', async () => {
    const rig = createDepthModelRig();
    bucketScene(rig);
    const src = mut(SWEEP_PAGE_SRC, "      m.side = 2;\n      if (step >= 2", "      if (step >= 2");
    const api = await setup(rig, {}, src);
    const cap = await api.capture();
    const r = cap.round.rows.find((x) => cap.newObjects[x[0]].n === 'server_back_face')!;
    expect(r[6]).toBe(4);
    api.dispose();
  });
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
      const rt = _rt as THREE.WebGLRenderTarget;
      if (rt.texture.type !== THREE.UnsignedByteType) throw new Error('readRenderTargetPixels: a Uint8Array readback needs an UnsignedByte target, this one has texture type ' + rt.texture.type);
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
    expect(judgePixel(px, TINY)).toEqual([]);
    api.dispose();
  });
  it('PIXEL TOLERANCE: a few sub-perceptual pixels pass and are listed; anything above 16 px or 10/255 fails; the positive control is never tolerated', () => {
    const base = { positive: { name: 'big', diff: 900, draws: 0 }, notes: [] as string[] };
    const mk = (det: number, detMax: number, neg: number, negMax: number): PixelControls => ({ ...base, deterministic: det, deterministicMax: detMax, negative: { name: 'zero set', diff: neg, draws: 0, max: negMax } });
    // inside: 12 px at 8/255 on both controls
    expect(judgePixel(mk(12, 8, 12, 8))).toEqual([]);
    expect(pixelTolerated(mk(12, 8, 12, 8))).toEqual([{ control: 'deterministic', n: 12, max: 8 }, { control: 'negative', n: 12, max: 8 }]);
    expect(pixelTolerated(mk(0, 0, 0, 0))).toEqual([]);
    // the edges: exactly 16 px at exactly 10/255 still passes; one more pixel or one more level fails
    expect(judgePixel(mk(16, 10, 16, 10))).toEqual([]);
    expect(judgePixel(mk(17, 10, 0, 0)).join(' ')).toContain('differed in 17 pixels');
    expect(judgePixel(mk(16, 11, 0, 0)).join(' ')).toContain('largest channel delta 11/255');
    // the speckle tier: up to 4 px at up to 32/255 pass (2 px at 19 was seen live), 5 px at 19 or 4 px at 33 do not
    expect(judgePixel(mk(2, 19, 2, 19))).toEqual([]);
    expect(judgePixel(mk(4, 32, 0, 0))).toEqual([]);
    expect(judgePixel(mk(5, 19, 0, 0)).join(' ')).toContain('differed in 5 pixels');
    expect(judgePixel(mk(4, 33, 0, 0)).join(' ')).toContain('differed in 4 pixels');
    expect(judgePixel(mk(0, 0, 77, 110)).join(' ')).toContain('false zero');
    // the one-level tier: 64 px at 1/255 pass, 65 px or 2/255 over the pixel cap do not
    expect(judgePixel(mk(64, 1, 64, 1))).toEqual([]);
    expect(judgePixel(mk(65, 1, 0, 0)).join(' ')).toContain('differed in 65 pixels');
    expect(judgePixel(mk(17, 2, 0, 0)).join(' ')).toContain('differed in 17 pixels');
    expect(judgePixel(mk(0, 0, 17, 3)).join(' ')).toContain('false zero');
    expect(judgePixel(mk(0, 0, 3, 40)).join(' ')).toContain('false zero');
    // a diff with no recorded delta is not tolerated (an older file, or a probe that lost it)
    expect(judgePixel({ ...mk(3, 0, 0, 0), deterministicMax: undefined }).join(' ')).toContain('differed in 3 pixels');
    // the positive control: hiding a visible object must change MORE than the tolerance
    expect(judgePixel({ ...mk(0, 0, 0, 0), positive: { name: 'wall', diff: 16, draws: 0 } }).join(' ')).toContain('wall');
    expect(judgePixel({ ...mk(0, 0, 0, 0), positive: { name: 'wall', diff: 17, draws: 0 } })).toEqual([]);
    expect(judgePixel({ ...mk(0, 0, 0, 0), positive: { name: 'wall', diff: 900, draws: 4 } }).join(' ')).toContain('still submitted 4 draws');
  });
  it('POSITIVE CANDIDATES skip a no-depth-write mesh (a sky dome: hiding it changed 0 to 4 px live); the mutant picks it', async () => {
    const mk = async (src: string) => {
      const rig = createDepthModelRig();
      fakeReadback(rig);
      rig.mesh('server_vis', { depth: 0.1 }, 3);
      const sky = rig.mesh('server_sky', { depth: 0.9, px: 'tr' }, 4) as THREE.Mesh;
      (sky.material as THREE.Material).depthWrite = false;
      sky.scale.set(50, 50, 50); sky.updateMatrixWorld();
      const api = await setup(rig, { pixel: true }, src);
      const px = (await api.capture()).round.pixel!;
      api.dispose();
      return px;
    };
    expect((await mk(SWEEP_PAGE_SRC)).positive!.name).toBe('server_vis');
    const mutant = mut(SWEEP_PAGE_SRC, "m0.colorWrite === false || m0.depthWrite === false || m0.alphaTest > 0", "m0.colorWrite === false || m0.alphaTest > 0");
    expect((await mk(mutant)).positive!.tried![0].name).toBe('server_sky');
  });
  it('RANDOM STANDS STILL: a readback that draws random numbers gives the same image twice and names nothing moved; without the reseed it differs', async () => {
    const run = async (src: string) => {
      const rig = createDepthModelRig();
      rig.mesh('server_vis', { depth: 0.1 }, 3);
      (rig.renderer as unknown as { readRenderTargetPixels: (...a: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
        const o = out as Uint8Array; o.fill(0);
        // 64 random bytes: two unseeded renders collide only with probability 200^-64 (one byte flaked about 1 run in 200)
        for (let i = 0; i < Math.min(64, o.length); i++) o[i] = Math.floor(Math.random() * 200) + 1;
      };
      const api = await setup(rig, { pixel: true }, src);
      const px = (await api.capture()).round.pixel!;
      api.dispose();
      return px;
    };
    expect((await run(SWEEP_PAGE_SRC)).deterministic).toBe(0);
    const unseeded = mut(SWEEP_PAGE_SRC, "    const img = (hideList, out) => {\n      reseed();\n", "    const img = (hideList, out) => {\n");
    expect((await run(unseeded)).deterministic, 'mutant: the random numbers differ between the renders').toBeGreaterThan(0);
  });
  it('PIN BEAM: the World Pins beam sprite (it pulses between two renders) is hidden for the pixel window and shown again; the mutant leaves it and the renders differ', async () => {
    const run = async (src: string) => {
      const rig = createDepthModelRig();
      rig.mesh('server_vis', { depth: 0.1 }, 3);
      const g = new THREE.Group(); g.name = 'pin-beam-warmup';
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthWrite: false }));
      g.add(sp); rig.scene.add(g); g.updateMatrixWorld(true);
      let k = 0;
      (rig.renderer as unknown as { readRenderTargetPixels: (...a: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
        const o = out as Uint8Array; o.fill(0); k++; o[0] = sp.visible ? (k & 255) + 1 : 0;
      };
      const api = await setup(rig, { pixel: true }, src);
      const px = (await api.capture()).round.pixel!;
      api.dispose();
      expect(sp.visible, 'shown again afterwards').toBe(true);
      return px;
    };
    expect((await run(SWEEP_PAGE_SRC)).deterministic).toBe(0);
    const mutant = mut(SWEEP_PAGE_SRC, " || ANIMATED_NAME.test(ob.name || (ob.parent && ob.parent.name) || '')", "");
    expect((await run(mutant)).deterministic).toBeGreaterThan(0);
  });
  it('WARM-UP RENDER: a first render that differs from every later one (a one-time state change) does not fail the determinism control; without the warm-up it does', async () => {
    const run = async (src: string) => {
      const rig = createDepthModelRig();
      rig.mesh('server_vis', { depth: 0.1 }, 3);
      let k = 0;
      (rig.renderer as unknown as { readRenderTargetPixels: (...a: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
        const o = out as Uint8Array; o.fill(0); k++; o[0] = k === 1 ? 77 : 5; // only the very first readback of the capture differs
      };
      const api = await setup(rig, { pixel: true }, src);
      const px = (await api.capture()).round.pixel!;
      api.dispose();
      return px;
    };
    expect((await run(SWEEP_PAGE_SRC)).deterministic).toBe(0);
    const mutant = mut(SWEEP_PAGE_SRC, "      img([], bufB);\n      img([], bufA);\n      img([], bufB);\n      const det", "      img([], bufA);\n      img([], bufB);\n      const det");
    expect((await run(mutant)).deterministic).toBeGreaterThan(0);
  });
  it('MOVED: a mesh that changes between the two renders is named in the diagnostics', async () => {
    const rig = createDepthModelRig();
    const m = rig.mesh('server_flicker', { depth: 0.1 }, 3) as THREE.Mesh;
    let k = 0;
    (rig.renderer as unknown as { readRenderTargetPixels: (...a: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
      const o = out as Uint8Array; o.fill(0); k++; o[0] = k & 1 ? 10 : 200;
      m.position.x += 0.0001; m.updateMatrixWorld(); // the "animation": it moves a hair every render
    };
    const api = await setup(rig, { pixel: true });
    const px = (await api.capture()).round.pixel!;
    expect(px.deterministic).toBeGreaterThan(0);
    expect(px.moved!.join(' ')).toContain('server_flicker');
    expect(px.parity, 'render 1 equals render 3 and differs from 2: a toggle on alternate renders').toEqual({ acN: 0, bcN: px.deterministic });
    api.dispose();
  });
  it('POSITIVE CONTROL: a readback that ignores the scene (nothing hidden ever changes the image) fails every candidate and fails the pose', async () => {
    const rig = createDepthModelRig();
    fakeReadback(rig);
    (rig.renderer as unknown as { readRenderTargetPixels: (...a: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => { (out as Uint8Array).fill(7); };
    rig.mesh('server_vis', { depth: 0.1 }, 3);
    rig.mesh('server_vis2', { depth: 0.2, px: 'tr' }, 4);
    rig.mesh('server_vis3', { depth: 0.3, px: 'br' }, 5);
    const api = await setup(rig, { pixel: true });
    const px = (await api.capture()).round.pixel!;
    expect(px.positive!.tried!.length, 'every candidate was tried').toBeGreaterThanOrEqual(3);
    expect(px.positive!.tried!.every((c) => c.diff === 0)).toBe(true);
    expect(judgePixel(px, TINY).join(' ')).toContain('changed 0 pixels');
    api.dispose();
  });
  it('TIME STANDS STILL: a readback that reads the clock gives the same image twice; without the freeze it does not', async () => {
    const clockRig = async (src: string) => {
      const rig = createDepthModelRig();
      rig.mesh('server_vis', { depth: 0.1 }, 3);
      (rig.renderer as unknown as { readRenderTargetPixels: (...a: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
        const o = out as Uint8Array; o.fill(0);
        const t0 = process.hrtime.bigint(); while (process.hrtime.bigint() - t0 < 2_500_000n) { /* let the REAL clock move (the page's performance.now may be frozen) */ }
        // a time-driven shader: the pixel depends on the clock the page sees
        o[0] = Math.floor(performance.now() * 10) & 255;
      };
      const api = await setup(rig, { pixel: true }, src);
      const px = (await api.capture()).round.pixel!;
      api.dispose();
      return px;
    };
    expect((await clockRig(SWEEP_PAGE_SRC)).deterministic, 'frozen clock: two renders match').toBe(0);
    const unfrozen = mut(SWEEP_PAGE_SRC, "    if (perf) perf.now = () => frozenT;\n    Date.now = () => frozenD;\n", "");
    expect((await clockRig(unfrozen)).deterministic, 'mutant: the clock runs and the renders differ').toBeGreaterThan(0);
  });
  it('judgePixel names every failure', () => {
    expect(judgePixel(null)).toEqual([]);
    expect(judgePixel({ deterministic: 5, positive: { name: 'a', diff: 0, draws: 0 }, negative: { name: 'b', diff: 3, draws: 0 }, notes: [] }).length).toBe(3);
  });
});

describe('follow-up R1 to R5 (re-review of 6cd19bf9)', () => {
  const PUNCH_FQ = "      if (d.sw) run(m, false, false, undefined, undefined, camera, scene, geometry, ob, group);\n      else {\n        queried(d, 'f'";
  /** A stencil punch (writes 1 over region tr, no colour, no depth) drawn first, and a mesh held to it by an Equal stencil test. */
  function punchScene(rig: DepthModelRig, back: boolean): void {
    fakeReadback(rig);
    const marker = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilRef: 128, stencilZPass: THREE.ReplaceStencilOp, stencilWriteMask: 0xff });
    const cell = new THREE.MeshBasicMaterial({ stencilWrite: true, stencilFunc: THREE.EqualStencilFunc, stencilRef: 128, stencilWriteMask: 0 });
    rig.mesh('portal_punch', { depth: 0.3, px: 'c' }, 1, marker);
    rig.mesh('envcell_clipped', { depth: 0.5, px: 'c', back }, 2, cell);
  }
  const rowOf = (cap: SweepCapture, n: string) => cap.round.rows.find((x) => cap.newObjects[x[0]].n === n)!;

  it('R1: a positive that changed only by 1/255 does not pass (judge), a later candidate that changes more is chosen (page); the mutants fail', async () => {
    const mkp = (diff: number, max: number | undefined): PixelControls => ({ deterministic: 60, deterministicMax: 1, positive: { name: 'twin', diff, draws: 0, ...(max === undefined ? {} : { max }) }, negative: { name: 'z', diff: 0, draws: 0, max: 0 }, notes: [] });
    expect(judgePixel(mkp(60, 1)).join(' ')).toContain('at most 1/255');
    expect(judgePixel(mkp(60, 2))).toEqual([]);
    expect(judgePixel(mkp(60, undefined)), 'an older file without a delta is not failed for lacking one').toEqual([]);
    const run = async (src: string) => {
      const rig = createDepthModelRig();
      const a = rig.mesh('server_a', { depth: 0.1 }, 1); a.scale.set(3, 3, 3); a.updateMatrixWorld();
      const b = rig.mesh('server_b', { depth: 0.2, px: 'tr' }, 2);
      (rig.renderer as unknown as { readRenderTargetPixels: (...x: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
        const o = out as Uint8Array; o.fill(0);
        if (!a.visible) for (let i = 0; i < 100; i++) o[i * 4] = 1; // hiding the biggest changes 100 px by one level
        if (!b.visible) for (let i = 0; i < 100; i++) o[i * 4 + 1] = 50; // hiding the second changes 100 px a lot
      };
      const api = await setup(rig, { pixel: true }, src);
      const px = (await api.capture()).round.pixel!;
      api.dispose();
      return px;
    };
    const ok = await run(SWEEP_PAGE_SRC);
    expect(ok.positive!.tried![0].max).toBe(1);
    expect(ok.positive!.name, 'the second candidate, the one that changes more than a level').toBe('server_b');
    const mutant = mut(SWEEP_PAGE_SRC, "const good = rec.diff > o.tolN && rec.max > 1;", "const good = rec.diff > o.tolN;");
    expect((await run(mutant)).positive!.name, 'mutant: the first candidate (noise-sized change) is accepted').toBe('server_a');
  });

  /** A big mesh on the dark left half of the frame and a smaller one on the bright right half; hiding either changes 100 px. */
  async function darkFirstScene(src: string, opts: Record<string, unknown> = {}): Promise<PixelControls> {
    const rig = createDepthModelRig();
    const dark = rig.mesh('server_dark_big', { depth: 0.1 }, 1); dark.position.set(-1.5, 0, 0); dark.scale.set(3, 3, 3); dark.updateMatrixWorld();
    const lit = rig.mesh('server_lit_small', { depth: 0.2, px: 'tr' }, 2); lit.position.set(1.5, 0, 0); lit.updateMatrixWorld();
    (rig.renderer as unknown as { readRenderTargetPixels: (...x: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, w: unknown, h: unknown, out: unknown) => {
      const o = out as Uint8Array, W = w as number, H = h as number; o.fill(0);
      for (let yy = 0; yy < H; yy++) for (let xx = Math.floor(W / 2); xx < W; xx++) { const i = (yy * W + xx) * 4; o[i] = 200; o[i + 1] = 200; o[i + 2] = 200; }
      if (!dark.visible) for (let i = 0; i < 100; i++) o[i * 4] = 9;
      if (!lit.visible) for (let i = 0; i < 100; i++) o[(W * H - 1 - i) * 4] = 9;
    };
    const api = await setup(rig, { pixel: true, ...opts }, src);
    const px = (await api.capture()).round.pixel!;
    api.dispose();
    return px;
  }
  it('positive candidates on a nearly black patch of the frame are tried LAST, the rest largest first; 12 candidates are tried by default', async () => {
    const px = await darkFirstScene(SWEEP_PAGE_SRC);
    expect(px.positive!.tried!.map((x) => x.name), 'the lit one first although the dark one is bigger').toEqual(['server_lit_small']);
    expect(px.positive!.name).toBe('server_lit_small');
    // with both forced to be tried (the lit one changes nothing), the dark one follows
    const mutant = mut(SWEEP_PAGE_SRC, "posList.sort((a, b) => (a.dark ? 1 : 0) - (b.dark ? 1 : 0) || (a.mixed ? 1 : 0) - (b.mixed ? 1 : 0) || b.rad - a.rad);", "posList.sort((a, b) => b.rad - a.rad);");
    expect((await darkFirstScene(mutant)).positive!.tried![0].name, 'mutant: biggest first, the dark one').toBe('server_dark_big');
    // the default is 12 tries (pinned in the page source), and every try counts: four hopeless-to-working candidates in four regions, the smallest is the one that works
    expect(SWEEP_PAGE_SRC).toContain('posTries: 12,');
    const run = async (src: string) => {
      const rig = createDepthModelRig();
      const ms: THREE.Mesh[] = [];
      ['c', 'tr', 'br', 'bl'].forEach((r, k) => { const m = rig.mesh('server_c' + k, { depth: 0.1, px: r }, k); m.scale.set(3 - k * 0.5, 3 - k * 0.5, 3 - k * 0.5); m.updateMatrixWorld(); ms.push(m); });
      (rig.renderer as unknown as { readRenderTargetPixels: (...x: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, w: unknown, h: unknown, out: unknown) => {
        const o = out as Uint8Array; o.fill(200);
        if (!ms[3].visible) for (let i = 0; i < 100; i++) o[i * 4] = 9;
      };
      const api = await setup(rig, { pixel: true }, src);
      const p = (await api.capture()).round.pixel!;
      api.dispose();
      return p;
    };
    const ok = await run(SWEEP_PAGE_SRC);
    expect(ok.positive!.name, 'the fourth candidate is reached').toBe('server_c3');
    expect(judgePixel(ok, TINY)).toEqual([]);
    const few = await run(mut(SWEEP_PAGE_SRC, "posTries: 12,", "posTries: 3,"));
    expect(judgePixel(few, TINY).join(' '), 'with 3 tries it is not').toContain('hiding a visible object');
  });
  it('the positive control reports its candidate pool (why it has the size it has) and a failing positive names it', async () => {
    const rig = createDepthModelRig();
    fakeReadback(rig);
    rig.mesh('server_vis', { depth: 0.1 }, 3);
    rig.mesh('server_glass', { depth: 0.2, px: 'tr' }, 4, new THREE.MeshBasicMaterial({ transparent: true }));
    rig.mesh('server_hidden', { depth: 0.5 }, 1);
    const api = await setup(rig, { pixel: true });
    const px = (await api.capture()).round.pixel!;
    api.dispose();
    const pool = px.positive!.pool!;
    expect(pool.cand, 'the opaque visible meshes are candidates').toBeGreaterThanOrEqual(1);
    expect(pool.material, 'the blended one is left out for its material').toBe(1);
    expect(pool.mixed).toBe(0);
    expect(pool.vis).toBe(pool.cand + pool.material + pool.instanced + pool.notVisual + pool.notHideable);
    const weak = { ...px, positive: { ...px.positive!, diff: 0, max: 0, tried: [{ name: 'a', diff: 0, max: 0, rad: 5 }, { name: 'b', diff: 0, max: 0, rad: 4 }], pool: { vis: 9, cand: 8, notHideable: 0, mixed: 6, instanced: 0, material: 1, notVisual: 0 } } };
    expect(judgePixel(weak, TINY).join(' ')).toContain('pool: 8 candidates of 9 objects with a visible draw (6 of them with zero draws too)');
    const mutant = mut(SWEEP_PAGE_SRC, "{ tried: tried, pool: pool }", "{ tried: tried }");
    const rig2 = createDepthModelRig(); fakeReadback(rig2); rig2.mesh('server_vis', { depth: 0.1 }, 3); rig2.mesh('server_hidden', { depth: 0.5 }, 1);
    const api2 = await setup(rig2, { pixel: true }, mutant);
    expect((await api2.capture()).round.pixel!.positive!.pool, 'mutant: no pool recorded').toBeUndefined();
    api2.dispose();
  });
  it('an empty candidate list keeps the pool: the note names why nothing could be hidden', async () => {
    const rig = createDepthModelRig();
    fakeReadback(rig);
    rig.mesh('server_glass', { depth: 0.2, px: 'tr' }, 4, new THREE.MeshBasicMaterial({ transparent: true }));
    const api = await setup(rig, { pixel: true });
    const px = (await api.capture()).round.pixel!;
    api.dispose();
    const note = px.notes.find((n) => n.startsWith('no visible mesh to hide'));
    expect(note, 'the note is there').toBeDefined();
    expect(JSON.parse(note!.slice(note!.indexOf('{'))).material, 'and carries the pool: the blended mesh was left out for its material').toBeGreaterThanOrEqual(1);
    const lost = mut(SWEEP_PAGE_SRC, "out.notes.push('no visible mesh to hide: ' + JSON.stringify(pool));", "out.notes.push('no visible mesh to hide');");
    const rig2 = createDepthModelRig(); fakeReadback(rig2);
    rig2.mesh('server_glass', { depth: 0.2, px: 'tr' }, 4, new THREE.MeshBasicMaterial({ transparent: true }));
    const api2 = await setup(rig2, { pixel: true }, lost);
    const note2 = (await api2.capture()).round.pixel!.notes.find((n) => n.startsWith('no visible mesh to hide'))!;
    api2.dispose();
    expect(note2, 'mutant: the pool is lost').not.toContain('{');
  });
  /** A big mesh with six materials, three plain and three stencil-NEVER: three visible draws and three zero draws (a mixed object), and a smaller pure-visible one that changes nothing when hidden. */
  async function mixedScene(src: string): Promise<PixelControls> {
    const rig = createDepthModelRig();
    const pure = rig.mesh('server_pure', { depth: 0.1, px: 'tr' }, 1);
    const never = () => new THREE.MeshBasicMaterial({ stencilWrite: true, stencilFunc: THREE.NeverStencilFunc, stencilRef: 0, stencilWriteMask: 0 });
    const mixed = rig.mesh('server_mixed', { depth: 0.2, px: 'br' }, 2);
    mixed.material = [new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial(), never(), never(), never()];
    mixed.scale.set(3, 3, 3); mixed.updateMatrixWorld();
    (rig.renderer as unknown as { readRenderTargetPixels: (...x: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
      const o = out as Uint8Array; o.fill(0);
      if (!mixed.visible) for (let i = 0; i < 100; i++) o[i * 4] = 60;
      void pure;
    };
    const api = await setup(rig, { pixel: true }, src);
    const px = (await api.capture()).round.pixel!;
    api.dispose();
    return px;
  }
  it('MIXED POOL: an object with visible and zero draws is a positive candidate, tried after the pure-visible ones; the pass rule is the same', async () => {
    const px = await mixedScene(SWEEP_PAGE_SRC);
    expect(px.positive!.pool!.mixed, 'one mixed candidate').toBe(1);
    expect(px.positive!.tried!.map((t) => t.name), 'the pure one first although the mixed one is bigger').toEqual(['server_pure', 'server_mixed']);
    expect(px.positive!.name).toBe('server_mixed');
    expect(px.positive!.mixed, 'the pass through a mixed object is recorded as such').toBe(true);
    expect(px.positive!.tried!.map((t) => t.mixed), 'pure first, mixed second').toEqual([false, true]);
    expect(px.positive!.diff).toBe(100);
    expect(judgePixel(px, TINY)).toEqual([]);
    // mutant 1: mixed objects are not candidates (the old pool): nothing changes the image and the positive control fails
    const old = mut(SWEEP_PAGE_SRC, "if (sn.vis > 0 && !NOT_VISUAL[sub] && !ob.isInstancedMesh && !ob.isBatchedMesh) {", "if (sn.vis > 0 && sn.zero === 0 && !NOT_VISUAL[sub] && !ob.isInstancedMesh && !ob.isBatchedMesh) {");
    expect(judgePixel(await mixedScene(old), TINY).join(' ')).toContain('hiding a visible object');
    // mutant 2: mixed objects are not ranked after the pure ones
    const unranked = mut(mut(SWEEP_PAGE_SRC, "posList.sort((a, b) => (a.dark ? 1 : 0) - (b.dark ? 1 : 0) || (a.mixed ? 1 : 0) - (b.mixed ? 1 : 0) || b.rad - a.rad);", "posList.sort((a, b) => (a.dark ? 1 : 0) - (b.dark ? 1 : 0) || b.rad - a.rad);"), "posList.sort((a, b) => (a.mixed ? 1 : 0) - (b.mixed ? 1 : 0) || b.rad - a.rad);", "posList.sort((a, b) => b.rad - a.rad);");
    expect((await mixedScene(unranked)).positive!.tried![0].name, 'mutant: the bigger mixed object first').toBe('server_mixed');
    // mutant 3: the flag is not recorded on the tried entries
    const noFlag = mut(SWEEP_PAGE_SRC, "rad: Math.round(cand.rad), mixed: cand.mixed });", "rad: Math.round(cand.rad) });");
    expect((await mixedScene(noFlag)).positive!.tried![1].mixed, 'mutant: no mixed flag').toBeUndefined();
  });
  it('the pass rule is unchanged: a candidate must still change more than 16 px by more than 1/255, whichever is tried first', async () => {
    const weak = (diff: number, max: number): PixelControls => ({ deterministic: 0, deterministicMax: 0, positive: { name: 'x', diff, max, draws: 0 }, negative: { name: 'z', diff: 0, draws: 0, max: 0 }, notes: [] });
    expect(judgePixel(weak(16, 255)).join(' ')).toContain('hiding a visible object');
    expect(judgePixel(weak(17, 1)).join(' ')).toContain('at most 1/255');
    expect(judgePixel(weak(17, 2))).toEqual([]);
  });
  it('R2 (the why-5 safety net, tested by INJECTION: no real scene reaches it): a draw whose naive query sampled but whose c query reads zero is counted VISIBLE with why 5, tallied, in no waste total and recorded with its stencil state; the mutant leaves it in noRaster', async () => {
    const run = async (src: string) => {
      const rig = createDepthModelRig();
      punchScene(rig, false);
      const api = await setup(rig, {}, src);
      const cap = await api.capture();
      api.dispose();
      return cap;
    };
    // c is forced to 0 for stencil-tested draws (the only way to reach the rule: n and c are read back to back under one stencil, c a superset of n), and the writers are lost in FQ and WQ so that f
    // and the cross-check read 0 too (otherwise the draw is visible by f, or a precision suspect, before the why rule is reached). The real replay-fidelity coverage is the F1 tests below.
    const PUNCH_FQ2 = "      if (d.sw) run(m, false, false, undefined, undefined, camera, scene, geometry, ob, group);\n      else {\n        queried(d, 'f'";
    const lossyFq = mut(mut(SWEEP_PAGE_SRC, PUNCH_FQ2, "      if (d.sw) return undefined;\n      else {\n        queried(d, 'f'"), "      if (d.sw) { run(m, false, false, undefined, undefined, camera, scene, geometry, ob, group); return undefined; }\n      if (d.infra) return undefined;\n", "      if (d.sw || d.infra) return undefined;\n");
    const lossy = mut(lossyFq, "      if (!d.sw && !d.pp) queried(d, 'c', false, undefined, false, camera, scene, geometry, group);\n", "      if (!d.sw && !d.pp) { if (m.stencilWrite) d.c = 0; else queried(d, 'c', false, undefined, false, camera, scene, geometry, group); }\n");
    const cap = await run(lossy);
    const r = rowOf(cap, 'envcell_clipped');
    expect(r[6], 'why 5').toBe(5);
    expect(r[2], 'counted visible').toBe(REASON.visible);
    expect(cap.round.stencilMismatch).toBe(1);
    expect(cap.round.why5, 'the draw is named with its own stencil state').toEqual([expect.objectContaining({ name: 'envcell_clipped', sub: 'env-cell', stencilFunc: THREE.EqualStencilFunc, stencilWrite: true, stencilWriteMask: 0, stencilRef: 128, n: 1, c: 0 })]);
    expect(judgeSuspects(cap.round), 'and it is not in the replay cap').toEqual([]);
    const base = cap.round.codes[REASON.noRaster]; // the rig's own plain mesh is the only other noRaster draw
    expect(base, 'the suspect draw is in no waste bucket').toBe(1);
    const noFix = mut(lossy, "      if (why === 5) {\n        d.code = 0; round.stencilMismatch++;", "      if (false) {\n        d.code = 0; round.stencilMismatch++;");
    const bad = await run(noFix);
    expect(rowOf(bad, 'envcell_clipped')[2], 'mutant: the suspect draw stays in noRaster').toBe(REASON.noRaster);
    expect(bad.round.codes[REASON.noRaster], 'mutant: and in the waste total').toBe(base + 1);
    // the honest replay: no mismatch, no why 5
    const honest = await run(SWEEP_PAGE_SRC);
    expect(rowOf(honest, 'envcell_clipped')[6]).not.toBe(5);
    expect(honest.round.why5, 'the honest replay records none').toEqual([]);
  });

  /** The game's order: ground first, then the punch mark over it (passes where the portal is in front of the ground), then a cell draw held to the mark by an Equal test, then a NEARER opaque draw that covers the same pixels. */
  function coveredClipScene(rig: DepthModelRig): void {
    const marker = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilRef: 128, stencilZPass: THREE.ReplaceStencilOp, stencilWriteMask: 0x80 });
    const cell = new THREE.MeshBasicMaterial({ stencilWrite: true, stencilFunc: THREE.EqualStencilFunc, stencilRef: 128, stencilWriteMask: 0 });
    rig.mesh('server_ground', { depth: 0.9, px: 'c' }, -10);
    rig.mesh('portal_punch', { depth: 0.5, px: 'c' }, -5, marker);
    rig.mesh('envcell_clipped', { depth: 0.6, px: 'c' }, 0, cell);
    rig.mesh('server_near', { depth: 0.1, px: 'c' }, 1);
  }
  it('R6: a clipped draw that a nearer draw covers is read by its stencil as the GAME built it (game order, partial depth), not as the final depth rebuilds it: hidden by objects, never a replay mismatch', async () => {
    const run = async (src: string) => {
      const rig = createDepthModelRig();
      coveredClipScene(rig);
      const api = await setup(rig, {}, src);
      const cap = await api.capture();
      api.dispose();
      return cap;
    };
    const cap = await run(SWEEP_PAGE_SRC);
    const r = rowOf(cap, 'envcell_clipped');
    expect(r[4], 'the game-order naive stage sampled it').toBeGreaterThan(0);
    expect(r[6], 'no why 5').not.toBe(5);
    expect(r[2], 'it is covered by the nearer draw in the final image').toBe(REASON.objects);
    expect(cap.round.stencilMismatch).toBe(0);
    expect(cap.round.suspects).toBe(0);
    expect(rowOf(cap, 'server_near')[2], 'the nearer draw is visible').toBe(REASON.visible);
    // the old reading: the c query in the final stage, with the marks re-made against the FINAL depth (the nearer draw erased them)
    const NEW_C = "      if (!d.sw && !d.pp) queried(d, 'c', false, undefined, false, camera, scene, geometry, group);\n";
    const FQ_F = "        queried(d, 'f', false, d.elig ? EQUAL : undefined, undefined, camera, scene, geometry, group);\n";
    const old = mut(mut(SWEEP_PAGE_SRC, NEW_C, ''), FQ_F, FQ_F + "        queried(d, 'c', false, undefined, false, camera, scene, geometry, group);\n");
    const o = rowOf(await run(old), 'envcell_clipped');
    expect(o[6], 'mutant (c read in the final stage): why 5, the false replay mismatch').toBe(5);
  });
  it('R7: c is read at the draw\'s place in the frame: a punch drawn AFTER the clipped draw has not marked yet, so the draw reads clipped (noRaster, n = 0), not as the end-of-frame stencil would have it', async () => {
    const scene = (rig: DepthModelRig): void => {
      const marker = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilRef: 128, stencilZPass: THREE.ReplaceStencilOp, stencilWriteMask: 0x80 });
      // alphaTest keeps the cell out of the pre-pass and the LEQUAL cross-check (a cross-check inherits the end-of-frame marks and would rescue the draw as a precision suspect, hiding what c read)
      const cell = new THREE.MeshBasicMaterial({ stencilWrite: true, stencilFunc: THREE.EqualStencilFunc, stencilRef: 128, stencilWriteMask: 0, alphaTest: 0.5 });
      rig.mesh('server_ground', { depth: 0.9, px: 'c' }, -10);
      rig.mesh('envcell_clipped', { depth: 0.6, px: 'c' }, 0, cell);
      rig.mesh('portal_punch', { depth: 0.5, px: 'c' }, 1, marker); // after the clipped draw
    };
    const run = async (src: string) => {
      const rig = createDepthModelRig();
      scene(rig);
      const api = await setup(rig, {}, src);
      const cap = await api.capture();
      api.dispose();
      return cap;
    };
    const r = rowOf(await run(SWEEP_PAGE_SRC), 'envcell_clipped');
    expect(r[4], 'the naive stage found it clipped: the punch had not marked yet').toBe(0);
    expect(r[2], 'rasterises nothing in the game\'s frame').toBe(REASON.noRaster);
    expect(r[6], 'stencil rejected (relaxing the stencil makes it rasterise), never a mismatch').toBe(3);
    // mutant: c is deferred until the next stencil writer has run (a c read AFTER the writers that follow the draw): the late punch has marked, so c samples and the draw is no longer noRaster
    const C = "      if (!d.sw && !d.pp) queried(d, 'c', false, undefined, false, camera, scene, geometry, group);\n";
    const late = mut(SWEEP_PAGE_SRC, C, "      if (!d.sw && !d.pp) (S.lateC || (S.lateC = [])).push(() => queried(d, 'c', false, undefined, false, camera, scene, geometry, group));\n      if (d.sw && S.lateC) { const q = S.lateC; S.lateC = null; for (const f of q) f(); }\n");
    const m = rowOf(await run(late), 'envcell_clipped');
    expect(m[2], 'mutant: c at the end of the stage sees the punch').not.toBe(REASON.noRaster);
  });
  it('R3: the why stage replays the stencil writers, so a back-facing draw behind a passing stencil test is labelled back-facing (1), not stencil (3)', async () => {
    const run = async (src: string) => {
      const rig = createDepthModelRig();
      punchScene(rig, true);
      const api = await setup(rig, {}, src);
      const cap = await api.capture();
      api.dispose();
      return rowOf(cap, 'envcell_clipped');
    };
    const base = await run(SWEEP_PAGE_SRC);
    expect(base[2], 'noRaster').toBe(REASON.noRaster);
    expect(base[6], 'back-facing').toBe(1);
    const mutant = mut(SWEEP_PAGE_SRC, "      if (d.sw) { run(m, false, false, undefined, undefined, camera, scene, geometry, ob, group); return undefined; }\n      if (d.infra) return undefined;\n", "      if (d.sw || d.infra) return undefined;\n");
    expect((await run(mutant))[6], 'mutant: without the writers every stencil-tested draw reads stencil').toBe(3);
  });

  it('R4: the frozen clock and Math.random are restored after a capture, and also when the capture throws inside the window', async () => {
    const snap = () => ({ pn: performance.now, dn: Date.now, rn: Math.random, own: Object.prototype.hasOwnProperty.call(performance, 'now') });
    const before = snap();
    const run = async (src: string, throwIt: boolean) => {
      const rig = createDepthModelRig();
      rig.mesh('server_vis', { depth: 0.1 }, 3);
      let k = 0;
      (rig.renderer as unknown as { readRenderTargetPixels: (...x: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
        (out as Uint8Array).fill(0); k++;
        if (throwIt && k === 3) throw new Error('READBACK_BOOM');
      };
      const api = await setup(rig, { pixel: true }, src);
      let err: unknown = null;
      try { await api.capture(); } catch (e) { err = e; }
      api.dispose();
      return err;
    };
    await run(SWEEP_PAGE_SRC, false);
    const a = snap();
    expect(a.pn, 'performance.now restored').toBe(before.pn); expect(a.dn, 'Date.now restored').toBe(before.dn); expect(a.rn, 'Math.random restored').toBe(before.rn); expect(a.own).toBe(before.own);
    const e = await run(SWEEP_PAGE_SRC, true);
    expect(String(e), 'the throw is reported').toContain('BOOM');
    const b = snap();
    expect(b.pn, 'performance.now restored after a throw').toBe(before.pn); expect(b.dn).toBe(before.dn); expect(b.rn, 'Math.random restored after a throw').toBe(before.rn);
    // mutants: a restore that is skipped must be caught
    const noRandom = mut(SWEEP_PAGE_SRC, "      Math.random = random0;\n", "");
    await run(noRandom, true);
    expect(Math.random, 'mutant: Math.random leaks').not.toBe(before.rn);
    Math.random = before.rn;
    const noDate = mut(SWEEP_PAGE_SRC, "      Date.now = dateNow0;\n", "");
    await run(noDate, false);
    expect(Date.now, 'mutant: Date.now leaks').not.toBe(before.dn);
    Date.now = before.dn;
  });

  it('R5: a canvas that throws while a crop is built costs a note, not the pose; the mutant (err on failure) fails the capture', async () => {
    const g = globalThis as unknown as { document?: unknown };
    const had = Object.prototype.hasOwnProperty.call(g, 'document');
    const doc0 = g.document;
    g.document = { createElement: () => { throw new Error('CANVAS_BROKEN'); } };
    try {
      const run = async (src: string) => {
        const rig = createDepthModelRig();
        rig.mesh('server_flicker', { depth: 0.1 }, 3);
        let k = 0;
        (rig.renderer as unknown as { readRenderTargetPixels: (...x: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => { const o = out as Uint8Array; o.fill(0); k++; o[0] = k & 1 ? 10 : 200; };
        const api = await setup(rig, { pixel: true }, src);
        try { return { cap: await api.capture(), err: null as unknown }; } catch (e) { return { cap: null, err: e }; } finally { api.dispose(); }
      };
      const ok = await run(SWEEP_PAGE_SRC);
      expect(ok.err, 'the capture survives').toBeNull();
      const px = ok.cap!.round.pixel!;
      expect(px.deterministic, 'the control still failed (the diff is real)').toBeGreaterThan(0);
      expect(px.crops!.length).toBe(0);
      expect(px.notes.join(' ')).toContain('crop failed: CANVAS_BROKEN');
      const mutant = mut(SWEEP_PAGE_SRC, "      } catch (e) { dnotes.push('crop failed: ' + String(e && e.message || e).slice(0, 100)); return null; }", "      } catch (e) { err(e); return null; }");
      const bad = await run(mutant);
      expect(String(bad.err), 'mutant: the pose is lost').toContain('CANVAS_BROKEN');
    } finally {
      if (had) g.document = doc0; else delete g.document;
    }
  });
});

describe('L2 (retired): why-5 draws are a diagnostic, the replay cap is the precision suspects alone', () => {
  it('suspects over 5% fail the pass and the capture; why-5 draws never do (c is read in game order, so n and c of one draw cannot disagree)', () => {
    const r = (suspects: number, stencilMismatch: number, judged = 100) => ({ judged, suspects, stencilMismatch });
    expect(judgeSuspects(r(6, 0)).join(' ')).toContain('6 of 100');
    expect(judgeSuspects(r(5, 0))).toEqual([]);
    expect(judgeSuspects(r(0, 50)), 'why-5 draws are not in the cap').toEqual([]);
    expect(judgeSuspects(r(3, 3)), 'and do not add to the suspects').toEqual([]);
    const round = { rows: [], codes: new Array(10).fill(0), controls: {}, pixel: null, fidelity: { real: 1, seq: 1, mismatch: 0 }, ms: 1, cpu: { meshes: 1, outsideNotSubmitted: 0 }, size: [10, 10], unresolved: 0, suspects: 6, stencilMismatch: 0, judged: 100, hasControls: false, cover: 'n/a' } as unknown as SweepRound;
    expect(judgePass(round).join(' ')).toContain('replay is not trusted');
    expect(judgePass({ ...round, suspects: 4, stencilMismatch: 50 }).join(' ')).not.toContain('replay is not trusted');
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

/** The model's colour winner per region, as an image: one pixel per region, the object name folded into a byte. Objects named dw_water flicker on every readback (a time-driven shader). */
function fakeReadback(rig: DepthModelRig): void {
  const regions = ['c', 'tr', 'br', 'bl'];
  let tick = 0;
  (rig.renderer as unknown as { readRenderTargetPixels: (...a: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
    const rt = _rt as THREE.WebGLRenderTarget;
    if (rt.texture.type !== THREE.UnsignedByteType) throw new Error('readRenderTargetPixels: a Uint8Array readback needs an UnsignedByte target, this one has texture type ' + rt.texture.type);
    const o = out as Uint8Array;
    o.fill(0);
    tick++;
    regions.forEach((r, i) => {
      const n = rig.image.get(r) ?? '';
      let h = 0; for (let k = 0; k < n.length; k++) h = (h * 31 + n.charCodeAt(k)) & 255;
      if (n.startsWith('dw_water')) h = (h + tick) & 255;
      o[i * 4] = h; o[i * 4 + 1] = n.length;
    });
  };
}

describe('review F1: a scene background must not clear the pre-pass depth', () => {
  it('with a Color background (the game\'s) the covered draw is still found and the controls hold', async () => {
    const rig = createDepthModelRig();
    rig.scene.background = new THREE.Color(0x87ceeb);
    const bg = rig.scene.background;
    coveredBehindOccluder(rig);
    const api = await setup(rig);
    const cap = await api.capture();
    const seen = byName(cap);
    expect(seen.get('server_1_A')!.code).toBe(REASON.objects);
    expect(seen.get('server_2_B')!.code).toBe(REASON.visible);
    expect(judgeControls(cap.round.controls)).toEqual([]);
    expect(rig.scene.background, 'the background is put back').toBe(bg);
    api.dispose();
  });
  it('MUTATION: leaving the background on wipes the depth between stages (pp_near reads 0)', async () => {
    const rig = createDepthModelRig();
    rig.scene.background = new THREE.Color(0x87ceeb);
    coveredBehindOccluder(rig);
    const src = mut(SWEEP_PAGE_SRC, "    const bg0 = scene.background;\n    scene.background = null;\n    try {\n      renderer.setRenderTarget(S.rt);", "    const bg0 = scene.background;\n    try {\n      renderer.setRenderTarget(S.rt);");
    const api = await setup(rig, {}, src);
    const cap = await api.capture();
    // the wiped depth makes EQUAL miss everything; the LEQUAL cross-check then rescues every draw as a precision suspect, so the covered draw is lost and the controls fail
    expect(byName(cap).get('server_1_A')!.code, 'mutant: the covered draw is no longer found').not.toBe(REASON.objects);
    expect(judgeControls(cap.round.controls).length, 'mutant: a pre-pass control fails').toBeGreaterThan(0);
    api.dispose();
  });
});

describe('review F2: results are read on later frames, only once available', () => {
  it('queries that answer two frames late give the right verdicts', async () => {
    const rig = createDepthModelRig({ queries: 'late', latency: 2 });
    coveredBehindOccluder(rig);
    const api = await setup(rig);
    const cap = await api.capture();
    const seen = byName(cap);
    expect(seen.get('server_1_A')!.code).toBe(REASON.objects);
    expect(seen.get('server_2_B')!.code).toBe(REASON.visible);
    expect(seen.get('server_2_B')!.naive).toBe(1);
    expect(judgeControls(cap.round.controls)).toEqual([]);
    expect(cap.round.unresolved).toBe(0);
    api.dispose();
  });
  it('MUTATION: reading a result without asking whether it is available reads null as zero (every draw hidden)', async () => {
    const rig = createDepthModelRig({ queries: 'late', latency: 2 });
    coveredBehindOccluder(rig);
    const src = mut(SWEEP_PAGE_SRC, "av = gl.getQueryParameter(e.q, AVAILABLE) === true;", "av = true;");
    const api = await setup(rig, {}, src);
    const cap = await api.capture();
    expect(byName(cap).get('server_2_B')!.code, 'mutant: the occluder reads hidden').not.toBe(REASON.visible);
    expect(judgeControls(cap.round.controls).length).toBeGreaterThan(0);
    api.dispose();
  });
  it('a query that never answers stays unanswered: the draw is not read as zero and the pose is not trusted', async () => {
    const rig = createDepthModelRig({ queries: 'never' });
    coveredBehindOccluder(rig);
    const api = await setup(rig, { pollFrames: 4, pollMs: 100000 });
    const cap = await api.capture();
    expect(cap.round.unresolved).toBeGreaterThan(0);
    expect(cap.round.rows.some((r) => r[4] === 0), 'no naive read defaulted to 0').toBe(false);
    expect(judgeCapture(cap).join(' ')).toContain('had no answer');
    api.dispose();
  });
});

describe('review F3: the replay target is the game\'s scene target', () => {
  it('copies the MSAA sample count from the target the world renders to', async () => {
    const rig = createDepthModelRig({ samples: 4 });
    coveredBehindOccluder(rig);
    const api = await setup(rig);
    const cap = await api.capture();
    const rt = (api.state as { rt: THREE.WebGLRenderTarget }).rt;
    expect(rt.samples).toBe(4);
    expect(cap.round.samples).toBe(4);
    expect(byName(cap).get('server_1_A')!.code).toBe(REASON.objects);
    api.dispose();
  });
  it('a 1x scene target gets a 1x replay target; the canvas defaults to 4x', async () => {
    const rig1 = createDepthModelRig({ samples: 0 });
    coveredBehindOccluder(rig1);
    const api1 = await setup(rig1);
    await api1.capture();
    expect((api1.state as { rt: THREE.WebGLRenderTarget }).rt.samples).toBe(0);
    api1.dispose();
    const rig2 = createDepthModelRig();
    coveredBehindOccluder(rig2);
    const api2 = await setup(rig2);
    await api2.capture();
    expect((api2.state as { rt: THREE.WebGLRenderTarget }).rt.samples).toBe(4);
    api2.dispose();
  });
  it('MUTATION: a 1x replay target against a 4x scene target is caught by the sample assertion', async () => {
    const rig = createDepthModelRig({ samples: 4 });
    coveredBehindOccluder(rig);
    const src = mut(SWEEP_PAGE_SRC, "const opt = { depthBuffer: true, stencilBuffer: true, samples: samples };", "const opt = { depthBuffer: true, stencilBuffer: true, samples: 0 };");
    const api = await setup(rig, {}, src);
    await api.capture();
    expect((api.state as { rt: THREE.WebGLRenderTarget }).rt.samples).not.toBe(4);
    api.dispose();
  });
  it('records the sub-pixel control but never judges it', async () => {
    const rig = createDepthModelRig();
    coveredBehindOccluder(rig);
    const api = await setup(rig);
    const cap = await api.capture();
    expect(cap.round.controls.vc_control_thin).toBeDefined();
    expect(judgeControls({ ...cap.round.controls, vc_control_thin: { n: 0, f: 0, c: 0 } })).toEqual([]);
    api.dispose();
  });
});

describe('review F4: the zero set is hidden whole and the image must not change', () => {
  function falseZeroScene(rig: DepthModelRig): void {
    fakeReadback(rig);
    rig.mesh('server_vis', { depth: 0.1 }, 3);
    rig.mesh('server_hidden_a', { depth: 0.3 }, 1);
    rig.mesh('server_hidden_b', { depth: 0.5 }, 2);
    // a false zero: no query ever sees it, the image does
    rig.mesh('server_blind', { depth: 0.2, px: 'tr', blind: true }, 9);
    // eleven zero objects in all: one rescue is under the 10% cap
    for (let k = 0; k < 8; k++) rig.mesh('server_hidden_x' + k, { depth: 0.6 + k * 0.01 }, 10 + k);
  }
  it('all-true zeros: hiding every one leaves the image alone', async () => {
    const rig = createDepthModelRig();
    fakeReadback(rig);
    rig.mesh('server_vis', { depth: 0.1 }, 3);
    rig.mesh('server_hidden_a', { depth: 0.3 }, 1);
    rig.mesh('server_hidden_b', { depth: 0.5 }, 2);
    const api = await setup(rig, { pixel: true });
    const px = (await api.capture()).round.pixel!;
    expect(px.negative!.count).toBeGreaterThanOrEqual(2);
    expect(px.negative!.diff).toBe(0);
    expect(judgePixel(px, TINY)).toEqual([]);
    api.dispose();
  });
  it('a false zero among the zeros is bisected, RESCUED (its draws become visible, flagged) and the pose keeps its verdicts', async () => {
    const rig = createDepthModelRig();
    falseZeroScene(rig);
    const api = await setup(rig, { pixel: true });
    const cap = await api.capture();
    const px = cap.round.pixel!;
    expect(px.negative!.initialDiff, 'the first read of the whole zero set changed the image').toBeGreaterThan(0);
    expect(px.negative!.rescuedNames).toEqual(['server_blind']);
    expect(px.negative!.recheck!.diff, 'the reduced zero set leaves the image alone').toBe(0);
    expect(px.negative!.diff).toBe(0);
    expect(judgePixel(px, TINY), 'the pose is not discarded').toEqual([]);
    const seen = byName(cap);
    expect(seen.get('server_blind')!.code, 'rescued = visible').toBe(REASON.visible);
    expect(seen.get('server_blind')!.flags & FLAG.zeroSetRescued).toBe(FLAG.zeroSetRescued);
    expect(seen.get('server_hidden_a')!.flags & FLAG.zeroSetRescued, 'a true zero is left alone').toBe(0);
    expect(seen.get('server_hidden_a')!.code).not.toBe(REASON.visible);
    expect(px.negative!.rescuedDraws).toBe(1);
    expect((px.negative as { rescuedIdx?: number[] }).rescuedIdx, 'the index list is not kept').toBeUndefined();
    // the counters follow the rows
    const tally = new Array(10).fill(0); for (const r of cap.round.rows) tally[r[2]]++;
    expect(cap.round.codes.slice(0, 7)).toEqual(tally.slice(0, 7));
    api.dispose();
  });
  it('MUTATION: without the row rewrite the rescued draw stays a waste draw', async () => {
    const rig = createDepthModelRig();
    falseZeroScene(rig);
    const src = mut(SWEEP_PAGE_SRC, "          rescueRows(rounds, round.pixel);\n", "");
    const api = await setup(rig, { pixel: true }, src);
    const cap = await api.capture();
    expect(byName(cap).get('server_blind')!.code, 'mutant: still a zero').not.toBe(REASON.visible);
    api.dispose();
  });
  /** Hiding X changes 3 px, hiding Y or Z changes 1 px each (a custom readback keyed by visibility); the tolerance is 1 px, so Y and Z are each inside it and 2 px together are not. */
  async function residualScene(src: string): Promise<SweepCapture> {
    const rig = createDepthModelRig();
    rig.mesh('server_vis', { depth: 0.1 }, 3);
    const x = rig.mesh('server_x', { depth: 0.4 }, 1), y = rig.mesh('server_y', { depth: 0.41 }, 2), z = rig.mesh('server_z', { depth: 0.42 }, 3);
    (rig.renderer as unknown as { readRenderTargetPixels: (...a: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
      const o = out as Uint8Array; o.fill(0);
      let k = 0;
      if (!x.visible) for (let i = 0; i < 3; i++) o[(k++) * 4] = 50;
      if (!y.visible) o[(k++) * 4] = 50;
      if (!z.visible) o[(k++) * 4] = 50;
    };
    const api = await setup(rig, { pixel: true, tolN: 1, tolD: 255, tolN2: 0, tolN3: 0 }, src);
    const cap = await api.capture();
    api.dispose();
    return cap;
  }
  it('the rescue needs a clean re-check: what is left hidden must stay inside the tolerance, or the pose fails and keeps its original rows', async () => {
    const cap = await residualScene(SWEEP_PAGE_SRC);
    const neg = cap.round.pixel!.negative!;
    expect(neg.rescuedNames).toEqual(['server_x']);
    expect(neg.recheck!.diff, 'y and z together are 2 px, over the 1 px tolerance').toBe(2);
    expect(judgePixel(cap.round.pixel!, { n: 1, d: 255 }).join(' ')).toContain('false zero');
    expect(byName(cap).get('server_x')!.flags & FLAG.zeroSetRescued, 'a failed pose keeps its rows').toBe(0);
    expect(byName(cap).get('server_x')!.code).not.toBe(REASON.visible);
  });
  it('MUTATION: a re-check that is not enforced rewrites the rows of a pose that is about to fail', async () => {
    const src = mut(SWEEP_PAGE_SRC, "            if (tolOk(rc.n, rc.max)) {\n              neg.rescuedIdx", "            if (true) {\n              neg.rescuedIdx");
    const cap = await residualScene(src);
    expect(byName(cap).get('server_x')!.flags & FLAG.zeroSetRescued, 'mutant: rewritten anyway').toBe(FLAG.zeroSetRescued);
  });
  it('the bisect budget is a cap: when it runs out every draw not yet cleared is rescued unexplained, the renders stay within the cap, and the pose still has to pass the re-check', async () => {
    const run = async (src: string) => {
      const rig = createDepthModelRig();
      fakeReadback(rig);
      rig.mesh('server_vis', { depth: 0.1 }, 3);
      for (let k = 0; k < 6; k++) rig.mesh('server_z' + k, { depth: 0.4 + k * 0.01 }, 1 + k);
      rig.mesh('server_blind', { depth: 0.2, px: 'tr', blind: true }, 9);
      const api = await setup(rig, { pixel: true, bisectBudget: 2 }, src);
      const cap = await api.capture();
      api.dispose();
      return cap;
    };
    const cap = await run(SWEEP_PAGE_SRC);
    const neg = cap.round.pixel!.negative!;
    expect(neg.bisectRenders, 'never more than the cap').toBeLessThanOrEqual(2);
    expect(neg.budgetSpent).toBe(true);
    expect(neg.unexplained!, 'objects rescued only because the budget ran out').toBeGreaterThan(0);
    expect(neg.rescued!).toBeGreaterThan(neg.rescuedNames!.filter((n) => n === 'server_blind').length);
    expect(neg.offenders!.join(' ')).toContain('bisect budget spent');
    expect(cap.round.pixel!.negative!.diff, 'the error went toward visible, so the reduced zero set is clean').toBe(0);
    expect(judgePixel(cap.round.pixel!, TINY).join(' '), 'but objects were declared visible without a pixel test: the pose stays untrusted').toContain('ran out of its budget');
    expect(byName(cap).get('server_blind')!.code).toBe(REASON.visible);
    const mutant = mut(SWEEP_PAGE_SRC, "if (neg.bisectRenders >= o.bisectBudget) {", "if (false) {");
    expect((await run(mutant)).round.pixel!.negative!.bisectRenders, 'mutant: no cap').toBeGreaterThan(2);
  });
  it('a pose that had to rescue more than the cap (10%) of its zero objects fails, at the cap it passes', async () => {
    expect(RESCUE_CAP).toBe(0.1);
    // 10 zero objects (the rig's own vis_plain is one of them), `falseZeros` of them blind in separate regions (each hides a different pixel)
    const run = async (falseZeros: number) => {
      const rig = createDepthModelRig();
      fakeReadback(rig);
      rig.mesh('server_vis', { depth: 0.1 }, 3);
      const blind = ['tr', 'br', 'bl'];
      for (let k = 0; k < 9 - falseZeros; k++) rig.mesh('server_true' + k, { depth: 0.3 + k * 0.01 }, 1 + k);
      for (let k = 0; k < falseZeros; k++) rig.mesh('server_blind' + k, { depth: 0.2, px: blind[k], blind: true }, 20 + k);
      const api = await setup(rig, { pixel: true });
      const px = (await api.capture()).round.pixel!;
      api.dispose();
      return px;
    };
    const one = await run(1);
    expect(one.negative!.count).toBe(10);
    expect(one.negative!.rescued).toBe(1);
    expect(one.negative!.budgetSpent).toBe(false);
    expect(judgePixel(one, TINY), '1 of 10 is exactly the cap').toEqual([]);
    const two = await run(2);
    expect(two.negative!.rescued).toBe(2);
    expect(two.negative!.diff, 'the rescue itself worked: the reduced zero set is clean').toBe(0);
    expect(judgePixel(two, TINY).join(' '), '2 of 10 is over it').toContain('over the 10% cap');
  });
  it('MUTATION: the page cap is a judgePixel term, pinned on a hand-built result (the term removed, the cap test above fails)', () => {
    const px = { base: 0, deterministic: 0, positive: null, notes: [], negative: { name: 'z', diff: 0, draws: 0, count: 20, rescued: 3, budgetSpent: false, bisectRenders: 8, unexplained: 0 } } as unknown as PixelControls;
    expect(judgePixel(px, TINY).join(' ')).toContain('3 of 20 zero objects (15.0%)');
    (px.negative as { rescued: number }).rescued = 2;
    expect(judgePixel(px, TINY)).toEqual([]);
  });
  /** 299 true zeros in a grid on the right of the frame, a decoy and a blind object next to each other on the left: hiding the blind one changes a block of 20 px around it. */
  async function seededScene(src: string, diffAt: (bx: number, by: number) => [number, number]): Promise<PixelControls> {
    const rig = createDepthModelRig();
    const vis = rig.mesh('server_vis', { depth: 0.1 }, 3);
    for (let k = 0; k < 299; k++) { const m = rig.mesh('server_far' + k, { depth: 0.5 + k * 1e-5 }, 1); m.scale.set(0.08, 0.08, 0.08); m.position.set(0.3 + (k % 20) * 0.1, -2 + Math.floor(k / 20) * 0.25, 0); m.updateMatrixWorld(); }
    const decoy = rig.mesh('server_decoy', { depth: 0.6 }, 2); decoy.scale.set(0.08, 0.08, 0.08); decoy.position.set(-1.1, 0.6, 0); decoy.updateMatrixWorld();
    const blind = rig.mesh('server_blind', { depth: 0.2, px: 'tr', blind: true }, 9); blind.scale.set(0.08, 0.08, 0.08); blind.position.set(-1, 0.6, 0); blind.updateMatrixWorld();
    const pp = blind.position.clone().project(rig.camera);
    const [bx, by] = diffAt(Math.round((pp.x * 0.5 + 0.5) * 64), Math.round((pp.y * 0.5 + 0.5) * 64));
    (rig.renderer as unknown as { readRenderTargetPixels: (...x: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, w: unknown, _h: unknown, out: unknown) => {
      const o = out as Uint8Array, W = w as number; o.fill(0);
      if (!vis.visible) for (let i = 0; i < 100; i++) o[(W * 40 + i) * 4 + 1] = 90;
      if (!blind.visible) for (let yy = by - 1; yy <= by + 2; yy++) for (let xx = bx - 2; xx <= bx + 2; xx++) o[(yy * W + xx) * 4] = 200;
    };
    const api = await setup(rig, { pixel: true }, src);
    const px = (await api.capture()).round.pixel!;
    api.dispose();
    return px;
  }
  it('the search is seeded with the objects that cover the changed pixels: one blind object among 300 zeros is found in at most 4 renders', async () => {
    const px = await seededScene(SWEEP_PAGE_SRC, (x, y) => [x, y]);
    expect(px.negative!.count, '299 + decoy + blind + the rig\'s own').toBeGreaterThanOrEqual(301);
    expect(px.negative!.rescuedNames).toEqual(['server_blind']);
    expect(px.negative!.seeded, 'the suspects were the two objects around the pixels').toBe(2);
    expect(px.negative!.bisectRenders).toBeLessThanOrEqual(4);
    expect(px.negative!.diff).toBe(0);
    expect(judgePixel(px, TINY)).toEqual([]);
    // mutant: no seed, the whole zero set is halved (about 2 * log2(301) renders)
    const mutant = mut(SWEEP_PAGE_SRC, "if (zeros.length > 1 && neg.bisectRenders < o.bisectBudget) {", "if (false) {");
    const m = await seededScene(mutant, (x, y) => [x, y]);
    expect(m.negative!.rescuedNames, 'the mutant still finds it').toEqual(['server_blind']);
    expect(m.negative!.bisectRenders, 'but at the old cost').toBeGreaterThan(4);
  });
  it('when no zero object covers the changed pixels the whole set is bisected as before (the seed is a shortcut, never a requirement)', async () => {
    const px = await seededScene(SWEEP_PAGE_SRC, () => [58, 4]);
    expect(px.negative!.seeded).toBeUndefined();
    expect(px.negative!.rescuedNames).toEqual(['server_blind']);
    expect(px.negative!.bisectRenders).toBeGreaterThan(4);
    expect(px.negative!.diff).toBe(0);
  });
  /** Three blind objects at the bottom, the top and the middle of the frame among 299 true zeros: hiding each changes a block of 20 px around it. The first differing pixels in raster order are all the bottom one's. */
  async function spreadScene(src: string, opts: Record<string, unknown> = {}): Promise<PixelControls> {
    const rig = createDepthModelRig();
    const vis = rig.mesh('server_vis', { depth: 0.1 }, 3);
    for (let k = 0; k < 299; k++) { const m = rig.mesh('server_far' + k, { depth: 0.5 + k * 1e-5 }, 1); m.scale.set(0.08, 0.08, 0.08); m.position.set(0.5 + (k % 20) * 0.1, -2 + Math.floor(k / 20) * 0.25, 0); m.updateMatrixWorld(); }
    const spots: Array<[string, number, number]> = [['server_blind_low', -1.5, -2], ['server_blind_mid', -0.5, 0.1], ['server_blind_top', -1.5, 2]];
    const blinds = spots.map(([n, x, y], k) => { const b = rig.mesh(n, { depth: 0.2, px: 'tr', blind: true }, 9 + k); b.scale.set(0.08, 0.08, 0.08); b.position.set(x, y, 0); b.updateMatrixWorld(); const pp = b.position.clone().project(rig.camera); return { b, at: [Math.round((pp.x * 0.5 + 0.5) * 64), Math.round((pp.y * 0.5 + 0.5) * 64)] as [number, number] }; });
    (rig.renderer as unknown as { readRenderTargetPixels: (...x: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, w: unknown, _h: unknown, out: unknown) => {
      const o = out as Uint8Array, W = w as number; o.fill(0);
      if (!vis.visible) for (let i = 0; i < 100; i++) o[(W * 40 + i) * 4 + 1] = 90;
      for (const { b, at } of blinds) if (!b.visible) for (let yy = at[1] - 1; yy <= at[1] + 2; yy++) for (let xx = at[0] - 2; xx <= at[0] + 2; xx++) o[(yy * W + xx) * 4] = 200;
    };
    const api = await setup(rig, { pixel: true, ...opts }, src);
    const px = (await api.capture()).round.pixel!;
    api.dispose();
    return px;
  }
  it('SPREAD SEED: offenders in different parts of the frame are all covered by the seed sample (up to 32 pixels over the whole change), so a false zero in the first rows no longer defeats it', async () => {
    const px = await spreadScene(SWEEP_PAGE_SRC);
    expect(px.negative!.rescuedNames!.slice().sort()).toEqual(['server_blind_low', 'server_blind_mid', 'server_blind_top']);
    expect(px.negative!.seeded, 'seeded with the objects around the sampled pixels').toBeGreaterThanOrEqual(3);
    expect(px.negative!.bisectRenders, 'one seed render and a bisect of the few suspects').toBeLessThanOrEqual(8);
    expect(px.negative!.budgetSpent).toBe(false);
    expect(px.negative!.diff).toBe(0);
    expect(judgePixel(px, TINY), '3 of 302 is far under the cap').toEqual([]);
    // mutant: the sample is the first 6 pixels in raster order (all the bottom object's): the seed render is not clean (the other two stay hidden) and the whole set is halved at the old cost
    const old = mut(SWEEP_PAGE_SRC, "const sus = coveringAny(zeros, ng.spread);", "const sus = coveringAny(zeros, ng.at);");
    const m = await spreadScene(old);
    expect(m.negative!.seeded, 'mutant: the seed is abandoned').toBeUndefined();
    expect(m.negative!.rescuedNames!.slice().sort(), 'but the offenders are still found').toEqual(['server_blind_low', 'server_blind_mid', 'server_blind_top']);
    expect(m.negative!.bisectRenders, 'at more than the seeded cost').toBeGreaterThan(8);
  });
  it('the default bisect budget is 64 renders', () => {
    expect(SWEEP_PAGE_SRC).toContain('bisectBudget: 64,');
  });
  it('the first rescued objects are recorded with what each of their draws read at every stage', async () => {
    const px = await spreadScene(SWEEP_PAGE_SRC);
    const det = px.negative!.rescuedDetail!;
    expect(det.map((d) => d.name).sort()).toEqual(['server_blind_low', 'server_blind_mid', 'server_blind_top']);
    expect(det[0].sub).toBe('server-object');
    // a blind draw: the naive and cross queries never see it (n = 0), the final one neither (f = 0), and the reason is a zero one
    const d0 = det[0].draws[0];
    expect(d0.length).toBe(6);
    expect(d0[0], 'n').toBe(0);
    expect(d0[1], 'f').toBe(0);
    expect(d0[5], 'reason code').not.toBe(REASON.visible);
    const mutant = mut(SWEEP_PAGE_SRC, "neg.rescuedDetail = rescued.slice(0, 8)", "neg.rescuedDetail = [].concat(rescued.slice(0, 0))");
    expect((await spreadScene(mutant)).negative!.rescuedDetail, 'mutant: nothing recorded').toEqual([]);
  });
  it('a baseline that moved over the window fails the pose (one more plain render at the end must equal it)', async () => {
    const run = async (driftAtRead: number) => {
      const rig = createDepthModelRig();
      const vis = rig.mesh('server_vis', { depth: 0.1 }, 3);
      rig.mesh('server_hidden', { depth: 0.3 }, 1);
      let reads = 0;
      (rig.renderer as unknown as { readRenderTargetPixels: (...x: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
        const o = out as Uint8Array; o.fill(0);
        reads++;
        if (!vis.visible) for (let i = 0; i < 100; i++) o[i * 4] = 50;
        if (reads === driftAtRead) for (let i = 0; i < 30; i++) o[(200 + i) * 4] = 40;
      };
      const api = await setup(rig, { pixel: true });
      const px = (await api.capture()).round.pixel!;
      api.dispose();
      return { px, reads };
    };
    const base = await run(-1);
    expect(base.px.drift, 'no drift: the last render equals the baseline').toEqual({ n: 0, max: 0 });
    expect(judgePixel(base.px, TINY)).toEqual([]);
    // the same scene with ONLY the last read of the window moved: determinism and both other controls pass, the drift check is what fails
    const d = await run(base.reads);
    expect(d.px.drift!.n).toBe(30);
    expect(d.px.deterministic).toBe(0);
    expect(judgePixel(d.px, TINY).join(' ')).toContain('drifted over the window');
  });
  it('a rescued pose that keeps its rescue writes no negative crop; a pose that fails its re-check keeps its crop and the owners of the diff', async () => {
    const g = globalThis as unknown as { document?: unknown };
    const had = Object.prototype.hasOwnProperty.call(g, 'document');
    const doc0 = g.document;
    const ctx = { imageSmoothingEnabled: false, fillStyle: '', fillRect() { /* stub */ }, createImageData: (w: number, h: number) => ({ data: new Uint8Array(w * h * 4) }), putImageData() { /* stub */ }, drawImage() { /* stub */ } };
    g.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ctx, toDataURL: () => 'data:image/png;base64,AAAA' }) };
    try {
      const rig = createDepthModelRig();
      fakeReadback(rig);
      rig.mesh('server_vis', { depth: 0.1 }, 3);
      rig.mesh('server_hidden', { depth: 0.3 }, 1);
      rig.mesh('server_blind', { depth: 0.2, px: 'tr', blind: true }, 9);
      const api = await setup(rig, { pixel: true });
      const ok = (await api.capture()).round.pixel!;
      api.dispose();
      expect(ok.negative!.initialDiff, 'the first read changed the image').toBeGreaterThan(0);
      expect(ok.negative!.rescuedNames).toEqual(['server_blind']);
      expect(ok.negative!.diff).toBe(0);
      expect(ok.crops!.filter((c) => c.control === 'negative'), 'a passing pose has no negative crop').toEqual([]);
      expect(ok.negative!.who ?? null, 'the re-check is clean: no stale owners of the first read').toBeNull();
      // a pose whose re-check fails (y and z together are over the tolerance): the crop stays
      const bad = (await residualScene(SWEEP_PAGE_SRC)).round.pixel!;
      expect(bad.negative!.recheck!.diff).toBe(2);
      expect(bad.crops!.filter((c) => c.control === 'negative').length, 'a failed pose keeps its crop').toBe(1);
      // mutant: the crop is never dropped
      const mutant = mut(SWEEP_PAGE_SRC, "for (let k = crops.length - 1; k >= 0; k--) if (crops[k].control === 'negative') crops.splice(k, 1);", "");
      const rig2 = createDepthModelRig();
      fakeReadback(rig2);
      rig2.mesh('server_vis', { depth: 0.1 }, 3);
      rig2.mesh('server_hidden', { depth: 0.3 }, 1);
      rig2.mesh('server_blind', { depth: 0.2, px: 'tr', blind: true }, 9);
      const api2 = await setup(rig2, { pixel: true }, mutant);
      const m = (await api2.capture()).round.pixel!;
      api2.dispose();
      expect(m.crops!.filter((c) => c.control === 'negative').length, 'mutant: the stale crop is written').toBe(1);
    } finally { if (had) g.document = doc0; else delete g.document; }
  });
  it('a negative read inside any of the three tiers is not a failure and rescues nothing (the page judges with the node side tiers)', async () => {
    const run = async (n: number, delta: number) => {
      const rig = createDepthModelRig();
      rig.mesh('server_vis', { depth: 0.1 }, 3);
      const z = rig.mesh('server_z', { depth: 0.4 }, 1);
      (rig.renderer as unknown as { readRenderTargetPixels: (...x: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
        const o = out as Uint8Array; o.fill(0);
        if (!z.visible) for (let i = 0; i < n; i++) o[i * 4] = delta;
      };
      const api = await setup(rig, { pixel: true, tolN: 16, tolD: 10, tolN2: 4, tolD2: 32, tolN3: 64 });
      const px = (await api.capture()).round.pixel!;
      api.dispose();
      return px.negative!;
    };
    const t1 = await run(16, 10); expect([t1.initialDiff, t1.rescued]).toEqual([16, 0]);
    const t2 = await run(4, 32); expect([t2.initialDiff, t2.rescued]).toEqual([4, 0]);
    const t3 = await run(64, 1); expect([t3.initialDiff, t3.rescued]).toEqual([64, 0]);
    const over = await run(17, 10); expect(over.rescued, 'one pixel over the tier fails and is bisected').toBe(1);
    const over3 = await run(65, 1); expect(over3.rescued).toBe(1);
  });
  it('MUTATION: hiding one zero object (the old control) misses the false zero', async () => {
    const rig = createDepthModelRig();
    falseZeroScene(rig);
    const src = mut(SWEEP_PAGE_SRC, "        img(zeros, bufB);\n        const ng = imageStat(bufA, bufB, w, true);", "        img([zeros[0]], bufB);\n        const ng = imageStat(bufA, bufB, w, true);");
    const api = await setup(rig, { pixel: true }, src);
    const px = (await api.capture()).round.pixel!;
    expect(px.negative!.diff, 'mutant: the one hidden zero is a true zero').toBe(0);
    api.dispose();
  });
});

describe('review F5: the precision fallback and the stencil replay', () => {
  it('a draw that misses EQUAL against its own pre-pass depth but passes LEQUAL with a pull toward the camera is counted visible and reported', async () => {
    const rig = createDepthModelRig();
    rig.mesh('server_drift', { depth: 0.5, drift: 0.001 }, 1);
    rig.mesh('server_ok', { depth: 0.5, px: 'tr' }, 2);
    const api = await setup(rig);
    const cap = await api.capture();
    const row = cap.round.rows.find((r) => cap.newObjects[r[0]].n === 'server_drift')!;
    expect(row[2]).toBe(REASON.visible);
    expect(row[3] & FLAG.precision).toBe(FLAG.precision);
    expect(cap.round.suspects).toBe(1);
    expect(byName(cap).get('server_ok')!.flags & FLAG.precision).toBe(0);
    api.dispose();
  });
  it('MUTATION: without the fallback the drifting draw is called hidden', async () => {
    const rig = createDepthModelRig();
    rig.mesh('server_drift', { depth: 0.5, drift: 0.001 }, 1);
    const src = mut(SWEEP_PAGE_SRC, "if (d.elig && !d.control && d.f === 0 && d.fb === 1) {", "if (false) {");
    const api = await setup(rig, {}, src);
    const seen = byName(await api.capture());
    expect(seen.get('server_drift')!.code).not.toBe(REASON.visible);
    api.dispose();
  });
  function clipScene(rig: DepthModelRig): void {
    const marker = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilRef: 128, stencilZPass: THREE.ReplaceStencilOp, stencilWriteMask: 0xff });
    const cell = new THREE.MeshBasicMaterial({ stencilWrite: true, stencilFunc: THREE.EqualStencilFunc, stencilRef: 128, stencilWriteMask: 0 });
    rig.mesh('portal_punch', { depth: 0.3, px: 'c' }, 1, marker);
    rig.mesh('envcell_clipped', { depth: 0.5, px: 'c' }, 2, cell);
  }
  it('a draw clipped by a stencil the frame wrote is queried against the replayed stencil', async () => {
    const rig = createDepthModelRig();
    clipScene(rig);
    const api = await setup(rig);
    const cap0 = await api.capture();
    const seen = byName(cap0);
    expect(seen.get('envcell_clipped')!.code).toBe(REASON.visible);
    // visible for the RIGHT reason: the replay rebuilt the clip (no precision rescue, no replay mismatch), so losing the FQ writer replay fails here and not only in a text-matching mutant
    expect(seen.get('envcell_clipped')!.flags & FLAG.precision, 'not rescued by the LEQUAL cross-check').toBe(0);
    expect(seen.get('envcell_clipped')!.why, 'not a replay mismatch').not.toBe(5);
    expect(cap0.round.suspects).toBe(0);
    expect(cap0.round.stencilMismatch).toBe(0);
    expect(seen.get('portal_punch')!.code, 'the writer is infrastructure').toBe(REASON.infra);
    api.dispose();
  });
  it('MUTATION: without the stencil replay in the final stage the clipped draw reads hidden', async () => {
    const rig = createDepthModelRig();
    clipScene(rig);
    const src = mut(SWEEP_PAGE_SRC, "      if (d.sw) run(m, false, false, undefined, undefined, camera, scene, geometry, ob, group);\n      else {\n        queried(d, 'f',", "      if (d.sw) return undefined;\n      else {\n        queried(d, 'f',");
    const api = await setup(rig, {}, src);
    const seen = byName(await api.capture());
    // the replay lost the clip, yet the game-order naive stage sampled the draw: it is never a silent noRaster. The cross-check calls it a precision suspect, or the why stage calls it 5; either way it is counted visible
    const s = seen.get('envcell_clipped')!;
    expect(s.code).toBe(REASON.visible);
    expect((s.flags & 256) !== 0, 'flagged as a precision suspect (the cross-check stage still has the marks the why stage rebuilt)').toBe(true);
    expect(s.why, 'never a why-5: c is read in game order').not.toBe(5);
    const cap = await (async () => { const rig2 = createDepthModelRig(); clipScene(rig2); const api2 = await setup(rig2, {}, src); const c2 = await api2.capture(); api2.dispose(); return c2; })();
    expect(cap.round.suspects).toBe(1);
    expect(cap.round.stencilMismatch).toBe(0);
    expect(judgeSuspects(cap.round).join(' '), 'a broken FQ writer replay fails the pose through the 5% cap on precision suspects').toContain('the replay is not trusted');
    expect(judgePass(cap.round).join(' ')).toContain('the replay is not trusted');
    api.dispose();
  });
  /** Three punches and the cells they clip in three regions, a visible object and true zeros behind it: the pixel controls read this one. */
  function clippedRegionsScene(rig: DepthModelRig): void {
    fakeReadback(rig);
    rig.mesh('server_vis', { depth: 0.1, px: 'bl' }, 40);
    for (let k = 0; k < 7; k++) rig.mesh('server_hidden' + k, { depth: 0.3 + k * 0.01, px: 'bl' }, 41 + k);
    ['c', 'tr', 'br'].forEach((px, k) => {
      const marker = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilRef: 128, stencilZPass: THREE.ReplaceStencilOp, stencilWriteMask: 0x80 });
      const cell = new THREE.MeshBasicMaterial({ stencilWrite: true, stencilFunc: THREE.EqualStencilFunc, stencilRef: 128, stencilWriteMask: 0 });
      rig.mesh('portal_punch' + k, { depth: 0.3, px }, 1 + k * 2, marker);
      rig.mesh('envcell_clipped' + k, { depth: 0.5, px }, 2 + k * 2, cell);
    });
  }
  it('F1: a replay that loses the stencil writers in BOTH the final and the why stage (no precision suspect, no why 5) is caught by the pixel negative control: the clipped draws are false zeros and the pose fails on the rescue cap', async () => {
    const run = async (src: string) => {
      const rig = createDepthModelRig();
      clippedRegionsScene(rig);
      const api = await setup(rig, { pixel: true }, src);
      const cap = await api.capture();
      api.dispose();
      return cap;
    };
    const healthy = await run(SWEEP_PAGE_SRC);
    expect(judgePixel(healthy.round.pixel!, TINY), 'healthy replay: the pixel controls pass').toEqual([]);
    expect(judgeSuspects(healthy.round)).toEqual([]);
    expect(healthy.round.pixel!.negative!.rescued).toBe(0);
    const PUNCH_FQ = "      if (d.sw) run(m, false, false, undefined, undefined, camera, scene, geometry, ob, group);\n      else {\n        queried(d, 'f'";
    const noFq = mut(SWEEP_PAGE_SRC, PUNCH_FQ, "      if (d.sw) return undefined;\n      else {\n        queried(d, 'f'");
    const broken = mut(noFq, "      if (d.sw) { run(m, false, false, undefined, undefined, camera, scene, geometry, ob, group); return undefined; }\n      if (d.infra) return undefined;\n", "      if (d.sw || d.infra) return undefined;\n");
    const cap = await run(broken);
    expect(cap.round.stencilMismatch, 'not a why-5 (c is read in game order)').toBe(0);
    expect(judgeSuspects(cap.round), 'nor a precision suspect: the cross-check inherits the lost marks').toEqual([]);
    expect(judgePass(cap.round), 'nothing in the pass judge sees it: only the pixel control can').toEqual([]);
    const neg = cap.round.pixel!.negative!;
    expect(neg.rescuedNames!.slice().sort(), 'the three clipped draws are the false zeros').toEqual(['envcell_clipped0', 'envcell_clipped1', 'envcell_clipped2']);
    expect(judgePixel(cap.round.pixel!, TINY).join(' ')).toContain('over the 10% cap');
    // mutant: the cap term removed from judgePixel is pinned by the cap tests above; here the negative control itself is mutated away (no zero-set hide) and nothing catches the break
    const noNeg = mut(broken, "      if (zeros.length) {\n        img(zeros, bufB);", "      if (false) {\n        img(zeros, bufB);");
    const blind = await run(noNeg);
    expect(blind.round.pixel!.negative, 'mutant: without the negative control').toBeNull();
    expect(judgePixel(blind.round.pixel!, TINY), 'mutant: nothing in the pixel judge catches it either').toEqual([]);
    expect(judgePass(blind.round), 'nor the pass judge').toEqual([]);
  });
});

describe('review F6: replay fidelity gates the pose', () => {
  it('a frame that draws the world twice is multi-pass and the pose is not trusted', async () => {
    const rig = createDepthModelRig();
    coveredBehindOccluder(rig);
    const api = await setup(rig, {}, SWEEP_PAGE_SRC, REASON_SRC, {}, async () => { rig.renderer.render(rig.scene, rig.camera); rig.renderer.render(rig.scene, rig.camera); });
    const cap = await api.capture();
    expect(cap.multiPass).toBe(true);
    expect(judgeCapture(cap).join(' ')).toContain('multi-pass');
    api.dispose();
  });
  it('MUTATION: without the per-frame main-render count a two-render frame passes as one', async () => {
    const rig = createDepthModelRig();
    coveredBehindOccluder(rig);
    const src = mut(SWEEP_PAGE_SRC, "multiPass: maxMain > 1 && !S.jobs,", "multiPass: false,");
    const api = await setup(rig, {}, src, REASON_SRC, {}, async () => { rig.renderer.render(rig.scene, rig.camera); rig.renderer.render(rig.scene, rig.camera); });
    const cap = await api.capture();
    expect(judgeCapture(cap).join(' ')).not.toContain('multi-pass');
    api.dispose();
  });
  it('a single render per frame is not multi-pass; an indoor view with no frame host is refused', async () => {
    const rig = createDepthModelRig();
    coveredBehindOccluder(rig);
    const api = await setup(rig);
    const cap = await api.capture();
    expect(cap.multiPass).toBe(false);
    expect(judgeCapture(cap)).toEqual([]);
    api.dispose();
    const rig2 = createDepthModelRig();
    coveredBehindOccluder(rig2);
    const api2 = await setup(rig2, {}, SWEEP_PAGE_SRC, REASON_SRC, { indoorView: () => true });
    // an indoor frame without a frame host cannot be delimited: the capture refuses (the CLI turns that into a refused location) instead of replaying one arbitrary pass
    await expect(api2.capture()).rejects.toThrow(/NO_FRAME_HOST/);
    api2.dispose();
  });
  it('judgeCapture names a draw-count difference and a replay mismatch', async () => {
    const rig = createDepthModelRig();
    coveredBehindOccluder(rig);
    const api = await setup(rig);
    const cap = await api.capture();
    api.dispose();
    const bad = { ...cap, round: { ...cap.round, fidelity: { real: 5, seq: 7, mismatch: 2 } } };
    const text = judgeCapture(bad).join(' | ');
    expect(text).toContain('replay draw count 7 != the frame\'s own 5');
    expect(text).toContain('replay mismatch: 2');
  });
  it('the replay\'s draw count equals the frame\'s own on a clean scene', async () => {
    const rig = createDepthModelRig();
    coveredBehindOccluder(rig);
    const api = await setup(rig);
    const cap = await api.capture();
    expect(cap.round.fidelity.real).toBe(cap.round.fidelity.seq);
    expect(cap.round.fidelity.real).toBeGreaterThan(0);
    api.dispose();
  });
});

describe('review F7: the pre-pass controls stay out of the real draws\' depth', () => {
  it('a real draw whose only pixels are the controls\' corner reads visible', async () => {
    const rig = createDepthModelRig();
    rig.mesh('server_corner', { depth: 0.5, px: 'br' }, 1);
    const api = await setup(rig);
    const cap = await api.capture();
    expect(byName(cap).get('server_corner')!.code).toBe(REASON.visible);
    expect(cap.round.controls.vc_control_pp_far).toEqual({ n: 1, f: 0, c: 1 });
    expect(cap.round.controls.vc_control_pp_near).toEqual({ n: 1, f: 1, c: 1 });
    api.dispose();
  });
  it('MUTATION: the controls in the shared pre-pass hide the corner draw', async () => {
    const rig = createDepthModelRig();
    rig.mesh('server_corner', { depth: 0.5, px: 'br' }, 1);
    const src = mut(SWEEP_PAGE_SRC, "    } else if (mode === 'FP') {\n      if (d.pp) return undefined;\n", "    } else if (mode === 'FP') {\n");
    const api = await setup(rig, {}, src);
    const seen = byName(await api.capture());
    expect(seen.get('server_corner')!.code).not.toBe(REASON.visible);
    api.dispose();
  });
});

describe('review F8: shadow draws are those of the capture frame only', () => {
  function shadowCaster(rig: DepthModelRig, per: number): void {
    const m = rig.mesh('server_caster', { depth: 0.5 }, 1);
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshBasicMaterial();
    const holder = new THREE.Mesh(geo, mat); holder.name = 'server_shadowed';
    // a main-pass draw that makes `per` shadow-pass draws (scene null) while the frame renders, like three's shadow map pass does
    m.onBeforeRender = () => { for (let i = 0; i < per; i++) rig.renderer.renderBufferDirect(rig.camera, null as never, geo, mat, holder, null as never); };
  }
  it('counts one frame of shadow draws even when several frames were rendered before the capture', async () => {
    const rig = createDepthModelRig();
    shadowCaster(rig, 2);
    const api = await setup(rig, { shadowFrames: 3 });
    const cap = await api.capture();
    expect(cap.shadowDraws).toBe(2);
    expect(cap.shadow.reduce((a, r) => a + r[1], 0)).toBe(2);
    api.dispose();
  });
  it('MUTATION: without the per-frame reset the settle frames pile up', async () => {
    const rig = createDepthModelRig();
    shadowCaster(rig, 2);
    const src = mut(SWEEP_PAGE_SRC, "        if (!(fr && fr.indoor)) { S.shadow = new Map(); S.shadowDraws = 0; }", "        if (!(fr && fr.indoor)) { }");
    const api = await setup(rig, { shadowFrames: 3 }, src);
    const cap = await api.capture();
    expect(cap.shadowDraws).toBeGreaterThan(2);
    api.dispose();
  });
});

describe('review F10: animation cannot fail the determinism control', () => {
  function waterScene(rig: DepthModelRig): void {
    fakeReadback(rig);
    rig.mesh('server_vis', { depth: 0.1 }, 3);
    rig.mesh('dw_water_plane', { depth: 0.6, px: 'br' }, 4);
  }
  it('a time-driven water draw is hidden for the pixel renders, so two renders match; it is shown again after', async () => {
    const rig = createDepthModelRig();
    waterScene(rig);
    const water = rig.scene.children.find((c) => c.name === 'dw_water_plane')!;
    const api = await setup(rig, { pixel: true });
    const px = (await api.capture()).round.pixel!;
    expect(px.deterministic).toBe(0);
    expect(water.visible).toBe(true);
    api.dispose();
  });
  it('MUTATION: with the animated subsystems left on, the same scene fails determinism', async () => {
    const rig = createDepthModelRig();
    waterScene(rig);
    const src = mut(SWEEP_PAGE_SRC, "    for (const ob of anim) ob.visible = false;\n", "");
    const api = await setup(rig, { pixel: true }, src);
    const px = (await api.capture()).round.pixel!;
    expect(px.deterministic).toBeGreaterThan(0);
    api.dispose();
  });
});

describe('re-review N1: the replay target must be 8-bit readable even when the game target is HalfFloat', () => {
  const sceneFor = (rig: DepthModelRig): void => {
    fakeReadback(rig);
    rig.mesh('server_vis', { depth: 0.1 }, 3);
    rig.mesh('server_hidden_a', { depth: 0.3 }, 1);
  };
  it('a HalfFloat game target (the high preset) gets an UnsignedByte replay target with the same samples, and the pixel controls read back', async () => {
    const rig = createDepthModelRig({ samples: 4 });
    expect(rig.target!.texture.type, 'the game target of this rig is HalfFloat, like the grade stage\'s').toBe(THREE.HalfFloatType);
    sceneFor(rig);
    const api = await setup(rig, { pixel: true });
    const cap = await api.capture();
    const rt = (api.state as { rt: THREE.WebGLRenderTarget }).rt;
    expect(rt.texture.type).toBe(THREE.UnsignedByteType);
    expect(rt.samples).toBe(4);
    const px = cap.round.pixel!;
    expect(px.positive!.name).toBe('server_vis');
    expect(px.positive!.diff, 'hiding the visible mesh changes the image').toBeGreaterThan(0);
    expect(judgePixel(px, TINY)).toEqual([]);
    api.dispose();
  });
  it('the real three readback is called with an UnsignedByte read into a Uint8Array', async () => {
    const rig = createDepthModelRig({ samples: 4 });
    rig.mesh('server_vis', { depth: 0.1 }, 3); // three's own readRenderTargetPixels stays in place: only gl.readPixels below is observed
    rig.mesh('server_hidden_a', { depth: 0.3 }, 1);
    const gl = rig.renderer.getContext() as unknown as Record<string, unknown>;
    const calls: Array<{ type: unknown; buf: unknown }> = [];
    gl.readPixels = (_x: number, _y: number, _w: number, _h: number, _f: number, type: number, buf: unknown) => { calls.push({ type, buf }); };
    const api = await setup(rig, { pixel: true });
    await api.capture();
    expect(calls.length, 'three read the replay target').toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.type).toBe((rig.renderer.getContext() as WebGL2RenderingContext).UNSIGNED_BYTE);
      expect(c.buf).toBeInstanceOf(Uint8Array);
    }
    api.dispose();
  });
  it('MUTATION: copying the game target\'s colour type back onto the replay target makes the readback fail', async () => {
    const rig = createDepthModelRig({ samples: 4 });
    sceneFor(rig);
    const src = mut(SWEEP_PAGE_SRC, "    const opt = { depthBuffer: true, stencilBuffer: true, samples: samples };\n", "    const opt = { depthBuffer: true, stencilBuffer: true, samples: samples };\n    if (target0 && target0.texture) { opt.type = target0.texture.type; opt.format = target0.texture.format; }\n");
    const api = await setup(rig, { pixel: true }, src);
    let failed = false;
    try { const px = (await api.capture()).round.pixel; failed = !px || judgePixel(px, TINY).length > 0; } catch { failed = true; }
    expect(failed, 'the type copy must be caught by this test').toBe(true);
    api.dispose();
  });
});

describe('re-review N3: terrain zero draws are in the whole-zero-set control', () => {
  function terrainScene(rig: DepthModelRig): void {
    fakeReadback(rig);
    rig.mesh('server_vis', { depth: 0.1 }, 3);
    rig.mesh('server_hidden_a', { depth: 0.3 }, 1);
    // a terrain chunk the queries call zero while it is on screen: a false verdict the image shows
    rig.mesh('terrainpool', { depth: 0.2, px: 'tr', blind: true }, 9);
    for (let k = 0; k < 9; k++) rig.mesh('server_hidden_x' + k, { depth: 0.6 + k * 0.01 }, 10 + k); // ten zero objects in all: one rescue is at the 10% cap
  }
  it('a false zero on a terrain draw is hidden with the zero set and named', async () => {
    const rig = createDepthModelRig();
    terrainScene(rig);
    const api = await setup(rig, { pixel: true });
    const cap = await api.capture();
    expect(byName(cap).get('terrainpool')!.flags & FLAG.zeroSetRescued, 'the terrain draw read as a zero and was rescued').toBe(FLAG.zeroSetRescued);
    const px = cap.round.pixel!;
    expect(px.negative!.rescuedNames).toEqual(['terrainpool']);
    expect(byName(cap).get('terrainpool')!.code, 'rescued').toBe(REASON.visible);
    expect(judgePixel(px, TINY)).toEqual([]);
    api.dispose();
  });
  it('MUTATION: with terrain left out of the zero set the same false zero ships unnoticed', async () => {
    const rig = createDepthModelRig();
    terrainScene(rig);
    const src = mut(SWEEP_PAGE_SRC, "!ZERO_SKIP[sub]) zeros.push(ob);", "!NOT_VISUAL[sub]) zeros.push(ob);");
    const api = await setup(rig, { pixel: true }, src);
    const px = (await api.capture()).round.pixel!;
    expect(px.negative!.diff).toBe(0);
    api.dispose();
  });
});

describe('re-review N5: a large share of precision suspects makes the pose untrusted', () => {
  async function driftCapture(): Promise<SweepCapture> {
    const rig = createDepthModelRig();
    rig.mesh('server_drift', { depth: 0.5, drift: 0.001 }, 1);
    rig.mesh('server_ok', { depth: 0.5, px: 'tr' }, 2);
    const api = await setup(rig);
    const cap = await api.capture();
    api.dispose();
    return cap;
  }
  it('1 suspect in 2 judged draws is over the cap and is named; the same pose with a clean share passes', async () => {
    const cap = await driftCapture();
    expect(cap.round.suspects).toBe(1);
    expect(cap.round.judged, 'the suspect and the clean draw are both judged').toBeGreaterThanOrEqual(2);
    expect(judgeCapture(cap).join(' ')).toContain('zero under EQUAL but were sampled by the LEQUAL cross-check');
    expect(judgeCapture({ ...cap, round: { ...cap.round, suspects: 0 } })).toEqual([]);
  });
  it('the cap is 5% of the judged draws: 1 in 20 is allowed, 2 in 20 is not', async () => {
    const cap = await driftCapture();
    expect(judgeCapture({ ...cap, round: { ...cap.round, suspects: 1, judged: 20 } })).toEqual([]);
    expect(judgeCapture({ ...cap, round: { ...cap.round, suspects: 2, judged: 20 } }).length).toBe(1);
  });
});
