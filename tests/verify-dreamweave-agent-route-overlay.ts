/**
 * Auto Play P3 F28: the agent walker's planned-route overlay.
 *
 * - agent/walkRoute.ts (the data the walker fills): legs, doorways, jumps and drops, a re-plan clearing the old route, the last few
 *   landings kept, the switch (off by default and when turned off), a stale walk's cleanup not ending a newer walk.
 * - AgentApi.walkTo feeds it (the consumer is pinned: a real walk against the fake host, a simulated clock only).
 * - dreamweave/autoplay/AgentRouteOverlay.ts (what is drawn): item counts and colours per kind, indoors only the viewer's landblock,
 *   nothing when the switch is off or no walk is under way.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkerRecord } from '@ac/world-geom/records/markers.js';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { WALK_ROUTE_LANDINGS_KEPT, WALK_ROUTE_MAX_AHEAD_M, WalkRouteTracker, type WalkRouteSnapshot } from '../packages/renderer/src/agent/walkRoute.ts';
import type { NavStep } from '../packages/renderer/src/agent/navPlanner.ts';
import type { JumpSpec } from '../packages/renderer/src/agent/jumpPlan.ts';
import type { PlanLeg, RoutePlan } from '../packages/renderer/src/agent/routePlan.ts';
import {
  AgentRouteOverlay, ROUTE_ARC_DOTS, ROUTE_COLORS, ROUTE_DOT_SPACING_M, ROUTE_MAX_MARKS, RouteMark, agentRouteStartsOn, type RouteViewCtx,
} from '../packages/renderer/src/dreamweave/autoplay/AgentRouteOverlay.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const spec = (from: [number, number, number], to: [number, number, number], flight = 0.8): JumpSpec => ({
  from: { x: from[0], y: from[1], z: from[2] }, to: { x: to[0], y: to[1], z: to[2] },
  dir: { x: 1, y: 0 }, power: 0.8, holdMs: 400, walk: false, flight, damage: 0,
});
const walkLeg = (x: number, y: number, z = 5): NavStep => ({ x, y, z });
const jumpLeg = (s: JumpSpec): NavStep => ({ ...s.to, jump: s });

/** A tracker switched on with a walk begun. */
function started(): { t: WalkRouteTracker; token: number } {
  const t = new WalkRouteTracker();
  t.setEnabled(true);
  return { t, token: t.begin() };
}

describe('WalkRouteTracker (what the walker plans, as data)', () => {
  it('is off until switched on: observe records nothing, the snapshot is empty and says so', () => {
    const t = new WalkRouteTracker();
    const token = t.begin();
    t.observe(token, [walkLeg(10, 0)], [{ x: 5, y: 0 }], null);
    t.landed(token, 'jump', { x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: 1 }, true);
    const s = t.snapshot();
    expect(s.enabled).toBe(false);
    expect(s.active).toBe(false);
    expect(s.segments).toHaveLength(0);
    expect(s.landings).toHaveLength(0);
  });

  it('walking legs become walk segments, the first starting at the body, each later one at the leg before it', () => {
    const { t, token } = started();
    t.observe(token, [walkLeg(10, 0), walkLeg(10, 20, 7)], [], null);
    const s = t.snapshot();
    expect(s.active).toBe(true);
    expect(s.segments.map((x) => x.kind)).toEqual(['walk', 'walk']);
    expect(s.segments[0].fromBody).toBe(true);
    expect(s.segments[0].b).toEqual({ x: 10, y: 0, z: 5 });
    expect(s.segments[1].fromBody).toBe(false);
    expect(s.segments[1].a).toEqual({ x: 10, y: 0, z: 5 });
    expect(s.segments[1].b).toEqual({ x: 10, y: 20, z: 7 });
  });

  it('a jump leg is a walk to its take-off, then a jump arc whose lift follows its flight time; a drop is named a drop', () => {
    const { t, token } = started();
    const j = spec([10, 0, 5], [14, 0, 5], 0.8), d = spec([14, 0, 5], [16, 0, 1], 0.6);
    t.observe(token, [walkLeg(9, 0), jumpLeg(j), jumpLeg(d)], [], null);
    const s = t.snapshot();
    expect(s.segments.map((x) => x.kind)).toEqual(['walk', 'walk', 'jump', 'drop']);
    expect(s.segments[1].b).toEqual({ x: 10, y: 0, z: 5 }); // on to the take-off
    const jump = s.segments[2], drop = s.segments[3];
    expect(jump.a).toEqual({ x: 10, y: 0, z: 5 });
    expect(jump.b).toEqual({ x: 14, y: 0, z: 5 });
    expect(jump.lift).toBeCloseTo((9.8 * 0.8 * 0.8) / 8, 5);
    expect(drop.lift).toBeCloseTo((9.8 * 0.6 * 0.6) / 8, 5);
    expect(jump.lift).toBeGreaterThan(drop.lift);
  });

  it('a jump as the very next leg walks from the body to the take-off first', () => {
    const { t, token } = started();
    t.observe(token, [jumpLeg(spec([10, 0, 5], [14, 0, 5]))], [], null);
    const s = t.snapshot();
    expect(s.segments.map((x) => [x.kind, x.fromBody])).toEqual([['walk', true], ['jump', false]]);
    expect(s.segments[0].b).toEqual({ x: 10, y: 0, z: 5 });
  });

  it('doorways come from the route; a floor opening carries its landing height, a leap is flagged, an unknown height is NaN', () => {
    const { t, token } = started();
    t.observe(token, [walkLeg(3, 0)], [{ x: 5, y: 6, z: 2 }, { x: 8, y: 9, drop: 4, landing: -1 }, { x: 12, y: 3, leap: 3.5 }], null);
    const d = t.snapshot().doorways;
    expect(d.map((x) => [x.x, x.y, x.leap, x.drop])).toEqual([[5, 6, false, false], [8, 9, false, true], [12, 3, true, false]]);
    expect(d[0].z).toBe(2);
    expect(d[1].z).toBe(-1);
    expect(Number.isNaN(d[2].z)).toBe(true);
  });

  it('a re-plan clears the old route: new arrays replace the legs and the doorways', () => {
    const { t, token } = started();
    const legsA = [walkLeg(10, 0), walkLeg(20, 0)];
    t.observe(token, legsA, [{ x: 5, y: 0, z: 5 }], null);
    const a = t.snapshot();
    expect(a.segments).toHaveLength(2);
    expect(a.doorways).toHaveLength(1);
    t.observe(token, [walkLeg(0, 30)], [], null); // planned again: another way, no doorway
    const b = t.snapshot();
    expect(b).not.toBe(a);
    expect(b.epoch).toBeGreaterThan(a.epoch);
    expect(b.segments).toHaveLength(1);
    expect(b.segments[0].b).toEqual({ x: 0, y: 30, z: 5 });
    expect(b.doorways).toHaveLength(0);
  });

  it('a leg passed (the walker shifts its array) shortens the drawn route; an unchanged tick keeps the very same snapshot', () => {
    const { t, token } = started();
    const legs = [walkLeg(10, 0), walkLeg(20, 0), walkLeg(30, 0)];
    const route = [{ x: 15, y: 0, z: 5 }];
    t.observe(token, legs, route, null);
    const a = t.snapshot();
    t.observe(token, legs, route, null);
    t.observe(token, legs, route, null);
    expect(t.snapshot()).toBe(a);
    legs.shift();
    t.observe(token, legs, route, null);
    expect(t.snapshot()).not.toBe(a);
    expect(t.snapshot().segments).toHaveLength(2);
  });

  it('keeps the last few landings (oldest dropped), flagging the ones that came down off the plan, across re-plans', () => {
    const { t, token } = started();
    t.observe(token, [walkLeg(10, 0)], [], null);
    for (let i = 0; i < WALK_ROUTE_LANDINGS_KEPT + 3; i++) {
      t.landed(token, 'jump', { x: i, y: 0, z: 5 }, { x: i + 2, y: 0, z: 5 }, i % 2 === 1);
      t.observe(token, [walkLeg(10 + i, 0)], [], null); // each landing plans again
    }
    const l = t.snapshot().landings;
    expect(l).toHaveLength(WALK_ROUTE_LANDINGS_KEPT);
    expect(l.map((x) => x.plan.x)).toEqual([3, 4, 5, 6]);
    expect(l.map((x) => x.at.x)).toEqual([5, 6, 7, 8]);
    expect(l.map((x) => x.off)).toEqual([true, false, true, false]);
    // A landing is a copy: the walker moving its own point later changes nothing.
    const here = { x: 50, y: 0, z: 5 };
    t.landed(token, 'drop', { x: 49, y: 0, z: 1 }, here, true);
    here.x = 99;
    expect(t.snapshot().landings.at(-1)!.at.x).toBe(50);
    expect(t.snapshot().landings.at(-1)!.kind).toBe('drop');
  });

  it('with no searched legs (a straight leg) the route is a line from the body through the doorways ahead to the goal, marked as ahead', () => {
    const { t, token } = started();
    t.observe(token, [], [{ x: 10, y: 0, z: 5 }, { x: 10, y: 30, z: 5 }], { x: 40, y: 30, z: 6 });
    const s = t.snapshot();
    expect(s.segments.map((x) => [x.fromBody, x.ahead])).toEqual([[true, true], [false, true], [false, true]]);
    expect(s.segments[0].b).toEqual({ x: 10, y: 0, z: 5 });
    expect(s.segments[2].a).toEqual({ x: 10, y: 30, z: 5 });
    expect(s.segments[2].b).toEqual({ x: 40, y: 30, z: 6 });
    // With searched legs the legs lead, and only what is beyond the first doorway (the legs' end) follows them.
    t.observe(token, [walkLeg(10, 0)], [{ x: 10, y: 0, z: 5 }, { x: 10, y: 30, z: 5 }], { x: 40, y: 30, z: 6 });
    expect(t.snapshot().segments.map((x) => x.ahead)).toEqual([false, true, true]);
  });

  it('a goal that moves a few cm is the same plan; one that moves further redraws', () => {
    const { t, token } = started();
    const legs: NavStep[] = [], route: never[] = []; // the walker's own arrays, unchanged between ticks
    t.observe(token, legs, route, { x: 40, y: 30, z: 6 });
    const a = t.snapshot();
    t.observe(token, legs, route, { x: 40.2, y: 30.1, z: 6 });
    expect(t.snapshot()).toBe(a);
    t.observe(token, legs, route, { x: 43, y: 30, z: 6 });
    expect(t.snapshot()).not.toBe(a);
  });

  it('the line ahead stops growing past its length cap (a goal a kilometre off is not drawn all the way)', () => {
    const { t, token } = started();
    t.observe(token, [], [{ x: 0, y: 100, z: 5 }, { x: 0, y: 200, z: 5 }, { x: 0, y: 300, z: 5 }], { x: 0, y: 1000, z: 5 });
    const s = t.snapshot();
    expect(s.segments.length).toBeLessThan(4);
    // The line is clipped where it hits the cap, and the cut is named so the overlay can end it with a marker.
    expect(s.aheadEnd).not.toBeNull();
    expect(s.aheadEnd!.x).toBeCloseTo(0);
    // The cap counts line from the first point on (the body's own distance to it is not the tracker's to know): doorway at y 100, then 100 m to y 200, then 20 m of the next stretch.
    expect(s.aheadEnd!.y).toBeCloseTo(200 + (WALK_ROUTE_MAX_AHEAD_M - 100), 3);
    expect(s.segments.at(-1)!.b).toEqual(s.aheadEnd);
  });

  it('a line that reaches the goal inside the cap has no cut', () => {
    const { t, token } = started();
    t.observe(token, [], [{ x: 0, y: 40, z: 5 }], { x: 0, y: 80, z: 5 });
    expect(t.snapshot().aheadEnd).toBeNull();
  });

  it('a walk whose goal is null but is flagged a portal does not rebuild the snapshot every tick', () => {
    const { t, token } = started();
    const legs: NavStep[] = [walkLeg(10, 0)], route: never[] = [];
    t.observe(token, legs, route, null, true);
    const a = t.snapshot();
    t.observe(token, legs, route, null, true);
    t.observe(token, legs, route, null, true);
    expect(t.snapshot()).toBe(a);
    expect(a.portals).toHaveLength(0);
  });

  it('a portal the walk enters is its own list', () => {
    const { t, token } = started();
    t.observe(token, [walkLeg(10, 0)], [], { x: 40, y: 2, z: 9 }, true);
    expect(t.snapshot().portals).toEqual([{ x: 40, y: 2, z: 9 }]);
    t.observe(token, [walkLeg(10, 0)], [], { x: 40, y: 2, z: 9 }, false); // the same goal, not a portal
    expect(t.snapshot().portals).toHaveLength(0);
  });

  it('the walk ending empties the snapshot; a new walk starts clean; an older walk\'s late cleanup does not end the newer one', () => {
    const { t, token } = started();
    t.observe(token, [walkLeg(10, 0)], [], null);
    t.landed(token, 'jump', { x: 1, y: 1, z: 1 }, { x: 2, y: 2, z: 2 }, true);
    const second = t.begin(); // the next walk starts BEFORE the replaced one's cleanup runs
    expect(t.snapshot().landings).toHaveLength(0);
    t.end(token);
    t.observe(second, [walkLeg(5, 5)], [], null);
    expect(t.snapshot().active).toBe(true);
    expect(t.snapshot().segments).toHaveLength(1);
    t.end(second);
    expect(t.snapshot().active).toBe(false);
    expect(t.snapshot().segments).toHaveLength(0);
    t.observe(second, [walkLeg(5, 5)], [], null); // a tick after the end: ignored
    expect(t.snapshot().active).toBe(false);
  });

  it('switching off empties the snapshot at once; on again, the next tick draws the route again', () => {
    const { t, token } = started();
    t.observe(token, [walkLeg(10, 0)], [], null);
    expect(t.snapshot().segments).toHaveLength(1);
    t.setEnabled(false);
    expect(t.snapshot().enabled).toBe(false);
    expect(t.snapshot().segments).toHaveLength(0);
    t.setEnabled(true);
    t.observe(token, [walkLeg(10, 0)], [], null);
    expect(t.snapshot().segments).toHaveLength(1);
  });
});

describe('AgentApi.walkTo feeds the tracker (the consumer, not just the record)', () => {
  let host: FakeHost, api: AgentApi;
  beforeEach(() => { vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host); });
  afterEach(() => vi.useRealTimers());

  it('off by default: a walk leaves the snapshot empty', async () => {
    host.add({ guid: 0x80000030, name: 'Life Stone', objectDescFlags: 0x4000, x: 110, y: 50 });
    const p = api.walkTo('Life Stone', { within: 2 });
    run(api, host, 500);
    expect(api.walkRoute.snapshot().enabled).toBe(false);
    expect(api.walkRoute.snapshot().segments).toHaveLength(0);
    run(api, host, 20_000);
    await p;
  });

  it('on: a walking walk shows legs toward the goal and the doorways of its route, then nothing once it has ended', async () => {
    const DUNGEON = 0x86020100;
    host.me.cell = DUNGEON + 0xad; host.me.x = 10; host.me.y = 10;
    host.add({ guid: 0x800000b0, name: 'Jonathan', itemType: 0x10, cell: DUNGEON + 0xb2, x: 30, y: 10 });
    host.routeTo = [{ x: 10, y: 20, z: 94 }, { x: 30, y: 20, z: 94 }];
    api.walkRoute.setEnabled(true);
    const p = api.walkTo('Jonathan', { within: 1 });
    run(api, host, 300);
    const s = api.walkRoute.snapshot();
    expect(s.active).toBe(true);
    expect(s.segments.length).toBeGreaterThan(0);
    expect(s.segments[0].kind).toBe('walk');
    expect(s.segments[0].fromBody).toBe(true);
    expect(s.segments.some((x) => x.ahead)).toBe(true); // a straight leg: the route ahead is a line through the doorways
    expect(s.doorways.length).toBeGreaterThan(0);
    expect(s.doorways.every((d) => d.z === 94)).toBe(true);
    let sawLaterDoorway = false;
    for (let i = 0; i < 200; i++) { run(api, host, 100); if (api.walkRoute.snapshot().doorways.length === 1) sawLaterDoorway = true; }
    expect(sawLaterDoorway).toBe(true); // the doorway passed leaves the drawn route
    expect((await p).ok).toBe(true);
    expect(api.walkRoute.snapshot().active).toBe(false);
    expect(api.walkRoute.snapshot().segments).toHaveLength(0);
  });

  it('the snapshot carries the landblock the walk planned its doorway route in (the overlay\'s frame)', async () => {
    const DUNGEON = 0x8a020100;
    host.me.cell = DUNGEON + 0x12; host.me.x = 10; host.me.y = -60;
    host.add({ guid: 0x800000b1, name: 'Jonathan', itemType: 0x10, cell: DUNGEON + 0x8d, x: 30, y: -60 });
    host.routeTo = [{ x: 10, y: -50, z: 94 }, { x: 30, y: -50, z: 94 }];
    api.walkRoute.setEnabled(true);
    const p = api.walkTo('Jonathan', { within: 1 });
    run(api, host, 300);
    expect(api.walkRoute.snapshot().doorways.length).toBeGreaterThan(0);
    expect(api.walkRoute.snapshot().frame).toBe(0x8a020000);
    run(api, host, 20_000);
    await p;
  });

  it('exposes the switch on the page surface (the console toggle)', () => {
    const w = (api.surface() as { walkRoute: { enabled(): boolean; setEnabled(on: boolean): boolean; snapshot(): WalkRouteSnapshot } }).walkRoute;
    expect(w.enabled()).toBe(false);
    expect(w.setEnabled(true)).toBe(true);
    expect(api.walkRoute.enabled).toBe(true);
    expect(w.setEnabled(false)).toBe(false);
    expect(api.walkRoute.enabled).toBe(false);
  });
});

/** Render-frame context: outdoors the render world is global; the viewer stands at (0, 5, 0). */
const outdoors = (over: Partial<RouteViewCtx> = {}): RouteViewCtx => ({
  inDungeon: false, lbX: 0, lbY: 0, offX: 0, offY: 0, feetY: 5, viewX: 0, viewY: 5, viewZ: 0, groundY: () => 7, ...over,
});

function laid(t: WalkRouteTracker, ctx: RouteViewCtx = outdoors()): { o: AgentRouteOverlay; rec: MarkerRecord; items: () => MarkerRecord['items'] } {
  const rec = new MarkerRecord();
  const o = new AgentRouteOverlay(rec);
  o.update(t.snapshot(), ctx);
  return { o, rec, items: () => { rec.begin(); o.emit(); return rec.items.slice(0, rec.itemCount); } };
}

describe('AgentRouteOverlay (what is drawn)', () => {
  it('a walking leg is a trail of dots spaced along it, the last at its end, the first stretch starting at the viewer', () => {
    const { t, token } = started();
    t.observe(token, [walkLeg(0, 15, 5)], [], null);
    const { o, items } = laid(t);
    const dots = Math.round(15 / ROUTE_DOT_SPACING_M);
    expect(o.countOf(RouteMark.Walk)).toBe(dots);
    expect(o.count).toBe(dots);
    const last = o.placeAt(dots - 1);
    expect(last.x).toBeCloseTo(0);
    expect(last.z).toBeCloseTo(15); // render z is global north
    expect(last.y).toBeGreaterThan(5); // a little above the floor, never under it
    expect(last.y).toBeLessThan(5.5);
    expect(o.placeAt(0).z).toBeCloseTo(15 / dots);
    expect(items()).toHaveLength(dots);
  });

  it('every kind has its own colour, and the items carry it: walk, doorway, jump, landed on plan, landed off plan, portal', () => {
    const { t, token } = started();
    const j = spec([10, 0, 5], [14, 0, 5]);
    t.observe(token, [walkLeg(9, 0), jumpLeg(j)], [{ x: 5, y: 0, z: 5 }], { x: 30, y: 0, z: 5 }, true);
    t.landed(token, 'jump', j.to, { x: 14, y: 0, z: 5 }, false);
    t.landed(token, 'jump', j.to, { x: 12, y: 2, z: 5 }, true);
    const { o, items } = laid(t);
    const list = items();
    // Rings and dots: take-off, planned landing, arc, doorway, portal (ring + core), two landings, the walk trail.
    expect(o.countOf(RouteMark.TakeOff)).toBe(1);
    expect(o.countOf(RouteMark.LandingPlan)).toBe(1);
    expect(o.countOf(RouteMark.Arc)).toBe(ROUTE_ARC_DOTS);
    expect(o.countOf(RouteMark.Doorway)).toBe(1);
    expect(o.countOf(RouteMark.Portal)).toBe(1);
    expect(o.countOf(RouteMark.PortalCore)).toBe(1);
    expect(o.countOf(RouteMark.LandedOk)).toBe(1);
    expect(o.countOf(RouteMark.LandedOff)).toBe(1);
    expect(o.countOf(RouteMark.Walk)).toBeGreaterThan(0);
    expect(list).toHaveLength(o.count);
    for (let i = 0; i < o.count; i++) {
      const c = ROUTE_COLORS[o.kindAt(i)];
      expect([list[i].r, list[i].g, list[i].b]).toEqual([c[0], c[1], c[2]]);
    }
    // The colours that mean different things differ: walk, doorway, jump family, landed ok, landed off, portal.
    const kinds = [RouteMark.Walk, RouteMark.Doorway, RouteMark.TakeOff, RouteMark.LandedOk, RouteMark.LandedOff, RouteMark.Portal];
    expect(new Set(kinds.map((k) => ROUTE_COLORS[k].join(','))).size).toBe(kinds.length);
    // The jump's rings and its arc share one colour (the arc is "the jump").
    expect(ROUTE_COLORS[RouteMark.Arc]).toEqual(ROUTE_COLORS[RouteMark.TakeOff]);
    expect(ROUTE_COLORS[RouteMark.Arc]).toEqual(ROUTE_COLORS[RouteMark.LandingPlan]);
    // Landed off the plan is red: the red channel dominates, and it is drawn where the body came down, not where it planned.
    const off = ROUTE_COLORS[RouteMark.LandedOff];
    expect(off[0]).toBeGreaterThan(off[1] * 4);
    expect(off[0]).toBeGreaterThan(off[2] * 4);
    let offAt = -1; for (let i = 0; i < o.count; i++) if (o.kindAt(i) === RouteMark.LandedOff) offAt = i;
    expect(o.placeAt(offAt).x).toBeCloseTo(12);
    expect(o.placeAt(offAt).z).toBeCloseTo(2);
  });

  it('a straight leg (no searched legs) lays out the line ahead in its own colour: no Walk dots, some Ahead dots, dimmer than a searched path', () => {
    const { t, token } = started();
    t.observe(token, [], [{ x: 0, y: 10, z: 5 }], { x: 0, y: 30, z: 5 });
    const a = laid(t);
    expect(a.o.countOf(RouteMark.Walk)).toBe(0);
    expect(a.o.countOf(RouteMark.Ahead)).toBeGreaterThan(0);
    expect(a.o.countOf(RouteMark.AheadEnd)).toBe(0);
    const list = a.items();
    const ahead = list.find((_, i) => a.o.kindAt(i) === RouteMark.Ahead)!;
    const c = ROUTE_COLORS[RouteMark.Ahead];
    expect([ahead.r, ahead.g, ahead.b]).toEqual([c[0], c[1], c[2]]);
    expect(ROUTE_COLORS[RouteMark.Ahead]).not.toEqual(ROUTE_COLORS[RouteMark.Walk]);
    expect(ROUTE_COLORS[RouteMark.Ahead]).not.toEqual(ROUTE_COLORS[RouteMark.Doorway]);
    // Searched legs lead: the same route with a leg draws Walk dots for the leg and Ahead dots only beyond it.
    t.observe(token, [walkLeg(0, 10)], [{ x: 0, y: 10, z: 5 }], { x: 0, y: 30, z: 5 });
    a.o.update(t.snapshot(), outdoors());
    expect(a.o.countOf(RouteMark.Walk)).toBeGreaterThan(0);
    expect(a.o.countOf(RouteMark.Ahead)).toBeGreaterThan(0);
    const walk = a.items().find((_, i) => a.o.kindAt(i) === RouteMark.Walk)!;
    const ah = a.items().find((_, i) => a.o.kindAt(i) === RouteMark.Ahead)!;
    expect(ah.a).toBeLessThan(walk.a);
  });

  it('the line ahead ends with a marker where it was cut', () => {
    const { t, token } = started();
    t.observe(token, [], [{ x: 0, y: 100, z: 5 }, { x: 0, y: 300, z: 5 }], { x: 0, y: 900, z: 5 });
    const { o } = laid(t);
    expect(o.countOf(RouteMark.AheadEnd)).toBe(1);
    let at = -1; for (let i = 0; i < o.count; i++) if (o.kindAt(i) === RouteMark.AheadEnd) at = i;
    expect(o.placeAt(at).z).toBeCloseTo(220, 3); // as the tracker clips it: the first point's line, then the cap
    expect(ROUTE_COLORS[RouteMark.AheadEnd]).toEqual(ROUTE_COLORS[RouteMark.Ahead]);
  });

  it('the arc rises between the take-off and the landing and comes back down', () => {
    const { t, token } = started();
    const j = spec([10, 0, 5], [20, 0, 5], 1);
    t.observe(token, [jumpLeg(j)], [], null);
    const { o } = laid(t);
    const arc: number[] = [];
    for (let i = 0; i < o.count; i++) if (o.kindAt(i) === RouteMark.Arc) arc.push(o.placeAt(i).y);
    const base = 5 + 0.12;
    const peak = Math.max(...arc);
    expect(arc[0]).toBeGreaterThan(base);
    expect(peak).toBeCloseTo(base + (9.8 * 1 * 1) / 8, 0); // lift = g t^2 / 8 (the middle dot sits just under the peak)
    expect(arc.indexOf(peak)).toBeGreaterThan(2);
    expect(arc.indexOf(peak)).toBeLessThan(ROUTE_ARC_DOTS - 3);
  });

  it('with the switch off, or with no walk under way, nothing is laid out and nothing is emitted', () => {
    const { t, token } = started();
    t.observe(token, [walkLeg(0, 15), jumpLeg(spec([0, 15, 5], [4, 15, 5]))], [{ x: 5, y: 5, z: 5 }], { x: 9, y: 9, z: 5 }, true);
    const a = laid(t);
    expect(a.items().length).toBeGreaterThan(10);
    t.setEnabled(false);
    a.o.update(t.snapshot(), outdoors());
    expect(a.o.count).toBe(0);
    expect(a.items()).toHaveLength(0);
    t.setEnabled(true);
    t.observe(token, [walkLeg(0, 15)], [], null);
    a.o.update(t.snapshot(), outdoors());
    expect(a.items().length).toBeGreaterThan(0);
    t.end(token);
    a.o.update(t.snapshot(), outdoors());
    expect(a.items()).toHaveLength(0);
    a.o.update(null, outdoors());
    expect(a.items()).toHaveLength(0);
  });

  it('indoors draws at the legs\' own floor height and only the points inside the viewer\'s dungeon landblock, in the dungeon\'s frame', () => {
    const lbX = 0x01 * 192, lbY = 0x02 * 192;
    const { t, token } = started();
    const inside = { x: lbX + 40, y: lbY + 50 };
    t.observe(token, [walkLeg(inside.x, inside.y, -12), walkLeg(5000, 5000, -12)], [{ x: lbX + 41, y: lbY + 51, z: -12 }, { x: 5000, y: 5000, z: -12 }], { x: 3, y: 3, z: 0 }, true);
    const ctx = outdoors({ inDungeon: true, lbX, lbY, offX: 7, offY: 9, viewX: 1, viewY: -12, viewZ: 1, groundY: () => { throw new Error('a leg point has its own height'); } });
    const { o } = laid(t, ctx);
    // The first leg's dots, the doorway inside; the far leg, the far doorway and the portal of another landblock are left out.
    expect(o.countOf(RouteMark.Doorway)).toBe(1);
    expect(o.countOf(RouteMark.Portal)).toBe(0);
    const door = (() => { for (let i = 0; i < o.count; i++) if (o.kindAt(i) === RouteMark.Doorway) return o.placeAt(i); throw new Error('no doorway'); })();
    expect(door.x).toBeCloseTo(41 - 7);
    expect(door.z).toBeCloseTo(51 - 9);
    expect(door.y).toBeCloseTo(-12 + 0.12);
    expect(o.countOf(RouteMark.Walk)).toBeGreaterThan(0);
    for (let i = 0; i < o.count; i++) expect(o.placeAt(i).y).toBeLessThan(-11);
    // Outdoors the same route is drawn in global axes, all of it (no landblock to be inside of).
    o.update(t.snapshot(), outdoors());
    expect(o.countOf(RouteMark.Portal)).toBe(1);
  });

  describe('a dungeon route planned in the viewer\'s own landblock is drawn even where its local coordinates leave 0..192 m', () => {
    // Landblock 0x8A02 reaches local y -74: global y = 2 * 192 - 74, below the landblock's own 384 origin. Any generic dungeon lb does the same.
    const lbX = 0x8a * 192, lbY = 0x02 * 192, lbId = 0x8a020000;
    const route = [{ x: lbX + 60, y: lbY - 74, z: 0 }, { x: lbX + 60, y: lbY - 64, z: 0 }, { x: lbX + 40, y: lbY - 50, z: 0 }];
    const ctxOf = (id: number | undefined): RouteViewCtx => outdoors({ inDungeon: true, lbX, lbY, offX: 0, offY: 0, viewX: 60, viewY: 0, viewZ: -74, ...(id !== undefined ? { lbId: id } : {}), groundY: () => 0 });
    const walkOf = (frame?: number): WalkRouteTracker => {
      const { t, token } = started();
      t.observe(token, [], route, { x: lbX + 40, y: lbY - 50, z: 0 }, false, frame);
      return t;
    };

    it('the snapshot carries the frame the walker planned in', () => {
      expect(walkOf(lbId).snapshot().frame).toBe(lbId);
      expect(walkOf().snapshot().frame).toBeUndefined();
    });

    it('negative local y, same landblock: the doorways and the walk are drawn, at their local places', () => {
      const { o } = laid(walkOf(lbId), ctxOf(lbId));
      expect(o.countOf(RouteMark.Doorway)).toBe(3);
      expect(o.countOf(RouteMark.Walk) + o.countOf(RouteMark.Ahead)).toBeGreaterThan(0);
      const door = (() => { for (let i = 0; i < o.count; i++) if (o.kindAt(i) === RouteMark.Doorway) return o.placeAt(i); throw new Error('no doorway'); })();
      expect(door.x).toBeCloseTo(60);
      expect(door.z).toBeCloseTo(-74);
    });

    it('a route planned in another landblock is still left out, and so is one with no frame', () => {
      expect(laid(walkOf(0x8b020000), ctxOf(lbId)).o.count).toBe(0);
      expect(laid(walkOf(), ctxOf(lbId)).o.count).toBe(0);
      // The viewer's frame unknown (no lbId): the old test stands.
      expect(laid(walkOf(lbId), ctxOf(undefined)).o.count).toBe(0);
    });

    it('a castle-style route inside 0..192 m is drawn as before, framed or not', () => {
      const cx = 0xdf * 192, cy = 0x61 * 192;
      const pts = [{ x: cx + 20, y: cy + 5, z: 18 }, { x: cx + 21, y: cy + 24, z: 18 }, { x: cx + 10, y: cy + 36, z: 18 }];
      const ctx = outdoors({ inDungeon: true, lbX: cx, lbY: cy, offX: 0, offY: 0, viewX: 20, viewY: 18, viewZ: 4, lbId: 0xdf610000, groundY: () => 18 });
      for (const frame of [undefined, 0xdf610000]) {
        const { t, token } = started();
        t.observe(token, [], pts, { x: cx + 10, y: cy + 36, z: 18 }, false, frame);
        const { o } = laid(t, ctx);
        expect(o.countOf(RouteMark.Doorway)).toBe(3);
      }
    });

    it('outdoors the frame changes nothing: a framed route is drawn in global axes, whole', () => {
      const { o } = laid(walkOf(lbId), outdoors({ viewX: 60, viewY: 0, viewZ: -74 }));
      expect(o.countOf(RouteMark.Doorway)).toBe(3);
    });
  });

  it('a point with no known height takes the ground\'s (and the viewer\'s feet when the ground is unknown)', () => {
    const { t, token } = started();
    t.observe(token, [], [{ x: 4, y: 4 }], null);
    const a = laid(t, outdoors({ groundY: () => 20 }));
    expect(a.o.placeAt(0).y).toBeCloseTo(20.12);
    a.o.update(t.snapshot(), outdoors({ groundY: () => null, feetY: 8 }));
    expect(a.o.placeAt(0).y).toBeCloseTo(8.12);
  });

  it('never lays out more than the record can carry', () => {
    const { t, token } = started();
    const legs: NavStep[] = [];
    for (let i = 1; i <= 24; i++) legs.push(walkLeg(0, i * 60)); // 24 legs of 60 m: far more dots than the cap
    t.observe(token, legs, [{ x: 1, y: 1, z: 5 }], { x: 40, y: 40, z: 5 }, true);
    t.landed(token, 'jump', { x: 2, y: 2, z: 5 }, { x: 3, y: 3, z: 5 }, true);
    const { o, items } = laid(t);
    // The walking dots fill the record, but the doorway, the portal and the landing, laid out first, are all still there.
    expect(o.countOf(RouteMark.Doorway)).toBe(1);
    expect(o.countOf(RouteMark.Portal)).toBe(1);
    expect(o.countOf(RouteMark.LandedOff)).toBe(1);
    expect(o.count).toBe(ROUTE_MAX_MARKS);
    expect(items()).toHaveLength(ROUTE_MAX_MARKS);
  });
});

describe('the switch\'s starting state', () => {
  it('in the agent test bundle it is on, unless the page says ?agentRoute=0 (or off, false, no)', () => {
    expect(agentRouteStartsOn(true, '')).toBe(true);
    expect(agentRouteStartsOn(true, '?foo=1')).toBe(true);
    expect(agentRouteStartsOn(true, '?agentRoute=1')).toBe(true);
    for (const v of ['0', 'off', 'FALSE', 'no']) expect(agentRouteStartsOn(true, `?x=1&agentRoute=${v}`)).toBe(false);
  });
  it('in any other bundle it is off, whatever the page says', () => {
    expect(agentRouteStartsOn(false, '')).toBe(false);
    expect(agentRouteStartsOn(false, '?agentRoute=1')).toBe(false);
    expect(agentRouteStartsOn(false, '?agentRoute=on')).toBe(false);
  });
});

describe('the route mirror never changes or ends a walk (a gap jumped on a fake host, simulated clock)', () => {
  let host: FakeHost, api: AgentApi;
  const inX = (x: number) => x > 70 && x < 90;
  /** The gap over a pit with a post beyond it: the walk jumps once. */
  const gap = (): void => {
    host.floors = (x, y) => (inX(x) && y > 0 && y < 60 ? (y < 30 || y > 32.5 ? [94, 50] : [50]) : []);
    host.add({ guid: 0x80000062, name: 'Far Ledge Post', x: 80, y: 40, z: 94 });
  };
  beforeEach(() => { vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** Steps the walk, returning the first snapshot (with its overlay laid out) in which a landing shows. */
  async function walkSeeingLanding(): Promise<{ result: Awaited<ReturnType<AgentApi['walkTo']>>; seen: WalkRouteSnapshot | null; o: AgentRouteOverlay }> {
    const o = new AgentRouteOverlay(new MarkerRecord());
    const p = api.walkTo('Far Ledge Post', { within: 1.5, timeoutMs: 120_000 });
    let seen: WalkRouteSnapshot | null = null;
    for (let i = 0; i < 2000 && !seen; i++) {
      run(api, host, 100);
      const s = api.walkRoute.snapshot();
      if (s.landings.length) { seen = s; o.update(s, outdoors()); }
    }
    run(api, host, 60_000);
    return { result: await p, seen, o };
  }

  async function plainWalk(on: boolean): Promise<unknown> {
    host = new FakeHost(); api = new AgentApi(host); gap();
    api.walkRoute.setEnabled(on);
    const p = api.walkTo('Far Ledge Post', { within: 1.5, timeoutMs: 60_000 });
    run(api, host, 40_000);
    const r = await p;
    return { r, me: { ...host.me }, launches: host.launches.length, landings: host.landings.map((l) => ({ ...l })) };
  }

  it('the walk is the same with the tracker on as off, jump included (result, final place, launches, landings)', async () => {
    const off = await plainWalk(false) as { r: { ok: boolean; message: string }; launches: number };
    const on = await plainWalk(true) as { r: { ok: boolean; message: string }; launches: number };
    expect(off.r.ok).toBe(true);
    expect(off.launches).toBe(1); // the jump really happened in the control
    expect(on).toEqual(off);
  });

  it('a tracker that throws on a tick still lets the walk succeed, and the overlay switches itself off', async () => {
    gap();
    api.walkRoute.setEnabled(true);
    const real = api.walkRoute.observe.bind(api.walkRoute);
    let calls = 0;
    vi.spyOn(api.walkRoute, 'observe').mockImplementation((...a: Parameters<typeof real>) => { if (++calls === 3) throw new Error('boom'); real(...a); });
    const p = api.walkTo('Far Ledge Post', { within: 1.5, timeoutMs: 60_000 });
    run(api, host, 40_000);
    const r = await p;
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(r).toMatchObject({ ok: true });
    expect(host.launches).toHaveLength(1);
    expect(api.walkRoute.enabled).toBe(false);
    expect(api.walkRoute.snapshot().enabled).toBe(false);
  });

  it('a landing hook that throws still lets the walk succeed, and the overlay switches itself off', async () => {
    gap();
    api.walkRoute.setEnabled(true);
    vi.spyOn(api.walkRoute, 'landed').mockImplementation(() => { throw new Error('boom'); });
    const p = api.walkTo('Far Ledge Post', { within: 1.5, timeoutMs: 60_000 });
    run(api, host, 40_000);
    expect(await p).toMatchObject({ ok: true });
    expect(api.walkRoute.enabled).toBe(false);
  });

  it('a jump that lands on its plan leaves a green landed marker', async () => {
    gap();
    api.walkRoute.setEnabled(true);
    const { result, seen, o } = await walkSeeingLanding();
    expect(result).toMatchObject({ ok: true });
    expect(seen).not.toBeNull();
    expect(seen!.landings.map((l) => l.off)).toEqual([false]);
    expect(o.countOf(RouteMark.LandedOk)).toBe(1);
    expect(o.countOf(RouteMark.LandedOff)).toBe(0);
    expect(seen!.landings[0].at.z).toBeCloseTo(94, 0);
  });

  it('a jump that lands off its plan leaves a red landed marker, where the body really came down', async () => {
    gap();
    api.walkRoute.setEnabled(true);
    let pushed = false;
    // The launch is pushed 3 m back from its take-off (anything the plan did not see): the first landing misses.
    host.onLaunch = () => { if (!pushed) { pushed = true; host.airborne = null; host.me.y -= 3; } };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { seen, o } = await walkSeeingLanding();
    expect(seen).not.toBeNull();
    expect(seen!.landings[0].off).toBe(true);
    expect(o.countOf(RouteMark.LandedOff)).toBe(1);
    expect(o.countOf(RouteMark.LandedOk)).toBe(0);
    const land = seen!.landings[0];
    expect(Math.hypot(land.at.x - land.plan.x, land.at.y - land.plan.y)).toBeGreaterThan(1.5);
  });
});

describe('WalkRouteTracker.observePlan (the planner feed)', () => {
  const P = (x: number, y: number, z = 5) => ({ x, y, z });
  const leg = (kind: PlanLeg['kind'], from: [number, number, number], to: [number, number, number], verified = true, extra: Partial<PlanLeg> = {}): PlanLeg =>
    ({ kind, from: P(...from), to: P(...to), costS: 1, verified, ...extra });
  const plan = (legs: PlanLeg[], epoch = 1, doneIdx = 0): RoutePlan => ({ epoch, target: { x: 100, y: 0 }, legs, totalS: 10, doneIdx });

  it('maps legs to segments per kind: walk dots, door ring, jump arc, drop arc, leap arc', () => {
    const { t, token } = started();
    const jumpS = spec([10, 0, 5], [12, 0, 6], 0.6);
    t.observePlan(token, plan([
      leg('walk', [0, 0, 5], [10, 0, 5]),
      leg('jump', [10, 0, 5], [12, 0, 6], true, { jump: jumpS }),
      leg('door', [12, 0, 6], [14, 0, 6]),
      leg('drop', [14, 0, 6], [16, 0, 2]),
      leg('leap', [16, 0, 2], [22, 0, 2]),
    ]));
    const s = t.snapshot();
    expect(s.segments.map((x) => x.kind)).toEqual(['walk', 'walk', 'jump', 'walk', 'drop', 'jump']);
    expect(s.segments[0].fromBody).toBe(true);
    expect(s.segments[2].lift).toBeGreaterThan(0);
    expect(s.segments[2].a).toEqual(P(10, 0, 5));
    expect(s.segments[2].b).toEqual(P(12, 0, 6));
    expect(s.doorways).toHaveLength(1);
    expect(s.doorways[0]).toMatchObject({ x: 13, y: 0, leap: false, drop: false });
    expect(s.segments.every((x) => !x.ahead)).toBe(true);
  });

  it('a walk leg with a path draws a segment per path step', () => {
    const { t, token } = started();
    t.observePlan(token, plan([leg('walk', [0, 0, 5], [10, 10, 5], true, { path: [walkLeg(5, 0), walkLeg(10, 0), walkLeg(10, 10)] })]));
    const s = t.snapshot();
    expect(s.segments).toHaveLength(4); // body marker plus a segment per step
    expect(s.segments[3].b).toEqual(P(10, 10));
  });

  it('draws an unverified leg as ahead (the dim line) and a verified one as not', () => {
    const { t, token } = started();
    t.observePlan(token, plan([leg('walk', [0, 0, 5], [10, 0, 5], true), leg('walk', [10, 0, 5], [20, 0, 5], false)]));
    expect(t.snapshot().segments.map((x) => x.ahead)).toEqual([false, false, true]); // body marker, then one per leg
  });

  it('draws from doneIdx on, leaving the passed legs out', () => {
    const { t, token } = started();
    const legs = [leg('walk', [0, 0, 5], [10, 0, 5]), leg('walk', [10, 0, 5], [20, 0, 5]), leg('walk', [20, 0, 5], [30, 0, 5])];
    t.observePlan(token, plan(legs, 1, 0));
    expect(t.snapshot().segments).toHaveLength(4);
    t.observePlan(token, plan(legs, 1, 2));
    const s = t.snapshot();
    expect(s.segments).toHaveLength(2);
    expect(s.segments[0].fromBody).toBe(true);
    expect(s.segments[0].b).toEqual(P(20, 0));
    expect(s.segments[1].b).toEqual(P(30, 0));
  });

  it('cuts the line at WALK_ROUTE_MAX_AHEAD_M and marks where', () => {
    const { t, token } = started();
    const legs = [leg('walk', [0, 0, 5], [100, 0, 5]), leg('walk', [100, 0, 5], [200, 0, 5]), leg('walk', [200, 0, 5], [300, 0, 5])];
    t.observePlan(token, plan(legs));
    const s = t.snapshot();
    expect(s.aheadEnd).not.toBeNull();
    expect(s.aheadEnd!.x).toBeCloseTo(100 + (WALK_ROUTE_MAX_AHEAD_M - 100), 6);
    expect(s.segments).toHaveLength(3); // body marker, the full first leg, the clipped second
  });

  it('allocates nothing for the same plan seen again; a new epoch re-lays out; a new doneIdx re-lays out', () => {
    const { t, token } = started();
    const p = plan([leg('walk', [0, 0, 5], [10, 0, 5]), leg('walk', [10, 0, 5], [20, 0, 5])], 1, 0);
    t.observePlan(token, p);
    const a = t.snapshot();
    for (let i = 0; i < 5; i++) t.observePlan(token, p);
    expect(t.snapshot()).toBe(a);
    expect(t.snapshot().epoch).toBe(a.epoch);
    t.observePlan(token, { ...p, epoch: 2, legs: [leg('walk', [0, 0, 5], [0, 30, 5])] });
    const b = t.snapshot();
    expect(b).not.toBe(a);
    expect(b.epoch).toBeGreaterThan(a.epoch);
    expect(b.segments).toHaveLength(2);
    expect(b.segments[1].b).toEqual(P(0, 30));
  });

  it('re-lays out when the SAME plan object is mutated: epoch only, doneIdx only, a pushed leg', () => {
    const { t, token } = started();
    const p = plan([leg('walk', [0, 0, 5], [10, 0, 5]), leg('walk', [10, 0, 5], [20, 0, 5])], 1, 0);
    t.observePlan(token, p);
    let last = t.snapshot();
    p.epoch = 2; t.observePlan(token, p);
    expect(t.snapshot()).not.toBe(last); last = t.snapshot();
    p.doneIdx = 1; t.observePlan(token, p);
    expect(t.snapshot()).not.toBe(last); last = t.snapshot();
    p.legs.push(leg('walk', [20, 0, 5], [30, 0, 5])); t.observePlan(token, p);
    expect(t.snapshot()).not.toBe(last);
    last = t.snapshot();
    t.observePlan(token, p);
    expect(t.snapshot()).toBe(last);
  });

  it('landed() while a plan is active keeps the plan and adds the landing', () => {
    const { t, token } = started();
    t.observePlan(token, plan([leg('walk', [0, 0, 5], [10, 0, 5])]));
    const before = t.snapshot();
    t.landed(token, 'jump', { x: 1, y: 1, z: 5 }, { x: 1, y: 1, z: 5 }, false);
    const s = t.snapshot();
    expect(s).not.toBe(before);
    expect(s.landings).toHaveLength(1);
    expect(s.segments).toHaveLength(before.segments.length);
    expect(s.active).toBe(true);
  });

  it('is ignored when off or for a stale token, and observe takes over from a plan', () => {
    const off = new WalkRouteTracker();
    const tk = off.begin();
    off.observePlan(tk, plan([leg('walk', [0, 0, 5], [10, 0, 5])]));
    expect(off.snapshot().segments).toHaveLength(0);
    const { t, token } = started();
    t.observePlan(token + 99, plan([leg('walk', [0, 0, 5], [10, 0, 5])]));
    expect(t.snapshot().segments).toHaveLength(0);
    t.observePlan(token, plan([leg('walk', [0, 0, 5], [10, 0, 5])]));
    expect(t.snapshot().segments).toHaveLength(2);
    t.observe(token, [walkLeg(3, 0), walkLeg(3, 9)], [], null);
    expect(t.snapshot().segments.map((x) => x.b.y)).toEqual([0, 9]);
    t.end(token);
    expect(t.snapshot().segments).toHaveLength(0);
  });
});
