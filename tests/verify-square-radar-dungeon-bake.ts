/**
 * The radar's dungeon map over the end-of-retail cell.dat (Task 6): the build (buildDungeonMap) and the bake
 * (DungeonRadarLayer, real Path2D-free recorder paths here) of the biggest dungeons, measured, and the layer's
 * per-frame draw cost at the biggest zoom. Skipped when the DATs are absent (ACJS_DAT_DIR).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { EnvCell } from '../packages/dat-parser/src/file-types/EnvCell.ts';
import { Environment } from '../packages/dat-parser/src/file-types/Environment.ts';
import { buildDungeonMap, createDungeonMapBuilder, isDungeonCell, type DungeonMap, type DungeonMapSource } from '../packages/renderer/src/ui/maps/dungeonMapModel.ts';
import { DungeonRadarLayer, type Path2DLike } from '../packages/renderer/src/ui/radar/DungeonRadarLayer.ts';
import { referenceBuildDungeonMap } from './_harness/dungeonMapReference.ts';

const noPath = (): Path2DLike => ({ moveTo() {}, lineTo() {}, closePath() {} });

/** A canvas context that only counts the draw calls (fill and stroke are the per-frame cost the layer is pinned on). */
function countingCtx() {
  const c = { fill: 0, stroke: 0, drawImage: 0, lineWidth: 1, fillStyle: '', strokeStyle: '' };
  return {
    c,
    ctx: {
      save() {}, restore() {}, setTransform() {},
      fill() { c.fill++; }, stroke() { c.stroke++; }, drawImage() { c.drawImage++; }, clearRect() {},
      set lineWidth(v: number) { c.lineWidth = v; }, get lineWidth() { return c.lineWidth; },
      set fillStyle(v: string) { c.fillStyle = v; }, get fillStyle() { return c.fillStyle; },
      set strokeStyle(v: string) { c.strokeStyle = v; }, get strokeStyle() { return c.strokeStyle; },
    } as unknown as CanvasRenderingContext2D,
  };
}

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('radar dungeon map over the end-of-retail DATs', () => {
  let portal: DatDatabase;
  let cell: DatDatabase;
  let src: DungeonMapSource;
  let biggest: Array<{ lb: number; cells: number }>;
  let bySize: Array<{ lb: number; cells: number }>;
  beforeAll(() => {
    portal = openDat(DAT_PATHS.portal);
    cell = openDat(DAT_PATHS.cell);
    src = {
      cellIds: (lb) => {
        const out: number[] = [];
        for (let i = 0x100; i < 0x1000; i++) { const id = ((lb & 0xffff0000) | i) >>> 0; if (cell.hasFile(id)) out.push(id); }
        return out;
      },
      cell: (id) => {
        const d = cell.getFileData(id);
        if (!d) return null;
        const ec = new EnvCell(new DatReader(d));
        const env = portal.getFileData(ec.environmentId);
        if (!env) return null;
        const cs = new Environment(new DatReader(env)).cells.get(ec.cellStructure);
        return cs ? { cellStruct: cs, position: ec.position } : null;
      },
    };
    // Interior-cell counts per landblock straight from the cell directory (EnvCell ids are 0xXXYY0100 and up).
    const counts = new Map<number, number>();
    for (const id of cell.listFileIds()) {
      if ((id & 0xffff) < 0x100 || (id & 0xffff) >= 0xfffe) continue; // 0xFFFE / 0xFFFF are the landblock info and terrain
      const lb = (id & 0xffff0000) >>> 0;
      counts.set(lb, (counts.get(lb) ?? 0) + 1);
    }
    bySize = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([lb, cells]) => ({ lb, cells }));
    biggest = bySize.slice(0, 5);
  });

  it('0x00D1 at 200 m and 480 px: a steady-state frame is ONE canvas call (one drawImage, no fill or stroke); the re-render stays bounded', () => {
    const map = buildDungeonMap(0x00d10000, src)!;
    const bitmaps: Array<ReturnType<typeof countingCtx> & { width: number; height: number }> = [];
    const layer = new DungeonRadarLayer(map, noPath, false, (w, h) => {
      const b = { ...countingCtx(), width: w, height: h, getContext() { return b.ctx; } };
      bitmaps.push(b);
      return b as unknown as { width: number; height: number; getContext(k: '2d'): CanvasRenderingContext2D | null };
    });
    const cells = [...map.cells.values()];
    const at = cells[Math.floor(cells.length / 2)]!;
    const half = 240; const ppm = half / 200;
    const mid = { x: (at.minX + at.maxX) / 2, y: (at.minY + at.maxY) / 2 };
    const frame = (i: number, extra = 0) => {
      const { c, ctx } = countingCtx();
      layer.draw(ctx, { px: mid.x + extra, py: mid.y, pz: at.z, headingRad: i * 0.21, ppm, half, dpr: 1 });
      return c;
    };
    const first = frame(0);
    expect(layer.bitmapRenders).toBe(1);
    // The first frame renders the bitmap by vector (its calls land on the bitmap's context, not the radar's) and blits it.
    const renderCalls = bitmaps[0]!.c.fill + bitmaps[0]!.c.stroke;
    expect(renderCalls).toBeGreaterThan(0);
    expect(renderCalls).toBeLessThanOrEqual(500);
    expect(first.drawImage + first.fill + first.stroke).toBe(1);
    let worst = 0;
    for (let i = 1; i <= 120; i++) { const c = frame(i, Math.min(60, i * 0.4)); worst = Math.max(worst, c.fill + c.stroke + c.drawImage); expect(c.drawImage).toBe(1); }
    expect(worst).toBeLessThanOrEqual(2);
    expect(layer.bitmapRenders).toBe(1); // 48 m of walking (within the 0.25 x 283 m margin) re-rendered nothing
    expect(bitmaps).toHaveLength(1);
    expect(bitmaps[0]!.width).toBeLessThanOrEqual(2048);
  });

  it('measures the build and the bake of the five biggest landblocks, and draws them with no per-draw path growth', () => {
    expect(biggest.length).toBe(5);
    const rows: string[] = [];
    for (const { lb, cells } of biggest) {
      const first = src.cellIds(lb)[0]!;
      const flags = new EnvCell(new DatReader(cell.getFileData(first)!)).flags;
      const t0 = performance.now();
      const map = buildDungeonMap(lb, src);
      const t1 = performance.now();
      let made = 0;
      const layer = map ? new DungeonRadarLayer(map, () => { made++; return noPath(); }) : null;
      const t2 = performance.now();
      rows.push(`lb ${lb.toString(16).padStart(8, '0')} cells ${cells} dungeon=${isDungeonCell(first, flags)} map ${map?.cells.size ?? 0} cells: build ${(t1 - t0).toFixed(1)} ms, bake ${(t2 - t1).toFixed(1)} ms, total ${(t2 - t0).toFixed(1)} ms`);
      expect(layer).not.toBeNull();
      // Two real draws on the baked layer (one at the first cell, one moved and turned) allocate no path and issue calls.
      expect(made).toBeGreaterThan(0);
      const madeBefore = made;
      const at = [...map!.cells.values()][0]!;
      for (const [dx, h] of [[0, 0], [3, 1.1]] as const) {
        const { c, ctx } = countingCtx();
        layer!.drawVector(ctx, { px: (at.minX + at.maxX) / 2 + dx, py: (at.minY + at.maxY) / 2, pz: at.z, headingRad: h, ppm: 1.2, half: 90, dpr: 1 });
        expect(c.fill + c.stroke).toBeGreaterThan(0);
      }
      expect(made).toBe(madeBefore);
    }
    // The numbers are the point of this test (the PR notes them); print them.
    console.log(rows.join('\n'));
  });
  it('measures a spread of dungeon sizes (every 5th interior landblock by size) for the median and the worst', () => {
    const sample = bySize.filter((_, i) => i % 5 === 0);
    const ms: Array<{ cells: number; ms: number }> = [];
    for (const { lb, cells } of sample) {
      const t0 = performance.now();
      const map = buildDungeonMap(lb, src);
      if (map) new DungeonRadarLayer(map, noPath);
      ms.push({ cells, ms: performance.now() - t0 });
    }
    const sorted = [...ms].sort((a, b) => a.ms - b.ms);
    const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
    console.log(`sampled ${ms.length} of ${bySize.length} interior landblocks: median ${q(0.5).ms.toFixed(1)} ms (${q(0.5).cells} cells), p90 ${q(0.9).ms.toFixed(1)} ms (${q(0.9).cells} cells), max ${sorted[sorted.length - 1]!.ms.toFixed(1)} ms (${sorted[sorted.length - 1]!.cells} cells)`);
    expect(ms.length).toBeGreaterThan(5);
  });
  it('the sliced build and bake of the biggest landblocks equal the ORIGINAL buildDungeonMap, and report the worst single slice', () => {
    const SLICE_MS = 4;
    const rows: string[] = [];
    for (const { lb } of biggest.slice(0, 3)) {
      const golden = referenceBuildDungeonMap(lb, src)!;
      const b = createDungeonMapBuilder(lb, src);
      let worstMap = 0; let mapSlices = 0;
      let r: DungeonMap | null | 'pending';
      do {
        const t0 = performance.now();
        const end = t0 + SLICE_MS;
        r = b.step(() => end - performance.now());
        worstMap = Math.max(worstMap, performance.now() - t0); mapSlices++;
      } while (r === 'pending');
      const map = r as DungeonMap;
      expect(map).toEqual(golden);
      expect([...map.cells.keys()]).toEqual([...golden.cells.keys()]);
      expect([...map.layers.keys()]).toEqual([...golden.layers.keys()]);
      const layer = new DungeonRadarLayer(map, noPath, true);
      let worstBake = 0; let bakeSlices = 0;
      for (;;) {
        const t0 = performance.now();
        const end = t0 + SLICE_MS;
        const done = layer.bakeStep(() => end - performance.now());
        worstBake = Math.max(worstBake, performance.now() - t0); bakeSlices++;
        if (done) break;
      }
      rows.push(`lb ${lb.toString(16).padStart(8, '0')} (${golden.cells.size} cells), ${SLICE_MS} ms slices: map ${mapSlices} slices, worst ${worstMap.toFixed(1)} ms; bake ${bakeSlices} slices, worst ${worstBake.toFixed(1)} ms`);
    }
    console.log(rows.join('\n'));
  });
  it('a frame on the biggest dungeon (0x00D1) costs few canvas calls at 75 m and 200 m, 480 px', () => {
    expect(biggest[0]!.lb).toBe(0x00d10000);
    const map = buildDungeonMap(0x00d10000, src)!;
    const layer = new DungeonRadarLayer(map, noPath);
    const cells = [...map.cells.values()];
    const stride = Math.max(1, Math.floor(cells.length / 60));
    const rows: string[] = [];
    // The per-cell model made 3,587 (75 m) and 8,471 (200 m) fill + stroke calls at its worst of these spots. The tile model is
    // bounded by (tiles in view) x (shown layers) x 4: the whole 43-tile, 5-layer dungeon in view is 143 groups, 460 calls.
    const limits = { 75: { median: 400, worst: 400 }, 200: { median: 400, worst: 500 } } as const;
    for (const range of [75, 200] as const) {
      const half = 240; // a 480 px square
      const calls: number[] = [];
      for (let i = 0; i < cells.length; i += stride) {
        const at = cells[i]!;
        const { c, ctx } = countingCtx();
        layer.drawVector(ctx, { px: (at.minX + at.maxX) / 2, py: (at.minY + at.maxY) / 2, pz: at.z, headingRad: i * 0.37, ppm: half / range, half, dpr: 1 });
        calls.push(c.fill + c.stroke);
      }
      calls.sort((a, b) => a - b);
      const median = calls[Math.floor(calls.length / 2)]!; const worst = calls[calls.length - 1]!;
      rows.push(`0x00D1 (${cells.length} cells) at ${range} m: fill+stroke calls per frame over ${calls.length} spots: median ${median}, worst ${worst}`);
      expect(median).toBeLessThanOrEqual(limits[range].median);
      expect(worst).toBeLessThanOrEqual(limits[range].worst);
    }
    console.log(rows.join('\n'));
  });
});
