/**
 * DreamWeave fork, auto-play: the Patrol route drawn on the ground (dreamweave/autoplay/routePath.ts).
 *
 * - Legs: an outdoor leg is a straight line sampled every LEG_SAMPLE_M; a dungeon leg is the walk's doorway chain (findRoute,
 *   on the floor, not at the middle of the opening), the straight leg when there is no cell or no route.
 * - The planner plans outdoor legs at once and dungeon legs a few milliseconds a tick, the character's own leg first, keeps
 *   them for the same route array, and looks again while the cell graph is still streaming.
 * - buildRibbon: the loop closes, the leg the character is on and the next are bright and the rest dim, the strip has the
 *   fixed world width and floats over the ground, no NaN reaches a buffer, a build allocates nothing (buffers stay the same
 *   objects), and past the vertex cap the bright part is kept and the dim tail cut.
 * - On the cell DAT (skipped without dats): the real hive tour's legs follow doorways.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { existsSync } from 'node:fs';
import { cellStandPoint, findRouteViaOutside, loadCellGraph, type CellDoor, type CellGraph, type FloorPoly, type Vec3 } from '../packages/renderer/src/agent/cellPath.ts';
import type { RoutePoint } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { dungeonTour } from '../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';
import type { RouteRenderCtx } from '../packages/renderer/src/dreamweave/autoplay/routeRender.ts';
import {
  GRAPH_RETRY_MS, LEG_SAMPLE_M, RIBBON_BRIGHT_HEX, RIBBON_BRIGHT_RGB, RIBBON_DIM_RGB, RIBBON_LIFT_M, RIBBON_MAX_PATH_VERTS, RIBBON_WIDTH_M, RibbonBuffers, RoutePathPlanner,
  buildRibbon, cellGraphLegDeps, dungeonKeyOf, dungeonLeg, straightLeg, type LegDeps,
} from '../packages/renderer/src/dreamweave/autoplay/routePath.ts';
import { MarkerRecord } from '@ac/world-geom/records/markers.js';
import { PatrolMarkerOverlay } from '../packages/renderer/src/dreamweave/autoplay/PatrolMarkerOverlay.ts';
import { updatePatrolRibbon } from '../packages/renderer/src/dreamweave/autoplay/patrolRibbonUpdate.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const P = (x: number, z: number, y = Number.NaN): RoutePoint => ({ x, y, z });
const flat = (over: Partial<RouteRenderCtx> = {}): RouteRenderCtx => ({ inDungeon: false, lbX: 0, lbY: 0, offX: 0, offY: 0, groundY: () => 0, feetY: 0, ...over });
const rows = (a: Float64Array): number[][] => Array.from({ length: a.length / 3 }, (_, i) => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]]);

describe('legs', () => {
  it('a straight leg runs end to end, sampled at most every LEG_SAMPLE_M, heights the ground\'s (NaN)', () => {
    const l = rows(straightLeg(P(0, 0), P(0, 9)));
    expect(l[0]).toEqual([0, Number.NaN, 0]);
    expect(l.at(-1)).toEqual([0, Number.NaN, 9]);
    for (let i = 1; i < l.length; i++) expect(Math.hypot(l[i][0] - l[i - 1][0], l[i][2] - l[i - 1][2])).toBeLessThanOrEqual(LEG_SAMPLE_M + 1e-9);
    expect(l.length).toBe(Math.ceil(9 / LEG_SAMPLE_M) + 1);
  });

  it('a straight leg between two known heights interpolates them; a zero-length leg still has two samples', () => {
    const l = rows(straightLeg(P(0, 0, 2), P(10, 0, 4)));
    expect(l[0][1]).toBe(2);
    expect(l.at(-1)![1]).toBe(4);
    expect(l[Math.floor(l.length / 2)][1]).toBeGreaterThan(2);
    expect(rows(straightLeg(P(1, 1), P(1, 1)))).toHaveLength(2);
  });

  const lb = { lbX: 192, lbY: 384 };
  const deps = (route: LegDeps['route'], cellAt: LegDeps['cellAt'] = () => 7): LegDeps => ({ cellAt, route });

  it('a dungeon leg is the walk\'s doorway chain, global frame, doorways on their floor (feet), ends exactly the two points', () => {
    const a = P(192 + 2, 384 + 8, 0), b = P(192 + 18, 384 + 18, 0);
    const seen: Array<[number, Vec3, number, Vec3]> = [];
    const l = rows(dungeonLeg(a, b, {
      ...lb,
      deps: deps((fc, f, tc, t) => { seen.push([fc, f, tc, t]); return [{ x: 10, y: 5, z: 1.5, feet: 0 }, { x: 15, y: 10, z: 1.5, feet: 0 }, { x: 18, y: 18, z: 0 }]; }),
    }));
    expect(seen).toEqual([[7, { x: 2, y: 8, z: 0 }, 7, { x: 18, y: 18, z: 0 }]]);
    expect(l).toEqual([[194, 0, 392], [202, 0, 389], [207, 0, 394], [210, 0, 402]]);
  });

  it('with no cell for an end, no route or a non-finite height, the leg is straight (and never throws)', () => {
    const a = P(192 + 2, 384 + 8, 0), b = P(192 + 18, 384 + 18, 0);
    const straight = rows(straightLeg(a, b));
    expect(rows(dungeonLeg(a, b, { ...lb, deps: deps(() => [{ x: 1, y: 1, z: 0 }], () => null) }))).toEqual(straight);
    expect(rows(dungeonLeg(a, b, { ...lb, deps: deps(() => null) }))).toEqual(straight);
    const nanH = rows(dungeonLeg(P(194, 392), b, { ...lb, deps: deps(() => { throw new Error('not asked'); }) }));
    expect(nanH.length).toBeGreaterThan(2);
  });
});

// A hand-built L: C1 (x 0..10, y 0..10), C2 (x 10..20, y 0..10) and C7 north of C2 (x 10..20, y 10..20), one 3 m doorway each.
const LB = 0x01d20000;
const cid = (n: number) => (LB | (0x100 + n)) >>> 0;
const square = (x0: number, y0: number, s: number): FloorPoly => ({
  pts: [{ x: x0, y: y0, z: 0 }, { x: x0 + s, y: y0, z: 0 }, { x: x0 + s, y: y0 + s, z: 0 }, { x: x0, y: y0 + s, z: 0 }], n: { x: 0, y: 0, z: 1 }, d: 0,
});
const wall = (a: number, b: number, at: Vec3, nx: number, ny: number): CellDoor[] => [
  { a, b, at: { ...at, z: 1.5 }, normal: { x: nx, y: ny, z: 0 }, height: 3, bottom: 0 },
  { a: b, b: a, at: { ...at, z: 1.5 }, normal: { x: -nx, y: -ny, z: 0 }, height: 3, bottom: 0 },
];
function ell(): CellGraph {
  const [c1, c2, c7] = [1, 2, 7].map(cid);
  const doors = new Map<number, CellDoor[]>();
  for (const d of [...wall(c1, c2, { x: 10, y: 5, z: 0 }, 1, 0), ...wall(c2, c7, { x: 15, y: 10, z: 0 }, 0, 1)]) doors.set(d.a, [...(doors.get(d.a) ?? []), d]);
  return { landblock: LB, doors, floors: new Map([[c1, [square(0, 0, 10)]], [c2, [square(10, 0, 10)]], [c7, [square(10, 10, 10)]]]), complete: true };
}

describe('cellGraphLegDeps on a hand-built graph', () => {
  it('finds the cell under a point at its height, and routes through the doorways (never the straight line through the wall)', () => {
    const g = ell();
    const d = cellGraphLegDeps(g);
    expect(d.cellAt({ x: 2, y: 8, z: 0 })).toBe(cid(1));
    expect(d.cellAt({ x: 18, y: 18, z: 0 })).toBe(cid(7));
    expect(d.cellAt({ x: 2, y: 8, z: 9 })).toBeNull(); // no floor near that height
    expect(d.cellAt({ x: 40, y: 8, z: 0 })).toBeNull();
    const l = rows(dungeonLeg(P(192 + 2, 384 + 8, 0), P(192 + 18, 384 + 18, 0), { lbX: 192, lbY: 384, deps: d }));
    expect(l.map((r) => [r[0] - 192, r[2] - 384])).toEqual([[2, 8], [10, 5], [15, 10], [18, 18]]);
    for (const r of l) expect(r[1]).toBe(0);
  });
});

describe('cellGraphLegDeps uses the walk\'s own route function', () => {
  it('equals findRouteViaOutside with maxDrop 0 on the L graph', () => {
    const g = ell();
    const a = { x: 2, y: 8, z: 0 }, b = { x: 18, y: 18, z: 0 };
    expect(cellGraphLegDeps(g).route(cid(1), a, cid(7), b)).toEqual(findRouteViaOutside(g, cid(1), a, cid(7), b, { maxDrop: 0 }));
  });

  it('a link that is only a counter opening is still followed (not the straight leg through the wall)', () => {
    // C1 and C2 joined by a 0.6 m window (bottom 1, height 0.6): no body walks it, but "any opening beats none".
    const g = ell();
    const c1 = cid(1), c2 = cid(2);
    const win = (a: number, b: number, nx: number): CellDoor => ({ a, b, at: { x: 10, y: 5, z: 1.3 }, normal: { x: nx, y: 0, z: 0 }, height: 0.6, bottom: 1 });
    g.doors = new Map([[c1, [win(c1, c2, 1)]], [c2, [win(c2, c1, -1)]]]);
    const a = P(2, 5, 0), b = P(18, 5, 0);
    const leg = rows(dungeonLeg(a, b, { lbX: 0, lbY: 0, deps: cellGraphLegDeps(g) }));
    expect(leg.some((r) => r[0] === 10 && r[2] === 5)).toBe(true);
    expect(leg.length).toBe(3);
  });
});

describe('RoutePathPlanner', () => {
  const ring = [P(0, 0), P(20, 0), P(20, 20), P(0, 20)];

  it('plans every outdoor leg at once, point i to point i+1, the last back to the first', () => {
    const pl = new RoutePathPlanner();
    pl.sync(ring, -1, () => { throw new Error('outdoors needs no graph'); });
    expect(pl.legs).toHaveLength(4);
    pl.legs.forEach((l, i) => {
      const r = rows(l!);
      expect([r[0][0], r[0][2]]).toEqual([ring[i].x, ring[i].z]);
      expect([r.at(-1)![0], r.at(-1)![2]]).toEqual([ring[(i + 1) % 4].x, ring[(i + 1) % 4].z]);
    });
  });

  it('keeps the legs for the same array and replans for a new one or a change of dungeon', () => {
    const pl = new RoutePathPlanner();
    pl.sync(ring, -1, () => null);
    const first = pl.legs;
    pl.sync(ring, -1, () => null);
    expect(pl.legs).toBe(first);
    pl.sync([...ring], -1, () => null);
    expect(pl.legs).not.toBe(first);
    const again = pl.legs;
    pl.sync(pl.points, 0x01d20000, () => null);
    expect(pl.legs).not.toBe(again);
  });

  it('dungeon legs are planned lazily, the leg the character is on (ending at `next`) first, within the time budget', () => {
    const g = ell();
    const pts = [P(192 + 2, 384 + 8, 0), P(192 + 18, 384 + 18, 0), P(192 + 12, 384 + 2, 0)];
    const pl = new RoutePathPlanner();
    pl.sync(pts, LB, () => ({ lbX: 192, lbY: 384, deps: cellGraphLegDeps(g) }));
    expect(pl.legs.every((l) => l === null)).toBe(true);
    let t = 0;
    const left = pl.step(2, 5, () => (t += 10)); // every clock read costs 10 ms: one leg a step
    expect(left).toBe(true);
    expect(pl.legs.map((l) => l !== null)).toEqual([false, true, false]); // next = 2: the leg 1 -> 2 first
    pl.step(2, 5, () => (t += 10));
    expect(pl.legs.map((l) => l !== null)).toEqual([false, true, true]);
    expect(pl.step(2, 5, () => (t += 10))).toBe(false);
    expect(pl.legs.every((l) => l !== null)).toBe(true);
  });

  it('a dungeon\'s key is its landblock: two cells of one landblock keep the legs, another landblock replans', () => {
    expect(dungeonKeyOf(true, 0x039d0101)).toBe(dungeonKeyOf(true, 0x039d0105));
    expect(dungeonKeyOf(true, 0x039d0101)).not.toBe(dungeonKeyOf(true, 0x039e0101));
    expect(dungeonKeyOf(false, 0x039d0101)).toBe(-1);
    const pl = new RoutePathPlanner();
    const pts = [P(10, 10, 0), P(30, 10, 0)];
    const ctx = () => ({ lbX: 0, lbY: 0, deps: { cellAt: () => 1, route: () => null } });
    pl.sync(pts, dungeonKeyOf(true, 0x039d0101), ctx);
    pl.step(1, 1000);
    const legs = pl.legs;
    expect(legs.every((l) => l !== null)).toBe(true);
    pl.sync(pts, dungeonKeyOf(true, 0x039d0105), ctx);
    expect(pl.legs).toBe(legs);
    pl.sync(pts, dungeonKeyOf(true, 0x039e0101), ctx);
    expect(pl.legs).not.toBe(legs);
  });

  it('a graph still streaming is looked for at most once a GRAPH_RETRY_MS (the loader reads the whole landblock)', () => {
    const pl = new RoutePathPlanner();
    const pts = [P(0, 0, 0), P(10, 10, 0)];
    let calls = 0;
    const none = () => { calls++; return null; };
    pl.sync(pts, LB, none, 1000);
    pl.sync(pts, LB, none, 1250);
    pl.sync(pts, LB, none, 1999);
    expect(calls).toBe(1);
    pl.sync(pts, LB, none, 1000 + GRAPH_RETRY_MS);
    expect(calls).toBe(2);
    pl.sync(pts, LB, () => ({ lbX: 0, lbY: 0, deps: { cellAt: () => 1, route: () => null } }), 1000 + GRAPH_RETRY_MS + 10); // inside the new wait
    expect(pl.step(0, 1000)).toBe(false);
    expect(pl.legs.every((l) => l === null)).toBe(true);
    pl.sync(pts, LB, () => ({ lbX: 0, lbY: 0, deps: { cellAt: () => 1, route: () => null } }), 1000 + 2 * GRAPH_RETRY_MS + 20);
    pl.step(0, 1000);
    expect(pl.legs.every((l) => l !== null)).toBe(true);
  });

  it('with no graph yet, nothing is cached: the next sync (after the wait) looks again', () => {
    const pl = new RoutePathPlanner();
    const pts = [P(0, 0, 0), P(10, 10, 0)];
    let graph: { lbX: number; lbY: number; deps: LegDeps } | null = null;
    pl.sync(pts, LB, () => graph, 0);
    expect(pl.legs.every((l) => l === null)).toBe(true);
    expect(pl.step(0, 5)).toBe(false);
    graph = { lbX: 0, lbY: 0, deps: { cellAt: () => 1, route: () => null } };
    pl.sync(pts, LB, () => graph, GRAPH_RETRY_MS);
    expect(pl.step(0, 1000)).toBe(false);
    expect(pl.legs.every((l) => l !== null)).toBe(true);
  });
});

describe('buildRibbon', () => {
  const planned = (pts: RoutePoint[]) => { const pl = new RoutePathPlanner(); pl.sync(pts, -1, () => null); return pl; };
  const ring = [P(0, 0), P(20, 0), P(20, 20), P(0, 20)];
  const path = (b: RibbonBuffers) => Array.from({ length: b.count }, (_, i) => ({ x: b.px[i], y: b.py[i], z: b.pz[i], bright: b.bright[i] }));

  it('draws the whole loop from the feet: the leg the character is on and the next one bright, the rest dim, back to where it stands', () => {
    const b = new RibbonBuffers();
    // Heading for point 1 (20, 0) from (8, 0.2), on the leg 0 -> 1.
    const v = buildRibbon(b, planned(ring), 1, flat(), 8, 0, 0.2);
    expect(v).toBe(b.count * 2);
    const p = path(b);
    expect(p[0].x).toBeCloseTo(8, 4); // starts at the feet
    expect(p[0].z).toBeCloseTo(0.2, 4);
    expect(p[1].x).toBeCloseTo(8, 3); // its place on the leg
    expect(p[1].z).toBeCloseTo(0, 3);
    const lastBright = p.map((q) => q.bright).lastIndexOf(1);
    // Bright ends at point 2 (20, 20) (the end of the leg after the next one's start): leg 1 -> 2.
    expect([p[lastBright].x, p[lastBright].z]).toEqual([20, 20]);
    // The vertex the colour changes at is doubled, so the join is sharp.
    expect(p[lastBright + 1]).toMatchObject({ x: 20, z: 20, bright: 0 });
    // Dim runs on: leg 2 -> 3, leg 3 -> 0, then the start of leg 0 -> 1 up to the character.
    const dim = p.slice(lastBright + 1);
    expect(dim.every((q) => q.bright === 0)).toBe(true);
    expect(dim.some((q) => q.x === 0 && q.z === 20)).toBe(true);
    expect(dim.some((q) => q.x === 0 && q.z === 0)).toBe(true);
    const end = p.at(-1)!;
    expect(end.x).toBeCloseTo(8, 3);
    expect(end.z).toBeCloseTo(0, 3); // the loop is closed
    // Every part of the loop is drawn: each ring corner appears.
    for (const c of ring) expect(p.some((q) => q.x === c.x && q.z === c.z)).toBe(true);
  });

  it('the strip has the fixed world width at every path vertex and floats RIBBON_LIFT_M over the ground', () => {
    const b = new RibbonBuffers();
    const v = buildRibbon(b, planned(ring), 1, flat({ groundY: () => 3 }), 8, 3, 0.2);
    expect(v).toBeGreaterThan(0);
    for (let i = 0; i < b.count; i++) {
      const o = i * 6;
      const w = Math.hypot(b.position[o] - b.position[o + 3], b.position[o + 2] - b.position[o + 5]);
      // 0.35 on a straight run; a right-angle corner's miter is wider, held to twice the width.
      expect(w).toBeGreaterThanOrEqual(RIBBON_WIDTH_M - 1e-4);
      expect(w).toBeLessThanOrEqual(RIBBON_WIDTH_M * 2 + 1e-4);
      expect(b.position[o + 1]).toBeCloseTo(3 + RIBBON_LIFT_M, 4);
      expect(b.position[o + 4]).toBeCloseTo(3 + RIBBON_LIFT_M, 4);
    }
    // Mid-leg, straight: exactly the width, and the two edges lie either side of the path.
    const mid = path(b).findIndex((q) => q.x >= 12 && q.x < 14 && q.z === 0);
    const o = mid * 6;
    expect(Math.hypot(b.position[o] - b.position[o + 3], b.position[o + 2] - b.position[o + 5])).toBeCloseTo(RIBBON_WIDTH_M, 4);
    expect((b.position[o + 2] + b.position[o + 5]) / 2).toBeCloseTo(0, 4);
  });

  it('colours: bright vertices are the bright colour, dim the dim colour', () => {
    const b = new RibbonBuffers();
    buildRibbon(b, planned(ring), 1, flat(), 8, 0, 0.2);
    // The bright colour is the ring's, colour-managed the way its material's is (golden values from THREE.Color(RIBBON_BRIGHT_HEX), pre-port).
    expect(RIBBON_BRIGHT_HEX).toBe(0x7fe9ff);
    expect([...RIBBON_BRIGHT_RGB]).toEqual([0.21223075740342195, 0.8148465722120952, 1]);
    expect(RIBBON_BRIGHT_RGB[0]).toBeLessThan(0.498); // linear, not the sRGB triple
    for (let i = 0; i < b.count; i++) {
      const want = b.bright[i] ? RIBBON_BRIGHT_RGB : RIBBON_DIM_RGB;
      for (const k of [0, 3]) for (let c = 0; c < 3; c++) expect(b.color[i * 6 + k + c]).toBeCloseTo(want[c], 5);
    }
    expect(b.bright.subarray(0, b.count).some((x) => x === 1)).toBe(true);
    expect(b.bright.subarray(0, b.count).some((x) => x === 0)).toBe(true);
  });

  it('outdoor heights follow the terrain at every sample; the feet\'s own height is kept', () => {
    const b = new RibbonBuffers();
    buildRibbon(b, planned(ring), 1, flat({ groundY: (x) => x / 10 }), 8, 5, 0.2);
    const p = path(b);
    expect(p[0].y).toBeCloseTo(5 + RIBBON_LIFT_M, 4);
    for (const q of p.slice(2)) expect(q.y).toBeCloseTo(q.x / 10 + RIBBON_LIFT_M, 3);
  });

  it('a dungeon route is placed in the stream-offset local frame, on its own floors', () => {
    const pts = [P(192 + 10, 192 * 2 + 10, -6), P(192 + 30, 192 * 2 + 10, -6), P(192 + 30, 192 * 2 + 30, -6)];
    const pl = new RoutePathPlanner();
    pl.sync(pts, LB, () => ({ lbX: 192, lbY: 384, deps: { cellAt: () => 1, route: () => null } }));
    pl.step(1, 1000);
    const b = new RibbonBuffers();
    buildRibbon(b, pl, 1, flat({ inDungeon: true, lbX: 192, lbY: 384, offX: 100, offY: -50, groundY: () => { throw new Error('floors are known'); } }), -90, -6, 60);
    const xs = path(b).map((q) => q.x), zs = path(b).map((q) => q.z);
    expect(xs).toContain(10 - 100);
    expect(zs).toContain(10 + 50);
    for (const q of path(b)) expect(q.y).toBeCloseTo(-6 + RIBBON_LIFT_M, 4);
  });

  it('never lets a NaN reach a buffer: a non-finite point, ground, or feet', () => {
    const b = new RibbonBuffers();
    const bad = [P(0, 0), P(Number.NaN, 5), P(20, 20), P(0, 20)];
    buildRibbon(b, planned(bad), 1, flat({ groundY: () => Number.NaN }), 8, 0, 0.2);
    for (const a of [b.position, b.color]) expect(a.every(Number.isFinite)).toBe(true);
    expect(buildRibbon(b, planned(ring), 1, flat(), Number.NaN, 0, 0)).toBe(0);
    expect(buildRibbon(b, planned(ring), Number.NaN, flat({ groundY: () => 0, feetY: 4 }), 8, 4, 0.2)).toBeGreaterThan(0);
    for (const a of [b.position, b.color]) expect(a.every(Number.isFinite)).toBe(true);
    expect(b.position.subarray(0, b.count * 6).some((x) => Number.isNaN(x))).toBe(false);
  });

  it('fewer than two points, or no legs, draw nothing', () => {
    const b = new RibbonBuffers();
    expect(buildRibbon(b, planned([P(1, 1)]), 0, flat(), 0, 0, 0)).toBe(0);
    expect(buildRibbon(b, planned([]), 0, flat(), 0, 0, 0)).toBe(0);
    expect(b.count).toBe(0);
  });

  it('an unplanned leg (a dungeon still planning) is a straight run to the next point and nothing past it', () => {
    const pl = new RoutePathPlanner();
    const pts = [P(192 + 2, 384 + 8, 0), P(192 + 18, 384 + 18, 0), P(192 + 12, 384 + 2, 0)];
    pl.sync(pts, LB, () => ({ lbX: 192, lbY: 384, deps: { cellAt: () => 1, route: () => null } }));
    const b = new RibbonBuffers();
    const ctx = flat({ inDungeon: true, lbX: 192, lbY: 384 });
    buildRibbon(b, pl, 1, ctx, 3, 0, 9);
    expect(b.count).toBe(2);
    expect([b.px[1], b.pz[1]]).toEqual([18, 18]); // point 1, render frame
    pl.step(1, 1000);
    buildRibbon(b, pl, 1, ctx, 3, 0, 9);
    expect(b.count).toBeGreaterThan(4);
  });

  it('a second build overwrites the first in the same buffers, and constructs no typed array or buffer (a build allocates none)', () => {
    const b = new RibbonBuffers();
    const pl = planned(ring);
    const v1 = buildRibbon(b, pl, 1, flat(), 8, 0, 0.2);
    const snap = Array.from(b.position.subarray(0, v1 * 3));
    const names = ['Float32Array', 'Float64Array', 'Uint8Array', 'Uint16Array', 'Int32Array', 'ArrayBuffer'] as const;
    const g = globalThis as unknown as Record<string, unknown>;
    const originals = names.map((n) => g[n]);
    let made = 0;
    names.forEach((n, i) => { g[n] = new Proxy(originals[i] as new (...a: unknown[]) => object, { construct(t, args) { made++; return Reflect.construct(t, args); } }); });
    let v2 = 0;
    try { for (let k = 0; k < 50; k++) v2 = buildRibbon(b, pl, 3, flat(), 0, 0, 12); } finally { names.forEach((n, i) => { g[n] = originals[i]; }); }
    expect(made).toBe(0);
    expect(v2).toBeGreaterThan(0);
    expect(Array.from(b.position.subarray(0, v1 * 3))).not.toEqual(snap);
  });

  it('where the terrain is not known the line ends, instead of floating at the feet\'s height', () => {
    const b = new RibbonBuffers();
    // Terrain known only west of x = 12: the bright part runs from x 8 to point 1 (x 20), so it is cut at x 12.
    const v = buildRibbon(b, planned(ring), 1, flat({ groundY: (x) => (x < 12 ? 1 : null), feetY: 1 }), 8, 1, 0.2);
    expect(v).toBeGreaterThan(0);
    const p = path(b);
    expect(p.every((q) => q.x < 12 + 1e-6)).toBe(true);
    expect(p.every((q) => Math.abs(q.y - (1 + RIBBON_LIFT_M)) < 1e-4)).toBe(true);
    // No terrain anywhere: nothing is drawn (one vertex is no line).
    expect(buildRibbon(b, planned(ring), 1, flat({ groundY: () => null }), 8, 1, 0.2)).toBe(0);
  });

  it('the index buffer is two triangles per segment over (left, right) pairs', () => {
    const b = new RibbonBuffers();
    expect(Array.from(b.index.subarray(0, 12))).toEqual([0, 1, 2, 1, 3, 2, 2, 3, 4, 3, 5, 4]);
  });

  it('past the vertex cap the dim tail is cut and the bright part kept', () => {
    const big = Array.from({ length: 400 }, (_, i) => P(i * 40, (i % 2) * 40));
    const b = new RibbonBuffers();
    const v = buildRibbon(b, planned(big), 5, flat(), 5 * 40 - 3, 0, 40 * 0.9);
    expect(b.count).toBe(RIBBON_MAX_PATH_VERTS);
    expect(v).toBe(RIBBON_MAX_PATH_VERTS * 2);
    expect(b.bright[1]).toBe(1);
    expect(b.bright[0]).toBe(1);
    for (const a of [b.position, b.color]) expect(a.every(Number.isFinite)).toBe(true);
    expect(b.position.length).toBe(RIBBON_MAX_PATH_VERTS * 2 * 3);
  });
});

describe('updatePatrolRibbon (main.ts\'s wiring)', () => {
  afterEach(() => vi.restoreAllMocks());
  const HLB = 0x039d0000;
  const lbX = 0x03 * 192, lbY = 0x9d * 192;
  const pts = [P(lbX + 2, lbY + 8, 0), P(lbX + 18, lbY + 18, 0), P(lbX + 12, lbY + 2, 0)];
  const ctx = (): RouteRenderCtx => flat({ inDungeon: true, lbX, lbY, groundY: () => { throw new Error('floors are known'); } });
  const input = (over: Record<string, unknown> = {}) => ({
    route: pts, next: 1, inDungeon: true, dungeonCellId: HLB | 0x101, ctx: ctx(), feetX: 3, feetY: 0, feetZ: 9, graph: () => ell(), now: 0, ...over,
  });

  it('plans against the landblock key: a doorway crossing (a new cell id) keeps the planned legs; the ribbon is shown', () => {
    const pl = new RoutePathPlanner();
    const overlay = new PatrolMarkerOverlay(new MarkerRecord());
    const v = updatePatrolRibbon(pl, overlay, input(), 1000);
    expect(v).toBeGreaterThan(0);
    expect(overlay.ribbonIndexCount).toBe(((v >> 1) - 1) * 6);
    const legs = pl.legs;
    expect(legs.every((l) => l !== null)).toBe(true);
    updatePatrolRibbon(pl, overlay, input({ dungeonCellId: HLB | 0x105, now: 250 }), 1000);
    expect(pl.legs).toBe(legs);
    updatePatrolRibbon(pl, overlay, input({ dungeonCellId: 0x039e0101, now: 500 }), 1000);
    expect(pl.legs).not.toBe(legs);
    overlay.dispose();
  });

  it('feet are x, y(height), z in the render frame: the ribbon starts there', () => {
    const pl = new RoutePathPlanner();
    const overlay = new PatrolMarkerOverlay(new MarkerRecord());
    updatePatrolRibbon(pl, overlay, input({ feetX: 3, feetY: 0, feetZ: 9 }), 1000);
    const b = overlay.ribbonBuffers;
    expect([b.px[0], b.pz[0]]).toEqual([3, 9]);
    expect(b.py[0]).toBeCloseTo(RIBBON_LIFT_M, 4);
    overlay.dispose();
  });

  it('an incomplete graph is asked for once a GRAPH_RETRY_MS, and nothing past the next point is drawn meanwhile', () => {
    const pl = new RoutePathPlanner();
    const overlay = new PatrolMarkerOverlay(new MarkerRecord());
    let asked = 0;
    const slow = () => { asked++; return { ...ell(), complete: false } as CellGraph; };
    for (let t = 0; t < 4; t++) updatePatrolRibbon(pl, overlay, input({ graph: slow, now: t * 250 }), 1000);
    expect(asked).toBe(1);
    expect(overlay.ribbonBuffers.count).toBe(2);
    updatePatrolRibbon(pl, overlay, input({ graph: slow, now: GRAPH_RETRY_MS }), 1000);
    expect(asked).toBe(2);
    overlay.dispose();
  });

  it('outdoors the key is -1 whatever cell id main passes', () => {
    const pl = new RoutePathPlanner();
    const overlay = new PatrolMarkerOverlay(new MarkerRecord());
    const out = [P(0, 0), P(20, 0), P(20, 20)];
    const mk = (cell: number) => input({ route: out, inDungeon: false, dungeonCellId: cell, ctx: flat(), graph: () => { throw new Error('no graph outdoors'); } });
    updatePatrolRibbon(pl, overlay, mk(0x039d0101), 1000);
    const legs = pl.legs;
    updatePatrolRibbon(pl, overlay, mk(0x01020304), 1000);
    expect(pl.legs).toBe(legs);
    overlay.dispose();
  });
});

const HIVE = 0x039d0000;
describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('the hive tour on the cell DAT', () => {
  let hive: CellGraph;
  beforeAll(() => { hive = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), HIVE); });

  it('every leg between consecutive tour points starts and ends on them, is finite, and most follow doorways (more than two vertices)', () => {
    const startCell = (HIVE | 0x0100) >>> 0;
    const t = dungeonTour(hive, startCell, cellStandPoint(hive, startCell)!, []);
    if (!Array.isArray(t)) throw new Error(`refused: ${t.refused}`);
    const lbX = 0x03 * 192, lbY = 0x9d * 192;
    const pts = t.map((p) => P(p.x + lbX, p.y + lbY, p.z));
    const pl = new RoutePathPlanner();
    pl.sync(pts, HIVE, () => ({ lbX, lbY, deps: cellGraphLegDeps(hive) }));
    const t0 = performance.now();
    while (pl.step(0, 50)) { /* plan */ }
    const ms = performance.now() - t0;
    expect(pl.legs.every((l) => l !== null)).toBe(true);
    let chained = 0;
    pl.legs.forEach((l, i) => {
      const r = rows(l!);
      expect(r.flat().every(Number.isFinite)).toBe(true);
      expect(r[0]).toEqual([pts[i].x, pts[i].y, pts[i].z]);
      expect(r.at(-1)).toEqual([pts[(i + 1) % pts.length].x, pts[(i + 1) % pts.length].y, pts[(i + 1) % pts.length].z]);
      if (r.length > 2) chained++;
    });
    expect(chained).toBeGreaterThan(pts.length / 2);
    // Reported, not asserted tight: the whole tour planned in one go (the game spreads it over ticks).
    console.log(`hive tour: ${pts.length} legs planned in ${ms.toFixed(0)} ms`);
    // The whole-loop ribbon of a real tour fits the cap and stays finite.
    const b = new RibbonBuffers();
    const ctx = flat({ inDungeon: true, lbX, lbY, groundY: () => null, feetY: pts[0].y });
    buildRibbon(b, pl, 1, ctx, pts[0].x - lbX, pts[0].y, pts[0].z - lbY);
    expect(b.count).toBeGreaterThan(pts.length);
    expect(b.count).toBeLessThanOrEqual(RIBBON_MAX_PATH_VERTS);
    expect(b.position.every(Number.isFinite)).toBe(true);
  });
});
