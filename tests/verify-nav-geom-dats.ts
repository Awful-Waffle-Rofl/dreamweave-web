/**
 * navGeom (GeoPlan W1/W2) on the real map: build time and node counts for Holtburg (0xA9B4), Arwic (0xC6A9), the castle landblock (0xDF61) and
 * the mansion's two (0xB686, 0xB687), each with its 3 x 3 neighbours, and a routing smoke between outdoor doorway fronts.
 * DAT-dependent: skipped without client_portal.dat and client_cell_1.dat (ACJS_DAT_DIR).
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadCellGraph, type CellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import { BODY_RADIUS_M } from '../packages/renderer/src/agent/portalAvoid.ts';
import { buildNavGeom, geoRoute, MIN_CLEARANCE_M, nodeSetFor, type NavGeom } from '../packages/renderer/src/agent/navGeom.ts';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const have = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

const TARGETS = [
  { name: 'Holtburg', lb: 0xa9b4 },
  { name: 'Arwic', lb: 0xc6a9 },
  { name: 'the castle', lb: 0xdf61 },
  { name: 'the mansion (B686)', lb: 0xb686 },
  { name: 'the mansion (B687)', lb: 0xb687 },
];

/**
 * The most milliseconds one build may take (the default clearance's nodes; best of five runs, so JIT warm-up is not counted): under twice the measured worst on
 * the sim machine (Arwic: 24.9 ms alone, 29.5 ms in its 3 x 3, midrange1, 2026-12-21; first runs 25.6 and 32.1). The 3 x 3 build is held to the same bound: nine landblocks in the time of one.
 */
const BUILD_MS_PER_LANDBLOCK_MAX = 50;

describe.skipIf(!have)('navGeom on the real map', () => {
  const graphs = new Map<number, CellGraph>();
  const load = (lb16: number): CellGraph | null => {
    const bx = lb16 >>> 8, by = lb16 & 0xff;
    if (bx > 254 || by > 254) return null;
    const lb = (lb16 << 16) >>> 0;
    let g = graphs.get(lb);
    if (!g) {
      g = loadCellGraph(cell, portal, lb, { landHeightTable: table });
      graphs.set(lb, g);
    }
    return g;
  };
  let portal: ReturnType<typeof openDat>, cell: ReturnType<typeof openDat>, table: ArrayLike<number>;
  const around = (lb16: number): CellGraph[] => {
    const out: CellGraph[] = [];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const g = load((((lb16 >>> 8) + dx) << 8) | ((lb16 & 0xff) + dy));
      if (g) out.push(g);
    }
    return out;
  };

  beforeAll(() => {
    portal = openDat(DAT_PATHS.portal);
    cell = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) as unknown as { landDefs?: { landHeightTable?: ArrayLike<number> }; landHeightTable?: ArrayLike<number> };
    table = (region.landDefs?.landHeightTable ?? region.landHeightTable)!;
    // Read every landblock once, off the clock: the build is what is timed.
    for (const t of TARGETS) around(t.lb);
  }, 600_000);

  const report: string[] = [];
  const geoms = new Map<number, NavGeom>();

  for (const t of TARGETS) {
    it(`${t.name}: builds from its 3 x 3 landblocks within the bound, and one landblock alone does too (the retry's nodes are built apart)`, () => {
      const gs = around(t.lb);
      // The best of five (a build is a pure function: the first run pays JIT and the others do not).
      const time = (g: readonly CellGraph[]): { ms: number; cold: number; geom: NavGeom } => {
        let best = Infinity, cold = 0, geom!: NavGeom;
        for (let i = 0; i < 5; i++) { const t0 = performance.now(); geom = buildNavGeom(g); const d = performance.now() - t0; if (i === 0) cold = d; best = Math.min(best, d); }
        return { ms: best, cold, geom };
      };
      const all = time(gs);
      const one = time([load(t.lb)!]);
      geoms.set(t.lb, all.geom);
      const s = all.geom.stats, s1 = one.geom.stats;
      // The retry's nodes, built when a query first needs them.
      const t0 = performance.now();
      nodeSetFor(all.geom, MIN_CLEARANCE_M);
      const retryMs = performance.now() - t0;
      const line = `${t.name} 0x${t.lb.toString(16)}: 3x3 ${all.ms.toFixed(1)} ms (first run ${all.cold.toFixed(1)}; ${gs.length} blocks, ${s.walls} walls [${JSON.stringify(s.wallsBySource)}], ${s.circles} circles, ${s.doorways} doorways, nodes ${JSON.stringify(s.nodes)}, retry nodes +${retryMs.toFixed(1)} ms); alone ${one.ms.toFixed(1)} ms (first run ${one.cold.toFixed(1)}; ${s1.walls} walls, nodes ${JSON.stringify(s1.nodes)})`;
      report.push(line);
      process.stdout.write(`NAVGEOM ${line}\n`);
      expect(s.walls, line).toBeGreaterThan(0);
      expect(Object.values(s.nodes).every((n) => n > 0), line).toBe(true);
      expect(one.ms, line).toBeLessThan(BUILD_MS_PER_LANDBLOCK_MAX);
      expect(all.ms, line).toBeLessThan(BUILD_MS_PER_LANDBLOCK_MAX);
    });
  }

  // The observed walks whose first plan was null (GeoPlan W3's replay): each now routes inside the default budget. Heights are the cases' own (the terrain's there).
  // The castle's ramp walk (start under the ramp at z 18, goal on the landing at z 28) is not one of them: it changes level, which a single height band cannot plan.
  const OBSERVED = [
    { name: 'castle run 10 (the way to the gate; its wall faces carry a lintel)', lb: 0xdf61, a: [42887.2, 18584.8, 16.7], b: [42903.2, 18642.0, 18.0] },
    { name: 'mansion run 1 (to the north doorstep)', lb: 0xb687, a: [34992.1, 26004.1, 77.0], b: [35004.5, 26041.5, 80.0] },
    // The corner walk is a 200 m detour through the town gate and costs more than the default 150 ms work cap: it names its own.
    { name: 'Arwic corner to the Mines portal (the town gate is 80 m west)', lb: 0xc6a9, a: [38110.4, 32545.6, 42.0], b: [38106.6, 32588.4, 42.0], maxMs: 5000 },
    { name: 'Arwic arrival to Jacob Durstan (watched-skelfort1)', lb: 0xc6a9, a: [38062.8, 32452.2, 42.0], b: [38104.29, 32534.72, 42.01] },
  ];
  for (const o of OBSERVED) {
    it(`routes the observed walk: ${o.name}`, () => {
      const geom = geoms.get(o.lb) ?? buildNavGeom(around(o.lb));
      const reasons: string[] = [];
      const r = geoRoute(geom, { start: { x: o.a[0], y: o.a[1], z: o.a[2] }, goal: { x: o.b[0], y: o.b[1], z: o.b[2] }, maxMs: (o as { maxMs?: number }).maxMs, onNull: (why) => reasons.push(why) });
      process.stdout.write(`NAVGEOM-OBSERVED ${o.name}: ${r ? `${r.expansions} expansions, ${r.ms.toFixed(0)} ms, ${r.points.length} points` : `null ${reasons.join()}`}\n`);
      expect(r, `${o.name}: no route (${reasons.join()})`).not.toBeNull();
      expect(r!.expansions).toBeLessThanOrEqual(4000);
      expect(r!.points[r!.points.length - 1]).toEqual({ x: o.b[0], y: o.b[1], z: o.b[2] });
    });
  }

  // The ruled fallback, pinned: at the default work cap the Arwic corner walk (a 200 m detour, 700 ms) is a null with reason cap, and the grid search takes over.
  // A planner fast enough to finish it inside 150 ms flips this test on purpose.
  // Holtburg's stair (its treads' flanks are 0.35-0.4 m edges beside a step of the flight): the walls a body steps over are not drops. Before the near look
  // past an edge (DROP_NEAR_LOOK_M) these two edges were walled; a step of 0.5 or less is walked, so they are not.
  it('Holtburg\'s staircase has no foundation wall along the treads', () => {
    const g = load(0xa9b4)!;
    const same = (w: { x0: number; y0: number; x1: number; y1: number }, a: number[]): boolean => {
      const near = (p: number, q: number): boolean => Math.abs(p - q) < 0.02;
      return (near(w.x0, a[0]) && near(w.y0, a[1]) && near(w.x1, a[2]) && near(w.y1, a[3])) || (near(w.x0, a[2]) && near(w.y0, a[3]) && near(w.x1, a[0]) && near(w.y1, a[1]));
    };
    const drops = g.statics?.drops ?? [];
    expect(drops.length).toBeGreaterThan(0);
    for (const edge of [[159.79, 45.83, 159.81, 45.49], [165.57, 40.63, 165.91, 40.67]]) expect(drops.filter((w) => same(w, edge))).toHaveLength(0);
  });

  it('the Arwic corner walk at the default cap is a cap null (the grid search takes it)', () => {
    const geom = buildNavGeom(around(0xc6a9));
    const reasons: string[] = [];
    const r = geoRoute(geom, { start: { x: 38110.4, y: 32545.6, z: 42.0 }, goal: { x: 38106.6, y: 32588.4, z: 42.0 }, onNull: (why) => reasons.push(why) });
    expect(r).toBeNull();
    expect(reasons).toEqual(['cap']);
  });

  it('routes between outdoor doorway fronts: every route found keeps the clearance it says it used, and none costs more than the budget', () => {
    let found = 0, tried = 0;
    for (const t of TARGETS) {
      const geom = geoms.get(t.lb) ?? buildNavGeom(around(t.lb));
      const centre = load(t.lb)!;
      // A point 2 m outside each doorway of this landblock (away from its cell's middle).
      const ox = (t.lb >>> 8) * 192 - geom.originX, oy = (t.lb & 0xff) * 192 - geom.originY;
      const fronts = geom.doorways.filter((d) => d.cell >>> 16 === t.lb).map((d) => {
        const c = centre.centers?.get(d.cell);
        const sign = c ? ((c.x + ox) - d.cx) * d.nx + ((c.y + oy) - d.cy) * d.ny > 0 ? -1 : 1 : 1;
        return { x: d.cx + sign * d.nx * 2 + geom.originX, y: d.cy + sign * d.ny * 2 + geom.originY, z: d.zBottom };
      });
      for (let i = 0; i + 1 < fronts.length && i < 12; i += 2) {
        tried++;
        let clock = 0;
        const r = geoRoute(geom, { start: fronts[i], goal: fronts[i + 1], now: () => (clock += 1) });
        if (!r) continue;
        found++;
        expect(r.expansions).toBeLessThanOrEqual(4000);
        const used = BODY_RADIUS_M + r.clearanceUsed;
        expect(used).toBeGreaterThanOrEqual(BODY_RADIUS_M + MIN_CLEARANCE_M);
        for (const p of r.points.slice(0, -1)) {
          // Each turn stands the inflation radius clear of every wall end of the real map that is in its height span.
          const x = p.x - geom.originX, y = p.y - geom.originY;
          for (const w of geom.walls) {
            if (!(w.zMax > p.z + 0.4 && w.zMin < p.z + 1.4)) continue;
            const ex = w.x1 - w.x0, ey = w.y1 - w.y0, l2 = ex * ex + ey * ey;
            const u = l2 > 0 ? Math.max(0, Math.min(1, ((x - w.x0) * ex + (y - w.y0) * ey) / l2)) : 0;
            expect(Math.hypot(x - w.x0 - ex * u, y - w.y0 - ey * u)).toBeGreaterThanOrEqual(used - 1e-4);
          }
        }
      }
    }
    process.stdout.write(`NAVGEOM routes found ${found} of ${tried} doorway-front pairs\n`);
    // Some fronts are inside a static's footprint or a pen of walls (2 m outside a doorway is a guess): about half the pairs route.
    expect(found, `found ${found} of ${tried}`).toBeGreaterThanOrEqual(8);
  });
});
