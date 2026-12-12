/**
 * acgl2 per-object light choice (A3.4): allocation and CPU of the frame path, in a file of its own (other tests in one file pollute the young-generation probe's shapes).
 *
 * The scene is the real Holtburg buildings of tests/verify-acgl2-object-lights-dat.ts (67 cells, 14 pooled lights, a creature at 20 places, a torch-bearer, the viewer
 * light), through the real Acgl2 on the fake GL. The frame is `setCellFrame` + `setViewerLight` + `beginFrame` (pool gather, bake refresh, dynamic list, Lights block, cull
 * with the per-part pick). The probe is `youngGrowth` paired with a positive control. The CPU figures are printed (`OBJLIGHT-CPU ...`) and bounded generously: they are
 * wall time of the CPU side only (the GL is a fake), on whatever machine runs the file. Skips without the dats.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, pickObjectLights, type Acgl2Dats, type CellFrameInput, type FrameInput } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });
type V3 = [number, number, number];
interface Golden { cells: number[]; player: V3; viewer: { pos: V3 }; torch: { setupId: number; cell: number; pos: V3 }; objects: Array<{ setupId: number; cell: number; pos: V3; yaw: number }> }

const entryOf = (pos: V3, yaw: number): Float64Array => {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return Float64Array.from([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, pos[0], pos[1], pos[2], 1]);
};
class Ids { ids: Uint32Array; count: number; constructor(v: number[]) { this.ids = Uint32Array.from(v); this.count = v.length; } has(id: number): boolean { return this.ids.includes(id); } }

function lookAt(cam: V3, target: V3, frameNo: number): FrameInput {
  const f = [target[0] - cam[0], target[1] - cam[1], target[2] - cam[2]];
  const fl = Math.hypot(f[0], f[1], f[2]); f[0] /= fl; f[1] /= fl; f[2] /= fl;
  const s = [-f[2], 0, f[0]]; // right = f x up, up = (0, 1, 0)
  const sl = Math.hypot(s[0], s[1], s[2]) || 1; s[0] /= sl; s[1] /= sl; s[2] /= sl;
  const u = [s[1] * f[2] - s[2] * f[1], s[2] * f[0] - s[0] * f[2], s[0] * f[1] - s[1] * f[0]];
  const V = [s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0, -(s[0] * cam[0] + s[1] * cam[1] + s[2] * cam[2]), -(u[0] * cam[0] + u[1] * cam[1] + u[2] * cam[2]), f[0] * cam[0] + f[1] * cam[1] + f[2] * cam[2], 1];
  const view = new Float64Array(V); view[0] = -view[0]; view[4] = -view[4]; view[8] = -view[8]; view[12] = -view[12];
  const ff = 1 / Math.tan(Math.PI / 3.2), near = 0.1, far = 2000;
  const proj = new Float32Array([ff, 0, 0, 0, 0, ff, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array(cam),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 0.7, fog: null },
    degMul: 0, outputSrgb: true, frameNo,
  } as FrameInput;
}

describe.skipIf(!HAS_DATS)('acgl2 object lights: frame allocation and CPU over the Holtburg buildings (real dats)', () => {
  let a: Acgl2;
  let golden: Golden;
  let fakeQuiet: (q: boolean) => void;
  let frameNo = 0;
  const cellFrameOf = (mode: number, landscape: boolean, drawn: number[], pool: number[]): CellFrameInput => ({
    mode, frameNo: ++frameNo, landscape, drawn: new Ids(drawn), rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: new Ids(pool),
  } as unknown as CellFrameInput);

  beforeAll(() => {
    golden = JSON.parse(readFileSync(resolve(__dirname, 'fixtures', 'acgl2-object-lights-golden.json'), 'utf8')) as Golden;
    const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    const fake = createFakeGl();
    fakeQuiet = (q) => fake.setQuiet(q);
    a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell, portal, region } as unknown as Acgl2Dats);
    for (const id of golden.cells) expect(a.loadCell(id)).toBe(true);
  });

  /** The 20 creatures of the golden and the torch-bearer, in their cells (inn) or in the grid (outdoors, 40 m east of each). */
  /** What `populate` posed, to pose again every frame (the host re-poses every object each frame): handle, entry matrix, cell list. */
  const posed: Array<{ h: number; e: Float64Array; cells: number[] | null }> = [];
  const poseAll = (): void => { const so = a.serverObjects!; for (let i = 0; i < posed.length; i++) { const p = posed[i]; so.setPose(p.h, p.e, null, p.cells, p.cells ? 1 : 0); } };
  function populate(indoors: boolean): number[] {
    const so = a.serverObjects!;
    const hs: number[] = [];
    posed.length = 0;
    for (const o of golden.objects) {
      const h = so.create({ setupId: o.setupId });
      const pos: V3 = indoors ? o.pos : [o.pos[0] + 40, o.pos[1], o.pos[2]];
      const e = entryOf(pos, o.yaw), cells = indoors ? [o.cell] : null;
      expect(so.setPose(h, e, null, cells, indoors ? 1 : 0)).toBe(true);
      posed.push({ h, e, cells });
      hs.push(h);
    }
    if (indoors) {
      const t = so.create({ setupId: golden.torch.setupId, physicsState: 0x800 });
      const e = entryOf(golden.torch.pos, 0), cells = [golden.torch.cell];
      so.setPose(t, e, null, cells, 1);
      posed.push({ h: t, e, cells });
      hs.push(t);
    }
    return hs;
  }
  const clear = (hs: number[]): void => { for (const h of hs) a.serverObjects!.remove(h); };

  it('an inn frame (cell frame, viewer light, 20 creatures, a torch-bearer, 14 pooled lights) allocates nothing once warm; a positive control proves the probe sees allocation', () => {
    const cam = golden.player;
    // The pool alternates between 128 and 129 ids (a size-class crossing of CellIdLookup every frame) and every object is posed again every frame, as the host does.
    const pad = (n: number): number[] => { const v = golden.cells.slice(); for (let k = 0; v.length < n; k++) v.push(0x86020100 + k); return v; };
    const cfA = cellFrameOf(1, false, golden.cells, pad(128)), cfB = cellFrameOf(1, false, golden.cells, pad(129));
    posed.length = 0;
    const target: V3 = [golden.objects[0].pos[0], golden.objects[0].pos[1] + 1, golden.objects[0].pos[2]];
    const fi = lookAt(cam, target, 1);
    const v = golden.viewer.pos;
    let flip = false;
    const once = (): void => { flip = !flip; a.setCellFrame(flip ? cfA : cfB); poseAll(); a.beginFrame(fi); };
    // The same scene BARE (no object, no viewer light) is the reference: the real-dat pool path has an allocation of its own (about 16 B a frame, measured identical with and
    // without objects, not from this change), so the claim is that objects and dynamic lights ADD nothing to it.
    a.setViewerLight(false, 0, 0, 0, 1, 1, 1, 2.25, 10);
    for (let i = 0; i < 6; i++) once();
    fakeQuiet(true);
    let bare = 0;
    try { for (let i = 0; i < 20_000; i++) once(); bare = youngGrowth(once, 6000, 3000); } finally { fakeQuiet(false); }
    const hs = populate(true);
    a.setViewerLight(true, v[0], v[1], v[2], 1, 1, 1, 2.25, 10);
    for (let i = 0; i < 6; i++) once();
    fakeQuiet(true);
    try {
      for (let i = 0; i < 20_000; i++) once(); // JIT warm-up
      expect(a.objectLightStats.parts, 'parts were picked for (the probe runs the path under test)').toBeGreaterThan(10);
      expect(a.objectLightStats.dynamicLights).toBeGreaterThanOrEqual(2);
      const growth = youngGrowth(once, 6000, 3000);
      expect(growth - bare).toBeLessThan(30_000);
      expect(controlGrowth()).toBeGreaterThan(300_000);
      // CPU: the CPU side of one frame (the GL is a fake), and the per-part pick alone.
      const N = 3000;
      const t0 = performance.now();
      for (let i = 0; i < N; i++) once();
      const frameMs = (performance.now() - t0) / N;
      const A = a as unknown as { dynSel: Float64Array; dynIdx: Int32Array; dynN: number; lightIdx: Int32Array };
      const out = new Int32Array(8), sp = new Float64Array(4);
      const pts: V3[] = golden.objects.map((o) => [o.pos[0], o.pos[1] + 1, o.pos[2]] as V3);
      const pool = a.staticLights;
      const t1 = performance.now();
      let sink = 0;
      for (let i = 0; i < 20_000; i++) for (const p of pts) { sp[0] = p[0]; sp[1] = p[1]; sp[2] = p[2]; sp[3] = 0.7; sink += pickObjectLights(A.dynSel, A.dynIdx, A.dynN, pool.data, A.lightIdx, pool.count, sp, out); }
      const pickUs = ((performance.now() - t1) * 1000) / (20_000 * pts.length);
      void sink;
      console.log(`OBJLIGHT-CPU inn: beginFrame ${frameMs.toFixed(4)} ms/frame with ${a.objectLightStats.parts} part picks, ${a.staticLights.count} pooled + ${a.objectLightStats.dynamicLights} dynamic lights, ${a.lightTable.setsInUse} sets; one pick ${pickUs.toFixed(3)} us`);
      expect(frameMs).toBeLessThan(25);
      expect(pickUs).toBeLessThan(20);
    } finally {
      fakeQuiet(false);
      clear(hs);
    }
  });

  it('an outdoor frame (the same creatures in the grid, the pool in the frame, viewer light off) allocates nothing once warm and picks for no part', () => {
    const cf = cellFrameOf(0, true, [], golden.cells);
    const cam: V3 = [golden.player[0] + 20, golden.player[1] + 1, golden.player[2] - 8];
    const fi = lookAt(cam, [golden.objects[0].pos[0] + 40, golden.objects[0].pos[1] + 1, golden.objects[0].pos[2]], 2);
    a.setViewerLight(false, 0, 0, 0, 1, 1, 1, 2.25, 10);
    const once = (): void => { a.setCellFrame(cf); a.beginFrame(fi); };
    for (let i = 0; i < 6; i++) once();
    fakeQuiet(true);
    let bare = 0;
    try { for (let i = 0; i < 20_000; i++) once(); bare = youngGrowth(once, 6000, 3000); } finally { fakeQuiet(false); }
    const hs = populate(false);
    for (let i = 0; i < 6; i++) once();
    fakeQuiet(true);
    try {
      for (let i = 0; i < 20_000; i++) once();
      expect(a.objectLightStats.parts, 'outdoors: no per-part pick').toBe(0);
      expect(youngGrowth(once, 6000, 3000) - bare).toBeLessThan(30_000);
      const N = 3000, t0 = performance.now();
      for (let i = 0; i < N; i++) once();
      console.log(`OBJLIGHT-CPU outdoors: beginFrame ${((performance.now() - t0) / N).toFixed(4)} ms/frame, ${a.staticLights.count} pooled lights gathered, ${a.world!.stats.partsDrawn} parts drawn`);
    } finally {
      fakeQuiet(false);
      clear(hs);
    }
  });
});
