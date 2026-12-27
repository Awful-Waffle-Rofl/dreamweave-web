/**
 * DreamWeave fork, auto-play MVP task 5A: Patrol outdoors (dreamweave/autoplay/patrolRing.ts, AutoPlayController.setPatrol).
 *
 * - patrolRing / ringRoute: 8 points on a 28 m circle round the anchor, first due north, clockwise; a circular route.
 * - setPatrol: turning Patrol on turns Fight on and runs the auto profile with the ring as its route and a 40 m hold at the
 *   anchor; turning Fight off turns Patrol off.
 * - On the real engine (FakeHost): a monster 8 m from the character but 45 m from the anchor is never fought (and one 39 m
 *   from it is); a fought monster that goes past 40 m is left; an unreachable ring point is skipped; after a fight the
 *   route walks on from the point nearest the character.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, parseMapCoords } from '../packages/renderer/src/agent/AgentApi.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import type { Route } from '../packages/shared/src/routines/index.ts';
import { createEngageFilter } from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { AUTO_PROFILE_NAME } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { AutoPlayController, type AutoPlayDeps } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import {
  PATROL_RADIUS_M, PATROL_ROUTE_NAME, RING_POINTS, RING_RADIUS_M, outdoorPatrolPlan, patrolPlanAt, patrolRing, ringRoute,
} from '../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { AUTO_COPY } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';

const SWORD = 0x50000301;
const HEAVY = 44;
const skill = (id: number, name: string) => ({ id, name, training: 'trained' as const, base: 200, buffed: 200 });
const SPELL_TABLE = {
  spells: new Map([
    [27, { name: 'Flame Bolt I', desc: '', category: 120, school: 1, bitfield: 0, power: 1, baseMana: 10 }],
    [6, { name: 'Heal Self I', desc: '', category: 900, school: 2, bitfield: 0x8 | 0x4, power: 1, baseMana: 10 }],
  ]),
};
/** The fake's landblock origin (global metres): local + this = global. */
const OX = ((HOLTBURG >>> 24) & 0xff) * 192;
const OY = ((HOLTBURG >>> 16) & 0xff) * 192;
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

describe('patrolRing / ringRoute', () => {
  it('8 points, all 28 m from the anchor, the first due north, then clockwise', () => {
    expect(PATROL_RADIUS_M).toBe(40);
    expect(RING_RADIUS_M).toBe(28);
    expect(RING_POINTS).toBe(8);
    const anchor = { x: 21_000, y: 33_000 };
    const ring = patrolRing(anchor);
    expect(ring).toHaveLength(8);
    for (const p of ring) expect(dist(p, anchor)).toBeCloseTo(28, 9);
    // Bearing 0 = north (+y), 90 = east (+x).
    const bearing = (p: { x: number; y: number }) => ((Math.atan2(p.x - anchor.x, p.y - anchor.y) * 180) / Math.PI + 360) % 360;
    expect(bearing(ring[0]) % 360).toBeCloseTo(0, 6);
    ring.forEach((p, i) => expect(bearing(p)).toBeCloseTo(i * 45, 6));
    expect(ring[2].x).toBeGreaterThan(anchor.x); // east
    expect(ring[4].y).toBeLessThan(anchor.y); // south
  });

  it('a circular route named DreamWeave Patrol, its points the ring in map coordinates', () => {
    const anchor = { x: 21_000, y: 33_000 };
    const r = ringRoute(anchor);
    expect(r.name).toBe(PATROL_ROUTE_NAME);
    expect(PATROL_ROUTE_NAME).toBe('DreamWeave Patrol');
    expect(r.mode).toBe('circular');
    expect(r.points).toHaveLength(8);
    r.points.forEach((pt, i) => {
      const g = parseMapCoords(pt)!;
      expect(dist(g, patrolRing(anchor)[i])).toBeLessThan(0.05);
    });
    expect(outdoorPatrolPlan(anchor).hold).toEqual({ x: anchor.x, y: anchor.y, meters: 40 });
    expect(outdoorPatrolPlan(anchor).route).toEqual(r);
  });
});

describe('patrolPlanAt (main.ts: ring vs dungeon by the sealed-interior flag at turn-on)', () => {
  it('outdoors (a house interior included): the ring at the position; no position (or no dungeon tour yet): refused with its line', () => {
    const pos = { x: 21_000, y: 33_000 };
    expect(patrolPlanAt({ inDungeon: false, pos })).toEqual(outdoorPatrolPlan(pos));
    // A dungeon is the tour's (verify-dreamweave-autoplay-tour.ts); with no tour to give yet, the no-position line.
    expect(patrolPlanAt({ inDungeon: true, pos })).toEqual({ refused: AUTO_COPY.patrolNoPosition });
    expect(patrolPlanAt({ inDungeon: false, pos: null })).toEqual({ refused: AUTO_COPY.patrolNoPosition });
  });
});

describe('Patrol on the real engine', () => {
  let host: FakeHost;
  let api: AgentApi;
  let said: string[];
  let zone: 'unknown' | 'outside' | 'inside';
  let anchor: { x: number; y: number };
  let lof: Map<number, { dist: number; blockedAt: number | null } | null>;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    said = [];
    zone = 'outside';
    lof = new Map();
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => SPELL_TABLE;
    host.lineOfFire = (g) => (lof.has(g) ? lof.get(g)! : { dist: 0, blockedAt: null });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [skill(HEAVY, 'Heavy Weapons')];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
    // The middle of the fake's landblock, so the whole ring is on it.
    host.me.x = 96;
    host.me.y = 96;
    anchor = { x: OX + 96, y: OY + 96 };
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
  const engage = () => createEngageFilter({ lineOfFire: (g) => host.lineOfFire!(g), petOwner: () => 0, now: () => host.now(), rangeM: () => 10 });
  const controller = (over: Partial<AutoPlayDeps> = {}) => new AutoPlayController({
    engageRangeM: () => 8, startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => zone, engage: engage(),
    say: (l) => { said.push(l); }, patrolPlan: async () => outdoorPatrolPlan(anchor), ...over,
  });
  /** A monster at an offset (metres east, north) from the anchor. */
  const monster = (guid: number, east: number, north: number) => host.add({ guid, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 96 + east, y: 96 + north });
  const attacked = (g: number) => host.sent.some((x) => x.startsWith(`attack ${g.toString(16)} `));
  const me = () => api.self()!.pos;
  const navPoint = () => api.routine.status().nav?.point;

  it('setPatrol(true): Fight and Patrol on, the ring loaded as the route, a 40 m hold at the anchor; setFight(false): both off', async () => {
    const changes: Array<{ fight: boolean; patrol: boolean }> = [];
    const hold = vi.spyOn(api.routine, 'setHold');
    const c = controller();
    c.onChange = (s) => { changes.push(s); };
    await c.setPatrol(true);
    expect(c.state).toEqual({ fight: true, patrol: true });
    const p = api.routine.loadedProfile!;
    expect(p.name).toBe(AUTO_PROFILE_NAME);
    expect(p.navRoute).toBe(PATROL_ROUTE_NAME);
    expect(p.routes).toEqual([ringRoute(anchor)]);
    expect(p.modules.navigation).toBe(true);
    expect(p.settings?.EnableNav).toBe(true);
    expect(hold).toHaveBeenLastCalledWith({ x: anchor.x, y: anchor.y, meters: 40 });
    expect(api.routine.targetFilter).not.toBeNull();
    // It walks the ring.
    const from = { ...me() };
    await step(4000);
    expect(dist(me(), from)).toBeGreaterThan(5);
    await c.setFight(false);
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(api.routine.targetFilter).toBeNull();
    expect(hold).toHaveBeenLastCalledWith(null);
    expect(changes[0]).toEqual({ fight: true, patrol: true });
    expect(changes[changes.length - 1]).toEqual({ fight: false, patrol: false });
    expect(said).toEqual([]);
  });

  it('Patrol turned on while fighting: the run is restarted with the route, Fight stays on; Patrol off: fighting in place again', async () => {
    const c = controller();
    await c.setFight(true);
    expect(api.routine.loadedProfile?.navRoute).toBeUndefined();
    await c.setPatrol(true);
    expect(c.state).toEqual({ fight: true, patrol: true });
    expect(api.routine.loadedProfile?.navRoute).toBe(PATROL_ROUTE_NAME);
    await c.setPatrol(false);
    expect(c.state).toEqual({ fight: true, patrol: false });
    expect(api.routine.loadedProfile?.name).toBe(AUTO_PROFILE_NAME);
    expect(api.routine.loadedProfile?.navRoute).toBeUndefined();
    // Restarting is the controller's own doing: no line.
    expect(said).toEqual([]);
  });

  it('inside a Thread or unknown zone: Patrol is refused like Fight', async () => {
    zone = 'inside';
    const c = controller();
    await c.setPatrol(true);
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(said).toEqual([AUTO_COPY.thread]);
  });

  it('a refused plan: one line, nothing started', async () => {
    const c = controller({ patrolPlan: async () => ({ refused: 'No patrol here.' }) });
    await c.setPatrol(true);
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(said).toEqual(['No patrol here.']);
  });

  it('from the panel, a refused plan: one line, and the run fights without a route; Nav alone still starts nothing', async () => {
    const none = { buff: false, loot: null };
    for (const [refused, line] of [[AUTO_COPY.patrolTourTooSmall, AUTO_COPY.patrolTourTooSmall], [AUTO_COPY.patrolTourIncomplete, AUTO_COPY.patrolLater], [AUTO_COPY.patrolNoPosition, AUTO_COPY.patrolLater]]) {
      said.length = 0;
      const c = controller({ patrolPlan: async () => ({ refused }) });
      await c.runFromPanel({ attack: true, nav: true }, none);
      expect(c.state).toEqual({ fight: true, patrol: false });
      expect(api.routine.loadedProfile?.name).toBe(AUTO_PROFILE_NAME);
      expect(api.routine.loadedProfile?.navRoute).toBeUndefined();
      expect(said).toEqual([line]);
      await c.runFromPanel({ attack: false, nav: false }, none);
      expect(c.state).toEqual({ fight: false, patrol: false });
      said.length = 0;
      await c.runFromPanel({ attack: false, nav: true }, none);
      expect(c.state).toEqual({ fight: false, patrol: false });
      expect(api.routine.loadedProfile).toBeNull();
      expect(said).toEqual([refused]);
    }
  });

  it('from the panel, a retry (Nav off and on) that finds a route patrols', async () => {
    let ready = false;
    const base = controller();
    const planned = (base as unknown as { deps: { patrolPlan: () => Promise<unknown> } }).deps.patrolPlan;
    const c = controller({ patrolPlan: (async () => (ready ? planned() : { refused: AUTO_COPY.patrolTourIncomplete })) as never });
    const none = { buff: false, loot: null };
    await c.runFromPanel({ attack: true, nav: true }, none);
    ready = true;
    await c.runFromPanel({ attack: true, nav: false }, none);
    expect(c.state).toEqual({ fight: true, patrol: false });
    await c.runFromPanel({ attack: true, nav: true }, none);
    expect(c.state).toEqual({ fight: true, patrol: true });
    expect(api.routine.loadedProfile?.navRoute).toBe(PATROL_ROUTE_NAME);
    await c.setFight(false);
  });

  it('a refused plan while fighting: Fight stays on and keeps running', async () => {
    const c = controller({ patrolPlan: async () => ({ refused: 'No patrol here.' }) });
    await c.setFight(true);
    await c.setPatrol(true);
    expect(c.state).toEqual({ fight: true, patrol: false });
    expect(api.routine.loadedProfile?.name).toBe(AUTO_PROFILE_NAME);
    expect(said).toEqual(['No patrol here.']);
  });

  it('a monster 8 m from the character but 45 m from the anchor is not attacked; one 39 m from it is', async () => {
    // The character 37 m north of the anchor.
    host.me.y = 96 + 37;
    monster(0x80002001, 0, 45);
    const c = controller();
    await c.setPatrol(true);
    await step(3000);
    expect(attacked(0x80002001), api.routine.history().join('\n')).toBe(false);
    // Positive control: the same, 39 m from the anchor.
    host.objs.delete(0x80002001);
    host.me.x = 96; host.me.y = 96 + 37;
    host.keys.clear();
    await c.setFight(false);
    monster(0x80002002, 0, 39);
    await c.setPatrol(true);
    await step(3000);
    expect(attacked(0x80002002), api.routine.history().join('\n')).toBe(true);
  });

  it('a fought monster that goes past 40 m from the anchor is left within 1 s', async () => {
    host.me.y = 96 + 33;
    const g = 0x80002003;
    const m = monster(g, 0, 38);
    const times: number[] = [];
    const attack = host.attack;
    host.attack = (guid, p, h) => { if (guid === g) times.push(host.t); attack(guid, p, h); };
    const c = controller();
    await c.setPatrol(true);
    const fight = async (ms: number) => { for (let t = 0; t < ms; t += 100) { if (host.pending) { host.pending = false; api.pushAttackDone(); } await step(100); } };
    await fight(3000);
    expect(times.length, api.routine.history().join('\n')).toBeGreaterThan(1);
    // Out past the hold, still 8 m from the character and in the open.
    const out = host.t;
    m.x = 96; m.y = 96 + 42;
    host.me.x = 96; host.me.y = 96 + 34;
    await fight(4000);
    expect(times.filter((t) => t > out + 1000), api.routine.history().join('\n')).toEqual([]);
  });

  it('an unreachable ring point (open sea) is skipped: the walk goes on to the next one', async () => {
    const ring = patrolRing(anchor);
    // Point 3 (southeast) is open sea; everything else is land the host can't describe.
    host.navTerrain = (x, y) => (dist({ x, y }, ring[3]) < 3 ? { sea: true, steep: false, wade: 0, height: 0 } : null);
    const c = controller();
    await c.setPatrol(true);
    let skippedAt = -1;
    let reached4 = false;
    for (let t = 0; t < 90_000 && !reached4; t += 500) {
      await step(500);
      if (skippedAt < 0 && api.routine.history().some((h) => /point 4: .*open sea/.test(h))) skippedAt = host.t;
      if (skippedAt >= 0 && dist(me(), ring[4]) < 3) reached4 = true;
    }
    expect(skippedAt, api.routine.history().join('\n')).toBeGreaterThan(0);
    expect(reached4, api.routine.history().join('\n')).toBe(true);
    expect(c.state).toEqual({ fight: true, patrol: true });
  });

  it('after a fight the route goes on to the point it was heading for, even from the far side of the ring', async () => {
    const ring = patrolRing(anchor);
    const c = controller();
    // Started at the anchor: the run's first point is the one nearest it.
    await c.setPatrol(true);
    const first = navPoint()!;
    expect(first).toBeGreaterThanOrEqual(0);
    // The fight carries the character to the far side of the ring from that point, nearer another point: the nearest-point
    // resume of the first version went there; the route now goes on to the point the run was heading for.
    const far = (first + 4) % RING_POINTS;
    const g = 0x80002004;
    const at = { x: anchor.x + (ring[far].x - anchor.x) * 0.7, y: anchor.y + (ring[far].y - anchor.y) * 0.7 };
    host.me.x = at.x - OX; host.me.y = at.y - OY;
    host.keys.clear();
    monster(g, at.x - OX - 96 + 3, at.y - OY - 96);
    const fight = async (ms: number) => { for (let t = 0; t < ms; t += 100) { if (host.pending) { host.pending = false; api.pushAttackDone(); } await step(100); } };
    await fight(2000);
    expect(attacked(g), api.routine.history().join('\n')).toBe(true);
    expect(navPoint()).toBe(first);
    // The monster dies.
    host.dying.add(g);
    host.objs.delete(g);
    host.pending = false;
    let next: number | undefined;
    for (let t = 0; t < 15_000 && next === undefined; t += 100) {
      await step(100);
      if (/^route /.test(api.routine.status().acting ?? '')) next = navPoint();
    }
    expect(next, api.routine.history().join('\n')).toBe(first);
    // And it walks there and reaches it (the route moves on to the point after it).
    let reached = false;
    for (let t = 0; t < 20_000 && !reached; t += 100) { await step(100); reached = navPoint() === (first + 1) % RING_POINTS; }
    expect(reached, api.routine.history().join('\n')).toBe(true);
  });

  // Final review Important 1: a restart mid-fight (stop + start) must order a new attack; the old order was cancelled by
  // the stop (stopMoving), and the macro's one-order-per-target memory would otherwise wait it out for up to 60 s.
  const attacks = (g: number) => host.sent.filter((x) => x.startsWith(`attack ${g.toString(16)} `)).length;
  // Each swing ends as the server's AttackDone would end it, so a new order is never held behind a pending one.
  const fight = async (ms: number) => { for (let t = 0; t < ms; t += 100) { if (host.pending) { host.pending = false; api.pushAttackDone(); } await step(100); } };

  it('after a fight just past a point, the route goes on to the next point, not back to the one it ran by (no reversal)', async () => {
    const ring = patrolRing(anchor);
    const c = controller();
    await c.setPatrol(true);
    const first = navPoint()!;
    // The character is a quarter of the way along the leg from the point before `first` to `first`, 4 m inside the ring: the
    // nearest ring point is the one it has just run by (about 10 m), `first` is about 19 m on.
    const prev = (first + RING_POINTS - 1) % RING_POINTS;
    const along = { x: ring[prev].x + (ring[first].x - ring[prev].x) * 0.25, y: ring[prev].y + (ring[first].y - ring[prev].y) * 0.25 };
    const len = Math.hypot(anchor.x - along.x, anchor.y - along.y);
    const at = { x: along.x + ((anchor.x - along.x) / len) * 4, y: along.y + ((anchor.y - along.y) / len) * 4 };
    expect(dist(at, ring[prev])).toBeLessThan(dist(at, ring[first]));
    host.me.x = at.x - OX; host.me.y = at.y - OY;
    host.keys.clear();
    const g = 0x80002006;
    monster(g, at.x - OX - 96 + 3, at.y - OY - 96);
    await fight(2000);
    expect(attacked(g), api.routine.history().join('\n')).toBe(true);
    host.dying.add(g);
    host.objs.delete(g);
    host.pending = false;
    let next: number | undefined;
    for (let t = 0; t < 15_000 && next === undefined; t += 100) {
      await step(100);
      if (/^route /.test(api.routine.status().acting ?? '')) next = navPoint();
    }
    expect(next, api.routine.history().join('\n')).toBe(first);
  });

  it('a walk stopped by a hit mid-leg does not advance the route: the point is walked again (not skipped, not turned back from)', async () => {
    const ring = patrolRing(anchor);
    const c = controller();
    await c.setPatrol(true);
    const first = navPoint()!;
    // On its way to `first`; a hit that is no monster the macro fights (none in sight) stops the walk.
    await step(1500);
    expect(navPoint()).toBe(first);
    api.pushChat('The Drudge Servant slashes your lower leg for 30 points of slashing damage!', 0x15);
    let stopped = false;
    for (let t = 0; t < 3000 && !stopped; t += 100) { await step(100); stopped = api.routine.history().some((h) => /under attack/.test(h)); }
    expect(stopped, api.routine.history().join('\n')).toBe(true);
    expect(navPoint(), api.routine.history().join('\n')).toBe(first);
    // And it goes on to reach that point, then the next one.
    let reached = false;
    for (let t = 0; t < 30_000 && !reached; t += 500) { await step(500); reached = dist(me(), ring[first]) < 4 || navPoint() === (first + 1) % RING_POINTS; }
    expect(reached, api.routine.history().join('\n')).toBe(true);
  });

  it('a point hit on every walk is given up on after CUT_SHORT_MAX tries: the route moves on rather than standing at it', async () => {
    const c = controller();
    await c.setPatrol(true);
    const first = navPoint()!;
    // A hit every tick for 3 s: the character cannot have run the 28 m to the point (a run is 4 m/s on the fake), so a route that has
    // moved off it did so by giving up on it.
    for (let t = 0; t < 3000 && navPoint() === first; t += 100) {
      api.pushChat('The Drudge Servant slashes your lower leg for 30 points of slashing damage!', 0x15);
      await step(100);
    }
    expect(navPoint(), api.routine.history().join('\n')).not.toBe(first);
    expect(dist(me(), patrolRing(anchor)[first])).toBeGreaterThan(8);
  });

  it('a leg with four separate fought engagements does not give its point up (only unfought cut-shorts count)', async () => {
    const c = controller();
    await c.setPatrol(true);
    const first = navPoint()!;
    for (let k = 0; k < 4; k++) {
      await step(600);
      const before = api.routine.history().filter((h) => /under attack/.test(h)).length;
      api.pushChat('The Drudge Servant slashes your lower leg for 30 points of slashing damage!', 0x15);
      for (let t = 0; t < 3000 && api.routine.history().filter((h) => /under attack/.test(h)).length === before; t += 100) await step(100);
      expect(api.routine.history().filter((h) => /under attack/.test(h)).length, api.routine.history().join('\n')).toBe(before + 1);
      // The attacker is there: fought and killed.
      const g = 0x80002100 + k;
      host.add({ guid: g, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x + 3, y: host.me.y });
      await fight(2000);
      expect(attacked(g), api.routine.history().join('\n')).toBe(true);
      host.dying.add(g); host.objs.delete(g); host.pending = false;
      // Back to the middle of the ring (every leg about equally near), so the forward resume's geometry is the same each round.
      host.me.x = 96; host.me.y = 96; host.keys.clear();
      for (let t = 0; t < 8000 && !/^route /.test(api.routine.status().acting ?? ''); t += 100) await step(100);
      expect(navPoint(), `after engagement ${k + 1}\n${api.routine.history().join('\n')}`).toBe(first);
    }
  });

  it('Patrol turned on mid-fight: a new attack order on the same monster within 2 s', async () => {
    const g = 0x80002005;
    monster(g, 2, 0);
    const c = controller();
    await c.setFight(true);
    await fight(3000);
    const before = attacks(g);
    expect(before, api.routine.history().join('\n')).toBeGreaterThan(0);
    await c.setPatrol(true);
    expect(c.state).toEqual({ fight: true, patrol: true });
    await fight(2000);
    expect(attacks(g), api.routine.history().join('\n')).toBeGreaterThan(before);
  });

  it('a takeover mid-fight, then Fight on again: a new attack order on the same monster within 2 s', async () => {
    const g = 0x80002006;
    monster(g, 2, 0);
    const c = controller();
    await c.setFight(true);
    await fight(3000);
    const before = attacks(g);
    expect(before, api.routine.history().join('\n')).toBeGreaterThan(0);
    c.onMovementSource('key_down');
    expect(c.state).toEqual({ fight: false, patrol: false });
    await fight(1000);
    await c.setFight(true);
    await fight(2000);
    expect(attacks(g), api.routine.history().join('\n')).toBeGreaterThan(before);
  });

  it('a takeover or Fight off while the patrol plan is pending: nothing starts, all off', async () => {
    for (const off of ['takeover', 'fight-off'] as const) {
      let resolve!: (p: ReturnType<typeof outdoorPatrolPlan>) => void;
      const start = vi.spyOn(api.routine, 'start');
      start.mockClear();
      const c = controller({ patrolPlan: () => new Promise((r) => { resolve = r; }) });
      const on = c.setPatrol(true);
      expect(c.state).toEqual({ fight: true, patrol: true });
      if (off === 'takeover') c.onMovementSource('key_down');
      else await c.setFight(false);
      resolve(outdoorPatrolPlan(anchor));
      await on;
      await step(500);
      expect(start, off).not.toHaveBeenCalled();
      expect(api.routine.loadedProfile, off).toBeNull();
      expect(c.state, off).toEqual({ fight: false, patrol: false });
      start.mockRestore();
    }
    expect(said).toEqual([AUTO_COPY.takeover]);
  });
});

describe('ring route shape', () => {
  it('ringRoute has no heights (outdoors the walk takes the ground\'s)', () => {
    const r: Route = ringRoute({ x: 0, y: 0 });
    expect(r.z).toBeUndefined();
  });
});
