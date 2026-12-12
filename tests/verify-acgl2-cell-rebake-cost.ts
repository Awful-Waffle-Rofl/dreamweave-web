/**
 * acgl2 cell frame: what it costs when the pooled light count flips and every DRAWN cell is rebaked in one frame (A2.5, the unthrottled `refresh`), on the real dats:
 * Holtburg's block 0xA9B4 (123 cells, one building view) and the dungeon 0x5950 (the first 100 of its 608 cells drawn).
 *
 * The frame is `beginFrame` under a fake GL: the CPU work (gather, rebake of every drawn cell, the colour restage) and no GPU upload, so the real cost is a little more (a
 * vertex-range bufferSubData per rebaked cell). The numbers are printed for the report; the assertion is a generous ceiling that catches an order-of-magnitude regression
 * (the rebake of 100 cells loops every vertex times up to 40 lights), not a budget.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, BLOCK_SIZE, type Acgl2Dats, type FrameInput } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

class Ids {
  ids = new Uint32Array(1024);
  count = 0;
  set(v: number[]): this { this.count = v.length; v.forEach((x, i) => { this.ids[i] = x; }); return this; }
  has(id: number): boolean { for (let i = 0; i < this.count; i++) if (this.ids[i] === id) return true; return false; }
}

function frameInput(cam: [number, number, number], frameNo: number): FrameInput {
  const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -cam[0], -cam[1], -cam[2], 1]);
  view[2] = 0; view[10] = -1; view[14] = cam[2];
  const f = 1 / Math.tan((60 * Math.PI) / 360), near = 0.5, far = 2000, asp = 1.5;
  const proj = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array(cam),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 0.7, fog: null },
    degMul: 0, outputSrgb: true, frameNo,
  };
}

describe.skipIf(!HAS_DATS)('acgl2 cell frame: the one-frame rebake when the pooled light count flips (real dats)', () => {
  let a: Acgl2;
  let dats: Acgl2Dats;
  const cells = new Map<number, number[]>();

  function cellsOf(lb: number): number[] {
    return openDat(DAT_PATHS.cell).listFileIds().filter((id) => (id >>> 16) === lb && (id & 0xffff) >= 0x100 && (id & 0xffff) < 0xfffe).map((id) => id >>> 0).sort((p, q) => p - q);
  }

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    dats = { cell: cellDb, portal: portalDb as never, region: new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!)) } as unknown as Acgl2Dats;
    a = new Acgl2({ gl: createFakeGl().gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats(dats);
    for (const lb of [0xa9b4, 0x5950]) {
      const ids = cellsOf(lb);
      cells.set(lb, ids);
      for (const id of ids) a.loadCell(id);
    }
  }, 300_000);

  function flipCost(lb: number, nDrawn: number, cam: [number, number, number]): { steady: number; flip: number; flips: number[]; rebaked: number; lights: number } {
    const all = cells.get(lb)!;
    const drawn = new Ids().set(all.slice(0, nDrawn));
    const pool = new Ids().set(all);
    const none = new Ids();
    const frame = (poolSet: Ids, no: number): number => {
      a.setCellFrame({ mode: lb === 0x5950 ? 2 : 1, frameNo: no, landscape: false, drawn, rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: poolSet });
      const t0 = performance.now();
      a.beginFrame(frameInput(cam, no));
      return performance.now() - t0;
    };
    let no = 1;
    for (let i = 0; i < 4; i++) frame(none, no++); // warm: every drawn cell baked against no light
    const steadyRuns: number[] = [];
    for (let i = 0; i < 8; i++) steadyRuns.push(frame(none, no++));
    const flips: number[] = [];
    let rebaked = 0;
    for (let i = 0; i < 6; i++) {
      const before = a.cellBake.stats.rebakes;
      flips.push(frame(i % 2 === 0 ? pool : none, no++)); // 0 lights <-> the pooled lights: every drawn cell is stale
      if (i === 0) rebaked = a.cellBake.stats.rebakes - before;
      for (let k = 0; k < 3; k++) frame(i % 2 === 0 ? pool : none, no++); // settle (the throttled update catches the rest up)
    }
    const median = (v: number[]): number => [...v].sort((x, y) => x - y)[v.length >> 1];
    return { steady: median(steadyRuns), flip: median(flips), flips, rebaked, lights: a.staticLights.count };
  }

  it('Holtburg: all 123 cells of block 0xA9B4 drawn, the pool flips 0 <-> its lights', () => {
    const r = flipCost(0xa9b4, 123, [0xa9 * BLOCK_SIZE + 96, 2, 0xb4 * BLOCK_SIZE + 96]);
    console.log(`[rebake-cost] holtburg 123 drawn: steady ${r.steady.toFixed(2)} ms, flip median ${r.flip.toFixed(2)} ms (runs ${r.flips.map((x) => x.toFixed(1)).join(' ')}), rebaked on the first flip ${r.rebaked}, pooled lights ${r.lights}`);
    expect(r.rebaked).toBeGreaterThan(0);
    expect(r.flip).toBeLessThan(2000);
  }, 120_000);

  it('dungeon 0x5950: the first 100 of 608 cells drawn, the pool flips 0 <-> its lights', () => {
    const r = flipCost(0x5950, 100, [0x59 * BLOCK_SIZE + 180, -22, 0x50 * BLOCK_SIZE - 70]);
    console.log(`[rebake-cost] tower 100 drawn: steady ${r.steady.toFixed(2)} ms, flip median ${r.flip.toFixed(2)} ms (runs ${r.flips.map((x) => x.toFixed(1)).join(' ')}), rebaked on the first flip ${r.rebaked}, pooled lights ${r.lights}`);
    expect(r.flip).toBeLessThan(2000);
  }, 120_000);
});
