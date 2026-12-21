/**
 * navGeom (GeoPlan W1/W2): the obstacle set and the visibility query, on synthetic layouts. Clocks are simulated, nothing waits.
 * The real-map side is tests/verify-nav-geom-dats.ts.
 */
import { describe, expect, it } from 'vitest';
import { TerrainCollision } from '@ac/shared';
import { WALK_STEP_UP_M, floorDropEdges, inBand, type CellDoor, type CellGraph, type FloorPoly, type WallSeg } from '../packages/renderer/src/agent/cellPath.ts';
import { DOOR_OPEN_S } from '../packages/renderer/src/agent/navCost.ts';
import { BODY_RADIUS_M } from '../packages/renderer/src/agent/portalAvoid.ts';
import { DEFAULT_CLEARANCE_M, MIN_CLEARANCE_M, buildNavGeom, doorwayId, geoRoute, type DoorState, type V3 } from '../packages/renderer/src/agent/navGeom.ts';

const LB = 0x05050000;
const wall = (x0: number, y0: number, x1: number, y1: number, zMin = 0, zMax = 4): WallSeg => ({ x0, y0, x1, y1, zMin, zMax });
const graph = (landblock: number, p: Partial<CellGraph> = {}): CellGraph => ({ landblock, doors: new Map(), complete: true, ...p });
const v = (x: number, y: number, z = 0): V3 => ({ x, y, z });
/** A clock that moves 3 ms every time it is read. */
const fakeClock = (): (() => number) => { let t = 1000; return () => (t += 3); };
const OX = 5 * 192, OY = 5 * 192;
const R = BODY_RADIUS_M;
/** Measured 164 with the walls remembered per corner, 1489 without. */
const EDGE_TESTS_MAX = 600;

/** The nearest distance from (px, py) to segment (x0, y0)-(x1, y1). */
function toSeg(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const ex = x1 - x0, ey = y1 - y0, l2 = ex * ex + ey * ey;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - x0) * ex + (py - y0) * ey) / l2)) : 0;
  return Math.hypot(px - x0 - ex * t, py - y0 - ey * t);
}
/** The smallest distance between a polyline's segments and a wall list (sampled every 5 cm: the route's own legs). */
function polylineClearance(pts: V3[], walls: WallSeg[], ox: number, oy: number): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.05));
    for (let k = 0; k <= n; k++) {
      const x = a.x + ((b.x - a.x) * k) / n - ox, y = a.y + ((b.y - a.y) * k) / n - oy;
      for (const w of walls) best = Math.min(best, toSeg(x, y, w.x0, w.y0, w.x1, w.y1));
    }
  }
  return best;
}

/** A 60 m wall (x 30..90) along y 96 with a gate `gate` m wide centred at x 60. */
const gatedWall = (gate: number): WallSeg[] => [wall(30, 96, 60 - gate / 2, 96), wall(60 + gate / 2, 96, 90, 96)];
/** The same wall as the north side of a pen (x 30..90, y 60..96) with nothing else open: the gate is the only way out of it. */
const pen = (gate: number): WallSeg[] => [...gatedWall(gate), wall(30, 60, 30, 96), wall(90, 60, 90, 96), wall(30, 60, 90, 60)];

describe('a wall with one gate', () => {
  const walls = gatedWall(4);
  const geom = buildNavGeom([graph(LB, { walls })]);
  // Eight metres from the gate: the way through it is 36 m, the way round the wall's end 56.
  const q = { start: v(OX + 52, OY + 80), goal: v(OX + 52, OY + 112), now: fakeClock() };

  it('is routed through the gate in under 50 expansions', () => {
    const r = geoRoute(geom, q)!;
    expect(r).not.toBeNull();
    expect(r.expansions).toBeLessThan(50);
    expect(r.points[r.points.length - 1]).toEqual(q.goal);
    // The line from the start through every turn to the goal crosses the wall's line (y 96) inside the gate (x 58..62) and nowhere else.
    const line = [q.start, ...r.points];
    const crossings: number[] = [];
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1], b = line[i];
      if ((a.y - (OY + 96)) * (b.y - (OY + 96)) < 0) crossings.push(a.x + ((b.x - a.x) * (OY + 96 - a.y)) / (b.y - a.y) - OX);
    }
    expect(crossings).toHaveLength(1);
    expect(crossings[0]).toBeGreaterThan(58);
    expect(crossings[0]).toBeLessThan(62);
    expect(r.clearanceUsed).toBe(DEFAULT_CLEARANCE_M);
  });

  it('reads the injected clock twice (ms is the difference) and does not need to run in real time', () => {
    const r = geoRoute(geom, { ...q, now: fakeClock() })!;
    expect(r.ms).toBe(3);
  });

  it('turns no nearer a wall corner than the body radius plus the clearance, and no leg runs nearer a wall than that', () => {
    const r = geoRoute(geom, q)!;
    const need = R + r.clearanceUsed;
    const corners = walls.flatMap((w) => [[w.x0, w.y0], [w.x1, w.y1]]);
    const turns = r.points.slice(0, -1);
    expect(turns.length).toBeGreaterThan(0);
    for (const t of turns) {
      const d = Math.min(...corners.map(([cx, cy]) => Math.hypot(t.x - OX - cx, t.y - OY - cy)));
      expect(d).toBeGreaterThanOrEqual(need - 1e-6);
    }
    expect(polylineClearance([q.start, ...r.points], walls, OX, OY)).toBeGreaterThanOrEqual(need - 1e-6);
  });

  it('stops at the budget: no route within maxExpansions is null', () => {
    expect(geoRoute(geom, { ...q, maxExpansions: 1 })).toBeNull();
  });

  it('walks a straight line when nothing is in the way', () => {
    const r = geoRoute(geom, { start: v(OX + 35, OY + 60), goal: v(OX + 80, OY + 60), now: fakeClock() })!;
    expect(r.points).toEqual([v(OX + 80, OY + 60)]);
  });
});

describe('a long way round', () => {
  // A walled yard full of pillars whose only gate is on the far side: every outside corner is first tried against the yard's closed corners (all behind the wall),
  // so the search does as many failed edge tests as it has pairs unless a wall that stopped one edge into a corner is tried first for the next.
  const pillars: WallSeg[] = [];
  for (let i = 0; i < 6; i++) for (let j = 0; j < 4; j++) {
    const x = 40 + i * 8, y = 66 + j * 6;
    pillars.push(wall(x, y, x + 1, y), wall(x + 1, y, x + 1, y + 1), wall(x + 1, y + 1, x, y + 1), wall(x, y + 1, x, y));
  }
  const outside: WallSeg[] = [];
  for (let i = 0; i < 6; i++) for (let j = 0; j < 4; j++) {
    const x = 40 + i * 8, y = 104 + j * 6;
    outside.push(wall(x, y, x + 1, y), wall(x + 1, y, x + 1, y + 1), wall(x + 1, y + 1, x, y + 1), wall(x, y + 1, x, y));
  }
  const geom = buildNavGeom([graph(LB, { walls: [...pen(4), ...pillars, ...outside] })]);
  it('is found within a few thousand edge tests', () => {
    const r = geoRoute(geom, { start: v(OX + 34, OY + 62), goal: v(OX + 20, OY + 135), now: fakeClock() })!;
    expect(r).not.toBeNull();
    expect(r.edgeTests).toBeLessThan(EDGE_TESTS_MAX);
  });
});

describe('the work cap and the reasons for a null', () => {
  // A pen of pillars four metres apart with its gate on the far side: the search takes well over 32 expansions.
  const pillars: WallSeg[] = [];
  for (let i = 0; i < 13; i++) for (let j = 0; j < 8; j++) {
    const x = 36 + i * 4, y = 64 + j * 4;
    pillars.push(wall(x, y, x + 1, y), wall(x + 1, y, x + 1, y + 1), wall(x + 1, y + 1, x, y + 1), wall(x, y + 1, x, y));
  }
  const geom = buildNavGeom([graph(LB, { walls: [...pen(4), ...pillars] })]);
  const q = { start: v(OX + 34, OY + 62), goal: v(OX + 20, OY + 110) };
  /** A clock that moves `step` ms every time it is read. */
  const clock = (step: number): (() => number) => { let t = 0; return () => (t += step); };

  it('a query that runs past maxMs by its own clock is null with reason cap, and the same query finds its route without the cap', () => {
    const free = geoRoute(geom, { ...q, now: clock(1), maxMs: 1e9 })!;
    expect(free).not.toBeNull();
    expect(free.expansions).toBeGreaterThanOrEqual(32);
    const reasons: string[] = [];
    expect(geoRoute(geom, { ...q, now: clock(400), onNull: (r) => reasons.push(r) })).toBeNull();
    expect(reasons).toEqual(['cap']);
  });

  it('the cap defaults to 150 ms: a clock that moves 1 ms a read does not reach it', () => {
    expect(geoRoute(geom, { ...q, now: clock(1) })).not.toBeNull();
  });

  it('names the other two nulls: the expansion budget, and a pen with no gate', () => {
    const reasons: string[] = [];
    expect(geoRoute(geom, { ...q, now: clock(1), maxExpansions: 3, onNull: (r) => reasons.push(r) })).toBeNull();
    const shut = buildNavGeom([graph(LB, { walls: [...pen(0.2)] })]);
    expect(geoRoute(shut, { start: v(OX + 60, OY + 80), goal: v(OX + 60, OY + 112), now: clock(1), onNull: (r) => reasons.push(r) })).toBeNull();
    expect(reasons).toEqual(['budget', 'unreachable']);
  });
});

describe('caches that are kept per quantised band', () => {
  // Kerb walls 0.45 m high: in the body's band for feet at 0, not for feet at 0.1 unless the band is read at its quarter metre (0 for both).
  const kerbs = pen(4).map((w) => ({ ...w, zMin: 0, zMax: 0.45 }));
  const ask = (geom: ReturnType<typeof buildNavGeom>, z: number) => geoRoute(geom, { start: v(OX + 52, OY + 80, z), goal: v(OX + 52, OY + 112, z), now: fakeClock() });
  it('the answer to a query does not depend on which query came first', () => {
    const ab = buildNavGeom([graph(LB, { walls: kerbs })]);
    const a1 = ask(ab, 0.1), b1 = ask(ab, 0);
    const ba = buildNavGeom([graph(LB, { walls: kerbs })]);
    const b2 = ask(ba, 0), a2 = ask(ba, 0.1);
    expect(a1).not.toBeNull();
    expect(b1).not.toBeNull();
    expect(a1?.points).toEqual(a2?.points);
    expect(b1?.points).toEqual(b2?.points);
    expect(a1?.points.map((t) => [t.x, t.y])).toEqual(b1?.points.map((t) => [t.x, t.y]));
  });
});

describe('the cap inside the sealed-end pass', () => {
  it('a goal sealed in a box among hundreds of corners is a cap null when the clock runs out, and unreachable when it does not', () => {
    const pillars: WallSeg[] = [];
    for (let i = 0; i < 12; i++) for (let j = 0; j < 8; j++) {
      const x = 36 + i * 4, y = 64 + j * 4;
      pillars.push(wall(x, y, x + 1, y), wall(x + 1, y, x + 1, y + 1), wall(x + 1, y + 1, x, y + 1), wall(x, y + 1, x, y));
    }
    const box = [wall(100, 100, 104, 100), wall(104, 100, 104, 104), wall(104, 104, 100, 104), wall(100, 104, 100, 100)];
    const geom = buildNavGeom([graph(LB, { walls: [...pillars, ...box] })]);
    const q = { start: v(OX + 30, OY + 60), goal: v(OX + 102, OY + 102) };
    const clock = (): (() => number) => { let t = 0; return () => (t += 1); };
    const why: string[] = [];
    expect(geoRoute(geom, { ...q, now: clock(), maxMs: 2, onNull: (r) => why.push(r) })).toBeNull();
    expect(geoRoute(geom, { ...q, now: clock(), maxMs: 1e9, onNull: (r) => why.push(r) })).toBeNull();
    expect(why).toEqual(['cap', 'unreachable']);
  });
});

describe('graded clearance', () => {
  // A gate 1.3 m wide: under 2 x (radius + 0.3) = 1.56, over 2 x (radius + 0.05) = 1.06.
  const narrow = 1.3;
  const q = { start: v(OX + 45, OY + 78), goal: v(OX + 45, OY + 112), now: fakeClock() };
  it('the narrow gate is found only by the retry, at the minimal clearance', () => {
    expect(narrow).toBeLessThan(2 * (R + DEFAULT_CLEARANCE_M));
    expect(narrow).toBeGreaterThan(2 * (R + MIN_CLEARANCE_M));
    const geom = buildNavGeom([graph(LB, { walls: pen(narrow) })]);
    const r = geoRoute(geom, q)!;
    expect(r).not.toBeNull();
    expect(r.clearanceUsed).toBe(MIN_CLEARANCE_M);
    expect(polylineClearance([q.start, ...r.points], pen(narrow), OX, OY)).toBeGreaterThanOrEqual(R + MIN_CLEARANCE_M - 1e-6);
    // The control: a gate of 2 m takes the first, wider clearance.
    const wide = geoRoute(buildNavGeom([graph(LB, { walls: pen(2) })]), q)!;
    expect(wide.clearanceUsed).toBe(DEFAULT_CLEARANCE_M);
  });
  it('a gap narrower than the body is no route at either clearance', () => {
    expect(geoRoute(buildNavGeom([graph(LB, { walls: pen(0.8) })]), q)).toBeNull();
  });
  it('a query that names its clearance uses it first', () => {
    const geom = buildNavGeom([graph(LB, { walls: pen(2) })]);
    expect(geoRoute(geom, { ...q, clearance: 0.1 })!.clearanceUsed).toBe(0.1);
  });
});

describe('doors', () => {
  const CELL = 0x05050101;
  const door = (x: number): CellDoor => ({ a: CELL, b: 0xFFFF, at: { x, y: 96, z: 0 }, normal: { x: 0, y: 1, z: 0 }, height: 2.5, bottom: 0, half: 1 });
  /** A wall along y 96 with a door gap (x 39..41 around the doorway at x 40) and, when `gateX` is given, a gate 3 m wide there; else sealed there. */
  const layout = (gateX: number | null): CellGraph => {
    const cuts: Array<[number, number]> = [[39, 41]];
    if (gateX !== null) cuts.push([gateX - 1.5, gateX + 1.5]);
    cuts.sort((a, b) => a[0] - b[0]);
    const walls: WallSeg[] = [];
    let x = 10;
    for (const [lo, hi] of cuts) { walls.push(wall(x, 96, lo, 96)); x = hi; }
    walls.push(wall(x, 96, 180, 96));
    // The pen the start stands in (x 10..180, y 60..96): the door and the gate are its only ways out.
    walls.push(wall(10, 96, 10, 60), wall(180, 96, 180, 60), wall(10, 60, 180, 60));
    return graph(LB, { walls, doors: new Map([[CELL, [door(40)]]]) });
  };
  const q = { start: v(OX + 40, OY + 80), goal: v(OX + 40, OY + 112) };
  const id = doorwayId(CELL, 0);
  const doors = (s: DoorState): Map<number, DoorState> => new Map([[id, s]]);
  const routeLen = (pts: V3[], s: V3): number => { let l = 0, p = s; for (const t of pts) { l += Math.hypot(t.x - p.x, t.y - p.y); p = t; } return l; };

  it('an open door and an absent one are free: the straight way through the doorway', () => {
    const geom = buildNavGeom([layout(60)]);
    for (const d of [undefined, doors('open'), new Map<number, DoorState>()]) {
      const r = geoRoute(geom, { ...q, doors: d, now: fakeClock() })!;
      expect(r.doorways).toEqual([id]);
      expect(routeLen(r.points, q.start)).toBeCloseTo(32, 3);
    }
  });

  it('a closed door costs DOOR_OPEN_S at run speed: the door is taken while the open way round costs more, and not once it costs less', () => {
    const runSpeed = 4;
    const penalty = DOOR_OPEN_S * runSpeed;
    // The gate at x 60: the way round is about 2 x hypot(20, 16) = 51.2 m against 32 + 5.2 through the door.
    const near = geoRoute(buildNavGeom([layout(60)]), { ...q, doors: doors('closed'), runSpeed, now: fakeClock() })!;
    const roundNear = 2 * Math.hypot(20, 16);
    expect(32 + penalty).toBeLessThan(roundNear);
    expect(near.doorways).toEqual([id]);
    // The gate at x 48: the way round is about 2 x hypot(8, 16) = 35.8 m, under 32 + 5.2.
    const roundFar = 2 * Math.hypot(8, 16);
    expect(roundFar).toBeLessThan(32 + penalty);
    const far = geoRoute(buildNavGeom([layout(48)]), { ...q, doors: doors('closed'), runSpeed, now: fakeClock() })!;
    expect(far.doorways).toEqual([]);
    expect(routeLen(far.points, q.start)).toBeLessThan(32 + penalty);
    expect(routeLen(far.points, q.start)).toBeGreaterThan(32);
    // The same layout with the door open takes the door.
    expect(geoRoute(buildNavGeom([layout(48)]), { ...q, doors: doors('open'), runSpeed, now: fakeClock() })!.doorways).toEqual([id]);
  });

  it('a locked door is never used: the open way round, or no route at all', () => {
    const round = geoRoute(buildNavGeom([layout(150)]), { ...q, doors: doors('locked'), now: fakeClock() })!;
    expect(round.doorways).toEqual([]);
    expect(routeLen(round.points, q.start)).toBeGreaterThan(200);
    const why: string[] = [];
    const none = geoRoute(buildNavGeom([layout(null)]), { ...q, doors: doors('locked'), now: fakeClock(), onNull: (r) => why.push(r) });
    expect(none).toBeNull();
    // A goal behind only a locked door is unreachable, not out of budget or time.
    expect(why).toEqual(['unreachable']);
    // The control: the same sealed layout with the door closed is a route through it.
    expect(geoRoute(buildNavGeom([layout(null)]), { ...q, doors: doors('closed'), now: fakeClock() })!.doorways).toEqual([id]);
  });
});

describe('steep terrain', () => {
  // A 9 x 9 grid (heights[col * 9 + row]) with one raised vertex at (col 4, row 4), (96, 96): `peak` metres over a flat 0.
  const hill = (peak: number): CellGraph => {
    const heights = new Array<number>(81).fill(0);
    heights[4 * 9 + 4] = peak;
    return graph(LB, { terrain: { heights, bx: 5, by: 5 } });
  };
  const q = { start: v(OX + 40, OY + 96), goal: v(OX + 152, OY + 96) };
  const steepAt = (g: CellGraph, x: number, y: number): boolean => {
    const [gx, gy] = TerrainCollision.sampleGradient(g.terrain!.heights, x, y, 5, 5);
    return 1 / Math.sqrt(gx * gx + gy * gy + 1) < TerrainCollision.ACE_FLOOR_Z;
  };

  it('a steep rise is walked round', () => {
    const g = hill(60);
    expect(steepAt(g, 90, 96)).toBe(true);
    const r = geoRoute(buildNavGeom([g]), { ...q, now: fakeClock() })!;
    expect(r).not.toBeNull();
    expect(r.points.length).toBeGreaterThan(1);
    const line = [q.start, ...r.points];
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1], b = line[i], n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.25);
      for (let k = 0; k <= n; k++) expect(steepAt(g, a.x + ((b.x - a.x) * k) / n - OX, a.y + ((b.y - a.y) * k) / n - OY), `leg ${i} at ${k}/${n}`).toBe(false);
    }
  });

  it('a gentle rise is walked over: the straight line', () => {
    const g = hill(10);
    expect(steepAt(g, 90, 96)).toBe(false);
    expect(geoRoute(buildNavGeom([g]), { ...q, now: fakeClock() })!.points).toEqual([q.goal]);
  });
});

describe('a landblock seam', () => {
  const A = 0x05050000, B = 0x06050000;
  // In B (the east neighbour) a wall at local x 20 from y 20 to 170 stands between the two ends.
  const east = graph(B, { walls: [wall(20, 20, 20, 170)] });
  const q = { start: v(OX + 180, OY + 96), goal: v(OX + 192 + 40, OY + 96), now: fakeClock() };

  it('a wall in the neighbour is walked round, the route in global metres', () => {
    const r = geoRoute(buildNavGeom([graph(A), east]), q)!;
    expect(r).not.toBeNull();
    expect(r.points.length).toBeGreaterThan(1);
    expect(r.points[r.points.length - 1]).toEqual(q.goal);
    const turns = r.points.slice(0, -1);
    // It goes past an end of the wall (y 20 or 170 of B) and over the seam (global x 6 * 192).
    expect(turns.some((t) => t.y - OY <= 20 - R || t.y - OY >= 170 + R)).toBe(true);
    expect(turns.every((t) => t.x > OX + 192 + 20 - 3)).toBe(true);
    expect(polylineClearance([q.start, ...r.points], [wall(192 + 20, 20, 192 + 20, 170)], OX, OY)).toBeGreaterThanOrEqual(R + r.clearanceUsed - 1e-6);
  });

  it('a missing neighbour is open terrain: the same walk without B is the straight line', () => {
    expect(geoRoute(buildNavGeom([graph(A)]), q)!.points).toEqual([q.goal]);
  });
});

describe('the obstacle set', () => {
  it('a static\'s cylinder is walked round, as its polygon holds it', () => {
    const geom = buildNavGeom([graph(LB, { statics: { walls: [], drops: [], circles: [{ x: 60, y: 96, r: 1, zMin: 0, zMax: 2 }] } })]);
    expect(geom.circles).toHaveLength(1);
    const r = geoRoute(geom, { start: v(OX + 50, OY + 96), goal: v(OX + 70, OY + 96), now: fakeClock() })!;
    expect(r.points.length).toBeGreaterThan(1);
    for (const t of r.points.slice(0, -1)) expect(Math.hypot(t.x - OX - 60, t.y - OY - 96)).toBeGreaterThanOrEqual(1 + R + r.clearanceUsed - 1e-6);
  });

  it('a wall above the body\'s reach is walked under, a kerb is stepped over', () => {
    const lintel = graph(LB, { walls: [wall(60, 80, 60, 112, 3, 6)] });
    expect(geoRoute(buildNavGeom([lintel]), { start: v(OX + 50, OY + 96), goal: v(OX + 70, OY + 96), now: fakeClock() })!.points).toHaveLength(1);
    const kerb = graph(LB, { walls: [wall(60, 80, 60, 112, 0, 0.2)] });
    expect(geoRoute(buildNavGeom([kerb]), { start: v(OX + 50, OY + 96), goal: v(OX + 70, OY + 96), now: fakeClock() })!.points).toHaveLength(1);
  });

  it('a raised floor edge that drops more than a step is an obstacle, and the build reports it', () => {
    const geom = buildNavGeom([graph(LB, { statics: { walls: [], circles: [], drops: [wall(60, 80, 60, 112, -1, 3)] } })]);
    expect(geom.stats.wallsBySource.drops).toBe(1);
    expect(geoRoute(geom, { start: v(OX + 50, OY + 96), goal: v(OX + 70, OY + 96), now: fakeClock() })!.points.length).toBeGreaterThan(1);
  });

  // A gate's lintel overlaps the jambs' own height span but is above the body: the jambs' corner nodes stay, so the way through the gate is found.
  it('a lintel over the gate does not take the jambs\' corner nodes: the gate is threaded, not walled', () => {
    const walls = [...pen(2), wall(59, 96, 61, 96, 3, 6)];
    const geom = buildNavGeom([graph(LB, { walls })]);
    const r = geoRoute(geom, { start: v(OX + 52, OY + 86), goal: v(OX + 52, OY + 106), now: fakeClock() })!;
    expect(r).not.toBeNull();
    expect(r.clearanceUsed).toBe(DEFAULT_CLEARANCE_M);
    const line = [v(OX + 52, OY + 86), ...r.points];
    const at = line.flatMap((a, i) => (i && (line[i - 1].y - (OY + 96)) * (a.y - (OY + 96)) < 0 ? [line[i - 1].x + ((a.x - line[i - 1].x) * (OY + 96 - line[i - 1].y)) / (a.y - line[i - 1].y) - OX] : []));
    expect(at).toHaveLength(1);
    expect(at[0]).toBeGreaterThan(59);
    expect(at[0]).toBeLessThan(61);
  });

  // A floor higher than a body leaves room to walk under it (a gate under a wall-walk): only a floor within a body's height of the ground has a foundation, but its own edge wall stands at any height.
  it('a raised floor edge has a foundation only where the floor is within a body\'s height of the ground, and its floor wall at any height', () => {
    const flat = (z: number): FloorPoly => ({ pts: [{ x: 10, y: 10, z }, { x: 20, y: 10, z }, { x: 20, y: 20, z }, { x: 10, y: 20, z }], n: { x: 0, y: 0, z: 1 }, d: z });
    const ground = (): number => 0;
    // Each of the four edges is two walls: the foundation a ground body meets, and the wall past the edge a body on the floor meets.
    expect(floorDropEdges([flat(1.2)], ground, 0.4)).toHaveLength(8);
    // Over a body's height: the four floor walls and no foundation.
    const high = floorDropEdges([flat(5)], ground, 0.4);
    expect(high).toHaveLength(4);
    for (const w of high) { expect(w.zMin).toBeGreaterThan(5); expect(w.offMin).toBeCloseTo(2.5, 9); }
    // A floor that rises along an edge (a stair's flank over a wall-walk): the edge's lower stretch has a foundation, the stretch over a body's height has none, and the floor wall runs the whole edge.
    const rise: FloorPoly = { pts: [{ x: 10, y: 10, z: 0.8 }, { x: 20, y: 10, z: 5 }, { x: 20, y: 20, z: 5 }, { x: 10, y: 20, z: 0.8 }], n: { x: 0, y: 0, z: 1 }, d: 0 };
    const all = floorDropEdges([rise], ground, 0.4);
    // The foundation stands on the edge (y 10), the floor wall one body radius out past it (y 10 - 0.48).
    const foundations = all.filter((w) => w.y0 === 10 && w.y1 === 10), floorWalls = all.filter((w) => w.offMin !== undefined && Math.abs(w.y0 - (10 - BODY_RADIUS_M)) < 1e-6 && Math.abs(w.y1 - (10 - BODY_RADIUS_M)) < 1e-6);
    // The rising edge is cut into stretches (a wall's floor rises little along it); the foundations are all in its lower part.
    expect(foundations.length).toBeGreaterThan(1);
    for (const w of foundations) { expect(Math.max(w.x0, w.x1)).toBeLessThan(13); expect(w.zMax).toBeLessThanOrEqual(2.05 + 0.5); }
    expect(Math.max(...floorWalls.map((w) => Math.max(w.x0, w.x1)))).toBeGreaterThan(19.9);
    expect(Math.min(...floorWalls.map((w) => Math.min(w.x0, w.x1)))).toBeLessThan(10.1);
  });

  // A body standing on a raised floor is stopped at its edge: a terrace with a hole in it is walked round, not across. A wall-walk (a floor over a body's height) has no foundation, but its edge binds the body on it as well.
  for (const zf of [1.5, 3]) {
    it(`a terrace at ${zf} m with a hole: a walk from one side of the terrace to the other goes round the hole`, () => {
      const quad = (x0: number, y0: number, x1: number, y1: number): FloorPoly => ({ pts: [{ x: x0, y: y0, z: zf }, { x: x1, y: y0, z: zf }, { x: x1, y: y1, z: zf }, { x: x0, y: y1, z: zf }], n: { x: 0, y: 0, z: 1 }, d: zf });
      const polys = [quad(20, 60, 100, 90), quad(20, 110, 100, 140), quad(20, 90, 50, 110), quad(70, 90, 100, 110)];
      const drops = floorDropEdges(polys, () => 0, 0.4);
      const geom = buildNavGeom([graph(LB, { statics: { walls: [], circles: [], drops } })]);
      const a = v(OX + 30, OY + 100, zf);
      const r = geoRoute(geom, { start: a, goal: v(OX + 90, OY + 100, zf), now: fakeClock() })!;
      expect(r).not.toBeNull();
      expect(r.points.length).toBeGreaterThan(1);
      // No leg of the route enters the hole (x 50..70, y 90..110).
      const line = [a, ...r.points];
      for (let i = 1; i < line.length; i++) for (let k = 0; k <= 200; k++) {
        const x = line[i - 1].x + ((line[i].x - line[i - 1].x) * k) / 200 - OX, y = line[i - 1].y + ((line[i].y - line[i - 1].y) * k) / 200 - OY;
        expect(x > 50 && x < 70 && y > 90 && y < 110).toBe(false);
      }
      const ground = geoRoute(geom, { start: v(OX + 10, OY + 100, 0), goal: v(OX + 30, OY + 100, 0), now: fakeClock() });
      if (zf <= 2) {
        // A body on the ground cannot walk onto the terrace through its edge (the foundation): no route from the ground to a point on the terrace at ground height.
        expect(ground).toBeNull();
      } else {
        // A body walks under a floor higher than itself: the ground is open beneath the wall-walk.
        expect(ground!.points).toHaveLength(1);
      }
    });
  }

  // A floor wall binds by the query's ground offset (the feet over the terrain), one number for the whole walk: on sloping ground the answer does not change from one side of the wall to the other.
  // Terrace with a hole, the floor flat at `zf` over the terrain at x 100, on a terrain that falls in x by `slope` per metre.
  const holeTerrace = (slope: number, zf: number) => {
    const heights: number[] = [];
    for (let c = 0; c < 9; c++) for (let r = 0; r < 9; r++) heights.push(slope * c * 24);
    const Z = zf + slope * 100;
    const quad = (x0: number, y0: number, x1: number, y1: number): FloorPoly => ({ pts: [{ x: x0, y: y0, z: Z }, { x: x1, y: y0, z: Z }, { x: x1, y: y1, z: Z }, { x: x0, y: y1, z: Z }], n: { x: 0, y: 0, z: 1 }, d: Z });
    const polys = [quad(20, 60, 100, 90), quad(20, 110, 100, 140), quad(20, 90, 50, 110), quad(70, 90, 100, 110)];
    const drops = floorDropEdges(polys, (x) => slope * x, 0.4);
    return { geom: buildNavGeom([graph(LB, { terrain: { heights, bx: 5, by: 5 }, statics: { walls: [], circles: [], drops } })]), Z };
  };
  for (const zf of [1.5, 3]) for (const slope of [0, 0.002, 0.004, 0.01, 0.02]) {
    it(`a terrace at ${zf} m over terrain sloping ${slope}: the walk across it goes round the hole, as it did before the floor wall had an offset`, () => {
      const { geom, Z } = holeTerrace(slope, zf);
      const a = v(OX + 30, OY + 100, Z);
      const r = geoRoute(geom, { start: a, goal: v(OX + 90, OY + 100, Z), now: fakeClock() });
      expect(r).not.toBeNull();
      expect(r!.points.length).toBeGreaterThan(1);
      const line = [a, ...r!.points];
      for (let i = 1; i < line.length; i++) for (let k = 0; k <= 200; k++) {
        const x = line[i - 1].x + ((line[i].x - line[i - 1].x) * k) / 200 - OX, y = line[i - 1].y + ((line[i].y - line[i - 1].y) * k) / 200 - OY;
        expect(x > 50 && x < 70 && y > 90 && y < 110, `sample ${x.toFixed(1)}, ${y.toFixed(1)}`).toBe(false);
      }
    });
  }
  it('a wall-walk (no foundation) leaves the ground open under it on a slope too', () => {
    const { geom } = holeTerrace(0.01, 3);
    expect(geoRoute(geom, { start: v(OX + 10, OY + 100, 0.1), goal: v(OX + 30, OY + 100, 0.3), now: fakeClock() })!.points).toHaveLength(1);
  });

  // Every offset from under the ground to just over the floor is bound by some wall of a floor within the foundation's reach: the foundation to the end of its band, the floor wall from there.
  for (const Z of [0.8, 1.5]) for (const step of [0.4, 0.6]) {
    it(`a floor ${Z} m over flat ground (step ${step}): no reference height from -1 to the floor's top is left unbound`, () => {
      const flat: FloorPoly = { pts: [{ x: 10, y: 10, z: Z }, { x: 20, y: 10, z: Z }, { x: 20, y: 20, z: Z }, { x: 10, y: 20, z: Z }], n: { x: 0, y: 0, z: 1 }, d: Z };
      const walls = floorDropEdges([flat], () => 0, step);
      const unbound: number[] = [];
      for (let ref = -1; ref <= Z + 0.04; ref += 0.01) if (!walls.some((w) => inBand(w, ref) && ref >= (w.offMin ?? -Infinity))) unbound.push(Number(ref.toFixed(2)));
      expect(unbound).toEqual([]);
      // And a body on the ground (offset nothing) is bound by the foundation alone.
      expect(walls.filter((w) => inBand(w, 0) && 0 >= (w.offMin ?? -Infinity)).every((w) => w.offMin === undefined)).toBe(true);
    });
  }

  // A floor wall that does not bind a ground query does not reject other walls' turn nodes either: the squeeze between a fence end and a low porch's foundation is walked.
  for (const endY of [91.6, 91.9]) {
    it(`a fence end ${(endY - 90).toFixed(1)} m from a 0.8 m porch's edge is passed on the ground, not walked round`, () => {
      const porch: FloorPoly = { pts: [{ x: 20, y: 60, z: 0.8 }, { x: 100, y: 60, z: 0.8 }, { x: 100, y: 90, z: 0.8 }, { x: 20, y: 90, z: 0.8 }], n: { x: 0, y: 0, z: 1 }, d: 0.8 };
      const geom = buildNavGeom([graph(LB, { walls: [wall(60, endY, 60, 150)], statics: { walls: [], circles: [], drops: floorDropEdges([porch], () => 0, 0.4) } })]);
      const start = v(OX + 40, OY + 110, 0), r = geoRoute(geom, { start, goal: v(OX + 80, OY + 110, 0), now: fakeClock() })!;
      expect(r).not.toBeNull();
      const line = [start, ...r.points];
      let len = 0;
      for (let i = 1; i < line.length; i++) len += Math.hypot(line[i].x - line[i - 1].x, line[i].y - line[i - 1].y);
      expect(len).toBeLessThan(60);
      expect(r.points).toHaveLength(3);
    });
  }

  it('a geometry with terrain, asked about ends on a block it has no terrain for, binds every floor wall (the safe side): the 2 m passage is walked round, where with terrain it is straight', () => {
    const porch: FloorPoly = { pts: [{ x: 20, y: 60, z: 0.8 }, { x: 100, y: 60, z: 0.8 }, { x: 100, y: 90, z: 0.8 }, { x: 20, y: 90, z: 0.8 }], n: { x: 0, y: 0, z: 1 }, d: 0.8 };
    const block = (terrain: boolean): CellGraph[] => {
      const east = graph(0x06050000, { walls: [wall(10, 92, 110, 92)], statics: { walls: [], circles: [], drops: floorDropEdges([porch], () => 0, 0.4) } });
      return [graph(LB, { terrain: { heights: new Array(81).fill(0), bx: 0, by: 0 } }), terrain ? { ...east, terrain: { heights: new Array(81).fill(0), bx: 0, by: 0 } } : east];
    };
    const ask = (graphs: CellGraph[]) => geoRoute(buildNavGeom(graphs), { start: v(OX + 192 + 12, OY + 91, 0), goal: v(OX + 192 + 104, OY + 91, 0), now: fakeClock() })!;
    expect(ask(block(true)).points).toHaveLength(1);
    const r = ask(block(false));
    expect(r === null || r.points.length > 1).toBe(true);
  });

  // The nodes of a floor's wall are turns only for a query that the wall binds: the node cache says so per band.
  it('a floor wall\'s corner nodes are read as unusable for a ground query and usable for one on the floor', () => {
    const porch: FloorPoly = { pts: [{ x: 20, y: 60, z: 0.8 }, { x: 100, y: 60, z: 0.8 }, { x: 100, y: 90, z: 0.8 }, { x: 20, y: 90, z: 0.8 }], n: { x: 0, y: 0, z: 1 }, d: 0.8 };
    const build = () => buildNavGeom([graph(LB, { terrain: { heights: new Array(81).fill(0), bx: 0, by: 0 }, statics: { walls: [], circles: [], drops: floorDropEdges([porch], () => 0, 0.4) } })]);
    const floorNodeStates = (geom: ReturnType<typeof buildNavGeom>): number[] => {
      const ns = geom.nodeSets.get(DEFAULT_CLEARANCE_M)!;
      const [ok] = [...geom.nodeOk.values()];
      return ns.offLo.map((o, i) => (o > -Infinity ? ok[i] : -1)).filter((x) => x >= 0);
    };
    const onGround = build();
    expect(geoRoute(onGround, { start: v(OX + 12, OY + 95, 0), goal: v(OX + 104, OY + 95, 0), now: fakeClock() })).not.toBeNull();
    const g = floorNodeStates(onGround).filter((x) => x !== 0);
    expect(g.length).toBeGreaterThan(0);
    expect(g.every((x) => x === 2)).toBe(true);
    const onPorch = build();
    expect(geoRoute(onPorch, { start: v(OX + 25, OY + 65, 0.8), goal: v(OX + 95, OY + 85, 0.8), now: fakeClock() })).not.toBeNull();
    expect(floorNodeStates(onPorch).some((x) => x === 1)).toBe(true);
  });

  // The query-level offset gate in the edge test: a wall with an offMin out of reach is not tested at all, one within reach binds.
  it('a wall whose offMin is over the query\'s ground offset is not in the way, and one within it is', () => {
    const gate = (offMin: number): CellGraph => graph(LB, { walls: [{ ...wall(60, 60, 60, 132, 0, 4), offMin }] });
    const ask = (g: CellGraph, z: number) => geoRoute(buildNavGeom([g]), { start: v(OX + 50, OY + 96, z), goal: v(OX + 70, OY + 96, z), now: fakeClock() })!;
    expect(ask(gate(1.75), 0.5).points).toHaveLength(1);
    expect(ask(gate(1.75), 1.75).points.length).toBeGreaterThan(1);
    expect(ask(gate(2), 1.75).points).toHaveLength(1);
  });

  // The wall past a floor's edge is for a body standing on that floor: a body on the ground beside a low porch is kept off the porch by its foundation alone.
  describe('a ground passage between a low porch and a wall', () => {
    const porch: FloorPoly = { pts: [{ x: 20, y: 60, z: 0.8 }, { x: 100, y: 60, z: 0.8 }, { x: 100, y: 90, z: 0.8 }, { x: 20, y: 90, z: 0.8 }], n: { x: 0, y: 0, z: 1 }, d: 0.8 };
    const drops = floorDropEdges([porch], () => 0, 0.4);
    for (const gap of [1.6, 2.0, 2.4]) {
      it(`${gap} m wide: walked straight through, as the body fits`, () => {
        const geom = buildNavGeom([graph(LB, { walls: [wall(10, 90 + gap, 110, 90 + gap)], statics: { walls: [], circles: [], drops } })]);
        const r = geoRoute(geom, { start: v(OX + 12, OY + 90 + gap / 2, 0), goal: v(OX + 104, OY + 90 + gap / 2, 0), now: fakeClock() })!;
        expect(r).not.toBeNull();
        expect(r.points).toHaveLength(1);
      });
    }
    it('a body on the porch is still stopped at its edge: with no stair or ramp there is no way off it at its own height', () => {
      const geom = buildNavGeom([graph(LB, { statics: { walls: [], circles: [], drops } })]);
      expect(geoRoute(geom, { start: v(OX + 60, OY + 70, 0.8), goal: v(OX + 60, OY + 100, 0.8), now: fakeClock() })).toBeNull();
      // And on it, the walk to another point of it is the straight line.
      expect(geoRoute(geom, { start: v(OX + 40, OY + 70, 0.8), goal: v(OX + 80, OY + 75, 0.8), now: fakeClock() })!.points).toHaveLength(1);
    });
  });

  // The pulled-back ends of a floor wall at a seam (where the floor edge meets a floor a step lower) leave no gap a body on the terrace could be centred past the edge through,
  // except what the end cap's geometry leaves: the wall stands one body radius out and ends one radius short of the seam, so a centre of radius r can stand past the edge by
  // B - sqrt(r^2 - B^2) (B the body radius) right at the seam, falling to nothing that far from it. That is the allowance, and 0 where r is wide enough to close it.
  for (const r of [BODY_RADIUS_M + DEFAULT_CLEARANCE_M, BODY_RADIUS_M + MIN_CLEARANCE_M]) {
    it(`seam ends: no centre of radius ${r.toFixed(2)} stands past a terrace's edge beside a lower floor, but the end cap's own reach`, () => {
      const allowance = Math.max(0, BODY_RADIUS_M - Math.sqrt(Math.max(0, r * r - BODY_RADIUS_M * BODY_RADIUS_M)));
      const SAMPLE_M = 0.05, near = allowance + SAMPLE_M;
      const terrace: FloorPoly = { pts: [{ x: 0, y: 0, z: 1.5 }, { x: 20, y: 0, z: 1.5 }, { x: 20, y: 20, z: 1.5 }, { x: 0, y: 20, z: 1.5 }], n: { x: 0, y: 0, z: 1 }, d: 1.5 };
      const lower: FloorPoly = { pts: [{ x: 20, y: 8, z: 1.2 }, { x: 30, y: 8, z: 1.2 }, { x: 30, y: 12, z: 1.2 }, { x: 20, y: 12, z: 1.2 }], n: { x: 0, y: 0, z: 1 }, d: 1.2 };
      const walls = floorDropEdges([terrace, lower], () => 0, 0.4).filter((w) => w.offMin !== undefined && 1.5 >= w.offMin && inBand(w, 1.5));
      expect(walls.length).toBeGreaterThan(0);
      // Overhang: how far past the edge (x 20) a centre of this radius can stand clear of every wall that binds a body on the terrace, by how far it stands from the lower floor's span (y 8..12, the seam).
      let free = 0, farDeepest = -Infinity, nearDeepest = -Infinity, at = '';
      for (let y = 0; y <= 20; y += SAMPLE_M) {
        // The lower floor's own span (its boundary lines included: a centre there is over it, and supported).
        if (y > 8 - 1e-9 && y < 12 + 1e-9) continue;
        const seamDist = Math.min(Math.abs(y - 8), Math.abs(y - 12));
        for (let d = -0.4; d <= 0.6 + 1e-9; d += 0.01) {
          const x = 20 + d;
          if (walls.some((w) => toSeg(x, y, w.x0, w.y0, w.x1, w.y1) < r - 1e-6)) continue;
          free++;
          if (seamDist > near) { if (d > farDeepest) { farDeepest = d; at = `y ${y.toFixed(2)}`; } } else nearDeepest = Math.max(nearDeepest, d);
        }
      }
      // Free space exists inside the terrace (so the sampling is not vacuous); none of it is past the edge but within the end cap's reach of the seam, and there it is the allowance.
      expect(free).toBeGreaterThan(1000);
      expect(farDeepest, at).toBeLessThanOrEqual(1e-6);
      expect(nearDeepest).toBeLessThanOrEqual(allowance + 0.01);
    });
  }

  // A walkable surface that climbs a step at a time (a stair's treads) or in one slope (a ramp) is no drop: the foundation walls stand only where a body falls.
  const WALK_STEP = WALK_STEP_UP_M;
  const stairs = (width: number, treads: number, riser = 0.2): FloorPoly[] => Array.from({ length: treads }, (_, k) => {
    const x0 = 40 + 0.3 * k, x1 = x0 + 0.3, z = riser * (k + 1), y0 = 96 - width / 2, y1 = 96 + width / 2;
    return { pts: [{ x: x0, y: y0, z }, { x: x1, y: y0, z }, { x: x1, y: y1, z }, { x: x0, y: y1, z }], n: { x: 0, y: 0, z: 1 }, d: z };
  });
  /** Whether a wall stands at the far end of a flight of `treads` (the last tread's front is a real drop: the floor wall past it stands at any height). */
  const pastFlight = (w: WallSeg, treads: number): boolean => Math.min(w.x0, w.x1) >= 40 + 0.3 * treads;
  const climb = (polys: FloorPoly[], from: V3, to: V3) => {
    const drops = floorDropEdges(polys, () => 0, WALK_STEP);
    return geoRoute(buildNavGeom([graph(LB, { statics: { walls: [], circles: [], drops } })]), { start: from, goal: to, now: fakeClock() });
  };
  for (const width of [3, 1]) {
    it(`a flight of treads (riser 0.2, tread 0.3), ${width} m wide, is walked up from one tread to another`, () => {
      const flight = stairs(width, 14);
      // No wall across the flight: the treads' fronts and backs are steps, not drops.
      const across = floorDropEdges(flight, () => 0, WALK_STEP).filter((w) => Math.abs(w.y0 - w.y1) > 0.5 && !pastFlight(w, 14));
      expect(across).toHaveLength(0);
      const r = climb(flight, v(OX + 40 + 0.3 * 3 + 0.15, OY + 96, 0.8), v(OX + 40 + 0.3 * 12 + 0.15, OY + 96, 2.6));
      expect(r).not.toBeNull();
    });
  }
  // Risers up to a step are walked: a tread's front is no drop however deep the treads are (the look past it must not read the tread beyond the next).
  it('a flight with the biggest riser a body steps (0.5), 3 m wide, is walked up with no wall across it', () => {
    const flight = stairs(3, 8, 0.5);
    expect(floorDropEdges(flight, () => 0, WALK_STEP).filter((w) => Math.abs(w.y0 - w.y1) > 0.5 && !pastFlight(w, 8))).toHaveLength(0);
    expect(climb(flight, v(OX + 40.45, OY + 96, 1.0), v(OX + 41.35, OY + 96, 2.0))).not.toBeNull();
  });
  it('a ramp 1 m wide into a porch is walked: its flanks do not take its walkable width', () => {
    const ramp: FloorPoly = { pts: [{ x: 40, y: 95.5, z: 0.8 }, { x: 46, y: 95.5, z: 1.9 }, { x: 46, y: 96.5, z: 1.9 }, { x: 40, y: 96.5, z: 0.8 }], n: { x: -1.1 / 6, y: 0, z: 1 }, d: 0.8 - (40 * 1.1) / 6 };
    const porch: FloorPoly = { pts: [{ x: 46, y: 90, z: 1.9 }, { x: 56, y: 90, z: 1.9 }, { x: 56, y: 102, z: 1.9 }, { x: 46, y: 102, z: 1.9 }], n: { x: 0, y: 0, z: 1 }, d: 1.9 };
    const r = climb([ramp, porch], v(OX + 44, OY + 96, 1.53), v(OX + 52, OY + 100, 1.9));
    expect(r).not.toBeNull();
    // The ramp's flanks are still walls for a body on the ground beside it.
    expect(floorDropEdges([ramp, porch], () => 0, WALK_STEP).some((w) => w.zMin < 0 && Math.abs(w.y0 - 95.5) < 0.01 && Math.abs(w.y1 - 95.5) < 0.01)).toBe(true);
  });
  // The same step the walker reads off the human Setup is not the only one in use: a smaller one reads the same flight.
  it('a flight of treads (riser 0.2, tread 0.3), 2 m wide, is walked with a step of 0.4 too', () => {
    const flight = stairs(2, 14);
    const drops = floorDropEdges(flight, () => 0, 0.4);
    expect(drops.filter((w) => Math.abs(w.y0 - w.y1) > 0.5 && !pastFlight(w, 14))).toHaveLength(0);
    const r = geoRoute(buildNavGeom([graph(LB, { statics: { walls: [], circles: [], drops } })]), { start: v(OX + 41.05, OY + 96, 0.8), goal: v(OX + 43.65, OY + 96, 2.6), now: fakeClock() });
    expect(r).not.toBeNull();
  });

  it('is plain data: it survives a structured clone and routes the same', () => {
    const geom = buildNavGeom([graph(LB, { walls: gatedWall(4) })]);
    const copy = structuredClone(geom);
    const q = { start: v(OX + 35, OY + 80), goal: v(OX + 35, OY + 112), now: fakeClock() };
    expect(geoRoute(copy, q)).toEqual(geoRoute(geom, q));
  });
});

describe('avoid disks', () => {
  // A wall from the block's west edge (open country beyond it, but 60 m off) to x 187 with a 4 m gate at x 58..62, walked straight through at y 96; a second 4 m gate at x 70..74 is the way round when the first is refused.
  const walls = [wall(0, 96, 58, 96), wall(62, 96, 70, 96), wall(74, 96, 187, 96)];
  const geom = buildNavGeom([graph(LB, { walls })]);
  const q = { start: v(OX + 60, OY + 80), goal: v(OX + 60, OY + 112) };
  const crossX = (pts: V3[]): number[] => {
    const line = [q.start, ...pts], out: number[] = [];
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1], b = line[i];
      if ((a.y - (OY + 96)) * (b.y - (OY + 96)) < 0) out.push(a.x + ((b.x - a.x) * (OY + 96 - a.y)) / (b.y - a.y) - OX);
    }
    return out;
  };

  it('without a disk the route goes straight through the near gate', () => {
    const r = geoRoute(geom, { ...q, now: fakeClock() })!;
    expect(r.points).toEqual([q.goal]);
    expect(crossX(r.points)).toHaveLength(1);
  });

  it('a disk in the gap sends the route round, through the other gate, and clear of the disk by the body radius plus the clearance', () => {
    const avoid = [{ x: OX + 60, y: OY + 96, r: 1.5 }];
    const r = geoRoute(geom, { ...q, avoid, now: fakeClock() })!;
    expect(r).not.toBeNull();
    const xs = crossX(r.points);
    expect(xs).toHaveLength(1);
    expect(xs[0]).toBeGreaterThan(70);
    expect(xs[0]).toBeLessThan(74);
    expect(polylineClearance([q.start, ...r.points], [{ x0: 60, y0: 96, x1: 60, y1: 96, zMin: 0, zMax: 1 }], OX, OY)).toBeGreaterThanOrEqual(1.5 + R + r.clearanceUsed - 0.1);
  });

  it('a disk that only fills part of the gap leaves the gap: the route threads past it', () => {
    // A gate 8 m wide (x 56..64) with a disk of 0.3 on the straight line: the lane beside it is wide enough, so the route bends round the disk inside the gate.
    const wide = buildNavGeom([graph(LB, { walls: gatedWall(8) })]);
    const wq = { start: v(OX + 60, OY + 80), goal: v(OX + 60, OY + 112), now: fakeClock() };
    expect(geoRoute(wide, wq)!.points).toEqual([wq.goal]);
    const r = geoRoute(wide, { ...wq, avoid: [{ x: OX + 60, y: OY + 96, r: 0.3 }] })!;
    expect(r).not.toBeNull();
    expect(r.points.length).toBeGreaterThan(1);
    const xs = crossX(r.points);
    expect(xs).toHaveLength(1);
    expect(xs[0]).toBeGreaterThan(56);
    expect(xs[0]).toBeLessThan(64);
    expect(polylineClearance([wq.start, ...r.points], [{ x0: 60, y0: 96, x1: 60, y1: 96, zMin: 0, zMax: 1 }], OX, OY)).toBeGreaterThanOrEqual(0.3 + R + r.clearanceUsed - 0.1);
  });

  it('with no other gate, a disk that closes the only one is no route', () => {
    const shut = buildNavGeom([graph(LB, { walls: pen(4) })]);
    const start = v(OX + 60, OY + 80), goal = v(OX + 60, OY + 112);
    expect(geoRoute(shut, { start, goal, now: fakeClock() })).not.toBeNull();
    const why: string[] = [];
    expect(geoRoute(shut, { start, goal, avoid: [{ x: OX + 60, y: OY + 96, r: 2.5 }], now: fakeClock(), onNull: (w) => why.push(w) })).toBeNull();
    expect(why).toEqual(['unreachable']);
  });

  it('is per query: the next query without the disk sees the same geometry, caches and answer as before', () => {
    const fresh = buildNavGeom([graph(LB, { walls })]);
    const wallsBefore = JSON.stringify(fresh.walls), nodesBefore = fresh.nodeSets.get(DEFAULT_CLEARANCE_M)!.xs.length;
    expect(geoRoute(fresh, { ...q, avoid: [{ x: OX + 60, y: OY + 96, r: 1.5 }], now: fakeClock() })).not.toBeNull();
    expect(JSON.stringify(fresh.walls)).toBe(wallsBefore);
    expect(fresh.nodeSets.get(DEFAULT_CLEARANCE_M)!.xs.length).toBe(nodesBefore);
    const after = geoRoute(fresh, { ...q, now: fakeClock() })!;
    expect(after.points).toEqual([q.goal]);
  });

  it('a disk that blocks an edge between two corners does not leave that edge blocked for the queries after it', () => {
    // Two walls offset in a Z: the way from the north-west to the south-east turns at the east end of the upper one and the west end of the lower one, one node-to-node edge between them.
    const z = [wall(0, 96, 90, 96), wall(80, 104, 187, 104)];
    const zq = { start: v(OX + 60, OY + 80), goal: v(OX + 150, OY + 120) };
    const clean = geoRoute(buildNavGeom([graph(LB, { walls: z })]), { ...zq, now: fakeClock() })!;
    expect(clean.points.length).toBeGreaterThanOrEqual(3);
    const geom2 = buildNavGeom([graph(LB, { walls: z })]);
    const mid = { x: OX + 85, y: OY + 100, r: 1.5 };
    const detour = geoRoute(geom2, { ...zq, avoid: [mid], now: fakeClock() });
    expect(detour === null || detour.points.length !== clean.points.length || detour.points.some((p, i) => p.x !== clean.points[i].x || p.y !== clean.points[i].y)).toBe(true);
    expect(geoRoute(geom2, { ...zq, now: fakeClock() })!.points).toEqual(clean.points);
  });

  it('a geometry already warmed by queries answers an avoid query as a fresh one does (the node reads near a disk are made again)', () => {
    const warm = buildNavGeom([graph(LB, { walls })]);
    expect(geoRoute(warm, { ...q, now: fakeClock() })).not.toBeNull();
    expect(geoRoute(warm, { start: v(OX + 60, OY + 90), goal: v(OX + 60, OY + 112), now: fakeClock() })).not.toBeNull();
    for (const avoid of [[{ x: OX + 60, y: OY + 96, r: 3 }], [{ x: OX + 60, y: OY + 92, r: 3 }], [{ x: OX + 60, y: OY + 96, r: 1.5 }]]) {
      const cold = buildNavGeom([graph(LB, { walls })]);
      for (const start of [v(OX + 60, OY + 80), v(OX + 60, OY + 92)]) {
        const a = geoRoute(warm, { start, goal: q.goal, avoid, now: fakeClock() }), b = geoRoute(cold, { start, goal: q.goal, avoid, now: fakeClock() });
        expect(a?.points ?? null).toEqual(b?.points ?? null);
      }
    }
  });

  it('a disk standing on the start does not seal it: the walker re-plans from the spot it was refused at', () => {
    const avoid = [{ x: OX + 60, y: OY + 82, r: 1.0 }];
    const r = geoRoute(geom, { ...q, avoid, now: fakeClock() })!;
    expect(r).not.toBeNull();
    expect(r.points[r.points.length - 1]).toEqual(q.goal);
  });

  it('non-finite or empty disks are ignored', () => {
    const r = geoRoute(geom, { ...q, avoid: [{ x: NaN, y: 0, r: 1 }, { x: OX + 60, y: OY + 96, r: 0 }], now: fakeClock() })!;
    expect(r.points).toEqual([q.goal]);
  });
});
