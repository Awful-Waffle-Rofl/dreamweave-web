/**
 * GeoPlan M2 W6: the entrance check (cellPath.walkFeasible, so doorwayOpenFrom and every route through a building) asks the geometry planner first.
 *  - a route found: feasible; a null of reason 'unreachable': not feasible, and no grid search is run;
 *  - a 'cap' or 'budget' null, no geometry, or the switch off: the grid search, unchanged.
 * Every test sets the switch itself and restores it, so the file passes in both states of the run (GEO_ROUTE=0 and not). The grid search's own contract is held by
 * verify-entrance-route.ts (pinned to the grid there); here are the geo state's answers where a finite fixture wall makes them differ.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ENTRANCE_GEO_MAX_MS, type CellGraph, VIA_WALK_BUDGET, doorstep, entranceGeo, findRouteViaOutside, loadCellGraph, walkFeasible, walkStats } from '../packages/renderer/src/agent/cellPath.ts';
import { type GeoNullReason, buildNavGeom, geoRoute } from '../packages/renderer/src/agent/navGeom.ts';
import { TerrainCollision } from '@ac/shared';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const v = (x: number, y: number, z = 0) => ({ x, y, z });
const saved = { shared: entranceGeo.shared, enabled: entranceGeo.enabled, route: entranceGeo.route, geomFor: entranceGeo.geomFor };
afterEach(() => { entranceGeo.shared = saved.shared; entranceGeo.enabled = saved.enabled; entranceGeo.route = saved.route; entranceGeo.geomFor = saved.geomFor; });

/** A landblock whose only walls are one long wall across y -1 (x -40..40, body height). */
const wallGraph = (walls: CellGraph['walls']): CellGraph => ({ landblock: 0x12340000, doors: new Map(), walls, complete: true });
const FRONT = [{ x0: -40, y0: -1, x1: 40, y1: -1, zMin: 0, zMax: 4 }];
/** A closed ring of wall around the goal: nothing walks in. */
const RING = [
  { x0: -5.3, y0: 10.3, x1: 5.3, y1: 10.3, zMin: 0, zMax: 4 }, { x0: 5.3, y0: 10.3, x1: 5.3, y1: 30.3, zMin: 0, zMax: 4 },
  { x0: 5.3, y0: 30.3, x1: -5.3, y1: 30.3, zMin: 0, zMax: 4 }, { x0: -5.3, y0: 30.3, x1: -5.3, y1: 10.3, zMin: 0, zMax: 4 },
]; // off the grid search's 2 m lattice: a step that ends exactly on a wall does not hit it
const answering = (why: GeoNullReason | 'found'): typeof geoRoute => (geom, q) => {
  if (why === 'found') return { points: [q.start, q.goal], expansions: 1, ms: 0, clearanceUsed: 0.3, doorways: [] };
  q.onNull?.(why);
  return null;
};

describe('the entrance check asks the geometry planner first', () => {
  it('a route found is feasible, and no grid search runs', () => {
    entranceGeo.enabled = true;
    entranceGeo.route = answering('found');
    const e0 = walkStats.expanded;
    expect(walkFeasible(wallGraph(FRONT), v(10, -30), v(10.5, 18))).toBe(true);
    expect(walkStats.expanded - e0).toBe(0);
  });

  it('an unreachable null is not feasible, and no grid search runs (the grid search alone would say yes: the wall ends in the open)', () => {
    entranceGeo.enabled = true;
    entranceGeo.route = answering('unreachable');
    const g = wallGraph([{ x0: 8, y0: -1, x1: 14, y1: -1, zMin: 0, zMax: 4 }]);
    const e0 = walkStats.expanded, c0 = entranceGeo.stats.unreachable;
    expect(walkFeasible(g, v(10, -30), v(10.5, 18))).toBe(false);
    expect(walkStats.expanded - e0).toBe(0);
    expect(entranceGeo.stats.unreachable - c0).toBe(1);
    entranceGeo.enabled = false;
    expect(walkFeasible(g, v(10, -30), v(10.5, 18)), 'the grid search says yes there').toBe(true);
  });

  for (const why of ['cap', 'budget'] as const) {
    it(`a '${why}' null falls back to the grid search: its answer, its expansions`, () => {
      const open = wallGraph([{ x0: 8, y0: -1, x1: 14, y1: -1, zMin: 0, zMax: 4 }]); // a wall with its end close by: the grid finds the way round
      const shut = wallGraph(RING);
      entranceGeo.enabled = false;
      const wantOpen = walkFeasible(open, v(10, -30), v(10.5, 18)), wantShut = walkFeasible(shut, v(0, -30), v(0, 20));
      expect([wantOpen, wantShut]).toEqual([true, false]);
      entranceGeo.enabled = true;
      entranceGeo.route = answering(why);
      const e0 = walkStats.expanded;
      expect(walkFeasible(open, v(10, -30), v(10.5, 18))).toBe(true);
      expect(walkFeasible(shut, v(0, -30), v(0, 20))).toBe(false);
      expect(walkStats.expanded - e0, 'the grid search ran').toBeGreaterThan(0);
    });
  }

  it('no geometry for the graph falls back to the grid search', () => {
    entranceGeo.enabled = true;
    entranceGeo.geomFor = () => null;
    entranceGeo.route = () => { throw new Error('route asked with no geometry'); };
    const e0 = walkStats.expanded;
    expect(walkFeasible(wallGraph(RING), v(0, -30), v(0, 20))).toBe(false);
    expect(walkStats.expanded - e0).toBeGreaterThan(0);
  });

  it('with the switch off the planner is never asked', () => {
    entranceGeo.enabled = false;
    entranceGeo.route = () => { throw new Error('route asked with the switch off'); };
    expect(walkFeasible(wallGraph(RING), v(0, -30), v(0, 20))).toBe(false);
  });

  it('the real planner: a goal walled in is unreachable with no grid search; a long wall is walked round (the grid, boxed, says no)', () => {
    entranceGeo.enabled = true;
    const e0 = walkStats.expanded;
    expect(walkFeasible(wallGraph(RING), v(0, -30), v(0, 20))).toBe(false);
    expect(walkStats.expanded - e0, 'a walled-in goal costs no grid search').toBe(0);
    // A difference by design: the wall ends 40 m off, outside the grid's box, and the planner walks round it.
    expect(walkFeasible(wallGraph(FRONT), v(10, -30), v(10.5, 18))).toBe(true);
    entranceGeo.enabled = false;
    expect(walkFeasible(wallGraph(FRONT), v(10, -30), v(10.5, 18))).toBe(false);
  });
});

describe('AgentApi.GEO_ROUTE is the entrance check\'s switch, read live', () => {
  const savedRoute = AgentApi.GEO_ROUTE;
  afterEach(() => { AgentApi.GEO_ROUTE = savedRoute; });

  it('with GEO_ROUTE off the entrance check never asks the planner, and flipping it back on takes effect with no reload', () => {
    entranceGeo.route = () => { throw new Error('route asked with GEO_ROUTE off'); };
    AgentApi.GEO_ROUTE = false;
    expect(entranceGeo.enabled).toBe(false);
    const asked = entranceGeo.stats.asked;
    expect(walkFeasible(wallGraph(RING), v(0, -30), v(0, 20))).toBe(false);
    expect(entranceGeo.stats.asked).toBe(asked);
    AgentApi.GEO_ROUTE = true;
    expect(entranceGeo.enabled).toBe(true);
    entranceGeo.route = answering('found');
    expect(walkFeasible(wallGraph(FRONT), v(10, -30), v(10.5, 18))).toBe(true);
    expect(entranceGeo.stats.asked).toBe(asked + 1);
  });
});

describe('the entrance query\'s cost: its own small cap, and the host\'s geometry cache', () => {
  it('every query carries ENTRANCE_GEO_MAX_MS as its work cap', () => {
    entranceGeo.enabled = true;
    const caps: Array<number | undefined> = [];
    entranceGeo.route = (geom, q) => { caps.push(q.maxMs); return answering('found')(geom, q); };
    walkFeasible(wallGraph(FRONT), v(10, -30), v(10.5, 18));
    walkFeasible(wallGraph(FRONT), v(10, -30), v(10.5, 18), { openings: true });
    expect(caps).toEqual([ENTRANCE_GEO_MAX_MS, ENTRANCE_GEO_MAX_MS]);
    expect(ENTRANCE_GEO_MAX_MS).toBeLessThan(150);
  });

  it('the host\'s cached geometry is used for the plain variant (not built again); the openings variant is its own', () => {
    entranceGeo.enabled = true;
    const g = wallGraph(FRONT);
    const hosted = buildNavGeom([g]);
    let asked = 0;
    entranceGeo.shared = () => { asked++; return hosted; };
    expect(entranceGeo.geomFor(g, false)).toBe(hosted);
    expect(entranceGeo.geomFor(g, false)).toBe(hosted);
    expect(asked).toBe(2);
    const opened = entranceGeo.geomFor(g, true);
    expect(opened).not.toBe(hosted);
    expect(entranceGeo.geomFor(g, true), 'the openings variant is built once per graph').toBe(opened);
    // A geometry that is not of this graph's landblock is not taken.
    const other = { ...g, landblock: 0x56780000 };
    expect(entranceGeo.geomFor(other, false)).not.toBe(hosted);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('the mansion (landblock 0xB687) entrance case resolves on the geo graph', () => {
  let g: CellGraph;
  beforeAll(() => {
    const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) as unknown as { landDefs?: { landHeightTable?: ArrayLike<number> }; landHeightTable?: ArrayLike<number> };
    g = loadCellGraph(cell, portal, 0xb6870000, { landHeightTable: region.landDefs?.landHeightTable ?? region.landHeightTable });
  }, 300_000);

  it('the north doorstep behind the wall is not reachable from the south approach (an unreachable null, no grid search); the east entrance is', () => {
    entranceGeo.enabled = true;
    const exits = [...g.doors.values()].flat().filter((d) => d.b === 0xFFFF);
    const north = doorstep(g, exits.find((d) => Math.hypot(d.at.x - 60.5, d.at.y - 120) < 2)!);
    const east = doorstep(g, exits.find((d) => Math.hypot(d.at.x - 67.8, d.at.y - 102.3) < 2)!);
    const from = v(48.1, 84.1, 77);
    // The planner's default 150 ms work cap is a wall-clock one and the first query on a graph is cold (its edge cache and retry nodes build in it): lifted here, so the test does not depend on the machine's speed.
    const seen: string[] = [];
    entranceGeo.route = (geom, q) => { const t = performance.now(); const r = geoRoute(geom, { ...q, maxMs: 60_000, onNull: (w) => { seen.push(`${w} after ${(performance.now() - t).toFixed(0)} ms`); q.onNull?.(w); } }); if (r) seen.push(`found ${r.expansions} exp, ${r.ms.toFixed(0)} ms`); return r; };
    const s0 = { ...entranceGeo.stats }, e0 = walkStats.expanded;
    seen.length = 0;
    expect(walkFeasible(g, from, north, { openings: true })).toBe(false);
    expect(entranceGeo.stats.unreachable - s0.unreachable, `the planner answered "unreachable": ${JSON.stringify(entranceGeo.stats)} from ${JSON.stringify(s0)} ${seen.join('; ')}`).toBe(1);
    expect(walkStats.expanded - e0, 'no grid search').toBe(0);
    expect(walkFeasible(g, from, east, { openings: true })).toBe(true);
    expect(entranceGeo.stats.found - s0.found).toBeGreaterThanOrEqual(1);
    expect(walkStats.expanded - e0, 'no grid search').toBe(0);
  }, 120_000);
});

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('a town with many doorways (Arwic, landblock 0xC6A9) on the geo graph', () => {
  it('two rounds of the same calls on the entrance cap: the walls-aware planning ceiling holds and each round is timed (the planner uncapped took over 5 minutes on this town: the cap is what keeps it cheap)', () => {
    entranceGeo.enabled = true;
    // The work cap is wall-clock: a cold first round falls back to the grid where a warm second round may be answered by the planner, so the rounds' routes are not compared here (the grid's
    // determinism is held in verify-entrance-route.ts). Lifting the cap was tried: the planner does not finish this town's 70 doorways in 5 minutes.
    const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) as unknown as { landDefs?: { landHeightTable?: ArrayLike<number> }; landHeightTable?: ArrayLike<number> };
    const LB = 0xC6A90000;
    const g = loadCellGraph(cell, portal, LB, { landHeightTable: region.landDefs?.landHeightTable ?? region.landHeightTable });
    const exits = [...g.doors.values()].flat().filter((d) => d.b === 0xFFFF);
    const d0 = exits[0], s0 = doorstep(g, d0);
    const len = Math.hypot(s0.x - d0.at.x, s0.y - d0.at.y) || 1;
    const sx = d0.at.x + (s0.x - d0.at.x) / len * 60, sy = d0.at.y + (s0.y - d0.at.y) / len * 60;
    const start = { x: sx, y: sy, z: g.terrain ? TerrainCollision.sampleHeight(g.terrain.heights, sx, sy, g.terrain.bx, g.terrain.by) : d0.at.z };
    const cells = [...new Set(exits.map((d) => d.a))].slice(0, 13);
    const goalOf = (c: number) => g.centers?.get(c) ?? exits.find((d) => d.a === c)!.at;
    let worst = 0;
    const routes = (): string[] => cells.map((c) => {
      walkStats.expanded = 0;
      const r = findRouteViaOutside(g, (LB | 1) >>> 0, start, c, goalOf(c));
      worst = Math.max(worst, walkStats.expanded);
      return JSON.stringify(r?.map((p) => [Math.round(p.x * 10), Math.round(p.y * 10)]));
    });
    const t0 = performance.now();
    const first = routes();
    const t1 = performance.now();
    const second = routes();
    process.stdout.write(`[arwic geo] round 1 ${(t1 - t0).toFixed(0)} ms, round 2 ${(performance.now() - t1).toFixed(0)} ms, ${first.filter((r) => r !== 'undefined').length}/${first.length} and ${second.filter((r) => r !== 'undefined').length}/${second.length} routes found\n`);
    expect(worst, `worst ${worst}`).toBeLessThanOrEqual(VIA_WALK_BUDGET + 400);
    expect(second.map((r) => r === 'undefined'), 'the same doorways have a route in both rounds').toEqual(first.map((r) => r === 'undefined'));
  }, 300_000);
});
