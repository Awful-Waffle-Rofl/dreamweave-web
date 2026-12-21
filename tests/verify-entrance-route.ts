/**
 * Run 10's castle (2026-12-20, watched): after the portal drop 40 m south of the Castle of Baron Nuvillus the walk to the baron's room aimed
 * its first leg at an interior doorway 59 m off, behind the castle's front wall, and the search flooded the basin in front of the wall to
 * its 4000-point cap ("search none after 4001 points in 10.6 s"). The castle HAS an entrance (the gate house's outer arch) and the route
 * knew it, but cellPath treated the landscape as one open plane: the baron's room opens onto a terrace (an outside doorway 10 m up, reached by
 * a stair from the courtyard), and the doorway nearest the goal beat the gate in a straight-line cost. Now an outside doorway the landscape
 * end cannot walk to in a straight line (a wall of the landblock's cells or buildings across it) is not picked as the way in while another is
 * open; when no open doorway leads inside to the goal's own, the route goes in by an open one, through the rooms to another outside doorway
 * (the courtyard), and across the outside to the doorway the goal's rooms open from.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { type CellDoor, type CellGraph, type FloorPoly, type WallSeg, doorstep, doorwayOpenFrom, doorwaysFaceApart, findRoute, findRouteViaOutside, loadCellGraph, outdoorBlocked, walkFeasible, walkStats, wallSeg, VIA_WALK_BUDGET } from '../packages/renderer/src/agent/cellPath.ts';
import { TerrainCollision } from '@ac/shared';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { pinEntranceGrid } from './_harness/entrance-grid.ts';
import { dungeonNav } from './_harness/dungeonNav.js';
import { planPath } from '../packages/renderer/src/agent/navPlanner.ts';

const v = (x: number, y: number, z = 0) => ({ x, y, z });

describe('wallSeg: a steep polygon seen from above', () => {
  it('a vertical wall polygon is a segment along its width with its height span; a floor, a ramp and a sliver are none', () => {
    const wall = [v(0, 5, 0), v(4, 5, 0), v(4, 5, 3), v(0, 5, 3)];
    const w = wallSeg(wall, v(0, 1, 0))!;
    expect(Math.min(w.x0, w.x1)).toBeCloseTo(0);
    expect(Math.max(w.x0, w.x1)).toBeCloseTo(4);
    expect(w.y0).toBeCloseTo(5);
    expect(w.y1).toBeCloseTo(5);
    expect([w.zMin, w.zMax]).toEqual([0, 3]);
    expect(wallSeg(wall, v(0, 0, 1))).toBeNull();
    expect(wallSeg(wall, v(0, 0.8, 0.6))).toBeNull();
    expect(wallSeg([v(0, 5, 0), v(0.01, 5, 0), v(0.01, 5, 3), v(0, 5, 3)], v(0, 1, 0))).toBeNull();
  });
});

/**
 * A gate house with a courtyard behind it and a goal room up on a terrace, landblock frame, y north (the gate on the axis x -14):
 *   gate cell A (centre (-14, 4)): outer arch EA at y 0 on the landscape (south side)
 *   passage cell B (centre (-14, 12)): door to A at y 8, inner arch EB at y 16 onto the courtyard (north side)
 *   goal room G (centre (14, 20), floor 5): its only door EG at x 12, onto a terrace 5 m up, 24 m off the gate's axis. No door joins G to A or B.
 * The front wall at y -1 runs from x -40 to 40 with the gate's 3 m gap, so a body at x 10 south of it cannot walk to the terrace within the planner's box. `joined`: a door from the gate cell A into the goal room G as well.
 */
function castle(withWalls: boolean, joined = false, o: { contacts?: boolean; tunnel?: boolean; extraWalls?: WallSeg[]; contactAt?: { x: number; y: number; z: number }; raised?: number; terrain?: boolean } = {}): CellGraph {
  const A = 0x12340100, B = 0x12340101, G = 0x12340102;
  // tunnel: the gate house is ONE cell, an arch on each side (A's inner arch EB, no B).
  const door = (a: number, b: number, at: { x: number; y: number; z: number }, normal: { x: number; y: number; z: number }, extra: Partial<CellDoor> = {}): CellDoor =>
    ({ a, b, at, normal, height: 3, bottom: at.z - 1.5, half: 1.5, grounded: true, ...extra });
  const EA = door(A, 0xFFFF, v(-14, 0, 1.5), v(0, 1, 0));
  const EB = door(o.tunnel ? A : B, 0xFFFF, v(-14, 16, 1.5), v(0, 1, 0));
  const EG = door(G, 0xFFFF, v(12, 18, 6.5), v(1, 0, 0), { bottom: 5 });
  // `raised`: that many more doorways onto the same terrace, all in the goal room.
  const EGs = [EG, ...Array.from({ length: o.raised ?? 0 }, (_, k) => door(G, 0xFFFF, v(12, 18.2 + 0.2 * k, 6.5), v(1, 0, 0), { bottom: 5 }))];
  const terrace: FloorPoly = { pts: [v(8, 15, 5), v(11, 15, 5), v(11, 21, 5), v(8, 21, 5)], n: v(0, 0, 1), d: 5 };
  return {
    landblock: 0x12340000,
    doors: new Map(o.tunnel ? [
      [A, [EA, EB]],
      [G, EGs],
    ] : [
      [A, [EA, door(A, B, v(-14, 8, 1.5), v(0, 1, 0)), ...(joined ? [door(A, G, v(6, 10, 5), v(1, 0, 0))] : [])]],
      [B, [EB, door(B, A, v(-14, 8, 1.5), v(0, 1, 0))]],
      [G, [...EGs, ...(joined ? [door(G, A, v(6, 10, 5), v(1, 0, 0))] : [])]],
    ]),
    centers: new Map(o.tunnel ? [[A, v(-14, 8)], [G, v(14, 20, 5)]] : [[A, v(-14, 4)], [B, v(-14, 12)], [G, v(14, 20, 5)]]),
    exitFloors: new Map(EGs.map((d) => [d, [terrace]] as [CellDoor, FloorPoly[]])),
    // Where the stair up to the terrace meets the ground: in the courtyard, 20 m from the inner arch's doorstep.
    ...(o.contacts === false ? {} : { exitContacts: new Map(EGs.map((d) => [d, [o.contactAt ?? v(6, 17.5, 0)]] as [CellDoor, { x: number; y: number; z: number }[]])) }),
    ...(withWalls ? { walls: [
      { x0: -40, y0: -1, x1: -15.5, y1: -1, zMin: 0, zMax: 4 },
      { x0: -12.5, y0: -1, x1: 40, y1: -1, zMin: 0, zMax: 4 },
      ...(o.extraWalls ?? []),
    ] } : {}),
    ...(o.terrain ? { terrain: { heights: new Array(81).fill(0), bx: 0, by: 0 } } : {}),
    complete: true,
  };
}

describe('outdoorBlocked: a wall across the walk over the landscape', () => {
  const g = castle(true);
  it('a line across the front wall is blocked; through the gate\'s gap, or ending short of the wall, is not', () => {
    expect(outdoorBlocked(g, v(10, -30), v(10.5, 18))).toBe(true);
    expect(outdoorBlocked(g, v(-14, -30), v(-14, -1.5))).toBe(false);
    expect(outdoorBlocked(g, v(-14, -30), v(-14, 17.5))).toBe(false);
  });
  it('a raised end (a terrace doorstep 6.5 m up) does not lift the line over the wall: the body walks the ground and climbs at the far end', () => {
    expect(outdoorBlocked(g, v(10, -30, 0), v(10.5, 18, 6.5))).toBe(true);
  });
  it('a wall that stops short of the body\'s height span, or one a lintel clears, is no wall', () => {
    expect(outdoorBlocked({ ...g, walls: [{ x0: -40, y0: -1, x1: 40, y1: -1, zMin: 0, zMax: 0.2 }] }, v(10, -30), v(10.5, 18))).toBe(false);
    expect(outdoorBlocked({ ...g, walls: [{ x0: -40, y0: -1, x1: 40, y1: -1, zMin: 2.5, zMax: 4 }] }, v(10, -30), v(10.5, 18))).toBe(false);
  });
});

describe('walkFeasible: the planner\'s own cost on a coarse grid', () => {
  pinEntranceGrid();
  const g = castle(true);
  it('open ground, a wall with its end close by, and no walls known are all feasible', () => {
    expect(walkFeasible({ ...g, walls: [] }, v(10, -30), v(10.5, 18))).toBe(true);
    expect(walkFeasible({ ...g, walls: [{ x0: 8, y0: -1, x1: 14, y1: -1, zMin: 0, zMax: 4 }] }, v(10, -30), v(10.5, 18))).toBe(true);
    expect(walkFeasible(g, v(-14, -30), v(-14, -1.5))).toBe(true);
  });
  it('a long wall whose only gap lies outside the planner\'s box is not: the planner would flood the basin before it', () => {
    expect(walkFeasible(g, v(10, -30), v(10.5, 18))).toBe(false);
  });
  it('a doorway is open from a place when the landscape reaches its doorstep (or, up a ramp, its foot)', () => {
    const exits = [...g.doors.values()].flat().filter((d) => d.b === 0xFFFF);
    const at = (c: number) => exits.find((d) => d.a === c)!;
    expect(doorwayOpenFrom(g, at(0x12340100), v(10, -30))).toBe(true);
    expect(doorwayOpenFrom(g, at(0x12340102), v(10, -30))).toBe(false);
    // Its surfaces meet the terrain at a foot the body can walk to: open, though the doorway is up on the terrace.
    const withFoot = { ...g, exitContacts: new Map([[at(0x12340102), [v(10.5, -20, 0)]]]) };
    expect(doorwayOpenFrom(withFoot, at(0x12340102), v(10, -30))).toBe(true);
  });
});

describe('a route from the landscape into a building goes in by the doorway the landscape can walk to', () => {
  pinEntranceGrid();
  const goal = v(14, 18, 5);
  const route = (g: CellGraph) => findRouteViaOutside(g, 0x12340001, v(10, -30, 0), 0x12340102, goal)!;
  const near = (p: { x: number; y: number }, x: number, y: number) => Math.hypot(p.x - x, p.y - y) < 0.1;

  it('with the front wall: the gate\'s doorstep first, then the gate with its plane, through the passage, across the courtyard, and in at the terrace', () => {
    const r = route(castle(true));
    expect(r).not.toBeNull();
    const gate = doorstep(castle(true), castle(true).doors.get(0x12340100)![0]);
    expect(near(r[0], gate.x, gate.y)).toBe(true);
    expect(near(r[1], -14, 0)).toBe(true);
    expect(r[1].plane).toBeDefined();
    expect(r[1].plane!.ny).toBeCloseTo(1);
    // The passage's inner doorway, then the courtyard doorstep (north of the inner arch), then the terrace doorstep, the terrace doorway, the goal.
    expect(r.findIndex((p) => near(p, -14, 17.5))).toBeGreaterThan(1);
    expect(r.findIndex((p) => near(p, 10.5, 18))).toBe(r.findIndex((p) => near(p, -14, 17.5)) + 1);
    expect(near(r[r.length - 1], goal.x, goal.y)).toBe(true);
    expect(r.some((p) => near(p, 12, 18) && p.plane)).toBe(true);
  });

  it('control, no walls known: the doorway nearest the goal is picked straight from the landscape (the route that led run 10 into the wall)', () => {
    const r = route(castle(false));
    expect(near(r[0], 10.5, 18)).toBe(true);
    expect(r.some((p) => near(p, -14, 0))).toBe(false);
  });

  it('with an inside way from the gate to the goal\'s room, the open gate is taken though the terrace doorway is nearer (no chain needed)', () => {
    const r = route(castle(true, true));
    expect(near(r[0], -14, -1.5)).toBe(true);
    expect(r.some((p) => near(p, 10.5, 18))).toBe(false);
    expect(near(r[r.length - 1], goal.x, goal.y)).toBe(true);
    // Control: with no wall known the same graph goes straight to the terrace doorway.
    expect(near(route(castle(false, true))[0], 10.5, 18)).toBe(true);
  });

  it('with the gate shut (a door the walk found locked) no open doorway is left, and the route falls back to the terrace doorway rather than none', () => {
    const g = castle(true);
    const shut = findRouteViaOutside(g, 0x12340001, v(10, -30, 0), 0x12340102, goal, { closed: [v(-14, 0, 1.5)] });
    expect(shut).not.toBeNull();
    // The documented fallback: the old route, to the doorway nearest the goal (the terrace's doorstep), not the chain through the gate.
    expect(near(shut![0], 10.5, 18)).toBe(true);
    expect(shut!.some((p) => near(p, -14, 0))).toBe(false);
  });
});

describe('the chain\'s raised doorway: reached by its stair\'s foot, not by a bare distance', () => {
  pinEntranceGrid();
  const goal = v(14, 18, 5);
  const route = (g: CellGraph) => findRouteViaOutside(g, 0x12340001, v(10, -30, 0), 0x12340102, goal)!;
  const near = (p: { x: number; y: number }, x: number, y: number) => Math.hypot(p.x - x, p.y - y) < 0.1;
  // A second wall across the courtyard, between the inner arch's doorstep (-14, 17.5) and the stair's foot (6, 17.5) and the terrace doorstep beyond it: 24 m off, within 30.
  const courtWall: WallSeg = { x0: -1.3, y0: 0, x1: -1.3, y1: 40, zMin: 0, zMax: 4 };

  it('the foot of the stair across the courtyard, no wall in the way: the chain goes through the gate, the courtyard and up', () => {
    const r = route(castle(true));
    expect(near(r[0], -14, -1.5)).toBe(true);
    expect(r.some((p) => near(p, 10.5, 18))).toBe(true);
  });

  it('a raised doorway within 30 m with a wall between it and the courtyard is not chained to: the old route stands (the walk flooded there in run 10)', () => {
    const r = route(castle(true, false, { extraWalls: [courtWall] }));
    expect(near(r[0], 10.5, 18)).toBe(true);
    expect(r.some((p) => near(p, -14, 0))).toBe(false);
  });

  it('a raised doorway with no stair foot known is judged by its doorstep: open ground to it chains, a wall in the way does not', () => {
    const open = route(castle(true, false, { contacts: false }));
    expect(near(open[0], -14, -1.5)).toBe(true);
    const walled = route(castle(true, false, { contacts: false, extraWalls: [courtWall] }));
    expect(near(walled[0], 10.5, 18)).toBe(true);
    expect(walled.some((p) => near(p, -14, 0))).toBe(false);
  });

  it('a gate house of ONE cell, an arch on each side, is a way through: in by the outer arch, out by the inner one, across the courtyard, up', () => {
    const r = route(castle(true, false, { tunnel: true }));
    expect(near(r[0], -14, -1.5)).toBe(true);
    expect(r[1].plane).toBeDefined();
    const inner = r.findIndex((p) => near(p, -14, 17.5));
    expect(inner).toBeGreaterThan(1);
    expect(near(r[inner + 1], 10.5, 18)).toBe(true);
    expect(near(r[r.length - 1], goal.x, goal.y)).toBe(true);
  });

  it('two doorways of one cell face apart when their doorsteps lie on opposite sides (a gate house\'s arches), not when they sit side by side', () => {
    const g = castle(true, false, { tunnel: true });
    const arches = g.doors.get(0x12340100)!;
    expect(doorwaysFaceApart(g, arches[0], arches[1])).toBe(true);
    const beside = { ...arches[1], at: v(-13, 0.5, 1.5) }; // the second arch beside the first, facing the same way
    expect(doorwaysFaceApart(g, arches[0], beside)).toBe(false);
  });
});

describe('walkFeasible: the budget is part of the contract', () => {
  pinEntranceGrid();
  // A wall along y -1 whose only gap is at x = `gap` (3 m wide); a body at (0, -30) wants to reach (gap, 10): the way is along the wall.
  const along = (gap: number): CellGraph => ({
    landblock: 0, doors: new Map(), complete: true,
    walls: [{ x0: -60, y0: -1, x1: gap - 1.5, y1: -1, zMin: 0, zMax: 4 }, { x0: gap + 1.5, y0: -1, x1: gap + 200, y1: -1, zMin: 0, zMax: 4 }],
  });
  it('a gap 40 m along the wall (about 200 expansions) is a way; one 60 m along (more than the budget) is not, though a bigger budget finds it', () => {
    expect(walkFeasible(along(40), v(0, -30), v(40, 10))).toBe(true);
    expect(walkStats.last).toBeLessThan(360);
    expect(walkFeasible(along(60), v(0, -30), v(60, 10))).toBe(false);
    expect(walkFeasible(along(60), v(0, -30), v(60, 10), { budget: 5000 })).toBe(true);
  });
  it('a detour above the budget closes the doorway; when it is the only one a body can walk to besides a far one, the route is still found (the fallback), by the nearer doorway', () => {
    // A building whose near doorway D1 sits behind the long wall (its gap 60 m along: the budget closes it) and whose far doorway D2 is open, but D2's way to the goal's room goes a
    // very long way round inside (through a cell 300 m off). The open way is more than 3 times the one through D1: D1 is taken (the budget's mistake).
    const W = 0x12340200, M = 0x12340201, X = 0x12340202;
    const door = (a: number, b: number, at: { x: number; y: number; z: number }, normal: { x: number; y: number; z: number }): CellDoor => ({ a, b, at, normal, height: 3, bottom: at.z - 1.5, half: 1.5, grounded: true });
    const D1 = door(X, 0xFFFF, v(60, 12, 1.5), v(0, 1, 0));
    const D2 = door(W, 0xFFFF, v(-30, 0, 1.5), v(0, 1, 0));
    const g: CellGraph = {
      ...along(60),
      doors: new Map([
        [W, [D2, door(W, M, v(-30, 3, 1.5), v(0, 1, 0))]],
        [M, [door(M, W, v(-30, 3, 1.5), v(0, 1, 0)), door(M, X, v(60, 300, 1.5), v(0, 1, 0))]],
        [X, [D1, door(X, M, v(60, 300, 1.5), v(0, 1, 0))]],
      ]),
      centers: new Map([[W, v(-30, 2)], [M, v(0, 150)], [X, v(60, 20)]]),
    };
    expect(walkFeasible(g, v(0, -30), doorstep(g, D1))).toBe(false); // the precondition: closed by the budget ...
    expect(walkFeasible(g, v(0, -30), doorstep(g, D1), { budget: 5000 })).toBe(true); // ... and only by it
    const r = findRouteViaOutside(g, 0x12340001, v(0, -30, 0), X, v(60, 20, 1.5))!;
    expect(r).not.toBeNull();
    const first = doorstep(g, D1);
    expect(Math.hypot(r[0].x - first.x, r[0].y - first.y)).toBeLessThan(0.1);
  });
});

describe('the planning cost: bucketed walls, kept answers, no search without a wall near', () => {
  pinEntranceGrid();
  const near = (p: { x: number; y: number }, x: number, y: number) => Math.hypot(p.x - x, p.y - y) < 0.1;
  it('the second of two identical routes asks walkFeasible less (the answers for starts away from walls are kept), and gives the same route', () => {
    const g = castle(true);
    const goal = v(14, 18, 5);
    walkStats.calls = 0;
    const one = findRouteViaOutside(g, 0x12340001, v(10, -30, 0), 0x12340102, goal)!;
    const first = walkStats.calls;
    expect(first).toBeGreaterThan(0);
    walkStats.calls = 0;
    const two = findRouteViaOutside(g, 0x12340001, v(10, -30, 0), 0x12340102, goal)!;
    expect(walkStats.calls).toBeLessThan(first);
    expect(two.map((p) => [p.x, p.y])).toEqual(one.map((p) => [p.x, p.y]));
  });
  it('a doorway\'s answer for a start away from any wall is kept for the start\'s 4 m square; one 20 m off is a new question', () => {
    const g = castle(true);
    const eg = g.doors.get(0x12340102)![0];
    doorwayOpenFrom(g, eg, v(10, -30, 0));
    walkStats.calls = 0;
    expect(doorwayOpenFrom(g, eg, v(10.5, -29, 0))).toBe(false);
    expect(walkStats.calls).toBe(0);
    doorwayOpenFrom(g, eg, v(-10, -50, 0));
    expect(walkStats.calls).toBeGreaterThan(0);
  });
  it('no wall in the box of the two ends and the planner\'s margin: yes at once, no expansion spent', () => {
    const g = castle(true);
    walkStats.last = -1;
    expect(walkFeasible(g, v(200, -30), v(200, 10))).toBe(true);
    expect(walkStats.last).toBe(0);
    expect(walkFeasible(g, v(10, -30), v(10.5, 18))).toBe(false);
    expect(walkStats.last).toBeGreaterThan(100);
  });
  it('a wall far from the body is found among many by the bucket grid as well as by a scan (the result is the unbucketed one)', () => {
    const many: WallSeg[] = [];
    for (let i = 0; i < 400; i++) many.push({ x0: 500 + i * 3, y0: 500, x1: 500 + i * 3 + 2, y1: 500, zMin: 0, zMax: 4 });
    const g = { ...castle(true), walls: [...many, { x0: -40, y0: -1, x1: 40, y1: -1, zMin: 0, zMax: 4 }] };
    expect(outdoorBlocked(g, v(10, -30), v(10.5, 18))).toBe(true);
    expect(outdoorBlocked(g, v(510, 480), v(510, 520))).toBe(true);
    expect(outdoorBlocked(g, v(10, -30), v(10, -10))).toBe(false);
  });
  it('the first route is the same with or without the kept answers and the quick skip (the castle\'s chain)', () => {
    const r = findRouteViaOutside(castle(true), 0x12340001, v(10, -30, 0), 0x12340102, v(14, 18, 5))!;
    expect(near(r[0], -14, -1.5)).toBe(true);
  });
});

describe('the planning ceiling: one call spends only so many walk-around expansions, then the route is the old one', () => {
  pinEntranceGrid();
  it('60 doorways behind a wall that each need a full search, and a last one that is open: the ceiling is hit before it and the old route (the nearest doorway through the wall) stands', () => {
    const X = 0x12340300, Y = 0x12340301;
    const door = (a: number, b: number, at: { x: number; y: number; z: number }, normal: { x: number; y: number; z: number }): CellDoor => ({ a, b, at, normal, height: 3, bottom: at.z - 1.5, half: 1.5, grounded: true });
    // The wall's only gap is 300 m west, outside any search's box: every doorway north of it is closed, each after a full search.
    const walls: WallSeg[] = [{ x0: -297, y0: -1, x1: 400, y1: -1, zMin: 0, zMax: 4 }, { x0: -400, y0: -1, x1: -303, y1: -1, zMin: 0, zMax: 4 }];
    const north: CellDoor[] = [];
    for (let i = 0; i < 60; i++) north.push(door(X, 0xFFFF, v(i, 12, 1.5), v(0, 1, 0)));
    const D0 = door(Y, 0xFFFF, v(-20, -5, 1.5), v(0, 1, 0)); // south of the wall, open from the start
    const g: CellGraph = {
      landblock: 0x12340000, complete: true, walls,
      doors: new Map([[X, [...north, door(X, Y, v(-20, -1.5, 1.5), v(0, 1, 0))]], [Y, [D0, door(Y, X, v(-20, -1.5, 1.5), v(0, 1, 0))]]]),
      centers: new Map([[X, v(30, 30)], [Y, v(-20, -3)]]),
    };
    const goal = v(30, 30, 1.5);
    walkStats.expanded = 0;
    const r = findRouteViaOutside(g, 0x12340001, v(0, -30, 0), X, goal)!;
    expect(r).not.toBeNull();
    // The old route: through a doorway on the north side of the wall (the nearest to the goal), not by the open one south of it.
    expect(r[0].y).toBeGreaterThan(5);
    expect(walkStats.expanded).toBeLessThanOrEqual(VIA_WALK_BUDGET + 400);
    expect(walkStats.expanded).toBeGreaterThan(VIA_WALK_BUDGET - 400);
    // The same call again, on the same graph (the answers worked out the first time are kept): the same route. A repeat that went further than
    // the first, because its kept answers cost it nothing, would turn a walk that re-plans round in the middle of its trip.
    const again = findRouteViaOutside(g, 0x12340001, v(0, -30, 0), X, goal)!;
    expect(again.map((p) => [p.x, p.y])).toEqual(r.map((p) => [p.x, p.y]));
    // Control: with the ceiling's worth of doorways fewer (30 of them) every one is searched and the open doorway south of the wall is the way.
    const g2: CellGraph = { ...g, doors: new Map([[X, [...north.slice(0, 20), door(X, Y, v(-20, -1.5, 1.5), v(0, 1, 0))]], [Y, [D0, door(Y, X, v(-20, -1.5, 1.5), v(0, 1, 0))]]]) };
    const r2 = findRouteViaOutside(g2, 0x12340001, v(0, -30, 0), X, goal)!;
    expect(r2[0].y).toBeLessThan(-5);
  });
});

describe('the ceiling reaches the chain\'s checks too, and a repeat of a call meets the same ceiling', () => {
  const goal = v(14, 18, 5);
  const wall: WallSeg = { x0: -1.3, y0: 0, x1: -1.3, y1: 40, zMin: 0, zMax: 4 };
  it('a chain with many raised doorways to check stays within the ceiling (plus one search), and returns the best so far: the old route', () => {
    const g = castle(true, false, { extraWalls: [wall], raised: 18 });
    walkStats.expanded = 0;
    const r = findRouteViaOutside(g, 0x12340001, v(10, -30, 0), 0x12340102, goal)!;
    expect(r).not.toBeNull();
    expect(walkStats.expanded).toBeLessThanOrEqual(VIA_WALK_BUDGET + 400);
    expect(Math.hypot(r[0].x - 10.5, r[0].y - 18)).toBeLessThan(0.1);
  });
  it('the same call twice on one graph gives the same route and the second charges what the first spent', () => {
    for (const raised of [10, 18, 30]) {
      const g = castle(true, false, { extraWalls: [wall], raised });
      const one = findRouteViaOutside(g, 0x12340001, v(10, -30, 0), 0x12340102, goal)!;
      const two = findRouteViaOutside(g, 0x12340001, v(10, -30, 0), 0x12340102, goal)!;
      expect(two.map((p) => [p.x, p.y]), `raised ${raised}`).toEqual(one.map((p) => [p.x, p.y]));
    }
  });
});

describe('the kept answers are not shared across a wall, and a start off the landblock is not read from the edge', () => {
  pinEntranceGrid();
  const exitAt8 = (): CellDoor => ({ a: 0x12340400, b: 0xFFFF, at: v(9.5, 0, 1.5), normal: v(1, 0, 0), height: 3, bottom: 0, half: 1.5, grounded: true });
  it('two starts in one 4 m square with a wall between them: the answer for each is its own, whichever is asked first', () => {
    const wall: WallSeg = { x0: 0, y0: -40, x1: 0, y1: 40, zMin: 0, zMax: 4 };
    const mk = (): CellGraph => ({ landblock: 0x12340000, doors: new Map(), centers: new Map([[0x12340400, v(12, 0)]]), walls: [wall], complete: true });
    for (const westFirst of [true, false]) {
      const g = mk();
      const e = exitAt8();
      const west = v(-1.5, 0, 0), east = v(1.5, 0, 0);
      const answers = westFirst ? [doorwayOpenFrom(g, e, west), doorwayOpenFrom(g, e, east)] : [doorwayOpenFrom(g, e, east), doorwayOpenFrom(g, e, west)];
      expect(westFirst ? answers : answers.reverse()).toEqual([false, true]);
    }
  });
  it('a start in the block over (y -39), whose ground is 10 m under the edge it would be read from, still meets the wall standing on the ground ahead', () => {
    const g: CellGraph = { landblock: 0x12340000, doors: new Map(), complete: true, terrain: { heights: new Array(81).fill(10), bx: 0, by: 0 }, walls: [{ x0: -50, y0: 20, x1: 50, y1: 20, zMin: 10, zMax: 14 }] };
    expect(outdoorBlocked(g, v(5, -39, 0), v(5, 60, 10))).toBe(true);
  });
});

describe('a start off the landblock stands on the ground: a raised doorstep at the other end does not lift the band', () => {
  pinEntranceGrid();
  const near = (p: { x: number; y: number }, x: number, y: number) => Math.hypot(p.x - x, p.y - y) < 0.1;
  const flat = { heights: new Array(81).fill(0), bx: 0, by: 0 };
  it('a ground wall between an off-block start and a doorstep 8 m up still blocks the line', () => {
    const g: CellGraph = { landblock: 0x12340000, doors: new Map(), complete: true, terrain: flat, walls: [{ x0: -50, y0: 20, x1: 50, y1: 20, zMin: 0, zMax: 4 }] };
    expect(outdoorBlocked(g, v(10, -40, 0), v(10, 60, 8))).toBe(true);
    // Control: the same start in the block (y 5): the same answer, so the off-block end is read as the in-block one would be.
    expect(outdoorBlocked(g, v(10, 5, 0), v(10, 60, 8))).toBe(true);
  });
  it('the route from an off-block start to a raised terrace doorway (no stair foot known) still goes in by the gate, with terrain in the graph', () => {
    const r = findRouteViaOutside(castle(true, false, { terrain: true, contacts: false }), 0x12340001, v(10, -30, 0), 0x12340102, v(14, 18, 5))!;
    expect(near(r[0], -14, -1.5)).toBe(true);
    expect(r.some((p) => near(p, 10.5, 18))).toBe(true);
  });
});

describe('one meter for all the passes of a route, and a ceiling the walls-aware route fits under', () => {
  pinEntranceGrid();
  it('a goal behind a low door (the first pass, body-sized openings only, finds nothing) from a start beside a wall (nothing kept): all passes together stay within the ceiling', () => {
    const X = 0x12340300, Z = 0x12340302;
    const door = (a: number, b: number, at: { x: number; y: number; z: number }, normal: { x: number; y: number; z: number }, extra: Partial<CellDoor> = {}): CellDoor => ({ a, b, at, normal, height: 3, bottom: at.z - 1.5, half: 1.5, grounded: true, ...extra });
    const walls: WallSeg[] = [{ x0: -297, y0: -1, x1: 400, y1: -1, zMin: 0, zMax: 4 }, { x0: -400, y0: -1, x1: -303, y1: -1, zMin: 0, zMax: 4 }];
    const north: CellDoor[] = [];
    for (let i = 0; i < 100; i++) north.push(door(X, 0xFFFF, v(i, 12, 1.5), v(0, 1, 0)));
    const low = (a: number, b: number) => door(a, b, v(30, 40, 0.8), v(0, 1, 0), { height: 0.8, bottom: 0 });
    const g: CellGraph = { landblock: 0x12340000, complete: true, walls, doors: new Map([[X, [...north, low(X, Z)]], [Z, [low(Z, X)]]]), centers: new Map([[X, v(30, 30)], [Z, v(30, 50)]]) };
    walkStats.expanded = 0;
    const r = findRouteViaOutside(g, 0x12340001, v(0, -3, 0), Z, v(30, 50, 1.5));
    expect(r).not.toBeNull();
    expect(walkStats.expanded).toBeLessThanOrEqual(VIA_WALK_BUDGET + 400);
    expect(walkStats.expanded).toBeGreaterThan(VIA_WALK_BUDGET - 400);
  });
});

describe('the wall band follows the ground', () => {
  // A hillside rising 0.5 m per m east; a wall at x 20 stands on the ground there (zMin 10, zMax 14), 2 m of it above the body's reach from the lower end's height.
  const hill = { heights: Array.from({ length: 81 }, (_, i) => 12 * Math.floor(i / 9)), bx: 0, by: 0 };
  const g: CellGraph = { landblock: 0, doors: new Map(), complete: true, terrain: hill, walls: [{ x0: 20, y0: -50, x1: 20, y1: 50, zMin: 10, zMax: 14 }] };
  it('a body walking the hillside from x 0 to x 30 meets the wall where it stands (its feet at the ground there), not where the lower end\'s height would put it', () => {
    expect(outdoorBlocked(g, v(0, 0, 0), v(30, 0, 15))).toBe(true);
    // Control: the same wall without terrain in the graph is read from the lower end's feet, 10 m under it: no wall.
    expect(outdoorBlocked({ ...g, terrain: undefined }, v(0, 0, 0), v(30, 0, 15))).toBe(false);
  });
  it('a body on the ground walking to a doorstep up a stair (its end 6 m above the terrain) still walks the ground', () => {
    const flat: CellGraph = { ...g, terrain: { heights: new Array(81).fill(0), bx: 0, by: 0 }, walls: [{ x0: 20, y0: -50, x1: 20, y1: 50, zMin: 0, zMax: 3 }] };
    expect(outdoorBlocked(flat, v(0, 0, 0), v(30, 0, 6))).toBe(true);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('the Castle of Baron Nuvillus (landblock 0xDF61), run 10 (2026-12-20)', () => {
  pinEntranceGrid();
  const OX = 0xdf * 192, OY = 0x61 * 192;
  // The portal drop's spot (landblock 0xDF60, 40 m south of the castle's landblock), in the castle landblock's frame; the baron's room.
  const drop = { x: 42887.2 - OX, y: 18584.8 - OY, z: 16.7 };
  const baron = { x: 42908.35 - OX, y: 18642.07 - OY, z: 28 };
  let g: CellGraph;
  beforeAll(() => {
    const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) as unknown as { landDefs?: { landHeightTable?: ArrayLike<number> }; landHeightTable?: ArrayLike<number> };
    g = loadCellGraph(cell, portal, 0xdf610000, { landHeightTable: region.landDefs?.landHeightTable ?? region.landHeightTable });
  }, 300_000);

  it('reads the castle\'s walls from its cells and its buildings', () => {
    // 266 from the cells' own polygons, 485 from the buildings' models: both are read.
    expect(g.walls!.length).toBeGreaterThan(700);
    // The terrain it was read with is kept (the walls' height band is measured from it): flat at 18 m in front of the castle.
    expect(g.terrain, 'terrain kept on the graph').toBeDefined();
    expect(TerrainCollision.sampleHeight(g.terrain!.heights, drop.x, drop.y, g.terrain!.bx, g.terrain!.by)).toBeCloseTo(18, 0);
  });

  it('the way to the baron\'s room starts at the gate: its doorstep, then the gate with its plane (not the room\'s own terrace doorway behind the front wall)', () => {
    const r = findRouteViaOutside(g, 0xdf610001, drop, 0xdf610120, baron, { maxDrop: 12, jumpAcross: 3 })!;
    expect(r).not.toBeNull();
    const at = (p: { x: number; y: number }) => `(${(p.x + OX).toFixed(1)}, ${(p.y + OY).toFixed(1)})`;
    // The gate house's outer arch, 0xDF610123, at (42903.0, 18626.0): its doorstep 1.5 m south of it.
    expect(Math.hypot(r[0].x + OX - 42903.0, r[0].y + OY - 18624.5), at(r[0])).toBeLessThan(0.6);
    expect(r[1].plane, at(r[1])).toBeDefined();
    expect(Math.hypot(r[1].x + OX - 42903.0, r[1].y + OY - 18626.0), at(r[1])).toBeLessThan(0.6);
    expect(Math.hypot(r[r.length - 1].x - baron.x, r[r.length - 1].y - baron.y)).toBeLessThan(0.5);
  });

  it('the old first aim (the terrace doorway behind the wall) is not open from the drop, the gate is', () => {
    const exits = [...g.doors.values()].flat().filter((d) => d.b === 0xFFFF);
    const gate = exits.find((d) => d.a === 0xdf610123)!;
    const terrace = exits.find((d) => d.a === 0xdf610118)!;
    expect(doorwayOpenFrom(g, gate, drop)).toBe(true);
    expect(doorwayOpenFrom(g, terrace, drop)).toBe(false);
  });

  // Every room of the castle, planned from the run-10 drop. Invariants over the graph's own data (no coordinates, no snapshot of an earlier head's routes):
  // the walls never take a route away that the no-walls plan had; the first aim is never the doorstep of an outside doorway the walls close from the drop
  // (the failure that run 10 died on) unless no way in is open (the room's own doorways are all behind walls: the plan is then the no-walls one); and one
  // planning call stays within the ceiling.
  const opts = { maxDrop: 12, jumpAcross: 3 };
  const rooms = (): number[] => [...g.centers!.keys()].filter((c) => (c & 0xffff) >= 0x100).sort((a, b) => a - b);
  const closedFromDrop = (): CellDoor[] => {
    const gq = { ...g };
    return [...g.doors.values()].flat().filter((d) => d.b === 0xFFFF && !doorwayOpenFrom(gq, d, drop));
  };
  const aimsAt = (p: { x: number; y: number }, d: CellDoor): boolean => { const s = doorstep(g, d); return Math.hypot(p.x - s.x, p.y - s.y) < 0.05; };

  it('every room: a route wherever the no-walls plan has one, a first aim that is not a closed doorway\'s doorstep, and one planning call within the ceiling', () => {
    expect(rooms().length).toBe(61);
    const closed = closedFromDrop();
    const exits = [...g.doors.values()].flat().filter((d) => d.b === 0xFFFF);
    expect(closed.length, 'the walls close some outside doorway from the drop').toBeGreaterThan(0);
    const bad: string[] = [];
    for (const cell of rooms()) {
      const goal = g.centers!.get(cell)!;
      walkStats.expanded = 0;
      const r = findRouteViaOutside({ ...g }, 0xdf610001, drop, cell, goal, opts);
      expect(walkStats.expanded).toBeLessThanOrEqual(VIA_WALK_BUDGET + 400);
      const plain = findRouteViaOutside({ ...g, walls: undefined }, 0xdf610001, drop, cell, goal, opts);
      if (plain && !r) bad.push(`0x${cell.toString(16)}: no route, but the no-walls plan has one`);
      if (r && closed.some((d) => aimsAt(r[0], d))) {
        // Only where nothing is open to go in by: no open outside doorway has an inside way to the room, and the plan is the no-walls one.
        const openWay = exits.some((e) => !closed.includes(e) && findRoute(g, e.a, e.at, cell, goal));
        const sameAsPlain = !!plain && Math.hypot(plain[0].x - r[0].x, plain[0].y - r[0].y) < 0.05;
        if (openWay || !sameAsPlain) bad.push(`0x${cell.toString(16)}: first aim ${r[0].x.toFixed(1)},${r[0].y.toFixed(1)} is a closed doorway's doorstep (open way ${openWay}, as no-walls ${sameAsPlain})`);
      }
    }
    expect(bad).toEqual([]);
  }, 120_000);

  it('the baron\'s room goes in by the gate; the four rooms the no-walls plan sent at a closed doorway (0x104, 0x110, 0x111, 0x112) do not', () => {
    const closed = closedFromDrop();
    const baron = findRouteViaOutside({ ...g }, 0xdf610001, drop, 0xdf610120, g.centers!.get(0xdf610120)!, opts)!;
    expect(Math.hypot(baron[0].x + OX - 42903.0, baron[0].y + OY - 18624.5)).toBeLessThan(0.6);
    for (const c of [0xdf610104, 0xdf610110, 0xdf610111, 0xdf610112]) {
      const goal = g.centers!.get(c)!;
      const r = findRouteViaOutside({ ...g }, 0xdf610001, drop, c, goal, opts)!;
      const plain = findRouteViaOutside({ ...g, walls: undefined }, 0xdf610001, drop, c, goal, opts)!;
      expect(r, `0x${c.toString(16)}`).not.toBeNull();
      // Control: with the walls switched off the plan does aim at a closed doorway; with them it does not.
      expect(closed.some((d) => aimsAt(plain[0], d)), `0x${c.toString(16)} no-walls aim`).toBe(true);
      expect(closed.some((d) => aimsAt(r[0], d)), `0x${c.toString(16)} aim`).toBe(false);
    }
  }, 120_000);

  it('a real PathSearch from the drop to the gate\'s doorstep finds it well under the 4000-point cap; the old first aim still hits it (control)', async () => {
    const dn = await dungeonNav(0xdf610000, { statics: true, surface: true, neighbours: [0xdf600000] });
    const start = { x: 42887.2, y: 18584.8, z: 16.7 };
    const gate = planPath(dn.probe, start, { x: 42903.0, y: 18624.5, z: 18 }, { maxNodes: 4000, margin: 12 });
    expect(gate.status, JSON.stringify({ expanded: gate.expanded })).toBe('found');
    expect(gate.expanded).toBeLessThan(2500);
    const old = planPath(dn.probe, start, { x: 42903.2, y: 18642.0, z: 28 }, { maxNodes: 4000, margin: 12 });
    expect(old.status).not.toBe('found');
    expect(old.expanded).toBeGreaterThanOrEqual(4000);
  }, 180_000);
});

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('the planning cost on a town with many doorways (Arwic, landblock 0xC6A9: 70 outside doorways, 4249 walls)', () => {
  // The grid's determinism: in the geo state the first round is cold (its queries meet the work cap and fall back) and the second is warm, so the rounds may differ by
  // design; verify-entrance-geo.ts holds the geo state's side of this (the same town, the cap lifted).
  pinEntranceGrid();
  it('no route spends more walk-around expansions than one planning call is allowed (the ceiling), and a second round of the same calls gives the same routes', () => {
    const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) as unknown as { landDefs?: { landHeightTable?: ArrayLike<number> }; landHeightTable?: ArrayLike<number> };
    const LB = 0xC6A90000;
    const g = loadCellGraph(cell, portal, LB, { landHeightTable: region.landDefs?.landHeightTable ?? region.landHeightTable });
    const exits = [...g.doors.values()].flat().filter((d) => d.b === 0xFFFF);
    expect(exits.length).toBeGreaterThan(50);
    // 60 m straight out from doorway 0, to the rooms of the first 13 cells that have an outside doorway.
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
    const first = routes();
    expect(worst, `worst ${worst}`).toBeLessThanOrEqual(VIA_WALK_BUDGET + 400);
    // The same calls again on the same graph (answers kept, each charged what it cost): the same routes.
    expect(routes()).toEqual(first);
  }, 120_000);
});
