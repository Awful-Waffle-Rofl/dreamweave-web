/**
 * A walk from the outdoors of one landblock to a room of a building in the NEIGHBOURING landblock (FacilityHub, Castle of
 * Baron Nuvillus: the body stood 6.5 m short of the landblock seam, the goal was an interior cell of the next landblock
 * over, and the run stopped "40.1 m short ... 0 doorway(s) ahead").
 *
 * planRoute used to return no route for that pair ("inside a building of another landblock: walk at it"), so the straight
 * walk ran into the building's front. A building's doorways are in ITS landblock's cell graph, so the route is now planned in
 * the goal landblock's frame: the outdoor cell under the body there as the start, the body's position in that landblock's
 * local coordinates (which may lie outside 0..192), the waypoints mapped back to global. With no route in that frame the
 * answer stays "none".
 *
 * Dat-free: a fake host whose route answers only in the goal landblock's frame, on a simulated clock. An optional real-dat
 * check on the graph of 0xDF61 skips without dats.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, toGlobal, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { findRouteViaOutside, loadCellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { FakeHost } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

type Route = Array<{ x: number; y: number; z: number; feet?: number }>;
type Ask = { fromCell: number; from: { x: number; y: number; z: number }; toCell: number; to: { x: number; y: number; z: number } };

/** Landblock A, and B one landblock south-to-north of it (its y origin is A's plus 192 m). */
const A = 0x7b300000;
const B = 0x7b310000;
const A_OUT = (A | 0x0001) >>> 0;
const B_OUT = (B | 0x0001) >>> 0;
const B_ROOM = (B | 0x010f) >>> 0; // an upper room of a building in B
const B_DOOR = { x: 75, y: 4, z: 18 }; // its outside doorway, B-local
const GOAL = { x: 79.76, y: 33.35, z: 26.36 };

const planOf = (api: AgentApi) => (gl: { x: number; y: number }, o: AgentHostObject | null): Array<{ x: number; y: number; z: number }> =>
  (api as unknown as { planRoute(gl: { x: number; y: number }, o: AgentHostObject | null): Array<{ x: number; y: number; z: number }> }).planRoute(gl, o);

describe('planRoute: from the outdoors of one landblock to a building room in the next', () => {
  let host: FakeHost;
  let api: AgentApi;
  let asks: Ask[];
  let closedSeen: Array<Array<{ x: number; y: number; z: number }> | undefined>;
  /** The route the fake graph gives, by landblock: only when asked in B's frame, from B's outdoor cell. */
  const routeIn = (lb: number, pts: Route) => {
    host.route = ((fromCell: number, from: Ask['from'], toCell: number, to: Ask['to'], opts?: { closed?: Array<{ x: number; y: number; z: number }> }) => {
      asks.push({ fromCell, from: { ...from }, toCell, to: { ...to } });
      closedSeen.push(opts?.closed);
      return (fromCell & 0xffff0000) >>> 0 === lb && (toCell & 0xffff0000) >>> 0 === lb ? [...pts, to] : null;
    }) as unknown as typeof host.route;
  };
  const goalObject = (): AgentHostObject => ({ guid: 0x7b310001, name: 'Far Room Thing', itemType: 0, objectDescFlags: 0, cell: B_ROOM, ...GOAL } as AgentHostObject);
  const globalOf = (cell: number, p: { x: number; y: number }) => toGlobal(cell, p.x, p.y);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    asks = [];
    closedSeen = [];
    // 6.5 m short of the seam: A's local y 185.5 is B's -6.5.
    host.me.cell = A_OUT; host.me.x = 75.1; host.me.y = 185.5; host.me.z = 18;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('plans in the goal landblock\'s frame: its outdoor cell under the body, the body in its local coordinates', () => {
    routeIn(B, [{ x: B_DOOR.x, y: B_DOOR.y, z: B_DOOR.z, feet: B_DOOR.z }]);
    const o = goalObject();
    const r = planOf(api)(globalOf(B_ROOM, GOAL), o);
    expect(asks.length).toBeGreaterThan(0);
    expect(asks[0].fromCell).toBe(B_OUT);
    expect(asks[0].from.x).toBeCloseTo(75.1, 6);
    expect(asks[0].from.y).toBeCloseTo(-6.5, 6);
    expect(asks[0].from.z).toBe(18);
    expect(asks[0].toCell).toBe(B_ROOM);
    expect(asks[0].to).toEqual(GOAL);
    // The doorway, mapped back to global metres (the goal itself is left out).
    expect(r).toHaveLength(1);
    const door = globalOf(B, B_DOOR);
    expect(r[0].x).toBeCloseTo(door.x, 6);
    expect(r[0].y).toBeCloseTo(door.y, 6);
    expect(r[0].z).toBe(B_DOOR.z);
  });

  it('the route goes through the doorway, which lies ahead of the body (not behind the seam it stands short of)', () => {
    routeIn(B, [{ x: B_DOOR.x, y: B_DOOR.y, z: B_DOOR.z, feet: B_DOOR.z }, { x: 78, y: 20, z: 22, feet: 22 }]);
    const r = planOf(api)(globalOf(B_ROOM, GOAL), goalObject());
    const me = globalOf(A, { x: host.me.x, y: host.me.y });
    expect(r.map((p) => p.z)).toEqual([B_DOOR.z, 22]);
    expect(r[0].y).toBeGreaterThan(me.y); // north of where the body stands
    expect(Math.hypot(r[0].x - me.x, r[0].y - me.y)).toBeCloseTo(Math.hypot(B_DOOR.x - 75.1, B_DOOR.y + 6.5), 6);
  });

  it('with no route in the goal landblock\'s frame the answer stays "none" (the straight walk, as before)', () => {
    host.route = ((fromCell: number, from: Ask['from'], toCell: number, to: Ask['to']) => { asks.push({ fromCell, from, toCell, to }); return null; }) as unknown as typeof host.route;
    expect(planOf(api)(globalOf(B_ROOM, GOAL), goalObject())).toEqual([]);
    expect(asks.length).toBeGreaterThan(0); // it asked, in B's frame, and got nothing
    expect(asks.every((a) => a.fromCell === B_OUT)).toBe(true);
  });

  it('a graph of the goal landblock that is not whole (host answers null) leaves the walk where it was, without a "no doorway route" line', () => {
    const lines: string[] = [];
    (console.log as unknown as { mockImplementation: (f: (...a: unknown[]) => void) => void }).mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
    host.route = (() => null) as unknown as typeof host.route;
    expect(planOf(api)(globalOf(B_ROOM, GOAL), goalObject())).toEqual([]);
    expect(lines.filter((l) => /no doorway route/.test(l))).toEqual([]);
  });

  it('a diagonal neighbour (one landblock over in both x and y) is planned in its frame too', () => {
    const D = 0x7c310000; // x + 1, y + 1 of A (0x7b30)
    const D_ROOM = (D | 0x0108) >>> 0;
    routeIn(D, [{ x: 4, y: 6, z: 18, feet: 18 }]);
    // 3 m short of the corner: A-local (190, 189) is D-local (-2, -3).
    host.me.x = 190; host.me.y = 189;
    const o = { guid: 0x7c310001, name: 'Corner Thing', itemType: 0, objectDescFlags: 0, cell: D_ROOM, x: 20, y: 20, z: 22 } as AgentHostObject;
    const r = planOf(api)(globalOf(D_ROOM, o), o);
    expect(asks[0].fromCell).toBe((D | 0x0001) >>> 0);
    expect(asks[0].from.x).toBeCloseTo(-2, 6);
    expect(asks[0].from.y).toBeCloseTo(-3, 6);
    expect(r).toHaveLength(1);
    const want = globalOf(D, { x: 4, y: 6 });
    expect(r[0].x).toBeCloseTo(want.x, 6);
    expect(r[0].y).toBeCloseTo(want.y, 6);
  });

  it('a landblock two away (in x, in y, or both) is not planned: no route asked, no graph built, [] as before', () => {
    for (const far of [0x7b320000, 0x7d300000, 0x7d320000, 0x79300000]) {
      asks = [];
      routeIn(far, [{ x: 4, y: 6, z: 18, feet: 18 }]);
      const room = (far | 0x0108) >>> 0;
      const o = { guid: 0x7b3f0001, name: 'Far Thing', itemType: 0, objectDescFlags: 0, cell: room, x: 20, y: 20, z: 22 } as AgentHostObject;
      expect(planOf(api)(globalOf(room, o), o)).toEqual([]);
      expect(asks).toEqual([]);
    }
  });

  it('the re-plan after crossing the seam (body now outdoors in B) takes the ordinary same-landblock path', () => {
    routeIn(B, [{ x: B_DOOR.x, y: B_DOOR.y, z: B_DOOR.z, feet: B_DOOR.z }]);
    host.me.cell = B_OUT; host.me.x = 75.1; host.me.y = 2; host.me.z = 18;
    const r = planOf(api)(globalOf(B_ROOM, GOAL), goalObject());
    expect(asks[0].fromCell).toBe(B_OUT);
    expect(asks[0].from).toEqual({ x: 75.1, y: 2, z: 18 });
    expect(asks[0].toCell).toBe(B_ROOM);
    const door = globalOf(B, B_DOOR);
    expect(r).toHaveLength(1);
    expect(r[0].x).toBeCloseTo(door.x, 6);
    expect(r[0].y).toBeCloseTo(door.y, 6);
  });

  it('lastNoRoute stays null on the cross path (no same-landblock "what stands between" note)', () => {
    const last = () => (api as unknown as { lastNoRoute: unknown }).lastNoRoute;
    routeIn(B, [{ x: B_DOOR.x, y: B_DOOR.y, z: B_DOOR.z, feet: B_DOOR.z }]);
    planOf(api)(globalOf(B_ROOM, GOAL), goalObject());
    expect(last()).toBeNull();
    host.route = (() => null) as unknown as typeof host.route; // no route at all in B's frame
    planOf(api)(globalOf(B_ROOM, GOAL), goalObject());
    expect(last()).toBeNull();
  });

  it('the locked-door filter takes the GOAL landblock\'s doors (in its frame), not the body\'s', () => {
    routeIn(B, [{ x: B_DOOR.x, y: B_DOOR.y, z: B_DOOR.z, feet: B_DOOR.z }]);
    const locked = (api as unknown as { lockedDoors: Map<number, unknown> }).lockedDoors;
    const entry = (cell: number, x: number, y: number, z: number) => ({ cell, x, y, z, why: 'locked', at: 0, sides: [] as string[], tries: 2 });
    const inB = globalOf(B, { x: 76, y: 10 });
    const inA = globalOf(A, { x: 70, y: 180 });
    locked.set(0x7b310010, entry(B_ROOM, inB.x, inB.y, 18)); // the door's global position, as lockedDoors keeps it
    locked.set(0x7b300010, entry((A | 0x0105) >>> 0, inA.x, inA.y, 18));
    planOf(api)(globalOf(B_ROOM, GOAL), goalObject());
    const shut = closedSeen[0] ?? [];
    expect(shut).toHaveLength(1); // B's door only
    expect(shut[0].x).toBeCloseTo(76, 6); // in B's local frame
    expect(shut[0].y).toBeCloseTo(10, 6);
  });

  // ---- Controls: nothing else moves ----

  it('control: a room of the body\'s own landblock is still planned in that landblock\'s frame', () => {
    routeIn(A, [{ x: 70, y: 150, z: 18, feet: 18 }]);
    const roomA = (A | 0x0105) >>> 0;
    const o = { guid: 0x7b300002, name: 'Room Thing', itemType: 0, objectDescFlags: 0, cell: roomA, x: 71, y: 140, z: 22 } as AgentHostObject;
    host.me.y = 160; // inside A
    const r = planOf(api)(globalOf(roomA, o), o);
    expect(asks[0].fromCell).toBe(A_OUT);
    expect(asks[0].from).toEqual({ x: 75.1, y: 160, z: 18 });
    expect(asks[0].toCell).toBe(roomA);
    expect(r).toHaveLength(1);
    const want = globalOf(A, { x: 70, y: 150 });
    expect(r[0].x).toBeCloseTo(want.x, 6);
    expect(r[0].y).toBeCloseTo(want.y, 6);
  });

  it('control: landscape to landscape across the seam is a straight line (no route asked)', () => {
    routeIn(B, [{ x: B_DOOR.x, y: B_DOOR.y, z: B_DOOR.z }]);
    const o = { guid: 0x7b310003, name: 'Street Thing', itemType: 0, objectDescFlags: 0, cell: (B | 0x0006) >>> 0, x: 80, y: 30, z: 18 } as AgentHostObject;
    expect(planOf(api)(globalOf(B, o), o)).toEqual([]);
    expect(planOf(api)(globalOf(B, { x: 80, y: 30 }), null)).toEqual([]);
    expect(asks).toEqual([]);
  });

  it('control: from inside a building of the body\'s landblock, a room in the next landblock is still planned in the body\'s frame (out by its doorways first)', () => {
    routeIn(A, [{ x: 10, y: 180, z: 18, feet: 18 }]);
    const roomA = (A | 0x0102) >>> 0;
    host.me.cell = roomA; host.me.x = 12; host.me.y = 170; host.me.z = 18;
    planOf(api)(globalOf(B_ROOM, GOAL), goalObject());
    expect(asks.length).toBeGreaterThan(0);
    expect(asks[0].fromCell).toBe(roomA);
    expect(asks[0].from).toEqual({ x: 12, y: 170, z: 18 });
    expect(asks[0].toCell).toBe(A_OUT);
  });
});

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDat)('the real landblock 0xDF61 (FacilityHub), in its own frame', () => {
  it('from its outdoor cell at the seam, 6.5 m short, a doorway route to the upper room 0xDF61010F exists', () => {
    const portal = openDat(DAT_PATHS.portal);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const region: any = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    const lb = 0xdf610000;
    const g = loadCellGraph(openDat(DAT_PATHS.cell), portal, lb, { landHeightTable: region.landDefs?.landHeightTable ?? region.landHeightTable });
    const r = findRouteViaOutside(g, (lb | 0x0001) >>> 0, { x: 75.1, y: -6.5, z: 18 }, (lb | 0x010f) >>> 0, { x: 79.76, y: 33.35, z: 26.36 });
    expect(r).not.toBeNull();
    expect(r!.length).toBeGreaterThan(2);
    expect(r!.at(-1)).toMatchObject({ x: 79.76, y: 33.35, z: 26.36 });
  });
});
