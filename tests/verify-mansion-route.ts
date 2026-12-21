/**
 * The mansion of landblock 0xB687 (watched runs 2026-12-19 and 2026-12-21): the chest in cell 0xB6870175 is reached by the building's EAST entrance
 * (local 67.8, 102.3), through three doors, or by its north doorstep (60.5, 121.5), which stands behind the building's own wall and is reached only
 * through that same east passage. cellPath took the north doorstep as open ground, so the walk aimed at it from the first step; its search flooded
 * the basin in front of the wall (3,000-4,600 points) and the 20 s no-progress window ended the walk before the search could return "none" and
 * the walk could route round the doorway.
 *
 * B (cellPath): a way across another doorway's opening (a cell exit) is not open ground, so the north doorstep is not feasible from the south
 *   approach and the east entrance is the first aim from the arrival start and from the two spots in front of the building.
 * C (AgentApi): the first search of a leg along a doorway route, outdoors, stands LEG_SEARCH_POINTS points and LEG_SEARCH_WALL_MS ms at most; a
 *   search that finds no way in then is followed at once by the route round that doorway. The travel host's no-progress watch counts the turn to
 *   the new route as a sign of life.
 *
 * Simulated clocks only (the fake host's, and a clock that charges 6 ms a point, as the live walker spent: 5.7-6.9 ms). The real dats are read for B and for the
 * replay of the two searches; both skip without them.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CellGraph, doorstep, findRouteViaOutside, loadCellGraph, walkFeasible, walkStats, VIA_WALK_BUDGET } from '../packages/renderer/src/agent/cellPath.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { type NavProbe, PathSearch, planPath } from '../packages/renderer/src/agent/navPlanner.ts';
import { NO_PROGRESS_MS } from '../packages/renderer/src/dreamweave/autoplay/travelHost.ts';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { dungeonNav } from './_harness/dungeonNav.js';
import { FakeHost, HOLTBURG } from './_harness/agentFake.ts';

const haveDats = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDats)('the mansion (landblock 0xB687): the way in from the south approach', () => {
  const OX = 34944, OY = 25920; // the landblock's origin, global metres
  const GOAL_CELL = 0xb6870175;
  const goal = { x: 52.54, y: 102.07, z: 80.01 };
  const EAST = { x: 67.8, y: 102.3 }, NORTH = { x: 60.5, y: 121.5 };
  // The arrival start of the 12-21 run, and the two spots on the podium the replays started from (landblock frame).
  const starts: Array<[string, { x: number; y: number; z: number }]> = [
    ['the arrival start', { x: 19.04, y: -3.64, z: 41 }],
    ['(48.1, 84.1)', { x: 48.1, y: 84.1, z: 77 }],
    ['(51.8, 94.3)', { x: 51.8, y: 94.3, z: 79.6 }],
  ];
  let g: CellGraph;
  beforeAll(() => {
    const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) as unknown as { landDefs?: { landHeightTable?: ArrayLike<number> }; landHeightTable?: ArrayLike<number> };
    g = loadCellGraph(cell, portal, 0xb6870000, { landHeightTable: region.landDefs?.landHeightTable ?? region.landHeightTable });
  }, 300_000);

  for (const [label, start] of starts) {
    it(`B: from ${label} the first aim is the east entrance's doorstep, not the north doorstep behind the wall`, () => {
      walkStats.expanded = 0;
      const t0 = performance.now();
      const r = findRouteViaOutside({ ...g }, 0xb6870001, start, GOAL_CELL, goal, { maxDrop: 12, jumpAcross: 3 })!;
      const ms = performance.now() - t0;
      expect(r).not.toBeNull();
      // The east entrance's doorstep.
      expect(Math.hypot(r[0].x - EAST.x, r[0].y - EAST.y), `first aim (${r[0].x.toFixed(1)}, ${r[0].y.toFixed(1)})`).toBeLessThan(1.5);
      expect(r.some((p) => Math.hypot(p.x - NORTH.x, p.y - NORTH.y) < 1.5 && p === r[0])).toBe(false);
      // Within #826's ceiling for one planning call (the castle's invariant test pins the same bound).
      expect(walkStats.expanded).toBeLessThanOrEqual(VIA_WALK_BUDGET + 400);
      console.log(`[mansion B] ${label}: ${r.length} points, first aim (${r[0].x.toFixed(1)}, ${r[0].y.toFixed(1)}), ${walkStats.expanded} walk expansions, ${ms.toFixed(0)} ms`);
    }, 120_000);
  }

  it('B: the north doorstep is not open from the south approach once another doorway\'s opening is not ground; with the openings taken as ground it was', () => {
    const north = doorstep(g, [...g.doors.values()].flat().find((d) => d.b === 0xFFFF && Math.hypot(d.at.x - NORTH.x, d.at.y - 120) < 2)!);
    const from = starts[1][1];
    expect(walkFeasible(g, from, north, { budget: 2880, openings: true })).toBe(false);
    // Control: the walls alone (the old reading) find the way through the east passage.
    expect(walkFeasible(g, from, north, { budget: 2880, openings: false })).toBe(true);
  }, 120_000);

  describe('C: the two searches of the run, replayed with the doors closed', () => {
    let probe: NavProbe;
    // The three server doors on the way (closed, unknown to the cell graph, present in the live probe): global metres.
    const doors = [[35011.8, 26023.8], [35011.8, 26035.2], [35004.4, 26035.6]];
    beforeAll(async () => {
      const dn = await dungeonNav(0xb6870000, { statics: true, surface: true, neighbours: [0xb6860000] });
      probe = (a, b) => {
        const r = dn.probe(a, b);
        if (!r) return r;
        let cut = r;
        for (const [dx, dy] of doors) {
          const y0 = a.y, y1 = cut.y;
          if ((y0 - dy) * (y1 - dy) < 0) {
            const t = (dy - y0) / (y1 - y0), x = a.x + (cut.x - a.x) * t;
            if (Math.abs(x - dx) < 1.2) cut = { x: a.x + (cut.x - a.x) * (t - 0.02), y: dy - Math.sign(y1 - y0) * 0.1, z: a.z };
          }
        }
        return cut;
      };
    }, 300_000);
    const s1 = { x: 34992.1, y: 26004.1, z: 77.0 }, s2 = { x: 34995.8, y: 26014.3, z: 79.6 };
    const northG = { x: 35004.5, y: 26041.5, z: 80.0 }, eastG = { x: 35011.8, y: 26022.3, z: 80.0 };

    for (const [label, s] of [['12-21 start', s1], ['12-19 start', s2]] as const) {
      it(`the north doorstep finds nothing in the leg's point cap; the east entrance is found well inside it (${label})`, () => {
        const cap = AgentApi.LEG_SEARCH_POINTS;
        const n = planPath(probe, s, northG, { margin: 12, maxNodes: cap, within: 0.6 });
        const e = planPath(probe, s, eastG, { margin: 12, maxNodes: cap, within: 0.6 });
        const full = planPath(probe, s, northG, { margin: 12, maxNodes: 4000, within: 0.6 });
        console.log(`[mansion C] ${label}: north ${n.status} after ${n.expanded} points (uncapped box: ${full.status} after ${full.expanded} points); east ${e.status} after ${e.expanded} points`);
        expect(n.status).toBe('none');
        expect(e.status).toBe('found');
        if (n.status === 'none') expect(n.expanded).toBeLessThanOrEqual(cap + 1);
        if (e.status === 'found') expect(e.expanded).toBeLessThan(cap * 0.6);
      }, 120_000);
    }
  });
});

describe('C: a leg whose first search finds no way in is followed at once by the route round that doorway', () => {
  let host: FakeHost;
  let api: AgentApi;
  let trace: string[];
  let clock: number;
  /** What a point costs the search's own clock (ms): 6 as the live walker spent, 1 on a fast machine. */
  let perPoint = 6;
  const real = PathSearch.prototype.step;
  const GOAL = 0x8000004b, GOAL_ROOM = 0xa9b40120;
  /** The doorway the first route aims at, in an enclosure no walk gets into; the other one is open. */
  const BLOCKED = { x: 80, y: 62 }, OPEN = { x: 104, y: 62 };
  const walled = (x: number, y: number): boolean => {
    const d = Math.hypot(x - BLOCKED.x, y - BLOCKED.y);
    return d > 2.5 && d < 3.5;
  };
  const setupWalk = (wall: boolean) => {
    host.wall = wall ? (x, y) => walled(x, y) : null;
    host.me.cell = HOLTBURG; host.me.x = 80; host.me.y = 20;
    host.add({ guid: GOAL, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 80, y: 120 });
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, o?: { closed?: Array<{ x: number; y: number }> }) => {
      const shut = o?.closed?.some((c) => Math.hypot(c.x - BLOCKED.x, c.y - BLOCKED.y) < 2.5);
      return shut ? [{ x: OPEN.x, y: OPEN.y, z: 94 }, to] : [{ x: BLOCKED.x, y: BLOCKED.y, z: 94 }, to];
    }) as typeof host.route;
  };
  const advance = (ms: number): void => {
    for (let t = 0; t < ms; t += 16) {
      host.t += 16; clock += 16;
      vi.advanceTimersByTime(16);
      host.physics(16);
      api.tick();
    }
  };
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    trace = [];
    clock = 0;
    perPoint = 6;
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { trace.push(`${host.t} ${String(m)}`); });
    // Each point costs 6 ms of the search's own clock, as it did live (5.7-6.9 ms), so a frame's few ms of search spends 1-4 points.
    PathSearch.prototype.step = function (this: PathSearch, budgetMs?: number): ReturnType<PathSearch['step']> {
      let c = 0;
      return real.call(this, budgetMs, () => (c += perPoint));
    };
  });
  afterEach(() => { PathSearch.prototype.step = real; vi.restoreAllMocks(); vi.useRealTimers(); });

  const roundIt = (): { at: number; line: string } | undefined => {
    const l = trace.find((x) => /routing round it/.test(x));
    return l ? { at: Number(l.split(' ')[0]), line: l } : undefined;
  };

  it('the search that cannot get into the first doorway is cut at its point cap or wall, and the walk is routed round it well inside the no-progress window', async () => {
    setupWalk(true);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 120_000 });
    advance(30_000);
    const r = roundIt();
    expect(r, trace.join('\n')).toBeDefined();
    const searched = /walk search none after (\d+) points in ([\d.]+) s/.exec(trace.join('\n'));
    process.stdout.write(`[mansion C] fake walk: routed round the doorway ${(r!.at / 1000).toFixed(1)} s in, search ${searched ? `${searched[1]} points in ${searched[2]} s` : '?'}\n`);
    expect(searched, trace.join('\n')).not.toBeNull();
    expect(Number(searched![1])).toBeLessThanOrEqual(AgentApi.LEG_SEARCH_POINTS + 1);
    expect(Number(searched![2]) * 1000).toBeLessThanOrEqual(AgentApi.LEG_SEARCH_WALL_MS + 400);
    // A few seconds of the walk, not the 20 s window.
    expect(r!.at).toBeLessThan(AgentApi.LEG_SEARCH_WALL_MS + 3000);
    // The new route's doorway is the open one: the body goes on to it.
    expect(Math.hypot(host.me.x - OPEN.x, host.me.y - OPEN.y)).toBeLessThan(Math.hypot(80 - OPEN.x, 20 - OPEN.y));
  });

  it('on a fast machine (1 ms a point) the point cap cuts the search before the wall does, and the walk is routed round at once', () => {
    perPoint = 1;
    setupWalk(true);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 120_000 });
    advance(30_000);
    const r = roundIt();
    expect(r, trace.join('\n')).toBeDefined();
    const searched = /walk search none after (\d+) points in ([\d.]+) s/.exec(trace.join('\n'));
    process.stdout.write(`[mansion C] fake walk, 1 ms a point: routed round the doorway ${(r!.at / 1000).toFixed(1)} s in, search ${searched ? `${searched[1]} points in ${searched[2]} s` : '?'}\n`);
    expect(searched, trace.join('\n')).not.toBeNull();
    expect(Number(searched![1])).toBe(AgentApi.LEG_SEARCH_POINTS + 1);
    expect(Number(searched![2]) * 1000).toBeLessThan(AgentApi.LEG_SEARCH_WALL_MS);
    expect(r!.at).toBeLessThan(AgentApi.LEG_SEARCH_WALL_MS);
  });

  it('control: with no wall the first doorway is reached by its own leg, with no search cut and no routing round', () => {
    setupWalk(false);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 120_000 });
    advance(30_000);
    expect(roundIt(), trace.join('\n')).toBeUndefined();
    expect(trace.join('\n')).not.toMatch(/the most a leg's first search stands/);
  });

  it('the cap is a few seconds against the 20 s window the travel host watches: a fallback has its turn first', () => {
    expect(AgentApi.LEG_SEARCH_WALL_MS).toBeLessThanOrEqual(NO_PROGRESS_MS / 4);
    expect(AgentApi.LEG_SEARCH_POINTS).toBeLessThan(1000);
    // Finding searches need a few hundred points; the cap leaves room for a search that is not simple.
    expect(AgentApi.LEG_SEARCH_POINTS).toBeGreaterThanOrEqual(500);
  });
});
