/**
 * DreamWeave fork, auto-play MVP task 6: Patrol in a dungeon (dreamweave/autoplay/dungeonTour.ts).
 *
 * - dungeonTour on a hand-built cell graph, as a COVERAGE tour (owner ruling 2026-12-07, monsters within 15 m aggro): the
 *   cells walkable from the start with no fall (a cell reached only by a 3 m drop, one only through a too-low opening and
 *   an air cell are left out); a kept point covers every tour cell whose stand point is within AGGRO_COVER_M of it on its
 *   own storey, so a room 10 m from a kept point is not visited and one 20 m away is; every tour cell ends within
 *   AGGRO_COVER_M of a kept point; points within TOUR_PORTAL_CLEAR_M of a portal dropped (their cells still covered); the
 *   start cell's area covered; the points walked as a short circular route; an incomplete graph and a one-cell graph are
 *   refused, a dungeon one point covers whole still gets a 2-point walk.
 * - tourRoute: circular, global map coordinates, heights in z (metres / 240).
 * - The controller: an incomplete graph's refusal is one [Auto] line and the run fights without a tour; a tour's heights reach the
 *   ground markers as finite y (metres), so dungeon markers sit on each point's own floor.
 * - On the cell DAT (skipped without dats): a real dungeon's tour has at least 10 points, all inside its landblock, and
 *   covers every cell the no-drop walk reaches.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { AgentApi, parseMapCoords } from '../packages/renderer/src/agent/AgentApi.ts';
import { bridgeAcross, cellStandPoint, findRoute, findRouteViaOutside, floorsAt, loadCellGraph, type RouteOptions, type CellDoor, type CellGraph, type FloorPoly, type Vec3 } from '../packages/renderer/src/agent/cellPath.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { AutoPlayController, type RoutePoint } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { AUTO_COPY } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import {
  AGGRO_COVER_M, TOUR_MAX_POINTS, TOUR_PORTAL_CLEAR_M, TOUR_STOREY_DZ_M, dungeonPatrolPlan, dungeonPatrolPlanAsync, dungeonTour, dungeonTourAsync, dungeonTourCells, portalSpots, tourRoute, walkGraph, type TourCell,
} from '../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';
import { PATROL_ROUTE_NAME, outdoorPatrolPlan, patrolPlanAt } from '../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const LB = 0x01d20000;
const cellId = (n: number) => (LB | (0x100 + n)) >>> 0;

/** A flat square floor of side `s` with its south-west corner at (x0, y0), height z. */
const square = (x0: number, y0: number, s: number, z: number): FloorPoly => ({
  pts: [{ x: x0, y: y0, z }, { x: x0 + s, y: y0, z }, { x: x0 + s, y: y0 + s, z }, { x: x0, y: y0 + s, z }],
  n: { x: 0, y: 0, z: 1 }, d: z,
});

/** A wall doorway 3 m tall between `a` and `b` at `at` (feet at z 0): both cells' copies. */
const wall = (a: number, b: number, at: Vec3): [CellDoor, CellDoor] => [
  { a, b, at: { ...at, z: 1.5 }, normal: { x: 1, y: 0, z: 0 }, height: 3, bottom: 0 },
  { a: b, b: a, at: { ...at, z: 1.5 }, normal: { x: -1, y: 0, z: 0 }, height: 3, bottom: 0 },
];

/**
 * The fixture (landblock frame, z 0 unless said):
 *  - a chain C1..C6 along x: 10 m cells for C1..C5 (centres x 5..45), then C6 a 2 m sliver whose centre is 5 m on from
 *    C5's (x 50);
 *  - C7 a branch north of C2;
 *  - DROP (C8) under C3, reached only through a floor opening 3 m above its floor (no stair);
 *  - AIR (C9), a floorless cell beside C4 through a wall doorway;
 *  - an outside doorway in C1.
 */
function fixture(): CellGraph {
  const [C1, C2, C3, C4, C5, C6, C7, DROP, AIR] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(cellId);
  const doors = new Map<number, CellDoor[]>();
  const add = (d: CellDoor) => { const l = doors.get(d.a) ?? []; l.push(d); doors.set(d.a, l); };
  const pair = (p: [CellDoor, CellDoor]) => { add(p[0]); add(p[1]); };
  add({ a: C1, b: 0xffff, at: { x: 0, y: 5, z: 1.5 }, normal: { x: -1, y: 0, z: 0 }, height: 3, bottom: 0 });
  pair(wall(C1, C2, { x: 10, y: 5, z: 0 }));
  pair(wall(C2, C3, { x: 20, y: 5, z: 0 }));
  pair(wall(C2, C7, { x: 15, y: 10, z: 0 }));
  pair(wall(C3, C4, { x: 30, y: 5, z: 0 }));
  pair(wall(C4, C5, { x: 40, y: 5, z: 0 }));
  pair(wall(C5, C6, { x: 49, y: 5, z: 0 }));
  pair(wall(C4, AIR, { x: 35, y: 10, z: 0 }));
  // The floor opening in C3 down to DROP's floor 3 m below: no stair (climb false), so only a fall.
  add({ a: C3, b: DROP, at: { x: 25, y: 5, z: 0 }, normal: { x: 0, y: 0, z: -1 }, below: DROP, climb: false, landing: -3 });
  add({ a: DROP, b: C3, at: { x: 25, y: 5, z: 0 }, normal: { x: 0, y: 0, z: -1 }, below: DROP, climb: false, landing: -3 });
  const floors = new Map<number, FloorPoly[]>([
    [C1, [square(0, 0, 10, 0)]], [C2, [square(10, 0, 10, 0)]], [C3, [square(20, 0, 10, 0)]],
    [C4, [square(30, 0, 10, 0)]], [C5, [square(40, 0, 9, 0)]], [C6, [square(49, 0, 2, 0)]],
    [C7, [square(10, 10, 10, 0)]],
    // DROP's floor runs from under the opening south to y -20, so its stand point (centre y -12) is 17 m from C3's.
    [DROP, [{ pts: [{ x: 20, y: -20, z: -3 }, { x: 30, y: -20, z: -3 }, { x: 30, y: 10, z: -3 }, { x: 20, y: 10, z: -3 }], n: { x: 0, y: 0, z: 1 }, d: -3 }]],
  ]);
  // C5's centre at x 45 (its floor 40..49 with the centre given), C6's at 50: 5 m apart.
  const centers = new Map<number, Vec3>([
    [C1, { x: 5, y: 5, z: 1 }], [C2, { x: 15, y: 5, z: 1 }], [C3, { x: 25, y: 5, z: 1 }], [C4, { x: 35, y: 5, z: 1 }],
    [C5, { x: 45, y: 5, z: 1 }], [C6, { x: 50, y: 5, z: 1 }], [C7, { x: 15, y: 15, z: 1 }], [DROP, { x: 25, y: -12, z: -2 }],
    [AIR, { x: 35, y: 15, z: 1 }],
  ]);
  return { landblock: LB, doors, centers, floors, airCells: new Set([AIR]), complete: true };
}

const START = { x: 5, y: 5, z: 0 };
const pointOf = (g: CellGraph, n: number) => cellStandPoint(g, cellId(n))!;
const near = (p: Vec3, q: Vec3) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z) < 0.01;

/** The tour cells of `g` from `startCell` (what dungeonTour covers): the no-drop reach, air cells out, with their stand points. */
function tourCells(g: CellGraph, startCell: number): Array<{ cell: number; p: Vec3 }> {
  const reached = new Set<number>();
  findRoute(g, startCell, START, 0, START, [], { maxDrop: 0, bodyOnly: true, reached });
  reached.add(startCell);
  return [...reached].filter((c) => !g.airCells?.has(c)).map((c) => ({ cell: c, p: cellStandPoint(g, c)! })).filter((t) => t.p);
}
/** Whether kept point `k` covers `p`: within AGGRO_COVER_M in 3D and on its storey (the rule, restated for the tests). */
const coversP = (k: Vec3, p: Vec3): boolean => Math.hypot(k.x - p.x, k.y - p.y, k.z - p.z) <= AGGRO_COVER_M && Math.abs(k.z - p.z) <= TOUR_STOREY_DZ_M;

/**
 * A straight corridor of `n` square cells of side `side`, start in the first; centres at side / 2 + i * side along y 5. Returns
 * the graph and the cells' stand points.
 */
function corridor(n: number, side: number): { g: CellGraph; pts: Vec3[] } {
  const doors = new Map<number, CellDoor[]>();
  const floors = new Map<number, FloorPoly[]>();
  const centers = new Map<number, Vec3>();
  for (let i = 0; i < n; i++) {
    const c = cellId(i);
    floors.set(c, [square(i * side, 0, side, 0)]);
    centers.set(c, { x: i * side + side / 2, y: 5, z: 1 });
    doors.set(c, doors.get(c) ?? []);
    if (i > 0) { const [a, b] = wall(cellId(i - 1), c, { x: i * side, y: 5, z: 0 }); doors.get(cellId(i - 1))!.push(a); doors.get(c)!.push(b); }
  }
  const g: CellGraph = { landblock: LB, doors, floors, centers, complete: true };
  return { g, pts: [...Array(n).keys()].map((i) => cellStandPoint(g, cellId(i))!) };
}

/**
 * Square cells (side 4, centred at `at`, z 0) joined by doorways at the midpoints of `edges` (3 m tall, or 1 m = a window a
 * body cannot use). Cell i is cellId(i); each cell's stand point is its centre.
 */
function layout(at: Array<[number, number]>, edges: Array<[number, number, number?]>): CellGraph {
  const doors = new Map<number, CellDoor[]>();
  const floors = new Map<number, FloorPoly[]>();
  const centers = new Map<number, Vec3>();
  at.forEach(([x, y], i) => { floors.set(cellId(i), [square(x - 2, y - 2, 4, 0)]); centers.set(cellId(i), { x, y, z: 1 }); doors.set(cellId(i), []); });
  for (const [i, j, h] of edges) {
    const [x0, y0] = at[i], [x1, y1] = at[j];
    const m = { x: (x0 + x1) / 2, y: (y0 + y1) / 2, z: 1.5 };
    const nx = x1 - x0, ny = y1 - y0, l = Math.hypot(nx, ny);
    doors.get(cellId(i))!.push({ a: cellId(i), b: cellId(j), at: m, normal: { x: nx / l, y: ny / l, z: 0 }, height: h ?? 3, bottom: 0 });
    doors.get(cellId(j))!.push({ a: cellId(j), b: cellId(i), at: m, normal: { x: -nx / l, y: -ny / l, z: 0 }, height: h ?? 3, bottom: 0 });
  }
  return { landblock: LB, doors, floors, centers, complete: true };
}

/** The cells whose stand point is `p` (landblock frame): usually one; two overlapping cells can share a stand point. */
const cellsAt = (g: CellGraph, p: Vec3): number[] => {
  const out = [...g.floors!.keys()].filter((c) => { const q = cellStandPoint(g, c); return q && near(p, q); });
  if (!out.length) throw new Error(`no cell at ${JSON.stringify(p)}`);
  return out;
};
const cellAt = (g: CellGraph, p: Vec3): number => cellsAt(g, p)[0];
/** The legs of the circle `t` (the last back to the first) the walker's own route search (findRouteViaOutside, no drop, body-sized openings) cannot make: their indices. */
const legsRoutable = (g: CellGraph, t: Vec3[]): number[] => {
  const bad: number[] = [];
  t.forEach((a, i) => {
    const b = t[(i + 1) % t.length];
    const ok = cellsAt(g, a).some((ca) => cellsAt(g, b).some((cb) => findRouteViaOutside(g, ca, a, cb, b, { maxDrop: 0, bodyOnly: true }) !== null));
    if (!ok) bad.push(i);
  });
  return bad;
};

describe('dungeonTour on a hand-built cell graph', () => {
  it('constants', () => {
    expect(AGGRO_COVER_M).toBe(15);
    expect(TOUR_MAX_POINTS).toBe(200);
    expect(TOUR_PORTAL_CLEAR_M).toBe(4);
    expect(TOUR_STOREY_DZ_M).toBe(3);
  });

  it('a room 10 m from a kept point is not visited; a room 20 m away is', () => {
    // Five 10 m cells A..E, centres x 5, 15, 25, 35, 45. The first point is the one covering A with the most cells: B (A, B, C
    // within 10 m). D is 20 m from B, so it is visited; it covers C and E. A, C and E are each 10 m from a kept point.
    const { g, pts } = corridor(5, 10);
    const t = dungeonTour(g, cellId(0), START, []) as Vec3[];
    expect(t).toHaveLength(2);
    expect(t.some((p) => near(p, pts[1]))).toBe(true); // B
    expect(t.some((p) => near(p, pts[3]))).toBe(true); // D, 20 m from B
    for (const i of [0, 2, 4]) expect(t.some((p) => near(p, pts[i])), `cell ${i}`).toBe(false); // 10 m from B or D
  });

  it('the cover distance is inclusive: cells 15 m apart share points (A..E: B and D), 16 m apart do not (all five)', () => {
    const near15 = corridor(5, 15);
    const t = dungeonTour(near15.g, cellId(0), START, []) as Vec3[];
    expect(t).toHaveLength(2);
    expect(t.some((p) => near(p, near15.pts[1]))).toBe(true);
    expect(t.some((p) => near(p, near15.pts[3]))).toBe(true);
    const far16 = corridor(5, 16);
    expect(dungeonTour(far16.g, cellId(0), START, []) as Vec3[]).toHaveLength(5);
  });

  it('every tour cell ends within AGGRO_COVER_M of a kept point on its storey (fixture, a stair storey over it, and a corridor)', () => {
    const g = fixture();
    const UP = cellId(11);
    const stair = (a: number, b: number): CellDoor => ({ a, b, at: { x: 8, y: 8, z: 6 }, normal: { x: 0, y: 0, z: 1 }, below: cellId(1), climb: true, landing: 0 });
    g.doors.get(cellId(1))!.push(stair(cellId(1), UP));
    g.doors.set(UP, [stair(UP, cellId(1))]);
    g.floors!.set(UP, [square(0, 0, 10, 6)]);
    g.centers!.set(UP, { x: 5, y: 5, z: 7 });
    for (const [graph, first] of [[fixture(), 1], [g, 1], [corridor(30, 10).g, 0]] as const) {
      const t = dungeonTour(graph, cellId(first), START, []) as Vec3[];
      const cells = tourCells(graph, cellId(first));
      expect(cells.length).toBeGreaterThan(5);
      for (const c of cells) expect(t.some((k) => coversP(k, c.p)), `cell 0x${c.cell.toString(16)} at ${JSON.stringify(c.p)}`).toBe(true);
      expect(t.length).toBeLessThan(cells.length); // and it is not one point per cell
    }
  });

  it('storeys stay separate: a room 6 m up (same x, y) is kept; one 2 m up (same storey) is covered, not visited', () => {
    const g = fixture();
    const UP = cellId(11);
    // Up a stair from C1 to the room over it: a floor opening in C1's ceiling that a stair climbs.
    const stair = (a: number, b: number): CellDoor => ({ a, b, at: { x: 8, y: 8, z: 6 }, normal: { x: 0, y: 0, z: 1 }, below: cellId(1), climb: true, landing: 0 });
    g.doors.get(cellId(1))!.push(stair(cellId(1), UP));
    g.doors.set(UP, [stair(UP, cellId(1))]);
    g.floors!.set(UP, [square(0, 0, 10, 6)]);
    g.centers!.set(UP, { x: 5, y: 5, z: 7 });
    const t = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(pointOf(g, 11)).toEqual({ x: 5, y: 5, z: 6 });
    expect(t.some((p) => near(p, pointOf(g, 11)))).toBe(true); // 6 m up: 6 m in 3D, a storey of its own
    // A mezzanine 2 m up is the same storey: some kept point on the ground floor covers it.
    g.floors!.set(UP, [square(0, 0, 10, 2)]);
    g.centers!.set(UP, { x: 5, y: 5, z: 3 });
    const u = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(u.some((p) => near(p, pointOf(g, 11)))).toBe(false);
    expect(u.some((k) => coversP(k, pointOf(g, 11)))).toBe(true);
  });

  it('the walkable cells only: the drop-only cell and the air cell are absent; the sliver is covered, not visited', () => {
    const g = fixture();
    const t = dungeonTour(g, cellId(1), START, []);
    if (!Array.isArray(t)) throw new Error(`refused: ${t.refused}`);
    expect(t.some((p) => near(p, pointOf(g, 8)))).toBe(false); // the drop-only cell
    expect(t.some((p) => Math.abs(p.x - 35) < 0.01 && Math.abs(p.y - 15) < 0.01)).toBe(false); // the air cell
    expect(t.every((p) => p.z === 0)).toBe(true);
    // Far fewer points than the six reachable cells (C1..C7 less the sliver's neighbour...): C2..C4 alone cover the chain.
    expect(t.length).toBeLessThanOrEqual(3);
    for (const n of [1, 2, 3, 4, 5, 6, 7]) expect(t.some((k) => coversP(k, pointOf(g, n))), `cell C${n}`).toBe(true);
    // Deterministic: the same graph gives the same tour.
    expect(dungeonTour(fixture(), cellId(1), START, [])).toEqual(t);
  });

  it('the walk is a short circle: along a corridor of far-apart cells it goes down the line in order from the start', () => {
    const { g, pts } = corridor(8, 20); // 20 m apart: each cell is its own point
    const t = dungeonTour(g, cellId(0), START, []) as Vec3[];
    expect(t).toEqual(pts);
    // Starting in the middle, the circle still goes round the line once: the nearest point first, no point twice, and a
    // lap no longer than twice the line (down and back).
    const mid = dungeonTour(g, cellId(4), pts[4], []) as Vec3[];
    expect(mid).toHaveLength(8);
    expect(new Set(mid.map((p) => p.x)).size).toBe(8);
    expect(near(mid[0], pts[4])).toBe(true);
    let lap = 0;
    for (let i = 0; i < mid.length; i++) lap += Math.hypot(mid[i].x - mid[(i + 1) % mid.length].x, mid[i].y - mid[(i + 1) % mid.length].y);
    expect(lap).toBeLessThanOrEqual(2 * (pts[7].x - pts[0].x) + 1e-6);
  });

  it('a dungeon one point covers whole still gets a walk of 2 points (to the farthest cell and back)', () => {
    const { g, pts } = corridor(2, 10); // centres 10 m apart: B covers A and B
    const t = dungeonTour(g, cellId(0), START, []) as Vec3[];
    expect(t).toHaveLength(2);
    expect(t.some((p) => near(p, pts[0]))).toBe(true);
    expect(t.some((p) => near(p, pts[1]))).toBe(true);
  });

  it('a stand point 2 m from a portal is absent but still covered; 5 m from it, kept (positive control)', () => {
    const { g, pts } = corridor(4, 10); // the tour is B (x 15) and D (x 35)
    const b = pts[1];
    const t = dungeonTour(g, cellId(0), START, [{ x: b.x + 2, y: b.y, z: b.z }]) as Vec3[];
    expect(t.some((p) => near(p, b))).toBe(false);
    expect(t.every((p) => Math.hypot(p.x - b.x - 2, p.y - b.y) >= TOUR_PORTAL_CLEAR_M)).toBe(true);
    for (const c of pts) expect(t.some((k) => coversP(k, c)), `cell at x ${c.x}`).toBe(true);
    const u = dungeonTour(g, cellId(0), START, [{ x: b.x, y: b.y + 5, z: b.z }]) as Vec3[];
    expect(u.some((p) => near(p, b))).toBe(true);
  });

  it('the start cell\'s area is covered, even with a portal on its own stand point', () => {
    const { g, pts } = corridor(4, 10);
    const t = dungeonTour(g, cellId(0), START, [{ ...pts[0] }]) as Vec3[];
    expect(t.some((k) => coversP(k, pts[0]))).toBe(true);
    expect(t.some((p) => near(p, pts[0]))).toBe(false);
  });

  it('the start cell\'s first point is the nearest eligible cell when portals leave none within reach (two portals)', () => {
    // Four 10 m cells, stand points x 5, 15, 25, 35. Portals sit on A's stand point and 1 m from B's: no eligible point covers A.
    const { g, pts } = corridor(4, 10);
    const t = dungeonTour(g, cellId(0), START, [{ ...pts[0] }, { x: pts[1].x + 1, y: pts[1].y, z: pts[1].z }]) as Vec3[];
    expect(t.some((p) => near(p, pts[0]) || near(p, pts[1]))).toBe(false);
    // The walk's entry is the eligible cell nearest the start: C, 20 m on; D is the second point.
    expect(near(t[0], pts[2])).toBe(true);
    expect(t.some((p) => near(p, pts[3]))).toBe(true);
    // The rest is covered (B by C, 10 m); only the start cell itself is out of reach, as the doc says.
    expect(t.some((k) => coversP(k, pts[1]))).toBe(true);
    expect(t.some((k) => coversP(k, pts[0]))).toBe(false);
  });

  it('the first point covers the start cell with the most gain among those that do, not the best point of the dungeon', () => {
    // S (10, 50) - X (20, 50) - hub H (34, 50) with three leaves 12 m round it. H covers X, itself and 3 leaves (5 cells) but
    // not S (24 m); X covers S, itself and H (3). The first point is X (it covers S), so the tour is X and H; a plain greedy
    // cover would start with H and finish with S itself.
    const at: Array<[number, number]> = [[10, 50], [20, 50], [34, 50], [34, 38], [34, 62], [46, 50]];
    const g = layout(at, [[0, 1], [1, 2], [2, 3], [2, 4], [2, 5]]);
    const t = dungeonTour(g, cellId(0), cellStandPoint(g, cellId(0))!, []) as Vec3[];
    expect(t).toHaveLength(2);
    expect(t.some((p) => near(p, cellStandPoint(g, cellId(1))!))).toBe(true); // X
    expect(t.some((p) => near(p, cellStandPoint(g, cellId(2))!))).toBe(true); // H
    expect(t.some((p) => near(p, cellStandPoint(g, cellId(0))!))).toBe(false); // S
  });

  it('the circle is as short as the walk allows: walk distance (not straight line), windows not counted, 2-opt applied', () => {
    // Seven cells 17 m or more apart (each its own point) on a tree of doorways, plus two WINDOWS (1 m tall: a body cannot
    // use them, and the route search leaves them out) that join cells close in straight line but far on foot. The shortest
    // circle round a tree walks every doorway twice: 2 x the doorways' total length (916.3 m). A tour ordered by straight
    // line, by a walk graph with the windows in, or by nearest neighbour alone is longer on foot.
    const at: Array<[number, number]> = [[95, 115], [118, 101], [77, 54], [103, 21], [23, 77], [7, 69], [15, 103]];
    const tree: Array<[number, number]> = [[0, 1], [0, 2], [1, 3], [1, 4], [3, 5], [0, 6]];
    const g = layout(at, [...tree, [2, 4, 1], [5, 0, 1]]);
    const t = dungeonTour(g, cellId(0), cellStandPoint(g, cellId(0))!, []) as Vec3[];
    expect(t).toHaveLength(7);
    // Tree walk distances between the cells (Floyd-Warshall over the doorways).
    const d = at.map(() => at.map(() => Infinity));
    at.forEach((_, i) => { d[i][i] = 0; });
    for (const [i, j] of tree) d[i][j] = d[j][i] = Math.hypot(at[i][0] - at[j][0], at[i][1] - at[j][1]);
    for (let k = 0; k < 7; k++) for (let i = 0; i < 7; i++) for (let j = 0; j < 7; j++) d[i][j] = Math.min(d[i][j], d[i][k] + d[k][j]);
    const idx = (p: Vec3) => at.findIndex(([x, y]) => Math.abs(x - p.x) < 1e-6 && Math.abs(y - p.y) < 1e-6);
    let lap = 0;
    t.forEach((p, i) => { lap += d[idx(p)][idx(t[(i + 1) % t.length])]; });
    const best = 2 * tree.reduce((sum, [i, j]) => sum + d[i][j], 0);
    expect(best).toBeCloseTo(916.3, 1);
    expect(lap).toBeCloseTo(best, 6);
    expect(near(t[0], cellStandPoint(g, cellId(0))!)).toBe(true); // starts at the point nearest the start
  });

  it('a one-way pocket is left out: a cell reached only through a floor opening it cannot climb back through has no point, and every leg is routable', () => {
    // Cells 0 - 1 - 2 - 3, 20 m apart. The way 1 -> 2 is a floor opening onto a floor at its own height (a no-fall step
    // down); 2 -> 1 would be up through it (no stair), so 2 and 3 are reached but cannot return.
    const g = layout([[10, 10], [30, 10], [50, 10], [70, 10]], [[0, 1], [1, 2], [2, 3]]);
    const hole = (a: number, b: number): CellDoor => ({ a: cellId(a), b: cellId(b), at: { x: 40, y: 10, z: 0 }, normal: { x: 0, y: 0, z: -1 }, below: cellId(2), climb: false, landing: 0 });
    g.doors.set(cellId(1), g.doors.get(cellId(1))!.filter((d) => d.b !== cellId(2)).concat(hole(1, 2)));
    g.doors.set(cellId(2), g.doors.get(cellId(2))!.filter((d) => d.b !== cellId(1)).concat(hole(2, 1)));
    const reached = new Set<number>();
    findRoute(g, cellId(0), START, 0, START, [], { maxDrop: 0, bodyOnly: true, reached });
    expect(reached.has(cellId(2)) && reached.has(cellId(3))).toBe(true); // forward reach includes the pocket
    const t = dungeonTour(g, cellId(0), cellStandPoint(g, cellId(0))!, []) as Vec3[];
    expect(t.map((p) => cellAt(g, p)).sort()).toEqual([cellId(0), cellId(1)]);
    expect(legsRoutable(g, t)).toEqual([]);
  });

  it('a one-way pocket of LOWER cell ids than the start (the filter shifts the start\'s index): same tour, no crash', () => {
    // Cells 0 - 1 - 2 (start) - 3, 20 m apart; the way 2 -> 1 is the one-way step down, so 0 and 1 are a pocket.
    const g = layout([[10, 10], [30, 10], [50, 10], [70, 10]], [[0, 1], [1, 2], [2, 3]]);
    const hole = (a: number, b: number): CellDoor => ({ a: cellId(a), b: cellId(b), at: { x: 40, y: 10, z: 0 }, normal: { x: 0, y: 0, z: -1 }, below: cellId(1), climb: false, landing: 0 });
    g.doors.set(cellId(2), g.doors.get(cellId(2))!.filter((d) => d.b !== cellId(1)).concat(hole(2, 1)));
    g.doors.set(cellId(1), g.doors.get(cellId(1))!.filter((d) => d.b !== cellId(2)).concat(hole(1, 2)));
    const t = dungeonTour(g, cellId(2), cellStandPoint(g, cellId(2))!, []) as Vec3[];
    expect(t.map((p) => cellAt(g, p)).sort()).toEqual([cellId(2), cellId(3)]);
    expect(legsRoutable(g, t)).toEqual([]);
  });

  it('a real area is padded to a walk of 2, a tiny pocket refused: padded at 20 reached cells or half the landblock, refused below both', () => {
    expect(dungeonTour(corridor(2, 10).g, cellId(0), START, [])).toHaveLength(2); // all of a 2-cell dungeon
    // `k` cells in a snake 3 m apart (one point covers all), joined in a chain, plus `rest` cells far away that no door reaches.
    const wing = (k: number, rest: number): CellGraph => {
      const at: Array<[number, number]> = [];
      for (let i = 0; i < k; i++) { const r = Math.floor(i / 5), c = i % 5; at.push([3 * (r % 2 === 0 ? c : 4 - c), 3 * r]); }
      for (let i = 0; i < rest; i++) at.push([1000 + 30 * i, 0]);
      return layout(at, [...Array(k - 1).keys()].map((i) => [i, i + 1] as [number, number]));
    };
    const st = (g: CellGraph) => cellStandPoint(g, cellId(0))!;
    // 20 of 60 cells: not half the landblock, but a real wing of 20: padded (a walk of 2).
    const w20 = wing(20, 40);
    expect(dungeonTour(w20, cellId(0), st(w20), [])).toHaveLength(2);
    // 19 of 60: under both limits: refused.
    const w19 = wing(19, 41);
    expect(dungeonTour(w19, cellId(0), st(w19), [])).toEqual({ refused: 'too-small' });
    // 12 of 23 cells (half the landblock, under 20 cells): a walk; 3 of 23: refused.
    const h = corridor(23, 10).g;
    h.doors.set(cellId(11), h.doors.get(cellId(11))!.filter((d) => d.b !== cellId(12)));
    h.doors.set(cellId(12), h.doors.get(cellId(12))!.filter((d) => d.b !== cellId(11)));
    expect(Array.isArray(dungeonTour(h, cellId(0), START, []))).toBe(true);
    const { g } = corridor(23, 10);
    g.doors.set(cellId(2), g.doors.get(cellId(2))!.filter((d) => d.b !== cellId(3)));
    g.doors.set(cellId(3), g.doors.get(cellId(3))!.filter((d) => d.b !== cellId(2)));
    expect(dungeonTour(g, cellId(0), START, [])).toEqual({ refused: 'too-small' });
  });

  it('with portals on and around the start cell, the first point is the nearest eligible cell, not the best covering point of the dungeon', () => {
    // S (10, 50) has a portal on it; N (30, 50) is the nearest eligible cell, 20 m from S; hub H (40, 50) with three leaves
    // 12 m round it. H covers N, itself and the leaves; N covers only N and H. Without the fallback the cover starts with H
    // and finishes padded with a far leaf; with it N is the entry and H follows, no leaf.
    const at: Array<[number, number]> = [[10, 50], [30, 50], [40, 50], [40, 38], [40, 62], [52, 50]];
    const g = layout(at, [[0, 1], [1, 2], [2, 3], [2, 4], [2, 5]]);
    const p = (i: number) => cellStandPoint(g, cellId(i))!;
    const t = dungeonTour(g, cellId(0), p(0), [{ ...p(0) }]) as Vec3[];
    expect(t).toHaveLength(2);
    expect(near(t[0], p(1))).toBe(true); // N first
    expect(near(t[1], p(2))).toBe(true); // then H
  });

  it('a bridge across an air cell is a walking edge: the deck joins the two cells either side, and the tour reaches the far side over it', () => {
    // P (10, 10) - AIR (30, 10, no floor) - Q (50, 10); the air cell's floor opening onto a deck (cell D, floor z 0 under it)
    // makes bridgeAcross true for the two doorways, so P and Q are 40 m apart on foot.
    const g = layout([[10, 10], [50, 10], [30, 10], [30, 10]], [[0, 2], [2, 1]]);
    const AIR = cellId(2), D = cellId(3);
    g.floors!.delete(AIR);
    g.airCells = new Set([AIR]);
    g.floors!.set(D, [square(19, -1, 22, 0)]);
    const e = (a: number, b: number): CellDoor => ({ a, b, at: { x: 30, y: 10, z: 0 }, normal: { x: 0, y: 0, z: -1 }, below: D, climb: false, landing: 0 });
    g.doors.get(AIR)!.push(e(AIR, D));
    g.doors.get(D)!.push(e(D, AIR));
    const [dn, dm] = [g.doors.get(AIR)!.find((d) => d.b === cellId(0))!, g.doors.get(AIR)!.find((d) => d.b === cellId(1))!];
    expect(bridgeAcross(g, AIR, dn, dm)).toBe(true);
    const cells = [cellId(0), cellId(1)].map((cell) => ({ cell, p: cellStandPoint(g, cell)! }));
    const adj = walkGraph(g, cells);
    expect(adj[0].find(([j]) => j === 1)?.[1]).toBeCloseTo(40, 6);
    expect(adj[1].find(([j]) => j === 0)?.[1]).toBeCloseTo(40, 6);
    // Without the deck there is no bridge and no edge.
    g.floors!.set(D, [square(19, 30, 22, 0)]);
    expect(walkGraph(g, cells)[0].find(([j]) => j === 1)).toBeUndefined();
  });

  it('the drop cell is in the tour once a stair joins it (positive control for maxDrop 0)', () => {
    const g = fixture();
    for (const d of [...g.doors.get(cellId(3))!, ...g.doors.get(cellId(8))!]) if (d.below === cellId(8)) d.climb = true;
    const t = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(t.some((p) => near(p, pointOf(g, 8)))).toBe(true);
  });

  it('a cell reached only through an opening too low for a body (a 1 m window) is absent; 3 m tall, it is in', () => {
    const g = fixture();
    const WIN = cellId(10);
    const [a, b] = wall(cellId(1), WIN, { x: 5, y: 0, z: 0 });
    for (const d of [a, b]) { d.normal = { x: 0, y: d === a ? -1 : 1, z: 0 }; d.height = 1; }
    g.doors.get(cellId(1))!.push(a);
    g.doors.set(WIN, [b]);
    g.floors!.set(WIN, [square(0, -20, 10, 0)]);
    g.centers!.set(WIN, { x: 5, y: -15, z: 1 });
    const t = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(t.some((p) => near(p, pointOf(g, 10)))).toBe(false);
    a.height = 3; b.height = 3;
    const u = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(u.some((p) => near(p, pointOf(g, 10)))).toBe(true);
  });

  it('complete: false -> incomplete; a one-cell graph -> too-small', () => {
    const g = fixture();
    g.complete = false;
    expect(dungeonTour(g, cellId(1), START, [])).toEqual({ refused: 'incomplete' });
    const one: CellGraph = {
      landblock: LB, doors: new Map([[cellId(1), []]]), centers: new Map([[cellId(1), { x: 5, y: 5, z: 1 }]]),
      floors: new Map([[cellId(1), [square(0, 0, 10, 0)]]]), complete: true,
    };
    expect(dungeonTour(one, cellId(1), START, [])).toEqual({ refused: 'too-small' });
  });

  it('capped at TOUR_MAX_POINTS', () => {
    // A 300-cell corridor, 16 m apart (just past the cover distance): each cell is its own point.
    const { g } = corridor(300, 16);
    const t = dungeonTour(g, cellId(0), START, []) as Vec3[];
    expect(t).toHaveLength(TOUR_MAX_POINTS);
  });
});

describe('dungeonTourAsync: the same tour, built in slices', () => {
  /** A clock that moves 1 ms every time it is read, so a slice of 8 ms is 8 reads: deterministic, no real time. */
  const ticking = () => { let t = 0; return () => ++t; };
  const count = async (g: CellGraph, cell: number, start: Vec3, avoid: Vec3[], sliceMs: number) => {
    let yields = 0;
    const r = await dungeonTourAsync(g, cell, start, avoid, { sliceMs, now: ticking(), yieldFrame: async () => { yields++; } });
    return { r, yields };
  };

  it('gives exactly the tour dungeonTour gives (fixture, corridor, a portal case), however finely it is sliced', async () => {
    const fix = fixture();
    const { g: cor, pts } = corridor(60, 12);
    const cases: Array<[CellGraph, number, Vec3, Vec3[]]> = [[fix, cellId(1), START, []], [cor, cellId(0), START, []], [cor, cellId(0), START, [{ ...pts[3] }, { ...pts[10] }]]];
    for (const [g, c, st, av] of cases) {
      const want = dungeonTour(g, c, st, av);
      for (const sliceMs of [0, 3, 8, 1e9]) expect((await count(g, c, st, av, sliceMs)).r).toEqual(want);
    }
    expect(await dungeonTourAsync(fix, cellId(1), START, [])).toEqual(dungeonTour(fix, cellId(1), START, [])); // the default clock and yield
  });

  it('yields between slices of a big dungeon, and not at all when the slice is longer than the build', async () => {
    const { g } = corridor(120, 12);
    const fine = await count(g, cellId(0), START, [], 8);
    expect(fine.yields).toBeGreaterThan(3);
    expect((await count(g, cellId(0), START, [], 0)).yields).toBeGreaterThan(fine.yields);
    expect((await count(g, cellId(0), START, [], 1e9)).yields).toBe(0);
  });

  it('the default yield gives the frame back for real: with fake timers the build stays pending until the timers run', async () => {
    vi.useFakeTimers();
    try {
      const { g } = corridor(40, 12);
      let done = false;
      const p = dungeonTourAsync(g, cellId(0), START, [], { sliceMs: 0, now: ticking() }).then((r) => { done = true; return r; });
      await Promise.resolve(); await Promise.resolve();
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(5);
      expect(done).toBe(false); // each slice waits for its own timer: one macrotask per yield
      await vi.runAllTimersAsync();
      expect(await p).toEqual(dungeonTour(g, cellId(0), START, []));
    } finally { vi.useRealTimers(); }
  });

  it('a stale build stops at its next yield (cancelled) and does no more work', async () => {
    const { g } = corridor(120, 12);
    let yields = 0, stale = false;
    const r = await dungeonTourAsync(g, cellId(0), START, [], { sliceMs: 0, now: ticking(), yieldFrame: async () => { yields++; if (yields === 2) stale = true; }, isStale: () => stale });
    expect(r).toEqual({ refused: 'cancelled' });
    expect(yields).toBe(2);
    expect((await count(g, cellId(0), START, [], 0)).yields).toBeGreaterThan(10); // the same build left alone yields far more
  });

  it('refusals come through the same way; dungeonPatrolPlanAsync is dungeonPatrolPlan\'s answer', async () => {
    const g = fixture();
    g.complete = false;
    expect(await dungeonTourAsync(g, cellId(1), START, [])).toEqual({ refused: 'incomplete' });
    expect(await dungeonPatrolPlanAsync(g, cellId(1), START, [])).toEqual({ refused: AUTO_COPY.patrolTourIncomplete });
    g.complete = true;
    expect(await dungeonPatrolPlanAsync(g, cellId(1), START, [])).toEqual(dungeonPatrolPlan(g, cellId(1), START, []));
  });

  it('patrolPlanAt takes a plan that arrives later: a promise of the plan, and of null (the no-position line)', async () => {
    const plan = dungeonPatrolPlan(fixture(), cellId(1), START, []);
    expect(await patrolPlanAt({ inDungeon: true, pos: { x: 1, y: 2 }, dungeon: async () => plan })).toBe(plan);
    expect(await patrolPlanAt({ inDungeon: true, pos: { x: 1, y: 2 }, dungeon: async () => null })).toEqual({ refused: AUTO_COPY.patrolNoPosition });
  });
});

describe('tourRoute', () => {
  it('circular, named DreamWeave Patrol, global map coordinates, z = point.z / 240', () => {
    const pts: Vec3[] = [{ x: 10, y: 20, z: -12 }, { x: 30, y: 40, z: 6 }];
    const r = tourRoute(pts, cellId(1));
    expect(r.mode).toBe('circular');
    expect(r.name).toBe(PATROL_ROUTE_NAME);
    expect(r.z).toEqual([-12 / 240, 6 / 240]);
    const lbX = 0x01 * 192, lbY = 0xd2 * 192;
    r.points.forEach((pt, i) => {
      const g = parseMapCoords(pt)!;
      expect(Math.hypot(g.x - (pts[i].x + lbX), g.y - (pts[i].y + lbY))).toBeLessThan(0.05);
    });
  });

  it('dungeonPatrolPlan: the tour route and no hold; refusals as their [Auto] lines', () => {
    const g = fixture();
    const plan = dungeonPatrolPlan(g, cellId(1), START, []);
    if ('refused' in plan) throw new Error(plan.refused);
    expect(plan.hold).toBeNull();
    expect(plan.noDrops).toBe(true);
    expect('noDrops' in outdoorPatrolPlan({ x: 1, y: 2 })).toBe(false);
    expect(plan.route).toEqual(tourRoute(dungeonTour(g, cellId(1), START, []) as Vec3[], cellId(1)));
    g.complete = false;
    expect(dungeonPatrolPlan(g, cellId(1), START, [])).toEqual({ refused: AUTO_COPY.patrolTourIncomplete });
    g.complete = true;
    expect(dungeonPatrolPlan(g, cellId(1), START, [{ ...pointOf(g, 2) }, { ...pointOf(g, 3) }, { ...pointOf(g, 4) }, { ...pointOf(g, 5) }, { ...pointOf(g, 6) }, { ...pointOf(g, 7) }]))
      .toEqual({ refused: AUTO_COPY.patrolTourTooSmall });
    expect(AUTO_COPY.patrolTourIncomplete.startsWith('[Auto] ')).toBe(true);
    expect(AUTO_COPY.patrolTourTooSmall.startsWith('[Auto] ')).toBe(true);
  });

  it('patrolPlanAt in a dungeon is the dungeon plan; none yet (no runtime or position) is the no-position line', () => {
    const g = fixture();
    const plan = dungeonPatrolPlan(g, cellId(1), START, []);
    expect(patrolPlanAt({ inDungeon: true, pos: { x: 1, y: 2 }, dungeon: () => plan })).toBe(plan);
    expect(patrolPlanAt({ inDungeon: true, pos: { x: 1, y: 2 }, dungeon: () => null })).toEqual({ refused: AUTO_COPY.patrolNoPosition });
    expect(patrolPlanAt({ inDungeon: true, pos: null })).toEqual({ refused: AUTO_COPY.patrolNoPosition });
  });
});

describe('portalSpots (main.ts: the tour\'s avoid points)', () => {
  it('the portals standing in the landblock\'s cells, landblock frame; not other objects, other landblocks, or carried ones', () => {
    const PORTAL = 0x40000;
    const objs = [
      { cell: cellId(4), x: 35, y: 5, z: 0, objectDescFlags: PORTAL },
      { cell: cellId(5), x: 45, y: 5, z: 0, objectDescFlags: 0x10 }, // a monster
      { cell: 0x01d30105, x: 1, y: 1, z: 0, objectDescFlags: PORTAL }, // the next landblock
      { cell: cellId(2), x: 15, y: 5, z: 0, objectDescFlags: PORTAL, containerId: 7 },
      { cell: null, x: 0, y: 0, z: 0, objectDescFlags: PORTAL },
    ];
    expect(portalSpots(objs, cellId(1))).toEqual([{ x: 35, y: 5, z: 0 }]);
  });
});

describe('the controller with a dungeon plan', () => {
  const SWORD = 0x50000301;
  const HEAVY = 44;
  const setup = (plan: (isStale?: () => boolean) => ReturnType<typeof dungeonPatrolPlan> | Promise<ReturnType<typeof dungeonPatrolPlan>>) => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: HEAVY, name: 'Heavy Weapons', training: 'trained', base: 200, buffed: 200 }];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
    const said: string[] = [];
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
    const calls: Array<{ points: ReadonlyArray<RoutePoint>; next: number }> = [];
    const c = new AutoPlayController({
      engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside',
      engage: () => true, say: (l) => { said.push(l); }, patrolPlan: async (isStale) => plan(isStale), now: () => 0,
    });
    c.onRouteProgress = (points, next) => { calls.push({ points, next }); };
    return { api, c, said, calls };
  };

  it('an incomplete graph: one [Auto] line, and it fights without a tour', async () => {
    const g = fixture();
    g.complete = false;
    const { api, c, said, calls } = setup(() => dungeonPatrolPlan(g, cellId(1), START, []));
    await c.setPatrol(true);
    expect(said).toEqual([AUTO_COPY.patrolTourIncomplete]);
    expect(c.state).toEqual({ fight: true, patrol: false });
    expect(api.routine.loadedProfile).not.toBeNull();
    expect(api.routine.loadedProfile?.navRoute).toBeUndefined();
    expect(calls).toEqual([]);
    c.stop('player');
  });

  it('the session ends while the plan is pending: nothing starts when it arrives', async () => {
    let release!: (p: ReturnType<typeof dungeonPatrolPlan>) => void;
    const pending = new Promise<ReturnType<typeof dungeonPatrolPlan>>((r) => { release = r; });
    const { api, c, said, calls } = setup(() => pending);
    const on = c.setPatrol(true);
    expect(c.state).toEqual({ fight: true, patrol: true }); // Patrol is Patrol with Fight
    c.sessionEnded();
    expect(c.state).toEqual({ fight: false, patrol: false });
    release(dungeonPatrolPlan(fixture(), cellId(1), START, []));
    await on;
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(calls).toEqual([]);
    expect(said).toEqual([]); // a logout says nothing
  });

  it('the session ends while a sliced tour is being built: the build is dropped at its next yield and nothing starts', async () => {
    const { g } = corridor(120, 12);
    let yields = 0, ctl: AutoPlayController | null = null;
    let tick = 0;
    const built = setup((isStale) => dungeonPatrolPlanAsync(g, cellId(0), START, [], {
      sliceMs: 0, now: () => ++tick, isStale,
      yieldFrame: async () => { yields++; if (yields === 2) ctl!.sessionEnded(); },
    }));
    ctl = built.c;
    await built.c.setPatrol(true);
    expect(yields).toBe(2); // dropped right after the logout, not run to the end
    expect(built.c.state).toEqual({ fight: false, patrol: false });
    expect(built.api.routine.loadedProfile).toBeNull();
    expect(built.said).toEqual([]);
  });

  it('a tour\'s heights reach the markers as finite y in metres (each point\'s own floor)', async () => {
    const g = fixture();
    // Two storeys: C2..C7 raised to z 6 (and the door feet with them), so the points' heights differ.
    for (const n of [2, 3, 4, 5, 6, 7]) g.floors!.set(cellId(n), g.floors!.get(cellId(n))!.map((f) => ({ ...f, pts: f.pts.map((p) => ({ ...p, z: 6 })), d: 6 })));
    const tour = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(tour.some((p) => p.z === 6)).toBe(true);
    const { c, calls } = setup(() => dungeonPatrolPlan(g, cellId(1), START, []));
    await c.setPatrol(true);
    expect(calls.length).toBeGreaterThan(0);
    const pts = calls[0].points;
    expect(pts).toHaveLength(tour.length);
    pts.forEach((p, i) => {
      expect(Number.isFinite(p.y)).toBe(true);
      expect(p.y).toBeCloseTo(tour[i].z, 3);
    });
    await c.setFight(false);
  });
});

describe('Patrol route legs never drop or leap (WalkOptions.noDrops, RoutineEngine.routeNoDrops)', () => {
  // Landblock 0xA9B4 (the fake host's), dungeon frame. Upper room U (z 10) over lower room L (z 7, 3 m down) with a hole
  // in U's floor; the dropless way is round a corridor C1 (east) and C2 (south) into L, about 40 m longer than the drop.
  const H = 0xa9b40000;
  const [U, L, C1, C2] = [0x105, 0x106, 0x107, 0x108].map((c) => (H | c) >>> 0);
  const graph = (): CellGraph => {
    const doors = new Map<number, CellDoor[]>();
    const add = (d: CellDoor) => { const l = doors.get(d.a) ?? []; l.push(d); doors.set(d.a, l); };
    const both = (a: number, b: number, at: Vec3, bottom: number) => {
      add({ a, b, at, normal: { x: 1, y: 0, z: 0 }, height: 3, bottom });
      add({ a: b, b: a, at, normal: { x: -1, y: 0, z: 0 }, height: 3, bottom });
    };
    // The hole: no stair, a 3 m fall onto L's floor.
    add({ a: U, b: L, at: { x: 5, y: 5, z: 10 }, normal: { x: 0, y: 0, z: -1 }, below: L, climb: false, landing: 7 });
    add({ a: L, b: U, at: { x: 5, y: 5, z: 10 }, normal: { x: 0, y: 0, z: -1 }, below: L, climb: false, landing: 7 });
    both(U, C1, { x: 10, y: 5, z: 11.5 }, 10);
    both(C1, C2, { x: 34, y: 0, z: 10 }, 8.5);
    both(C2, L, { x: 10, y: -5, z: 8.5 }, 7);
    const floors = new Map<number, FloorPoly[]>([
      [U, [square(0, 0, 10, 10)]], [L, [square(0, -10, 10, 7), square(0, 0, 10, 7)]],
      [C1, [square(10, 0, 26, 10)]], [C2, [square(10, -10, 26, 7)]],
    ]);
    return { landblock: H, doors, floors, complete: true };
  };
  const TARGET = 0x7000a001;
  let host: FakeHost;
  let api: AgentApi;
  let asked: Array<{ opts: RouteOptions; drops: number }>;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.cell = U; host.me.x = 2; host.me.y = 5; host.me.z = 10;
    host.cellSealed = () => true;
    asked = [];
    useGraph(graph());
    // Something to walk to on L's floor, south of the hole.
    host.add({ guid: TARGET, name: 'Bucket', itemType: 0x1, objectDescFlags: 0, cell: L, x: 5, y: -5, z: 7 });
  });
  afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });
  /** The fake's floors, floor lookup and doorway routes from `g` (its jump kit: navFloor / navAirStep / jumpLaunch). */
  const useGraph = (g: CellGraph) => {
    host.floorsAt = (_lb, x, y) => floorsAt(g, x, y);
    host.floors = (x, y) => floorsAt(g, x, y).map((f) => f.z);
    host.route = ((fc: number, f: Vec3, tc: number, to: Vec3, opts: RouteOptions = {}) => {
      const r = findRoute(g, fc, f, tc, to, [], opts);
      asked.push({ opts: { ...opts }, drops: (r ?? []).filter((p) => p.drop !== undefined || p.leap !== undefined).length });
      return r;
    }) as never;
  };
  /** The graph with the corridor cut (C1 and C2 no longer meet): the drop is the only way from U to L. */
  const cutGraph = (): CellGraph => {
    const g = graph();
    g.doors.set(C1, g.doors.get(C1)!.filter((d) => d.b !== C2));
    g.doors.set(C2, g.doors.get(C2)!.filter((d) => d.b !== C1));
    return g;
  };
  /** Runs the page until `p` settles or `ms` pass; its result (null: still going). */
  const settle = async <T,>(p: Promise<T>, ms: number): Promise<T | null> => {
    let out: T | null = null;
    void p.then((x) => { out = x; });
    for (let t = 0; t < ms && out === null; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(0); }
    return out;
  };
  const firstPlan = async (opts: { noDrops?: boolean }) => {
    void api.walkTo(TARGET, { within: 1, timeoutMs: 5_000, ...opts });
    for (let i = 0; i < 5 && !asked.length; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    expect(asked.length, 'the walk planned a route').toBeGreaterThan(0);
    return asked[0];
  };

  it('without noDrops (the upstream default) the walk plans the drop, with a drop height and a leap reach', async () => {
    const a = await firstPlan({});
    expect(a.opts.maxDrop).toBeGreaterThanOrEqual(3);
    expect(a.opts.jumpAcross ?? 0).toBeGreaterThan(0);
    expect(a.drops).toBe(1);
  });

  it('with noDrops it plans the dropless way round (maxDrop 0, no leap)', async () => {
    const a = await firstPlan({ noDrops: true });
    expect(a.opts.maxDrop).toBe(0);
    expect(a.opts.jumpAcross ?? 0).toBe(0);
    expect(a.drops).toBe(0);
  });

  it('with noDrops and no dropless way (no cut-off answer): the fallback searches carry no jumps; the walk fails up top, no jump or drop', async () => {
    useGraph(cutGraph());
    expect(host.routeCutOff).toBeUndefined();
    const traces: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { traces.push(a.join(' ')); });
    vi.spyOn(api as unknown as { wayOnFootM: () => number }, 'wayOnFootM').mockReturnValue(Infinity);
    const r = await settle(api.walkTo(TARGET, { within: 1, timeoutMs: 60_000, noDrops: true }), 61_000);
    expect(r, traces.join('\n')).not.toBeNull();
    expect(r!.ok).toBe(false);
    // Every doorway plan the walk made had no drop height and no leap. (The result's "m left by the doorway route" note
    // measures the way with an ordinary plan after the walk has ended, AgentApi wayOnFootM: stubbed out here, so every
    // plan recorded is the walk's own.)
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((a) => a.opts.maxDrop === 0 && (a.opts.jumpAcross ?? 0) === 0 && a.drops === 0), JSON.stringify(asked)).toBe(true);
    expect(host.launches).toEqual([]);
    expect(host.me.z).toBeCloseTo(10, 1);
    expect(traces.some((l) => /jumps and drops included/.test(l))).toBe(false);
  });

  it('positive control: the same walk without noDrops goes down (a jump or drop) and gets there', async () => {
    useGraph(cutGraph());
    const r = await settle(api.walkTo(TARGET, { within: 1, timeoutMs: 60_000 }), 61_000);
    expect(r).not.toBeNull();
    expect(host.me.z).toBeCloseTo(7, 1);
  });

  it('the engine skips a dungeon tour point only a drop reaches, promptly (well inside the 90 s leg timeout), and walks on', async () => {
    useGraph(cutGraph());
    const SWORD = 0x50000301;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: 44, name: 'Heavy Weapons', training: 'trained', base: 200, buffed: 200 }];
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: 44 } }], skills: api.skillList() });
    const { buildAutoProfile } = await import('../packages/renderer/src/dreamweave/autoplay/profile.ts');
    const { generateLoadout } = await import('../packages/renderer/src/agent/macro/defaultLoadout.ts');
    // Point 1 is on L's floor (only the drop reaches it); points 0 and 2 are up in U.
    const route = tourRoute([{ x: 2, y: 5, z: 10 }, { x: 5, y: -5, z: 7 }, { x: 8, y: 8, z: 10 }], U);
    const walks: Array<{ pt: string; ok: boolean; at: number }> = [];
    const walk = api.walkTo.bind(api);
    vi.spyOn(api, 'walkTo').mockImplementation(async (t, o = {}) => {
      const r = await walk(t, o);
      if (typeof t === 'string') walks.push({ pt: t, ok: r.ok, at: host.t });
      return r;
    });
    api.routine.routeNoDrops = true;
    const t0 = host.t;
    expect(api.routine.start(buildAutoProfile(generateLoadout(input()), route), 'player').ok).toBe(true);
    for (let i = 0; i < 900 && !walks.some((w) => w.pt === route.points[2]); i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(0); }
    const one = walks.find((w) => w.pt === route.points[1]);
    expect(one, api.routine.history().join('\n')).toBeDefined();
    expect(one!.ok).toBe(false);
    expect(one!.at - t0).toBeLessThan(60_000);
    expect(walks.some((w) => w.pt === route.points[2]), api.routine.history().join('\n')).toBe(true);
    expect(host.me.z).toBeCloseTo(10, 1);
    expect(host.launches).toEqual([]);
  });

  it('a leg the walker cannot make is skipped at walk time: the tour from dungeonTour, the way to its second point cut afterwards, the walk moves on and comes round again', async () => {
    // The tour is built on the whole graph (no eager leg check): its points are U's (up) and L's (down, 3 m). The corridor
    // to L is then cut, so L's point can be reached only by the drop a tour never takes. The engine plans each leg just
    // before it walks it: the leg to L fails promptly and the walk goes on to the next point (U's, round the circle).
    const t = dungeonTour(graph(), U, { x: 2, y: 5, z: 10 }, []);
    if (!Array.isArray(t)) throw new Error(`refused: ${t.refused}`);
    expect(t).toHaveLength(2);
    expect(t[0].z).toBeCloseTo(10, 1);
    expect(t[1].z).toBeCloseTo(7, 1);
    // The leg is valid on the graph the tour was built from, and not once the corridor is cut.
    const dropless = (g: CellGraph) => findRoute(g, U, t[0], C2, t[1], [], { maxDrop: 0, bodyOnly: true });
    expect(dropless(graph())).not.toBeNull();
    expect(dropless(cutGraph())).toBeNull();
    useGraph(cutGraph());
    const SWORD = 0x50000301;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: 44, name: 'Heavy Weapons', training: 'trained', base: 200, buffed: 200 }];
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: 44 } }], skills: api.skillList() });
    const { buildAutoProfile } = await import('../packages/renderer/src/dreamweave/autoplay/profile.ts');
    const { generateLoadout } = await import('../packages/renderer/src/agent/macro/defaultLoadout.ts');
    const route = tourRoute(t, U);
    const walks: Array<{ pt: string; ok: boolean; at: number }> = [];
    const walk = api.walkTo.bind(api);
    vi.spyOn(api, 'walkTo').mockImplementation(async (tg, o = {}) => {
      const r = await walk(tg, o);
      if (typeof tg === 'string') walks.push({ pt: tg, ok: r.ok, at: host.t });
      return r;
    });
    api.routine.routeNoDrops = true;
    const t0 = host.t;
    expect(api.routine.start(buildAutoProfile(generateLoadout(input()), route), 'player').ok).toBe(true);
    const comesRound = (): boolean => { const bad = walks.findIndex((w) => w.pt === route.points[1]); return bad >= 0 && walks.slice(bad + 1).some((w) => w.pt === route.points[0]); };
    for (let i = 0; i < 900 && !comesRound(); i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(0); }
    const bad = walks.find((w) => w.pt === route.points[1]);
    expect(bad, api.routine.history().join('\n')).toBeDefined();
    expect(bad!.ok).toBe(false);
    expect(bad!.at - t0).toBeLessThan(60_000);
    expect(comesRound(), api.routine.history().join('\n')).toBe(true);
    expect(host.launches).toEqual([]);
    expect(host.me.z).toBeCloseTo(10, 1);
  });

  it('the engine walks route legs with noDrops only while routeNoDrops is set; the controller sets it for the dungeon tour only', async () => {
    const legs: Array<{ noDrops?: boolean }> = [];
    const walk = api.walkTo.bind(api);
    vi.spyOn(api, 'walkTo').mockImplementation((t, o = {}) => { if (typeof t === 'string') legs.push({ ...(o.noDrops ? { noDrops: true } : {}) }); return walk(t, o); });
    const SWORD = 0x50000301;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: 44, name: 'Heavy Weapons', training: 'trained', base: 200, buffed: 200 }];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: 44 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: 44 } }], skills: api.skillList() });
    const plan = dungeonPatrolPlan(graph(), U, { x: 2, y: 5, z: 10 }, []);
    if ('refused' in plan) throw new Error(plan.refused);
    const c = new AutoPlayController({
      engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside',
      engage: () => true, say: () => {}, patrolPlan: async () => plan, now: () => 0,
    });
    expect(api.routine.routeNoDrops).toBe(false);
    await c.setFight(true);
    expect(api.routine.routeNoDrops).toBe(false);
    await c.setPatrol(true);
    expect(api.routine.routeNoDrops).toBe(true);
    for (let i = 0; i < 30 && !legs.length; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    expect(legs.length, api.routine.history().join('\n')).toBeGreaterThan(0);
    expect(legs.every((l) => l.noDrops === true)).toBe(true);
    await c.setPatrol(false);
    expect(api.routine.routeNoDrops).toBe(false);
    await c.setPatrol(true);
    c.stop('takeover');
    expect(api.routine.routeNoDrops).toBe(false);
    // The outdoor ring: legs keep their jumps and drops (owner ruling: dungeon tour legs only).
    const ring = new AutoPlayController({
      engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside',
      engage: () => true, say: () => {}, patrolPlan: async () => outdoorPatrolPlan({ x: 1000, y: 1000 }), now: () => 0,
    });
    await ring.setPatrol(true);
    expect(ring.state).toEqual({ fight: true, patrol: true });
    expect(api.routine.routeNoDrops).toBe(false);
    ring.stop('player');
    // Upstream (no controller): a route leg goes without it.
    legs.length = 0;
    api.routine.start({ ...(await import('../packages/renderer/src/dreamweave/autoplay/profile.ts')).buildAutoProfile(
      (await import('../packages/renderer/src/agent/macro/defaultLoadout.ts')).generateLoadout(input()), plan.route) }, 'player');
    for (let i = 0; i < 30 && !legs.length; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    expect(legs.length).toBeGreaterThan(0);
    expect(legs.every((l) => l.noDrops === undefined)).toBe(true);
  });
});

// Hive landblock 0x039D: a real multi-storey dungeon already read by tests/verify-agent-dungeon-coords.ts (room 0x039D0156
// at z -30, from a real VirindiTank hive route). Started in its first cell, 0x039D0100.
const HIVE = 0x039d0000;
describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('dungeonTour on the cell DAT', () => {
  let hive: CellGraph;
  beforeAll(() => { hive = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), HIVE); });
  it('the hive\'s tour has at least 10 points, fewer than its cells, covers every cell the no-drop walk reaches, all inside its landblock (each on one of its floors)', () => {
    expect(hive.complete).not.toBe(false);
    const startCell = (HIVE | 0x0100) >>> 0;
    const start = cellStandPoint(hive, startCell)!;
    expect(start).not.toBeNull();
    const t = dungeonTour(hive, startCell, start, []);
    if (!Array.isArray(t)) throw new Error(`refused: ${t.refused}`);
    const cells = tourCells(hive, startCell);
    expect(t.length).toBeGreaterThanOrEqual(10);
    expect(t.length).toBeLessThanOrEqual(TOUR_MAX_POINTS);
    expect(t.length).toBeLessThan(cells.length);
    for (const c of cells) expect(t.some((k) => coversP(k, c.p)), `cell 0x${c.cell.toString(16)}`).toBe(true);
    // Inside the landblock: each point stands on a floor of one of its cells (a dungeon's frame runs past the 192 m
    // square, so the square is no test: verify-agent-dungeon-coords.ts), and its route point maps back onto it.
    const lbX = 0x03 * 192, lbY = 0x9d * 192;
    const route = tourRoute(t, startCell);
    t.forEach((p, i) => {
      const on = floorsAt(hive, p.x, p.y).filter((f) => (f.cell >>> 16) === (HIVE >>> 16) && Math.abs(f.z - p.z) < 0.05);
      expect(on.length, `point ${i} (${p.x}, ${p.y}, ${p.z})`).toBeGreaterThan(0);
      const g = parseMapCoords(route.points[i])!;
      expect(Math.hypot(g.x - lbX - p.x, g.y - lbY - p.y)).toBeLessThan(0.05);
    });
  });
});

// Every consecutive leg of a real tour is one the walker can make (findRouteViaOutside, no drop, body-sized openings), the
// last back to the first included. Started in each landblock's first floor cell: 0x00a4 and 0x00ce hold one-way pockets
// (cells a body reaches and cannot walk back from), which stranded the walk before the tour kept only cells that can return.
describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('dungeonTour legs on the cell DAT', () => {
  const LBS = [0x00a4, 0x00ce, 0x200f, 0x01a0, 0x0291, 0x01d8, 0x01e0, 0x0280, 0x039d];
  let cellDb: ReturnType<typeof openDat>, portalDb: ReturnType<typeof openDat>;
  beforeAll(() => { cellDb = openDat(DAT_PATHS.cell); portalDb = openDat(DAT_PATHS.portal); });
  it('a big dungeon (0x00d1, 4213 cells) is built in several slices and gives the same tour', async () => {
    const g = loadCellGraph(cellDb, portalDb, (0x00d1 << 16) >>> 0);
    const first = [...g.floors!.keys()].sort((a, b) => a - b).find((c) => !g.airCells?.has(c))!;
    const st = cellStandPoint(g, first)!;
    let yields = 0;
    const a = await dungeonTourAsync(g, first, st, [], { yieldFrame: async () => { yields++; } });
    expect(yields).toBeGreaterThanOrEqual(3);
    expect(a).toEqual(dungeonTour(g, first, st, []));
  }, 60_000);
  it.each(LBS)('landblock %d: it has a tour and every leg of it is routable between the exact cells of its points', (lb16) => {
    const g = loadCellGraph(cellDb, portalDb, (lb16 << 16) >>> 0);
    const first = [...g.floors!.keys()].sort((a, b) => a - b).find((c) => !g.airCells?.has(c));
    expect(first, `landblock 0x${lb16.toString(16)} has a floor cell`).toBeDefined();
    const t = dungeonTourCells(g, first!, cellStandPoint(g, first!)!, []);
    expect(Array.isArray(t), `landblock 0x${lb16.toString(16)} gives a tour, not ${JSON.stringify(t)}`).toBe(true);
    const stops = t as TourCell[];
    expect(stops.length).toBeGreaterThanOrEqual(2);
    const bad = stops.flatMap((a, i) => {
      const b = stops[(i + 1) % stops.length];
      return findRouteViaOutside(g, a.cell, a.p, b.cell, b.p, { maxDrop: 0, bodyOnly: true }) ? [] : [i];
    });
    expect(bad, `landblock 0x${lb16.toString(16)}: failing legs`).toEqual([]);
  }, 60_000);
});
