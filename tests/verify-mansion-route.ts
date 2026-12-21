/**
 * The mansion of landblock 0xB687 (watched runs 2026-12-19 and 2026-12-21): the chest in cell 0xB6870175 is reached by the building's EAST entrance
 * (local 67.8, 102.3), through three doors, or by its north doorstep (60.5, 121.5), which stands behind the building's own wall and is reached only
 * through that same east passage. cellPath took the north doorstep as open ground, so the walk aimed at it from the first step; its search flooded
 * the basin in front of the wall (3,000-4,600 points) and the 20 s no-progress window ended the walk before the search could return "none" and
 * the walk could route round the doorway.
 *
 * B (cellPath): a way across another doorway's opening (a cell exit) is not open ground, so the north doorstep is not feasible from the south
 *   approach and the east entrance is the first aim from the arrival start and from the two spots in front of the building.
 * C (AgentApi): the first search of a leg along a doorway route, outdoors, stands LEG_SEARCH_POINTS points at most (LEG_SEARCH_WALL_MS is only a
 *   ceiling for very slow frames); a search that finds no way in then is followed at once by the route round that doorway, and a doorway left out on
 *   that alone is given back, searched in full, once no route round it is left. The travel host's no-progress watch counts the turn to
 *   the new route as a sign of life.
 *
 * Simulated clocks only (the fake host's, and a search clock that charges a fixed ms a point over a 16 ms frame given to the search; live: 5.7-6.9 ms, 46-173 points a second). The real dats are read for B and for the
 * replay of the two searches; both skip without them.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CellDoor, type CellGraph, DETOUR_BUDGET_FACTOR, WALK_BUDGET, doorstep, doorwayOpenFrom, findRouteViaOutside, loadCellGraph, walkFeasible, walkStats, VIA_WALK_BUDGET } from '../packages/renderer/src/agent/cellPath.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { type NavProbe, PathSearch, planPath } from '../packages/renderer/src/agent/navPlanner.ts';
import { NO_PROGRESS_MS } from '../packages/renderer/src/dreamweave/autoplay/travelHost.ts';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { pinEntranceGrid } from './_harness/entrance-grid.ts';
import { dungeonNav } from './_harness/dungeonNav.js';
import { FakeHost, HOLTBURG } from './_harness/agentFake.ts';

const haveDats = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDats)('the mansion (landblock 0xB687): the way in from the south approach', () => {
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
      // The worst case of the second budget pass is the meter's ceiling (about 25 us an expansion): a generous bound on the wall time, so a regression shows.
      expect(ms, `${ms.toFixed(0)} ms`).toBeLessThan(1500);
      console.log(`[mansion B] ${label}: ${r.length} points, first aim (${r[0].x.toFixed(1)}, ${r[0].y.toFixed(1)}), ${walkStats.expanded} walk expansions, ${ms.toFixed(0)} ms`);
    }, 120_000);
  }

  it('B: the second pass\'s larger-budget answer is kept: asked again for the same start square it costs no expansions', () => {
    const north = [...g.doors.values()].flat().find((d) => d.b === 0xFFFF && Math.hypot(d.at.x - NORTH.x, d.at.y - 120) < 2)!;
    const from = starts[0][1], budget = WALK_BUDGET * DETOUR_BUDGET_FACTOR;
    const e0 = walkStats.expanded;
    const first = doorwayOpenFrom(g, north, from, { budget, openings: true });
    const spent = walkStats.expanded - e0;
    const e1 = walkStats.expanded;
    const second = doorwayOpenFrom(g, north, from, { budget, openings: true });
    expect(spent).toBeGreaterThan(0);
    expect(second).toBe(first);
    expect(walkStats.expanded - e1, `first call ${spent} expansions`).toBe(0);
  }, 120_000);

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

describe('B: a gateway (a straight passage between two outside doorways) is open ground, a turning passage is a way into the building', () => {
  pinEntranceGrid();
  // Two cells in a row, an outside doorway at each end, a wall across the front with a 3 m gap in front of the first. `turn`: the door between the cells
  // sits 16 m to the side, so the way between the two doorways bends.
  const v = (x: number, y: number, z = 0) => ({ x, y, z });
  const door = (a: number, b: number, at: { x: number; y: number; z: number }, normal: { x: number; y: number; z: number }): CellDoor => ({ a, b, at, normal, height: 3, bottom: at.z - 1.5, half: 1.5, grounded: true });
  const build = (turn: boolean): { g: CellGraph; far: CellDoor } => {
    const A = 0x12340100, B = 0x12340101;
    const EA = door(A, 0xFFFF, v(-14, 0, 1.5), v(0, 1, 0));
    const EB = door(B, 0xFFFF, v(-14, 16, 1.5), v(0, 1, 0));
    const mid = turn ? -30 : -14;
    const g: CellGraph = {
      landblock: 0x12340000,
      doors: new Map([[A, [EA, door(A, B, v(mid, 8, 1.5), v(0, 1, 0))]], [B, [EB, door(B, A, v(mid, 8, 1.5), v(0, 1, 0))]]]),
      centers: new Map([[A, v(mid, 4)], [B, v(mid, 12)]]),
      // The front wall with the 3 m gap, and the passage's two side walls: the opening is the only way through.
      walls: [
        { x0: -40, y0: -1, x1: -15.5, y1: -1, zMin: 0, zMax: 4 }, { x0: -12.5, y0: -1, x1: 40, y1: -1, zMin: 0, zMax: 4 },
        { x0: -15.5, y0: -1, x1: -15.5, y1: 17, zMin: 0, zMax: 4 }, { x0: -12.5, y0: -1, x1: -12.5, y1: 17, zMin: 0, zMax: 4 },
      ],
      complete: true,
    };
    return { g, far: EB };
  };
  const from = v(-14, -9.7, 0); // off the 2 m grid of the wall rows, so no step lands exactly on an opening

  it('a straight passage is no wall: the far doorstep is open from the south, with the openings counted and not', () => {
    const { g, far } = build(false);
    expect(walkFeasible(g, from, doorstep(g, far), { openings: false })).toBe(true);
    expect(walkFeasible(g, from, doorstep(g, far), { openings: true })).toBe(true);
  });

  it('a passage that bends is a way into the building: with the openings counted the far doorstep is not open; without, it was', () => {
    const { g, far } = build(true);
    expect(walkFeasible(g, from, doorstep(g, far), { openings: false })).toBe(true);
    expect(walkFeasible(g, from, doorstep(g, far), { openings: true })).toBe(false);
  });
});

describe.skipIf(!haveDats)('B: the opening walls cost one pass over a town landblock\'s exits, once per graph', () => {
  for (const [name, lb] of [['Holtburg', 0xa9b40000], ['Arwic', 0xc6a90000]] as const) {
    it(`${name}: the first openings call (building the list) stays well under a second, the second is memoised`, () => {
      const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
      const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) as unknown as { landDefs?: { landHeightTable?: ArrayLike<number> }; landHeightTable?: ArrayLike<number> };
      const town = loadCellGraph(cell, portal, lb, { landHeightTable: region.landDefs?.landHeightTable ?? region.landHeightTable });
      const a = { x: 10, y: 10, z: 50 }, b = { x: 12, y: 12, z: 50 };
      const t0 = performance.now();
      walkFeasible(town, a, b, { openings: true });
      const first = performance.now() - t0;
      const t1 = performance.now();
      walkFeasible(town, a, b, { openings: true });
      const second = performance.now() - t1;
      process.stdout.write(`[mansion B] ${name}: ${[...town.doors.values()].flat().filter((d) => d.b === 0xFFFF).length} exits, first openings call ${first.toFixed(0)} ms, second ${second.toFixed(2)} ms\n`);
      expect(first, `${first.toFixed(0)} ms`).toBeLessThan(1000);
      expect(second).toBeLessThan(first);
    }, 120_000);
  }
});

describe('C: a leg whose first search finds no way in is followed at once by the route round that doorway', () => {
  let host: FakeHost;
  let api: AgentApi;
  let trace: string[];
  /** Points the search spends a 16 ms frame (the search is given the whole frame): 1 slow (62 a second), 3 as the live walker spent (6 ms a point), 8 on a fast machine. */
  let perFrame = 3;
  const real = PathSearch.prototype.step;
  const GOAL = 0x8000004b, GOAL_ROOM = 0xa9b40120;
  /** The doorways: D1 in front of a wall (reachable, by a detour), D2 and D3 each in a ring no walk gets into. */
  const D1 = { x: 80, y: 62 }, D2 = { x: 104, y: 62 }, D3 = { x: 56, y: 62 };
  const ringed = (c: { x: number; y: number }, x: number, y: number): boolean => { const d = Math.hypot(x - c.x, y - c.y); return d > 2.5 && d < 3.5; };
  /** A wall across the way to D1, `half` m either side of the line (a pole 0.5, a 10 m wall 5): the detour costs the search more points the wider it is. */
  const front = (half: number) => (x: number, y: number): boolean => x >= 80 - half && x <= 80 + half && y >= 32 && y <= 33;
  /** The route: the first of `order` that is not left out of the walk's plan (the closed list the walk passes), then the goal. */
  const setupWalk = (order: Array<{ x: number; y: number }>, wall: (x: number, y: number) => boolean) => {
    host.wall = wall;
    host.me.cell = HOLTBURG; host.me.x = 80; host.me.y = 20;
    host.add({ guid: GOAL, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 80, y: 120 });
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, o?: { closed?: Array<{ x: number; y: number }> }) => {
      const open = order.find((d) => !o?.closed?.some((c) => Math.hypot(c.x - d.x, c.y - d.y) < 2.5));
      return open ? [{ x: open.x, y: open.y, z: 94 }, to] : null;
    }) as typeof host.route;
  };
  const advance = (ms: number): void => {
    for (let t = 0; t < ms; t += 16) { host.t += 16; vi.advanceTimersByTime(16); host.physics(16); api.tick(); }
  };
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    trace = [];
    perFrame = 3;
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { trace.push(`${host.t} ${String(m)}`); });
    // A frame of 16 ms is all search: each point costs 16 / perFrame ms of the search's own clock (the 6 ms a point the live walker spent is 3 a frame).
    PathSearch.prototype.step = function (this: PathSearch): ReturnType<PathSearch['step']> {
      const ms = 16 / perFrame;
      let c = 0;
      return real.call(this, perFrame * ms, () => (c += ms));
    };
  });
  afterEach(() => { PathSearch.prototype.step = real; vi.restoreAllMocks(); vi.useRealTimers(); });
  const text = (): string => trace.join('\n');
  const roundIt = (): { at: number; line: string } | undefined => {
    const l = trace.find((x) => /routing round it/.test(x));
    return l ? { at: Number(l.split(' ')[0]), line: l } : undefined;
  };
  const say = (msg: string): void => { process.stdout.write(`[mansion C] ${msg}\n`); };

  for (const [label, pf] of [['slow frames (62 points a second)', 1], ['the live rate (6 ms a point)', 3], ['a fast machine', 8]] as const) {
    it(`${label}: the search that cannot get into the first doorway is cut at its point cap, and the walk is routed round it well inside the no-progress window`, () => {
      perFrame = pf;
      setupWalk([D2, D1], (x, y) => ringed(D2, x, y));
      void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 120_000 });
      advance(30_000);
      const r = roundIt();
      expect(r, text()).toBeDefined();
      const searched = /walk search none after (\d+) points in ([\d.]+) s/.exec(text());
      expect(searched, text()).not.toBeNull();
      say(`${label}: routed round the doorway ${(r!.at / 1000).toFixed(1)} s in, search ${searched![1]} points in ${searched![2]} s`);
      // The point cap ends it (701); on frames so slow that the 15 s ceiling comes first, the ceiling does (fewer points, never more).
      expect(Number(searched![1])).toBeLessThanOrEqual(AgentApi.LEG_SEARCH_POINTS + 1);
      if (pf > 1) expect(Number(searched![1])).toBe(AgentApi.LEG_SEARCH_POINTS + 1);
      expect(r!.at).toBeLessThan(AgentApi.LEG_SEARCH_WALL_MS + 1000);
      expect(r!.at).toBeLessThan(NO_PROGRESS_MS);
    });
  }

  it('a search that wins in a few hundred points on slow frames is not cut (a wall clock of 4 s would have cut it at 250 points)', () => {
    perFrame = 1;
    setupWalk([D1], front(1));
    const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 120_000 });
    advance(60_000);
    const found = /walk search found after (\d+) points in ([\d.]+) s/.exec(text());
    expect(found, text()).not.toBeNull();
    say(`slow frames, a 1 m pole in the way: found after ${found![1]} points in ${found![2]} s`);
    expect(Number(found![1])).toBeGreaterThan(150);
    expect(Number(found![2]) * 1000).toBeGreaterThan(4000);
    expect(roundIt(), text()).toBeUndefined();
    // Not cut at all: no "none" and no wall stop before the search that found the way.
    expect(text()).not.toMatch(/walk search (none|stopped)/);
    void p;
  });

  it('three doorways, the only reachable one needs more points than the cap: the walk gives the capped doorway back, searches it in full and arrives', async () => {
    perFrame = 8;
    setupWalk([D1, D2, D3], (x, y) => front(5)(x, y) || ringed(D2, x, y) || ringed(D3, x, y));
    const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 250_000 });
    advance(200_000);
    const r = await p;
    expect(r.ok, text()).toBe(true);
    expect(text()).toMatch(/left out on a capped search alone searched again in full/);
    const first = /walk search found after (\d+) points/.exec(text());
    say(`three doorways: D1 behind a 10 m wall found after ${first ? first[1] : '?'} points on the full search; arrived ${(host.t / 1000).toFixed(0)} s in`);
    expect(first, text()).not.toBeNull();
    expect(Number(first![1])).toBeGreaterThan(AgentApi.LEG_SEARCH_POINTS);
  });

  it('control: with no wall the first doorway is reached by its own leg, with no search cut and no routing round', () => {
    setupWalk([D2, D1], () => false);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 120_000 });
    advance(30_000);
    expect(roundIt(), text()).toBeUndefined();
    expect(text()).not.toMatch(/the most a leg's first search stands/);
  });

  it('the caps leave a fallback its turn: the points are a few hundred, the wall is a ceiling under the travel host\'s no-progress window', () => {
    expect(AgentApi.LEG_SEARCH_WALL_MS).toBeGreaterThanOrEqual(15_000);
    expect(AgentApi.LEG_SEARCH_WALL_MS).toBeLessThan(NO_PROGRESS_MS);
    expect(AgentApi.LEG_SEARCH_POINTS).toBeLessThan(1000);
    expect(AgentApi.LEG_SEARCH_POINTS).toBeGreaterThanOrEqual(500);
  });
});
