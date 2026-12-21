/**
 * navGeom (GeoPlan W2) query cost on the real map: the time of routes found and of nulls between points 2 m outside the doorways of each landblock
 * (Holtburg 0xA9B4, Arwic 0xC6A9, the castle 0xDF61, the mansion 0xB687), on one geometry per landblock that every query shares (the edge caches warm up
 * as they would in a session). The numbers print as NAVGEOM-PERF lines (the sim job's output); the assertions are the design's targets with the measured
 * headroom: a found route p95 under FOUND_P95_MAX_MS, and no null over the work cap (DEFAULT_MAX_MS) plus one check interval's slack.
 * DAT-dependent: skipped without client_portal.dat and client_cell_1.dat (ACJS_DAT_DIR).
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadCellGraph, type CellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import { DEFAULT_MAX_MS, buildNavGeom, geoRoute, type GeoNullReason } from '../packages/renderer/src/agent/navGeom.ts';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const have = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
const TARGETS = [0xa9b4, 0xc6a9, 0xdf61, 0xb687];

/**
 * The most a found route's p95 may take per landblock (ms): the design's target is 100, held where it is met (Holtburg 67.6 measured on the sim queue 2026-12-21,
 * the mansion 38.7 -> 80, the castle 11.8 -> 25: about twice the measure). Arwic measured 98-113 and sits at the target: its bound is 150, a guard against
 * getting worse (about 1.3 x the measure), not a pass of the 100 ms target (its large walled yards make a found route pay for the pockets it leaves).
 */
const FOUND_P95_MAX_MS: Record<number, number> = { 0xa9b4: 100, 0xc6a9: 150, 0xdf61: 25, 0xb687: 80 };
/** How far past the work cap a null may run (ms): the cap is read every few hundred edge tests, and one edge test is microseconds, but a loaded machine stalls. */
const NULL_SLACK_MS = 100;

const pct = (a: number[], p: number): number => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))] : NaN);

describe.skipIf(!have)('navGeom query cost on the real map', () => {
  it('found routes are fast, and a null never runs past the work cap', () => {
    const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) as unknown as { landDefs?: { landHeightTable?: ArrayLike<number> }; landHeightTable?: ArrayLike<number> };
    const table = (region.landDefs?.landHeightTable ?? region.landHeightTable)!;
    const load = (lb16: number): CellGraph | null => ((lb16 >>> 8) > 254 || (lb16 & 0xff) > 254 ? null : loadCellGraph(cell, portal, (lb16 << 16) >>> 0, { landHeightTable: table }));
    const lines: string[] = [];
    const results: Array<{ lb: number; found: number[]; nulls: number[] }> = [];
    for (const lb of TARGETS) {
      const graphs: CellGraph[] = [];
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) { const g = load((((lb >>> 8) + dx) << 8) | ((lb & 0xff) + dy)); if (g) graphs.push(g); }
      const geom = buildNavGeom(graphs);
      const centre = graphs.find((g) => g.landblock === ((lb << 16) >>> 0))!;
      const ox = (lb >>> 8) * 192 - geom.originX, oy = (lb & 0xff) * 192 - geom.originY;
      const fronts = geom.doorways.filter((d) => d.cell >>> 16 === lb).map((d) => {
        const c = centre.centers?.get(d.cell);
        const sign = c ? ((c.x + ox) - d.cx) * d.nx + ((c.y + oy) - d.cy) * d.ny > 0 ? -1 : 1 : 1;
        return { x: d.cx + sign * d.nx * 2 + geom.originX, y: d.cy + sign * d.ny * 2 + geom.originY, z: d.zBottom };
      });
      const found: number[] = [], nulls: number[] = [];
      const reasons: Record<GeoNullReason, number> = { unreachable: 0, budget: 0, cap: 0 };
      for (const step of [3, 7]) for (let i = 0; i < fronts.length; i++) {
        const j = (i * step + 1) % fronts.length;
        if (i === j) continue;
        const t0 = performance.now();
        const r = geoRoute(geom, { start: fronts[i], goal: fronts[j], onNull: (why) => { reasons[why]++; } });
        const ms = performance.now() - t0;
        (r ? found : nulls).push(ms);
      }
      lines.push(`NAVGEOM-PERF 0x${lb.toString(16)} fronts ${fronts.length} found ${found.length} p50 ${pct(found, 0.5).toFixed(1)} p95 ${pct(found, 0.95).toFixed(1)} max ${Math.max(0, ...found).toFixed(1)} | null ${nulls.length} p50 ${pct(nulls, 0.5).toFixed(1)} p95 ${pct(nulls, 0.95).toFixed(1)} max ${Math.max(0, ...nulls).toFixed(1)} reasons ${JSON.stringify(reasons)}`);
      process.stdout.write(lines[lines.length - 1] + '\n');
      results.push({ lb, found, nulls });
    }
    // Every landblock is measured and printed first, then judged: one over its bound does not hide the others' numbers.
    for (const { lb, found, nulls } of results) {
      expect.soft(found.length, `0x${lb.toString(16)} routes found`).toBeGreaterThanOrEqual(10);
      if (found.length) expect.soft(pct(found, 0.95), `0x${lb.toString(16)} found p95`).toBeLessThan(FOUND_P95_MAX_MS[lb]);
      if (nulls.length) expect.soft(Math.max(...nulls), `0x${lb.toString(16)} slowest null`).toBeLessThan(DEFAULT_MAX_MS + NULL_SLACK_MS);
    }
  }, 600_000);
});
