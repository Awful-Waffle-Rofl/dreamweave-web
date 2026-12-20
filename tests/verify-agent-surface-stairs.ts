/**
 * Routing up a storeyed cell, and to a goal at a height (a roof) the ground under it does not say.
 *
 * A spiral stair can be ONE EnvCell: a base room and a flight of treads and landings that climbs 15 m through its well. The cell graph
 * knows doorways only, so a route inside it was one straight leg 15 m high, and a goal on the roof above it (an outdoor cell at the
 * stair's top height) was walked to as a point on the ground at its foot, where the walk "arrived" by its 2D count.
 *
 * Fixtures are hand-built CellGraphs and a FakeHost on a simulated clock: no dat, no real delay. The real-dat test at the end skips
 * without the dats.
 *
 * What the fixture copies from the real tower (measured on its cell, 28 walkable polygons): an 8 x 8 m base, treads that rise 0.5 m
 * and are inset 0.15 m from the next (so no two share a vertex), and a 2 x 2 m landing every three treads.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { mapCoordsText } from '../packages/renderer/src/agent/RoutineEngine.ts';
import {
  findRoute, findRouteViaOutside, loadCellGraph, MAX_WALK_SLOPE, outsideSurfaces, roofExit, steeperThanWalkable, surfaceLeg, WALK_STEP_UP_M,
  type CellDoor, type CellGraph, type FloorPoly, type RoutePoint, type Vec3,
} from '../packages/renderer/src/agent/cellPath.ts';
import { buildSurfaceGraph, lineOnSurfaces, lineStoreyGap, SURFACE_SEAM_M, surfaceAt, surfaceRoute } from '../packages/renderer/src/agent/surfaceGraph.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

// ---------------------------------------------------------------------------------------------------------------- the fixture

const LB = 0x12340000;
const CELL = (LB | 0x0100) >>> 0;
const Z0 = 32;
const RISE = 0.5, TREADS = 30, TOP = Z0 + RISE * TREADS; // 15 m over the base
/** A crossing point is on the plane of the surface stepped onto, so over a tread's 0.15 m inset it sits a hair (slope x gap) under the one before it. */
const SEAM_DIP_M = 0.05;
/** The steepest a body walks (PhysicsGlobals.FloorZ = 0.664): rise over run. */
const MAX_SLOPE = Math.sqrt(1 - 0.66417414618662751 ** 2) / 0.66417414618662751;

/** A walkable polygon from its corners (in any order; the normal points up). */
function poly(pts: Vec3[]): FloorPoly {
  let nx = 0, ny = 0, nz = 0;
  for (let j = 0; j < pts.length; j++) {
    const c = pts[j], n = pts[(j + 1) % pts.length];
    nx += (c.y - n.y) * (c.z + n.z); ny += (c.z - n.z) * (c.x + n.x); nz += (c.x - n.x) * (c.y + n.y);
  }
  const l = Math.hypot(nx, ny, nz);
  const up = nz < 0 ? -1 : 1;
  const n = { x: (up * nx) / l, y: (up * ny) / l, z: (up * nz) / l };
  return { pts: up < 0 ? [...pts].reverse() : pts, n, d: n.x * pts[0].x + n.y * pts[0].y + n.z * pts[0].z };
}

interface Spiral { polys: FloorPoly[]; start: Vec3; goal: Vec3 }

/**
 * An 8 x 8 base at Z0, then a flight of TREADS treads (1.7 m run, 1.7 m wide, rising RISE, a 0.15 m gap before each) turning left at a
 * 2 x 2 m landing every three treads. Four flights make a loop, so each loop climbs over the one before it.
 */
function spiral(opts: { gap?: number } = {}): Spiral {
  const gap = opts.gap ?? 0.15;
  const polys: FloorPoly[] = [poly([{ x: 0, y: 0, z: Z0 }, { x: 8, y: 0, z: Z0 }, { x: 8, y: 8, z: Z0 }, { x: 0, y: 8, z: Z0 }])];
  let p = { x: 1.2, y: 1.2 }, h = { x: 1, y: 0 }, z = Z0;
  let goal: Vec3 = { x: 0, y: 0, z: 0 };
  for (let i = 1; i <= TREADS; i++) {
    const u = { x: -h.y, y: h.x };
    const at = (along: number, across: number, zz: number): Vec3 => ({ x: p.x + h.x * along + u.x * across, y: p.y + h.y * along + u.y * across, z: zz });
    polys.push(poly([at(gap, -0.85, z), at(gap, 0.85, z), at(gap + 1.7, 0.85, z + RISE), at(gap + 1.7, -0.85, z + RISE)]));
    z += RISE;
    p = { x: p.x + h.x * (gap + 1.7), y: p.y + h.y * (gap + 1.7) };
    if (i % 3 === 0) {
      const c = { x: p.x + h.x * (gap + 1), y: p.y + h.y * (gap + 1) };
      polys.push(poly([{ x: c.x - 1, y: c.y - 1, z }, { x: c.x + 1, y: c.y - 1, z }, { x: c.x + 1, y: c.y + 1, z }, { x: c.x - 1, y: c.y + 1, z }]));
      goal = { x: c.x, y: c.y, z };
      h = { x: -h.y, y: h.x };
      p = { x: c.x + h.x, y: c.y + h.y };
    }
  }
  return { polys, start: { x: 1, y: 1, z: Z0 }, goal };
}

/** The tower as a one-cell CellGraph: the spiral's floors and a ceiling opening to the outside above the top landing. */
function tower(s: Spiral = spiral()): { g: CellGraph; roof: CellDoor } {
  const roof: CellDoor = { a: CELL, b: 0xffff, at: { ...s.goal }, normal: { x: 0, y: 0, z: -1 }, height: 0, bottom: s.goal.z, extent: { minX: s.goal.x - 1, maxX: s.goal.x + 1, minY: s.goal.y - 1, maxY: s.goal.y + 1 } };
  const g: CellGraph = {
    landblock: LB, doors: new Map([[CELL, [roof]]]), centers: new Map([[CELL, { x: 4, y: 4, z: Z0 + 7 }]]),
    airCells: new Set(), floors: new Map([[CELL, s.polys]]), complete: true,
  };
  return { g, roof };
}

const legs = (from: Vec3, route: Vec3[]): Array<{ run: number; rise: number }> =>
  route.map((p, i) => { const a = i ? route[i - 1] : from; return { run: Math.hypot(p.x - a.x, p.y - a.y), rise: p.z - a.z }; });
const onSurface = (polys: FloorPoly[], p: Vec3, tol = 0.05): boolean =>
  polys.some((f) => { const z = (f.d - f.n.x * p.x - f.n.y * p.y) / f.n.z; return Math.abs(z - p.z) <= tol && inside(f.pts, p.x, p.y); });
function inside(pts: Vec3[], x: number, y: number): boolean {
  let r = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) if ((pts[i].y > y) !== (pts[j].y > y) && x < ((pts[j].x - pts[i].x) * (y - pts[i].y)) / (pts[j].y - pts[i].y) + pts[i].x) r = !r;
  return r;
}

// ---------------------------------------------------------------------------------------------------------- B: surface routing

describe('the walkable surfaces of one cell, joined by edge overlap', () => {
  it('the fixture is a 15 m climb: 30 treads, a landing per three, and a base', () => {
    const s = spiral();
    expect(s.polys.length).toBe(1 + TREADS + TREADS / 3);
    expect(s.goal.z - s.start.z).toBeCloseTo(15, 9);
    // The very property the real tower has: no two polygons share a vertex (each tread is inset), yet they are one stair.
    const key = (v: Vec3): string => `${v.x.toFixed(3)},${v.y.toFixed(3)},${v.z.toFixed(3)}`;
    const seen = new Map<string, number>();
    s.polys.slice(1).forEach((f) => f.pts.forEach((v) => seen.set(key(v), (seen.get(key(v)) ?? 0) + 1)));
    expect([...seen.values()].every((n) => n === 1)).toBe(true);
  });

  it('joins the whole flight into ONE walkable component (every polygon reachable from the base)', () => {
    const sg = buildSurfaceGraph(spiral().polys, { stepUp: WALK_STEP_UP_M });
    const seen = new Set<number>([0]);
    const todo = [0];
    while (todo.length) for (const l of sg.adj[todo.pop()!]) if (!seen.has(l.to)) { seen.add(l.to); todo.push(l.to); }
    expect(seen.size).toBe(sg.polys.length);
  });

  it('a seam tolerance of 0 breaks the flight into pieces: the join IS the tolerance (each tread edge is inset 0.15 m)', () => {
    const sg = buildSurfaceGraph(spiral().polys, { stepUp: WALK_STEP_UP_M, seam: 0 });
    const seen = new Set<number>([0]);
    const todo = [0];
    while (todo.length) for (const l of sg.adj[todo.pop()!]) if (!seen.has(l.to)) { seen.add(l.to); todo.push(l.to); }
    expect(seen.size).toBeLessThan(sg.polys.length / 2);
    expect(SURFACE_SEAM_M).toBeGreaterThan(0.15);
  });

  it('does not join two floors stacked over one another (the loop above the loop below): they are 6 m apart', () => {
    const s = spiral();
    const a = buildSurfaceGraph(s.polys, { stepUp: WALK_STEP_UP_M });
    for (let i = 0; i < a.polys.length; i++) for (const l of a.adj[i]) expect(Math.abs(l.at.z - (a.polys[i].d - a.polys[i].n.x * l.at.x - a.polys[i].n.y * l.at.y) / a.polys[i].n.z)).toBeLessThanOrEqual(WALK_STEP_UP_M + 1e-6);
    // Over the base's corner there are several floors (the flight winds above it): the one nearest a height is the one stood on.
    expect(surfaceAt(a, { x: 1.2, y: 1.2, z: Z0 }, 0.5)).toBe(0);
  });

  it('a step of more than a stride (a 1 m ledge) is no join', () => {
    const flat = (x0: number, z: number) => poly([{ x: x0, y: 0, z }, { x: x0 + 2, y: 0, z }, { x: x0 + 2, y: 2, z }, { x: x0, y: 2, z }]);
    expect(buildSurfaceGraph([flat(0, 0), flat(2, 0.5)], { stepUp: WALK_STEP_UP_M }).adj[0].length).toBe(1);
    expect(buildSurfaceGraph([flat(0, 0), flat(2, 1)], { stepUp: WALK_STEP_UP_M }).adj[0].length).toBe(0);
  });

  it('surfaceRoute climbs the flight: every leg walkable, never down, the points ON the treads, ending at the goal', () => {
    const s = spiral();
    const sg = buildSurfaceGraph(s.polys, { stepUp: WALK_STEP_UP_M });
    const r = surfaceRoute(sg, s.start, s.goal)!;
    expect(r).not.toBeNull();
    expect(r.at(-1)).toEqual(s.goal);
    expect(r.length).toBeGreaterThan(4);
    expect(r.every((p) => onSurface(s.polys, p))).toBe(true);
    for (const l of legs(s.start, r)) {
      expect(l.rise).toBeGreaterThanOrEqual(-1e-6);
      if (l.run > 0.3) expect(l.rise / l.run).toBeLessThanOrEqual(MAX_SLOPE);
      else expect(l.rise).toBeLessThanOrEqual(WALK_STEP_UP_M);
    }
  });
});

describe('findRoute inside a cell whose floors climb storeys', () => {
  it('from the base to the top: waypoints along the treads, each leg walkable, climbing steadily (main gave ONE leg 15 m high)', () => {
    const s = spiral();
    const { g } = tower(s);
    const r = findRoute(g, CELL, s.start, CELL, s.goal)!;
    expect(r).not.toBeNull();
    expect(r.at(-1)).toEqual(s.goal);
    expect(r.length).toBeGreaterThan(4);
    let prevZ = s.start.z;
    for (const p of r) { expect(p.z).toBeGreaterThanOrEqual(prevZ - SEAM_DIP_M); prevZ = p.z; }
    for (const l of legs(s.start, r)) {
      expect(l.rise).toBeLessThanOrEqual(3);
      if (l.run > 0.3) expect(l.rise / l.run).toBeLessThanOrEqual(MAX_SLOPE);
      else expect(l.rise).toBeLessThanOrEqual(WALK_STEP_UP_M);
    }
    expect(r.every((p) => onSurface(s.polys, p))).toBe(true);
  });

  it('the way down is the way up reversed: also walkable legs, descending steadily', () => {
    const s = spiral();
    const { g } = tower(s);
    const r = findRoute(g, CELL, s.goal, CELL, s.start)!;
    expect(r.length).toBeGreaterThan(4);
    for (const l of legs(s.goal, r)) { expect(l.rise).toBeLessThanOrEqual(SEAM_DIP_M); if (l.run > 0.3) expect(-l.rise / l.run).toBeLessThanOrEqual(MAX_SLOPE); }
  });

  it('a short climb that the straight line already follows (a plain ramp, 3 m) is left as it was: one leg', () => {
    const ramp = poly([{ x: 0, y: 0, z: 0 }, { x: 8, y: 0, z: 3 }, { x: 8, y: 2, z: 3 }, { x: 0, y: 2, z: 0 }]);
    const g: CellGraph = { landblock: LB, doors: new Map([[CELL, []]]), floors: new Map([[CELL, [ramp]]]), complete: true };
    const to = { x: 7, y: 1, z: 2.625 };
    expect(findRoute(g, CELL, { x: 1, y: 1, z: 0.375 }, CELL, to)).toEqual([to]);
  });

  it('a climb the straight line stays within a storey of (a flat floor, then a ramp to a landing: the stair-top case) is left one straight leg', () => {
    const flat = poly([{ x: 5, y: 5, z: 0 }, { x: 11, y: 5, z: 0 }, { x: 11, y: 15, z: 0 }, { x: 5, y: 15, z: 0 }]);
    const ramp = poly([{ x: 11, y: 5, z: 0 }, { x: 14, y: 5, z: 3 }, { x: 14, y: 15, z: 3 }, { x: 11, y: 15, z: 0 }]);
    const landing = poly([{ x: 14, y: 5, z: 3 }, { x: 16, y: 5, z: 3 }, { x: 16, y: 15, z: 3 }, { x: 14, y: 15, z: 3 }]);
    const g: CellGraph = { landblock: LB, doors: new Map([[CELL, []]]), floors: new Map([[CELL, [flat, ramp, landing]]]), complete: true };
    expect(lineStoreyGap([flat, ramp, landing], { x: 6, y: 10, z: 0 }, { x: 15, y: 10, z: 3 })).toBeLessThan(2.5);
    expect(surfaceLeg(g, CELL, { x: 6, y: 10, z: 0 }, { x: 15, y: 10, z: 3 })).toBeNull();
    // The spiral's line from its base to its top is many storeys off the floors under it.
    const s = spiral();
    expect(lineStoreyGap(s.polys, s.start, s.goal)).toBeGreaterThan(2.5);
  });

  const centreOf = (f: FloorPoly): Vec3 => { const n = f.pts.length, x = f.pts.reduce((t, p) => t + p.x, 0) / n, y = f.pts.reduce((t, p) => t + p.y, 0) / n; return { x, y, z: (f.d - f.n.x * x - f.n.y * y) / f.n.z }; };
  const walkable = (from: Vec3, r: Vec3[]): void => { for (const l of legs(from, r)) { if (l.run > 0.3) expect(Math.abs(l.rise) / l.run).toBeLessThanOrEqual(MAX_WALK_SLOPE + 0.01); else expect(Math.abs(l.rise)).toBeLessThanOrEqual(WALK_STEP_UP_M + SEAM_DIP_M); } };

  it('a hop between stacked loops (6.5 m up over under 2 m along, floors every 3 m under the line keeping its gap small) is routed over the stair, not left a line through the air', () => {
    const s = spiral();
    const g: CellGraph = { landblock: LB, doors: new Map([[CELL, []]]), floors: new Map([[CELL, s.polys]]), complete: true };
    const cs = s.polys.map(centreOf);
    const hops: Array<[Vec3, Vec3]> = [];
    for (const a of cs) for (const b of cs) {
      const run = Math.hypot(b.x - a.x, b.y - a.y);
      if (b.z - a.z >= 3 && steeperThanWalkable(a, b) && !lineOnSurfaces(s.polys, a, b, WALK_STEP_UP_M)) hops.push([a, b]);
    }
    expect(hops.length).toBeGreaterThan(10);
    expect(hops.some(([a, b]) => Math.abs(b.z - a.z - 6.5) < 0.01 && Math.hypot(b.x - a.x, b.y - a.y) < 2)).toBe(true); // the 6.5 m rise over under 2 m
    expect(hops.some(([a, b]) => Math.hypot(b.x - a.x, b.y - a.y) < 0.01)).toBe(true); // and straight up
    for (const [a, b] of hops) {
      const leg = surfaceLeg(g, CELL, a, b);
      expect(leg, JSON.stringify([a, b])).not.toBeNull();
      walkable(a, leg!);
    }
  });

  it('steeper than a body walks, on its own: stacked floors 2 m apart keep the line within the gap, a way up beside them still routes it', () => {
    // Two floors one over the other (z 0 and z 4) with a ramp up beside them (4 m over 8 m), a connector at z 4 and a landing: the straight
    // 4 m hop is never more than 2 m off a floor (the gap), but it is a climb straight up.
    const A = poly([{ x: 0, y: 0, z: 0 }, { x: 4, y: 0, z: 0 }, { x: 4, y: 4, z: 0 }, { x: 0, y: 4, z: 0 }]);
    const R = poly([{ x: 4, y: 0, z: 0 }, { x: 12, y: 0, z: 4 }, { x: 12, y: 4, z: 4 }, { x: 4, y: 4, z: 0 }]);
    const L = poly([{ x: 12, y: 0, z: 4 }, { x: 16, y: 0, z: 4 }, { x: 16, y: 4, z: 4 }, { x: 12, y: 4, z: 4 }]);
    const C = poly([{ x: 4, y: 0, z: 4 }, { x: 12, y: 0, z: 4 }, { x: 12, y: 4, z: 4 }, { x: 4, y: 4, z: 4 }]);
    const B = poly([{ x: 0, y: 0, z: 4 }, { x: 4, y: 0, z: 4 }, { x: 4, y: 4, z: 4 }, { x: 0, y: 4, z: 4 }]);
    const polys = [A, R, L, C, B];
    const g: CellGraph = { landblock: LB, doors: new Map([[CELL, []]]), floors: new Map([[CELL, polys]]), complete: true };
    const a = { x: 2, y: 2, z: 0 }, b = { x: 2, y: 2, z: 4 };
    expect(lineStoreyGap(polys, a, b)).toBeLessThan(2.5);
    expect(steeperThanWalkable(a, b)).toBe(true);
    const leg = surfaceLeg(g, CELL, a, b);
    expect(leg).not.toBeNull();
    expect(leg!.some((p) => p.x > 8)).toBe(true); // out along the ramp, then back along the connector
    walkable(a, leg!);
    // The same rise at a walkable slope (the flight itself, 4 m over 8 m) is not steep and is left to the other tests' gates.
    expect(steeperThanWalkable({ x: 4, y: 2, z: 0 }, { x: 12, y: 2, z: 4 })).toBe(false);
    expect(steeperThanWalkable({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: MAX_WALK_SLOPE * 1.01 })).toBe(true);
    expect(steeperThanWalkable({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: MAX_WALK_SLOPE * 0.99 })).toBe(false);
  });

  it('a leg on one floor, or with an end on no surface, is left a straight leg (never worse than before)', () => {
    const { g } = tower();
    const flat = findRoute(g, CELL, { x: 1, y: 1, z: Z0 }, CELL, { x: 6, y: 6, z: Z0 })!;
    expect(flat).toEqual([{ x: 6, y: 6, z: Z0 }]);
    const nowhere = { x: 40, y: 40, z: TOP };
    expect(findRoute(g, CELL, { x: 1, y: 1, z: Z0 }, CELL, nowhere)).toEqual([nowhere]);
    expect(surfaceLeg(g, CELL, { x: 1, y: 1, z: Z0 }, nowhere)).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------------------------- B: the roof exit

describe('a ceiling opening to the outside links to the surface above it', () => {
  const ground = (): number => Z0; // the landscape is at the base's height; the roof is 15 m over it
  /** The roof walk: a ring of four surfaces round the 2 x 2 m opening (which is a hole: nothing is under its middle), as the real roof is. */
  const roofRing = (s: Spiral): FloorPoly[] => {
    const { x, y, z } = s.goal;
    const rect = (x0: number, y0: number, x1: number, y1: number): FloorPoly => poly([{ x: x0, y: y0, z }, { x: x1, y: y0, z }, { x: x1, y: y1, z }, { x: x0, y: y1, z }]);
    return [rect(x - 2, y - 2, x - 1, y + 2), rect(x + 1, y - 2, x + 2, y + 2), rect(x - 1, y - 2, x + 1, y - 1), rect(x - 1, y + 1, x + 1, y + 2)];
  };

  it('a roof exit is an opening to the outside ABOVE the middle of its cell, whichever way its polygon is wound; a floor opening, a wall doorway or an unknown middle is not', () => {
    const { g, roof } = tower();
    const centre = g.centers!.get(CELL)!; // the middle of the tower's geometry, half way up
    expect(roofExit(roof, centre)).toBe(true); // wound downward
    expect(roofExit({ ...roof, normal: { x: 0, y: 0, z: 1 } }, centre)).toBe(true); // wound upward: the same hatch
    const floorOpening = { ...roof, at: { ...roof.at, z: Z0 } }; // an opening to the outside at the foot of the tower
    expect(roofExit(floorOpening, centre)).toBe(false);
    expect(roofExit({ ...floorOpening, normal: { x: 0, y: 0, z: -1 } }, centre)).toBe(false); // wound the way a ceiling would be: still not one
    expect(roofExit({ ...roof, normal: { x: 1, y: 0, z: 0 } }, centre)).toBe(false);
    expect(roofExit({ ...roof, b: CELL }, centre)).toBe(false);
    expect(roofExit(roof, undefined)).toBe(false);
  });

  it('a roof hatch wound upward still links to the roof ring; a floor opening wound downward gets no outdoor surfaces', () => {
    const s = spiral();
    const { g, roof } = tower(s);
    const up = outsideSurfaces({ ...roof, normal: { x: 0, y: 0, z: 1 } }, g.centers!.get(CELL), roofRing(s), ground, WALK_STEP_UP_M);
    expect(up?.floors.length).toBe(4);
    const floorOpening = { ...roof, at: { ...roof.at, z: Z0 }, bottom: Z0, normal: { x: 0, y: 0, z: -1 } };
    expect(outsideSurfaces(floorOpening, g.centers!.get(CELL), roofRing(s), ground, WALK_STEP_UP_M)).toBeNull();
  });

  it('outsideSurfaces: the roof over the opening is its outdoor surface, and it does not meet the ground (a perch, not a porch)', () => {
    const s = spiral();
    const { g, roof } = tower(s);
    const r = outsideSurfaces(roof, g.centers!.get(CELL), roofRing(s), ground, WALK_STEP_UP_M);
    expect(r).not.toBeNull();
    expect(r!.floors.length).toBe(4); // the whole ring: the rim finds one surface and the joins find the rest
    expect(r!.grounded).toBe(false);
    // A roof not over the opening is no surface of it.
    const far = poly([{ x: 30, y: 30, z: s.goal.z }, { x: 33, y: 30, z: s.goal.z }, { x: 33, y: 33, z: s.goal.z }, { x: 30, y: 33, z: s.goal.z }]);
    expect(outsideSurfaces(roof, g.centers!.get(CELL), [far], ground, WALK_STEP_UP_M)!.floors).toEqual([]);
  });

  it('an outdoor goal at the height of the opening is routable: up the flight, through the opening, out onto the roof', () => {
    const s = spiral();
    const { g, roof } = tower(s);
    const out = outsideSurfaces(roof, g.centers!.get(CELL), roofRing(s), ground, WALK_STEP_UP_M);
    expect(out).not.toBeNull();
    roof.grounded = out!.grounded;
    g.exitFloors = new Map([[roof, out!.floors]]);
    const outdoor = (LB | 0x1d) >>> 0;
    const goal = { x: s.goal.x + 1.5, y: s.goal.y - 0.4, z: s.goal.z }; // on the roof walk, beside the hatch
    const r = findRouteViaOutside(g, CELL, s.start, outdoor, goal)!;
    expect(r).not.toBeNull();
    expect(r.at(-1)).toEqual(goal);
    expect(r.length).toBeGreaterThan(6); // the treads, then the opening, then the roof
    let prevZ = s.start.z;
    for (const p of r) { expect(p.z).toBeGreaterThanOrEqual(prevZ - SEAM_DIP_M); prevZ = p.z; }
    for (const l of legs(s.start, r)) { if (l.run > 0.3) expect(l.rise / l.run).toBeLessThanOrEqual(MAX_SLOPE); else expect(l.rise).toBeLessThanOrEqual(WALK_STEP_UP_M); }
    // Out by the opening, not along the ground: nothing in the route is lower than the stair under it.
    expect(r.some((p: RoutePoint) => Math.hypot(p.x - s.goal.x, p.y - s.goal.y) < 0.5 && Math.abs(p.z - s.goal.z) < 0.5)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------- A: the goal's height is kept

describe('a map-coordinate goal at a height the ground under it does not say keeps that height (AgentApi)', () => {
  const GX = 3456 + 6.5, GY = 9984 + 20.5; // global metres over the tower
  const OUTDOOR = (LB | 0x0001) >>> 0;
  let host: FakeHost;
  let api: AgentApi;
  let asked: Array<{ toCell: number; to: { x: number; y: number; z: number } }>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    // The body stands outdoors at the foot of the tower, on the ground (z = Z0).
    host.me.cell = OUTDOOR; host.me.x = 6.5; host.me.y = 12; host.me.z = Z0;
    host.floorsAt = (lb, x, y) => (lb === LB && x >= 0 && x <= 8 && y >= 0 && y <= 8 ? [{ cell: CELL, z: Z0 }] : []); // only the base is a floor there
    host.navTerrain = () => ({ sea: false, steep: false, wade: 0, height: Z0 });
    host.routeTo = null;
    asked = [];
    const route = host.route;
    host.route = (fc: number, f: unknown, tc: number, to: { x: number; y: number; z: number }) => { asked.push({ toCell: tc >>> 0, to: { ...to } }); return route(fc, f, tc, to); };
  });
  afterEach(() => { api.stopMoving(); vi.useRealTimers(); vi.restoreAllMocks(); });

  async function settle<T>(p: Promise<T>, ms: number): Promise<T | null> {
    let out: T | null = null;
    let done = false;
    void p.then((x) => { out = x; done = true; });
    for (let t = 0; t < ms && !done; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
    return out;
  }
  const text = (): string => mapCoordsText({ x: GX, y: GY });

  it('with the height given the walk plans to the goal AT that height, on the outdoor cell under the point (not the ground z)', async () => {
    await settle(api.walkTo(text(), { within: 3, z: TOP, elevated: true, timeoutMs: 20_000 }), 3000);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked[0].toCell).toBe((LB | (1 + Math.floor(6.5 / 24) * 8 + Math.floor(20.5 / 24))) >>> 0);
    expect(asked[0].to.z).toBeCloseTo(TOP, 3);
  });

  it('a body that comes to the foot of the stair has NOT arrived (the arrival is judged in 3D) and the answer says the goal is elevated', async () => {
    const r = await settle(api.walkTo(text(), { within: 3, z: TOP, elevated: true, timeoutMs: 60_000 }), 90_000);
    expect(r).not.toBeNull();
    expect(r!.ok).toBe(false);
    expect(r!.elevated).toBe(true);
    expect(r!.message).toMatch(/elevated goal: it is 15 m above you and the walk ended near it without getting to its height/);
    expect(r!.message).not.toMatch(/^arrived/);
  });

  it('the same walk at ground height arrives, with no elevated tag (the control: the tag is the height, not the place)', async () => {
    const r = await settle(api.walkTo(text(), { within: 3, z: Z0, elevated: true, timeoutMs: 60_000 }), 30_000);
    expect(r?.ok).toBe(true);
    expect(r?.elevated).toBeUndefined();
  });

  it('with no height given (a plain outdoor coordinate) nothing changes: a 2D goal, arrived at the foot', async () => {
    const r = await settle(api.walkTo(text(), { within: 3, timeoutMs: 60_000 }), 30_000);
    expect(r?.ok).toBe(true);
    expect(asked.every((a) => Math.abs(a.to.z - TOP) > 1)).toBe(true);
  });

  it('a height WITHOUT the outdoor flag (an indoor step whose room is not loaded) keeps the old landscape goal: no z carried onto the outdoor cell, no elevated answer', async () => {
    const r = await settle(api.walkTo(text(), { within: 3, z: TOP, timeoutMs: 60_000 }), 30_000);
    expect(r?.ok).toBe(true);
    expect(r?.elevated).toBeUndefined();
    expect(asked.every((a) => Math.abs(a.to.z - TOP) > 1)).toBe(true);
  });

  it('NOT elevated: a goal in a room of a building (an upper floor) fails as it always did, with or without the flag; the building height is not a roof', async () => {
    host.floorsAt = (lb, x, y) => (lb === LB && x >= 0 && x <= 8 && y >= 0 && y <= 8 ? [{ cell: CELL, z: Z0 }] : lb === LB && x >= 5 && x <= 8 && y >= 19 && y <= 22 ? [{ cell: (LB | 0x0105) >>> 0, z: Z0 + 6 }] : []);
    for (const elevated of [false, true]) {
      const r = await settle(api.walkTo(text(), { within: 3, z: Z0 + 6, ...(elevated ? { elevated } : {}), timeoutMs: 60_000 }), 90_000);
      expect(r?.ok, `elevated=${elevated}`).toBe(false);
      expect(r?.elevated, `elevated=${elevated}`).toBeUndefined();
      expect(r?.message ?? '').not.toMatch(/elevated goal/);
    }
  });

  it('NOT elevated: a goal in a cellar (a room under the ground) fails as it always did', async () => {
    host.floorsAt = (lb, x, y) => (lb === LB && x >= 5 && x <= 8 && y >= 19 && y <= 22 ? [{ cell: (LB | 0x0106) >>> 0, z: Z0 - 6 }] : []);
    const r = await settle(api.walkTo(text(), { within: 3, z: Z0 - 6, timeoutMs: 60_000 }), 90_000);
    expect(r?.ok).toBe(false);
    expect(r?.elevated).toBeUndefined();
  });

  it('NOT elevated: a roof walk that runs out of time keeps its timeout answer', async () => {
    const r = await settle(api.walkTo(text(), { within: 3, z: TOP, elevated: true, timeoutMs: 1000 }), 20_000);
    expect(r?.ok).toBe(false);
    expect(r?.message).toMatch(/timed out/i);
    expect(r?.elevated).toBeUndefined();
  });

  it('NOT elevated: a hemmed-in, attacked or door-stopped answer is left as it is; an answer from inside a dungeon too', () => {
    const tag = (r: Record<string, unknown>): { elevated?: boolean } => (api as unknown as { tagElevatedGoal(r: unknown, t: string, o: unknown): { elevated?: boolean } }).tagElevatedGoal({ ok: false, message: 'stopped 15.0 m short', ...r }, text(), { z: TOP, elevated: true });
    expect(tag({}).elevated).toBe(true); // the control: the same answer with nothing special is tagged
    expect(tag({ hemmedBy: [{ guid: 1, name: 'Drudge', dist: 1 }] }).elevated).toBeUndefined();
    expect(tag({ attacked: true }).elevated).toBeUndefined();
    expect(tag({ reason: { kind: 'locked-door', doors: [] } }).elevated).toBeUndefined();
    host.cellSealed = () => true;
    host.me.cell = CELL;
    expect(tag({}).elevated).toBeUndefined();
  });

  it('a bridge deck 6 m over a gully: a body standing on the deck reaches a goal on it (z kept, 3D arrival)', async () => {
    host.me.z = Z0 + 6; // on the deck; the terrain under it is the gully floor
    const r = await settle(api.walkTo(text(), { within: 3, z: Z0 + 6, elevated: true, timeoutMs: 60_000 }), 30_000);
    expect(r?.ok).toBe(true);
    expect(r?.elevated).toBeUndefined();
    expect(asked.some((a) => Math.abs(a.to.z - (Z0 + 6)) < 0.01)).toBe(true);
  });

  it('groundZAt is the terrain the host gives, null where it cannot say', () => {
    expect(api.groundZAt(GX, GY)).toBe(Z0);
    host.navTerrain = undefined;
    expect(api.groundZAt(GX, GY)).toBeNull();
  });
});

// ----------------------------------------------------------------------------------------------------------------- the real tower

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
describe.skipIf(!haveDat)('the real tower cells of landblock 0xDB77', () => {
  const REAL = 0xdb770000;
  let g: CellGraph;
  beforeAll(() => {
    const portal = openDat(DAT_PATHS.portal);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const region: any = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    g = loadCellGraph(openDat(DAT_PATHS.cell), portal, REAL, { landHeightTable: region.landDefs?.landHeightTable ?? region.landHeightTable });
  });

  /** The cell with the most storeys: the spiral. */
  const spiralCell = (): number => [...g.floors!].filter(([, f]) => f.length >= 20).sort((a, b) => b[1].length - a[1].length)[0]![0];

  it('the spiral cell is one component of walkable surfaces from its lowest floor to its highest', () => {
    const cell = spiralCell();
    const fl = g.floors!.get(cell)!;
    const sg = buildSurfaceGraph(fl, { stepUp: WALK_STEP_UP_M });
    const lo = fl.reduce((m, f) => (Math.min(...f.pts.map((p) => p.z)) < Math.min(...m.pts.map((p) => p.z)) ? f : m));
    const hi = fl.reduce((m, f) => (Math.max(...f.pts.map((p) => p.z)) > Math.max(...m.pts.map((p) => p.z)) ? f : m));
    const centre = (f: FloorPoly): Vec3 => { const x = f.pts.reduce((t, p) => t + p.x, 0) / f.pts.length, y = f.pts.reduce((t, p) => t + p.y, 0) / f.pts.length; return { x, y, z: (f.d - f.n.x * x - f.n.y * y) / f.n.z }; };
    const a = centre(lo), b = centre(hi);
    expect(b.z - a.z).toBeGreaterThan(10);
    const r = surfaceRoute(sg, a, b);
    expect(r, `no walkable way over ${fl.length} polygons from z ${a.z.toFixed(1)} to ${b.z.toFixed(1)}`).not.toBeNull();
    let prev = a;
    for (const p of r!) {
      const run = Math.hypot(p.x - prev.x, p.y - prev.y);
      if (run > 0.3) expect((p.z - prev.z) / run).toBeLessThanOrEqual(MAX_SLOPE + 0.01);
      prev = p;
    }
    expect(r!.length).toBeGreaterThan(3);
  });

  it('the roof exit of the tower links to an outdoor surface that is not the ground, and a goal on it is routable from the base', () => {
    const roofs = [...g.doors.values()].flat().filter((d) => roofExit(d, g.centers?.get(d.a)));
    expect(roofs.length, 'a ceiling opening to the outside').toBeGreaterThan(0);
    const d = roofs.find((x) => g.exitFloors?.get(x)?.length) ?? roofs[0]!;
    expect(g.exitFloors?.get(d)?.length ?? 0, 'the roof surface over the opening').toBeGreaterThan(0);
    expect(d.grounded).toBe(false);
    const out = (REAL | (1 + Math.floor(d.at.x / 24) * 8 + Math.floor(d.at.y / 24))) >>> 0;
    const base = toGlobalLess(g);
    // A goal ON the roof walk (the hatch itself is a hole: nothing to stand on under its middle).
    const walk = g.exitFloors!.get(d)!.reduce((m, f) => (Math.hypot(f.pts[0].x - d.at.x, f.pts[0].y - d.at.y) < Math.hypot(m.pts[0].x - d.at.x, m.pts[0].y - d.at.y) ? f : m));
    const gx = walk.pts.reduce((t, p) => t + p.x, 0) / walk.pts.length, gy = walk.pts.reduce((t, p) => t + p.y, 0) / walk.pts.length;
    const goal = { x: gx, y: gy, z: (walk.d - walk.n.x * gx - walk.n.y * gy) / walk.n.z };
    const out2 = (REAL | (1 + Math.floor(gx / 24) * 8 + Math.floor(gy / 24))) >>> 0;
    expect(out2 >>> 0).toBe(out);
    const r = findRouteViaOutside(g, base.cell, base.at, out, goal);
    expect(r, 'a route from the tower base to the roof').not.toBeNull();
    expect(r!.length).toBeGreaterThanOrEqual(3);
    const steep = legs(base.at, r!).filter((l) => (l.run > 0.3 ? l.rise / l.run > MAX_SLOPE + 0.01 : Math.abs(l.rise) > WALK_STEP_UP_M + 0.05));
    expect(steep, `legs too steep in ${JSON.stringify(r!.map((p) => [+p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2)]))}`).toEqual([]);
  });

  /** A standing point on the lowest floor of the spiral's cell. */
  function toGlobalLess(graph: CellGraph): { cell: number; at: Vec3 } {
    const cell = spiralCell();
    const fl = graph.floors!.get(cell)!;
    const lo = fl.reduce((m, f) => (Math.min(...f.pts.map((p) => p.z)) < Math.min(...m.pts.map((p) => p.z)) ? f : m));
    const x = lo.pts.reduce((t, p) => t + p.x, 0) / lo.pts.length, y = lo.pts.reduce((t, p) => t + p.y, 0) / lo.pts.length;
    return { cell, at: { x, y, z: (lo.d - lo.n.x * x - lo.n.y * y) / lo.n.z } };
  }
});

