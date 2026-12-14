/**
 * DreamWeave fork, auto-play MVP task 5B: Patrol ground markers (autoplay/PatrolMarkerOverlay.ts and the controller's
 * onRouteProgress).
 *
 * - The overlay shows the next 3 points from `next` (wrapping), the next one brighter; a second setPoints reuses the pooled
 *   meshes; clear() hides all; dispose() frees geometry and materials.
 * - The controller says the route and its next point on start, again only when the engine's waypoint changes (polled at
 *   most every 250 ms), and `[]` when the run stops.
 */
import { describe, expect, it, vi } from 'vitest';
import { BLEND_NORMAL, CULL_NONE, MarkerRecord } from '@ac/world-geom/records/markers.js';
import { AgentApi, parseMapCoords } from '../packages/renderer/src/agent/AgentApi.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { AutoPlayController, ROUTE_POLL_MS, type RoutePoint } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { buildAutoProfile } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { createPatrolScratch, PATROL_LATER_OPACITY, PATROL_MARKERS_SHOWN, PATROL_RIBBON_OPACITY, PATROL_NEXT_OPACITY, PatrolMarkerOverlay } from '../packages/renderer/src/dreamweave/autoplay/PatrolMarkerOverlay.ts';
import { routePointsToRender, type RouteRenderCtx } from '../packages/renderer/src/dreamweave/autoplay/routeRender.ts';
import { outdoorPatrolPlan, patrolRing } from '../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { AUTO_COPY, AUTO_STATUS } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import { FakeHost } from './_harness/agentFake.ts';

const pts = (n: number) => Array.from({ length: n }, (_, i) => ({ x: i * 10, y: i, z: i * -10 }));
const make = () => { const record = new MarkerRecord(); return { record, o: new PatrolMarkerOverlay(record) }; };
/** The items the overlay writes for its current state: the ribbon first (when shown), then the rings. */
const itemsOf = (record: MarkerRecord, o: PatrolMarkerOverlay) => { record.begin(); o.emit(); return record.items.slice(0, record.itemCount); };
const ringItems = (record: MarkerRecord, o: PatrolMarkerOverlay) => itemsOf(record, o).filter((i) => i.count === 0);

describe('PatrolMarkerOverlay', () => {
  it('shows the next 3 points from `next`, wrapping, the next one brighter', () => {
    expect(PATROL_MARKERS_SHOWN).toBe(3);
    const { record, o } = make();
    const p = pts(8);
    o.setPoints(p, 6);
    const v = ringItems(record, o);
    expect(v).toHaveLength(3);
    expect(o.shownRings).toBe(3);
    // Points 6, 7, 0 (x = 60, 70, 0), a little above each one's height.
    expect(v.map((m) => [m.x + 0, m.z + 0])).toEqual([[60, -60], [70, -70], [0, 0]]);
    for (const [i, m] of v.entries()) { expect(m.y).toBeGreaterThan(p[(6 + i) % 8].y); expect(m.y).toBeLessThan(p[(6 + i) % 8].y + 0.5); }
    expect(v[0].a).toBe(PATROL_NEXT_OPACITY);
    expect(v[1].a).toBe(PATROL_LATER_OPACITY);
    expect(v[2].a).toBe(PATROL_LATER_OPACITY);
    expect(v[0].a).toBeGreaterThan(v[1].a);
    o.dispose();
  });

  it('a second setPoints reuses the one ring mesh (no new defs), moving the bright one', () => {
    const { record, o } = make();
    const p = pts(8);
    o.setPoints(p, 6);
    const meshes = record.meshDefs.length;
    const mesh = ringItems(record, o)[0].mesh;
    o.setPoints(p, 2);
    expect(record.meshDefs.length).toBe(meshes);
    const v = ringItems(record, o);
    expect(v.map((m) => m.x)).toEqual([20, 30, 40]);
    expect(v[0].a).toBe(PATROL_NEXT_OPACITY);
    // One shared mesh for every ring.
    expect(new Set(v.map((m) => m.mesh)).size).toBe(1);
    expect(v[0].mesh).toBe(mesh);
    o.dispose();
  });

  it('fewer points than the window show only those; clear() hides everything; no points clears', () => {
    const { record, o } = make();
    o.setPoints(pts(2), 1);
    expect(ringItems(record, o).map((m) => m.x)).toEqual([10, 0]);
    o.clear();
    expect(itemsOf(record, o)).toHaveLength(0);
    expect(o.visible).toBe(false);
    o.setPoints(pts(5), 0);
    expect(ringItems(record, o)).toHaveLength(3);
    o.setPoints([], 0);
    expect(itemsOf(record, o)).toHaveLength(0);
    o.dispose();
  });

  it('dispose frees the ring and ribbon meshes from the record', () => {
    const { record, o } = make();
    o.setPoints(pts(4), 0);
    expect(record.meshDefs.length).toBe(2);
    o.dispose();
    expect(record.meshDefs).toHaveLength(0);
    expect(itemsOf(record, o)).toHaveLength(0);
  });
});

describe('PatrolMarkerOverlay ring occlusion', () => {
  it('both ring tiers are depth-tested, not depth-written, with a negative polygon offset, normal-blended, double-sided', () => {
    const { record, o } = make();
    o.setPoints([{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 1 }], 0);
    const v = ringItems(record, o);
    expect(v).toHaveLength(2);
    for (const m of v) {
      expect(m.depth).toBe(0); // DEPTH_DEFAULT: tested, never written for a blended item
      expect(m.offsetFactor).toBeLessThan(0);
      expect(m.offsetUnits).toBeLessThan(0);
      expect(m.blend).toBe(BLEND_NORMAL);
      expect(m.cull).toBe(CULL_NONE);
      expect(m.order).toBe(11);
    }
  });
});

describe('PatrolMarkerOverlay ribbon', () => {
  it('is normal-blended, vertex-coloured, depth-tested with a negative polygon offset; hidden until a ribbon is shown', () => {
    const { record, o } = make();
    expect(o.ribbonIndexCount).toBe(0);
    expect(itemsOf(record, o)).toHaveLength(0);
    o.setPoints(pts(5), 0);
    o.showRibbon(10);
    const r = itemsOf(record, o).find((i) => i.count > 0)!;
    expect(r.blend).toBe(BLEND_NORMAL);
    expect(r.a).toBe(PATROL_RIBBON_OPACITY);
    expect(r.offsetFactor).toBeLessThan(0);
    expect(r.offsetUnits).toBeLessThan(0);
    expect(r.depth).toBe(0);
    o.dispose();
  });

  it('showRibbon sets the draw count from the path vertices (6 indices a segment); fewer than two draw nothing; clear() hides it', () => {
    const { record, o } = make();
    o.setPoints(pts(5), 0);
    o.showRibbon(10); // 5 path vertices
    expect(o.ribbonIndexCount).toBe(24);
    expect(itemsOf(record, o).find((i) => i.count > 0)!.count).toBe(24);
    o.showRibbon(2);
    expect(o.ribbonIndexCount).toBe(0);
    o.showRibbon(10);
    o.clear();
    expect(o.ribbonIndexCount).toBe(0);
    expect(itemsOf(record, o)).toHaveLength(0);
    o.dispose();
  });

  it('the scratch buffer main.ts fills has one slot per ring', () => {
    const b = createPatrolScratch();
    expect(b).toHaveLength(PATROL_MARKERS_SHOWN);
    expect(b[0]).not.toBe(b[1]);
  });

  it('an update reuses the one ribbon mesh and its buffers, bumping the mesh version instead of redefining', () => {
    const { record, o } = make();
    o.setPoints(pts(8), 0);
    o.showRibbon(8);
    const defs = record.meshDefs.length;
    const arr = o.ribbonBuffers.position;
    const ribbon = itemsOf(record, o).find((i) => i.count > 0)!.mesh;
    const v0 = record.meshDefs.find((d) => d.id === ribbon)!.version;
    o.setPoints(pts(8), 3);
    o.showRibbon(12);
    expect(record.meshDefs.length).toBe(defs);
    expect(o.ribbonBuffers.position).toBe(arr);
    const ribbon2 = itemsOf(record, o).find((i) => i.count > 0)!;
    expect(ribbon2.mesh).toBe(ribbon);
    expect(record.meshDefs.find((d) => d.id === ribbon)!.version).toBeGreaterThan(v0);
    o.dispose();
  });
});

describe('AutoPlayController.onRouteProgress', () => {
  const SWORD = 0x50000301;
  const HEAVY = 44;
  const setup = () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: HEAVY, name: 'Heavy Weapons', training: 'trained', base: 200, buffed: 200 }];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
    host.me.x = 96; host.me.y = 96;
    const anchor = { x: 96 + ((0 >>> 0)), y: 96 };
    const said: string[] = [];
    let clock = 0;
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
    const calls: Array<{ points: ReadonlyArray<RoutePoint>; next: number }> = [];
    const c = new AutoPlayController({
      engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside',
      engage: () => true, say: (l) => { said.push(l); }, patrolPlan: async () => outdoorPatrolPlan(anchor), now: () => clock,
    });
    c.onRouteProgress = (points, next) => { calls.push({ points, next }); };
    return { api, c, calls, anchor, advance: (ms: number) => { clock += ms; } };
  };

  it('start: the ring (global metres) and the engine\'s current point; a changed waypoint says again, an unchanged one does not', async () => {
    const { api, c, calls, anchor, advance } = setup();
    await c.setPatrol(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].points).toHaveLength(8);
    patrolRing(anchor).forEach((g, i) => {
      const back = parseMapCoords(outdoorPatrolPlan(anchor).route.points[i])!;
      expect(calls[0].points[i].x).toBeCloseTo(back.x, 6);
      expect(calls[0].points[i].z).toBeCloseTo(back.y, 6);
      expect(calls[0].points[i].x).toBeCloseTo(g.x, 1);
      expect(Number.isNaN(calls[0].points[i].y)).toBe(true);
    });
    const first = calls[0].next;
    expect(first).toBe(api.routine.status().nav?.point);
    // Inside the poll interval, and with the waypoint unchanged: silent.
    c.tick({ teleporting: false });
    advance(ROUTE_POLL_MS);
    c.tick({ teleporting: false });
    expect(calls).toHaveLength(1);
    // The engine moves on; the next poll (not before ROUTE_POLL_MS) says it.
    const spy = vi.spyOn(api.routine, 'status').mockReturnValue({ nav: { route: 'DreamWeave Patrol', point: (first + 1) % 8, done: false } } as never);
    advance(ROUTE_POLL_MS - 1);
    c.tick({ teleporting: false });
    expect(calls).toHaveLength(1);
    advance(1);
    c.tick({ teleporting: false });
    expect(calls).toHaveLength(2);
    expect(calls[1].next).toBe((first + 1) % 8);
    advance(ROUTE_POLL_MS);
    c.tick({ teleporting: false });
    expect(calls).toHaveLength(2);
    spy.mockRestore();
    await c.setFight(false);
  });

  it('stop(takeover) delivers []; so does Patrol off with Fight kept, and Fight alone says nothing', async () => {
    const a = setup();
    await a.c.setPatrol(true);
    a.c.stop('takeover');
    expect(a.calls[a.calls.length - 1]).toEqual({ points: [], next: 0 });
    const b = setup();
    await b.c.setPatrol(true);
    await b.c.setPatrol(false);
    expect(b.calls[b.calls.length - 1].points).toEqual([]);
    expect(b.c.state).toEqual({ fight: true, patrol: false });
    await b.c.setFight(false);
    const f = setup();
    await f.c.setFight(true);
    expect(f.calls).toEqual([]);
    await f.c.setFight(false);
    expect(f.calls).toEqual([]);
  });
});

describe('AutoPlayController.setRun (Nav only)', () => {
  it('Nav only walks the route with combat off and says the route; stop says []; Attack+Nav then Nav only restarts', async () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    host.me.x = 96; host.me.y = 96;
    const anchor = { x: 96, y: 96 };
    const calls: Array<{ points: ReadonlyArray<RoutePoint>; next: number }> = [];
    const said: string[] = [];
    const status: string[][] = [];
    const c = new AutoPlayController({
      engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => ({ items: [], skills: [] }), threadState: () => 'outside',
      engage: () => true, say: (l) => { said.push(l); }, patrolPlan: async () => outdoorPatrolPlan(anchor), now: () => 0,
      status: (l) => { status.push(l); },
    });
    c.onRouteProgress = (points, next) => { calls.push({ points, next }); };
    await c.setRun(false, true);
    expect(c.state).toEqual({ fight: false, patrol: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].points).toHaveLength(8);
    const prof = api.routine.loadedProfile;
    expect(prof?.name).toBe('DreamWeave Auto');
    expect(prof?.modules.combat).toBe(false);
    expect(prof?.modules.navigation).toBe(true);
    expect(status[status.length - 1]).toEqual([AUTO_STATUS.navOnly]);
    c.stop('takeover');
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(calls[calls.length - 1].points).toEqual([]);
    expect(said).toEqual([AUTO_COPY.takeover]);
    await c.setRun(false, false);
    expect(c.state).toEqual({ fight: false, patrol: false });
  });
});

describe('Nav-only profile', () => {
  it('combat off also turns the ammo craft off; consumables stay for vitals; the Attack profile keeps both', () => {
    const lo = { items: [], consumables: ['Healing Kit'], unexamined: [] };
    const nav = buildAutoProfile(lo, outdoorPatrolPlan({ x: 96, y: 96 }).route, { combat: false });
    expect(nav.modules.combat).toBe(false);
    expect(nav.modules.vitals).toBe(true);
    expect(nav.settings?.DreamWeaveAmmoCraft).toBe(false);
    expect(nav.vtank?.consumables).toEqual(['Healing Kit']);
    const atk = buildAutoProfile(lo, outdoorPatrolPlan({ x: 96, y: 96 }).route);
    expect(atk.modules.combat).toBe(true);
    expect(atk.settings?.DreamWeaveAmmoCraft).toBe(true);
  });
});

describe('AutoPlayController Nav-only runs', () => {
  const SWORD = 0x50000301;
  const HEAVY = 44;
  const rig = (zone: { v: 'outside' | 'inside' | 'unknown' } = { v: 'outside' }) => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: HEAVY, name: 'Heavy Weapons', training: 'trained', base: 200, buffed: 200 }];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
    host.me.x = 96; host.me.y = 96;
    const said: string[] = [];
    const calls: Array<{ points: ReadonlyArray<RoutePoint>; next: number }> = [];
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
    const c = new AutoPlayController({
      engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => zone.v,
      engage: () => true, say: (l) => { said.push(l); }, patrolPlan: async () => outdoorPatrolPlan({ x: 96, y: 96 }), now: () => 0,
    });
    c.onRouteProgress = (points, next) => { calls.push({ points, next }); };
    return { api, c, said, calls, zone };
  };
  const combat = (api: AgentApi) => api.routine.loadedProfile?.modules.combat;

  it('entering a Thread stops it and says the Thread line', async () => {
    const { c, said } = rig();
    await c.setRun(false, true);
    expect(c.state).toEqual({ fight: false, patrol: true });
    c.onThreadState('inside');
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(said).toEqual([AUTO_COPY.thread]);
  });

  it('a player key takes over: the takeover line, everything off', async () => {
    const { c, said } = rig();
    await c.setRun(false, true);
    c.onMovementSource('key_down');
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(said).toEqual([AUTO_COPY.takeover]);
  });

  it('a teleport tick stops it (the portal line waits for the arrival zone)', async () => {
    const { c, said } = rig();
    await c.setRun(false, true);
    c.tick({ teleporting: false });
    c.tick({ teleporting: true });
    expect(c.state).toEqual({ fight: false, patrol: false });
    c.onThreadState('outside');
    expect(said).toEqual([AUTO_COPY.teleport]);
  });

  it('refused at start inside a Thread: one line, nothing started', async () => {
    const { c, said, api, calls } = rig({ v: 'inside' });
    await c.setRun(false, true);
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(said).toEqual([AUTO_COPY.thread]);
    expect(api.routine.loadedProfile).toBeNull();
    expect(calls).toEqual([]);
  });

  it('refused with the zone unknown: the waiting line', async () => {
    const { c, said } = rig({ v: 'unknown' });
    await c.setRun(false, true);
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(said).toEqual([AUTO_COPY.zoneUnknown]);
  });

  it('the setRun restart matrix: (T,T)->(F,T), (F,T)->(T,F), (F,T)->(T,T)', async () => {
    const a = rig();
    await a.c.setRun(true, true);
    expect(a.c.state).toEqual({ fight: true, patrol: true });
    expect(combat(a.api)).toBe(true);
    await a.c.setRun(false, true);
    expect(a.c.state).toEqual({ fight: false, patrol: true });
    expect(combat(a.api)).toBe(false);
    await a.c.setRun(true, false);
    expect(a.c.state).toEqual({ fight: true, patrol: false });
    expect(combat(a.api)).toBe(true);
    expect(a.api.routine.loadedProfile?.navRoute).toBeUndefined();
    await a.c.setRun(false, true);
    await a.c.setRun(true, true);
    expect(a.c.state).toEqual({ fight: true, patrol: true });
    expect(combat(a.api)).toBe(true);
    expect(a.api.routine.loadedProfile?.navRoute).toBeTruthy();
    // No chat line from any of these restarts.
    expect(a.said).toEqual([]);
  });

  it('setRun(false, true) un-awaited, then setRun(false, false): ends off and the last route progress is []', async () => {
    const { c, calls, api } = rig();
    const first = c.setRun(false, true);
    const second = c.setRun(false, false);
    await Promise.all([first, second]);
    expect(c.state).toEqual({ fight: false, patrol: false });
    if (calls.length) expect(calls[calls.length - 1].points).toEqual([]);
    expect(api.routine.loadedProfile?.name === 'DreamWeave Auto' && api.routine.status().running).not.toBe(true);
  });
});

describe('routePointsToRender (the render-frame conversion main.ts uses)', () => {
  const out3 = (): RoutePoint[] => [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }];
  const ctx = (over: Partial<RouteRenderCtx> = {}): RouteRenderCtx => ({
    inDungeon: false, lbX: 0, lbY: 0, offX: 0, offY: 0, groundY: () => null, feetY: 7, ...over,
  });
  const route: RoutePoint[] = Array.from({ length: 5 }, (_, i) => ({ x: 1000 + i, y: Number.NaN, z: 2000 + i }));

  it('outdoors: global x, z unchanged; NaN height is the terrain height there; wraps from next', () => {
    const out = out3();
    const n = routePointsToRender(route, 4, ctx({ groundY: (x, z) => x / 100 + z / 1000 }), out);
    expect(n).toBe(3);
    expect(out.map((p) => [p.x, p.z])).toEqual([[1004, 2004], [1000, 2000], [1001, 2001]]);
    expect(out[0].y).toBeCloseTo(1004 / 100 + 2004 / 1000, 9);
  });

  it('a dungeon: the landblock origin and the stream offset are subtracted; a finite route height is kept', () => {
    const out = out3();
    const pts: RoutePoint[] = [{ x: 5000, y: 3.5, z: 6000 }];
    expect(routePointsToRender(pts, 0, ctx({ inDungeon: true, lbX: 4608, lbY: 5760, offX: 10, offY: -20 }), out)).toBe(1);
    expect(out[0]).toEqual({ x: 5000 - 4608 - 10, y: 3.5, z: 6000 - 5760 + 20 });
  });

  it('a dungeon NaN height asks the dungeon floor resolver at the converted x, z; none answering falls back to the feet', () => {
    const asked: Array<[number, number]> = [];
    const out = out3();
    const pts: RoutePoint[] = [{ x: 5000, y: Number.NaN, z: 6000 }, { x: 5001, y: Number.NaN, z: 6001 }];
    routePointsToRender(pts, 0, ctx({ inDungeon: true, lbX: 4608, lbY: 5760, groundY: (x, z) => { asked.push([x, z]); return x === 392 ? -12 : null; } }), out);
    expect(asked).toEqual([[392, 240], [393, 241]]);
    expect(out[0].y).toBe(-12);
    expect(out[1].y).toBe(7);
  });

  it('outdoors, no terrain loaded there (null) falls back to the feet height', () => {
    const out = out3();
    routePointsToRender(route, 0, ctx(), out);
    expect(out.map((p) => p.y)).toEqual([7, 7, 7]);
  });

  it('output is always finite: a NaN ground or position leaves that point out; fewer points than slots write only those', () => {
    const out = out3();
    const n = routePointsToRender(route, 0, ctx({ groundY: (x) => (x === 1001 ? Number.NaN : 1) }), out);
    expect(n).toBe(2);
    expect(out.slice(0, n).every((p) => [p.x, p.y, p.z].every(Number.isFinite))).toBe(true);
    expect(out.slice(0, n).map((p) => p.x)).toEqual([1000, 1002]);
    expect(routePointsToRender([{ x: Number.NaN, y: 1, z: 1 }], 0, ctx(), out)).toBe(0);
    expect(routePointsToRender([], 0, ctx(), out)).toBe(0);
    expect(routePointsToRender(route.slice(0, 2), 1, ctx(), out)).toBe(2);
  });
});
