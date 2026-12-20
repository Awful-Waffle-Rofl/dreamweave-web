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
import { type CellDoor, type CellGraph, type FloorPoly, doorstep, doorwayOpenFrom, findRouteViaOutside, loadCellGraph, outdoorBlocked, walkFeasible, wallSeg } from '../packages/renderer/src/agent/cellPath.ts';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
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
function castle(withWalls: boolean, joined = false): CellGraph {
  const A = 0x12340100, B = 0x12340101, G = 0x12340102;
  const door = (a: number, b: number, at: { x: number; y: number; z: number }, normal: { x: number; y: number; z: number }, extra: Partial<CellDoor> = {}): CellDoor =>
    ({ a, b, at, normal, height: 3, bottom: at.z - 1.5, half: 1.5, grounded: true, ...extra });
  const EA = door(A, 0xFFFF, v(-14, 0, 1.5), v(0, 1, 0));
  const EB = door(B, 0xFFFF, v(-14, 16, 1.5), v(0, 1, 0));
  const EG = door(G, 0xFFFF, v(12, 18, 6.5), v(1, 0, 0), { bottom: 5 });
  const terrace: FloorPoly = { pts: [v(8, 15, 5), v(11, 15, 5), v(11, 21, 5), v(8, 21, 5)], n: v(0, 0, 1), d: 5 };
  return {
    landblock: 0x12340000,
    doors: new Map([
      [A, [EA, door(A, B, v(-14, 8, 1.5), v(0, 1, 0)), ...(joined ? [door(A, G, v(6, 10, 5), v(1, 0, 0))] : [])]],
      [B, [EB, door(B, A, v(-14, 8, 1.5), v(0, 1, 0))]],
      [G, [EG, ...(joined ? [door(G, A, v(6, 10, 5), v(1, 0, 0))] : [])]],
    ]),
    centers: new Map([[A, v(-14, 4)], [B, v(-14, 12)], [G, v(14, 20, 5)]]),
    exitFloors: new Map([[EG, [terrace]]]),
    ...(withWalls ? { walls: [
      { x0: -40, y0: -1, x1: -15.5, y1: -1, zMin: 0, zMax: 4 },
      { x0: -12.5, y0: -1, x1: 40, y1: -1, zMin: 0, zMax: 4 },
    ] } : {}),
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
  });
});

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('the Castle of Baron Nuvillus (landblock 0xDF61), run 10 (2026-12-20)', () => {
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
