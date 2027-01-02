/**
 * DreamWeave Nav-to: walks that bend (the optional viaCount block of a NavRoute v1 step). The bytes are assembled from the field
 * list by tests/_harness/navVias.ts; the routes run through the real session (wireNav), so what is tested is what is drawn.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NO_VIAS, NavStepFlag, NavStepKind, parseNavRoute, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { BEND_CLEARER, BEND_NEAR_M, BEND_TIE_M, bendsPassed, metresBeyond, passedBends } from '../packages/renderer/src/dreamweave/nav/navBends.js';
import { grayWaypoint, nextWaypoint, routeEnd } from '../packages/renderer/src/dreamweave/nav/navWaypoint.js';
import { navRouteMapPins, navStartCell } from '../packages/renderer/src/dreamweave/nav/navMapPins.js';
import { NavWaypointOverlay } from '../packages/renderer/src/dreamweave/nav/NavWaypointOverlay.js';
import { decideFollow } from '../packages/renderer/src/dreamweave/nav/navFollow.js';
import { formatDistance } from '../packages/renderer/src/dreamweave/nav/navStepText.js';
import { appendNavRadarDot, appendQuestPinRadarDot } from '../packages/renderer/src/dreamweave/pins/pinRadar.js';
import { formatPinDistance, pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { QuestDirectionMarker } from '../packages/renderer/src/dreamweave/quests/QuestDirectionMarker.js';
import { TravelController } from '../packages/renderer/src/dreamweave/autoplay/travelController.js';
import type { ActionControl, HostResult, TravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelController.js';
import { PinFlag, type PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { QuestDirections } from '../packages/renderer/src/dreamweave/quests/questDirections.js';
import { KillTaskDirections } from '../packages/renderer/src/dreamweave/quests/killTaskDirections.js';
import type { KillTaskRow, QuestTrackerUpdate, TrackerPin } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import type { WatchPos } from '../packages/renderer/src/dreamweave/nav/navWatch.js';
import { MarkerRecord } from '@ac/world-geom/records/markers.js';
import type { RadarDot } from '../packages/renderer/src/ui/RadarBlips.js';
import { houseToMapHouse } from '../packages/renderer/src/dreamweave/map/mapCells.js';
import { getOutsideLcoord } from '../packages/renderer/src/ui/MapMarkers.js';
import { loadDomWindow } from './_harness/dom.js';
import { testCamera } from './_harness/worldCameraMatrices.js';
import { at, eastNorth, entryBody, navRig, snapshot, viaBlock, viaBytes, type WireStep } from './_harness/navVias.js';

// Around a bay: north 400 m, east 400 m, south 400 m to the place, which is 400 m across the water from the start.
const BEND1 = at(0, 400);
const BEND2 = at(400, 400);
const PLACE = at(400, 0, 12);
const walk = (over: Partial<WireStep> = {}): WireStep => ({ at: PLACE, distance: 1200, label: 'Walk to Pin 2', ...over });
const bay = (): number[] => entryBody(walk(), viaBlock([BEND1, BEND2]));
const pinEntry = (p: WatchPos): PinEntry => ({ slot: 2, flags: 0, cellId: p.cell, x: p.x, y: p.y, z: p.z, realmId: 1, label: 'Pin 2', place: '' });

/** A player-pin trip (indicator 2) whose route is `steps`. */
function trip(steps: number[][] = [bay()], start = at(0, 0)) {
  const r = navRig(start);
  r.setPins(pinEntry(PLACE));
  r.session.feed.startNav(2);
  r.answer(steps);
  return r;
}
/** The marker's place in metres east and north of the start's origin. */
const markerAt = (r: { state: Parameters<typeof nextWaypoint>[0] }): [number, number] => {
  const w = nextWaypoint(r.state)!;
  const [e, n] = eastNorth(w);
  return [Math.round(e), Math.round(n)];
};
const parse = (entries: number[][]): NavStep[] => {
  const r = parseNavRoute(snapshot(2, 1, entries));
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg.steps;
};
const mapCell = (p: WatchPos) => { const l = getOutsideLcoord(p)!; return houseToMapHouse(l.x, l.y); };
const legs = (pins: ReturnType<typeof navRouteMapPins>) => pins.filter((p) => p.kind === 'nav-walk').map((p) => [p.cell, p.to]);

describe('nav vias: the parser', () => {
  it('reads viaCount and each cell, x, y after the label, in order, on any step kind', () => {
    const via = { cell: 0xa9b4001c, x: 100.5, y: 50.25 };
    const other = { cell: 0xabb60040, x: 7, y: 190 };
    const steps = parse([
      entryBody(walk({ kind: NavStepKind.Portal, to: at(10, 10) }), viaBlock([via, other])),
      entryBody(walk({ kind: NavStepKind.Talk }), viaBlock([other])),
    ]);
    expect(steps[0]!.vias).toEqual([via, other]);
    expect(steps[1]!.vias).toEqual([other]);
    expect(steps[0]!.label).toBe('Walk to Pin 2');
  });
  it('a step with no block has the one shared frozen empty list', () => {
    const steps = parse([entryBody(walk()), entryBody(walk())]);
    expect(steps[0]!.vias).toBe(NO_VIAS);
    expect(steps[1]!.vias).toBe(NO_VIAS);
    expect(Object.isFrozen(NO_VIAS)).toBe(true);
  });
  it('takes 64 vias', () => {
    const many = Array.from({ length: 64 }, (_, i) => at(0, 100 + i));
    expect(parse([entryBody(walk(), viaBlock(many))])[0]!.vias).toEqual(many.map(({ cell, x, y }) => ({ cell, x, y })));
  });
  const good = { cell: 0xa9b4001c, x: 1, y: 2 };
  const bad: Array<[string, number[]]> = [
    ['a count of 0', viaBlock([], 0)],
    ['a count of 0 with bytes after it', viaBlock([good], 0)],
    ['a count over 64', viaBlock(Array.from({ length: 65 }, () => good))],
    ['a count with no vias', viaBlock([], 3)],
    ['a block shorter than its count', viaBlock([good, good], 3)],
    ['a via cut off', [2, ...viaBytes(good), ...viaBytes(good).slice(0, 11)]],
    ['a NaN x', viaBlock([good, { ...good, x: Number.NaN }])],
    ['an infinite y', viaBlock([{ ...good, y: Number.POSITIVE_INFINITY }])],
    ['an indoor cell', viaBlock([good, { ...good, cell: 0x00070145 }])],
    ['the first indoor cell number', viaBlock([{ ...good, cell: 0xa9b40100 }])],
    ['a landblock id for a cell', viaBlock([{ ...good, cell: 0xa9b4ffff }])],
    ['cell number 0', viaBlock([{ ...good, cell: 0xa9b40000 }])],
  ];
  it.each(bad)('%s means no vias for that step and the route still parses', (_name, block) => {
    const steps = parse([entryBody(walk(), block), entryBody(walk(), viaBlock([good]))]);
    expect(steps[0]!.vias).toBe(NO_VIAS);
    expect(steps[0]!.label).toBe('Walk to Pin 2');
    expect(steps[1]!.vias).toEqual([good]);
  });
  it('ignores bytes after the block', () => {
    expect(parse([entryBody(walk(), [...viaBlock([good]), 9, 9, 9])])[0]!.vias).toEqual([good]);
  });
});

describe('nav vias: which bend is next', () => {
  // start (0,0) -> bend (1000,0) -> place (1000,1000)
  const corner = [0, 0, 1000, 0, 1000, 1000];
  it(`a bend is passed within ${BEND_NEAR_M} m of it`, () => {
    expect(bendsPassed(corner, 0, 1000 - BEND_NEAR_M, 0)).toBe(1);
    expect(bendsPassed(corner, 0, 1000 - BEND_NEAR_M - 0.01, 0)).toBe(0);
  });
  it('outside a corner, where before and after are both nearest at the bend, it is not passed', () => {
    expect(bendsPassed(corner, 0, 1080, -80)).toBe(0);
    expect(bendsPassed(corner, 0, 1100.1, -0.3)).toBe(0);
  });
  it('a player who cuts the corner wide of the bend passes it once the part after is nearer', () => {
    expect(bendsPassed(corner, 0, 880, 150)).toBe(0); // 120 m from the part after, 150 m from before it: not clearly yet
    expect(bendsPassed(corner, 0, 880, 250)).toBe(1); // 250 m from before it
  });
  it('the part after must be under half as far as the part before', () => {
    // x = 900: 100 m from the part after; the part before is y m away.
    expect(bendsPassed(corner, 0, 900, 100 * BEND_CLEARER + BEND_TIE_M)).toBe(0);
    expect(bendsPassed(corner, 0, 900, 100 * BEND_CLEARER + BEND_TIE_M + 0.01)).toBe(1);
  });
  it('a wide cut of a right-angle corner moves on before the next bend is reached', () => {
    // 200 m sides: the straight line from the start to the second bend never comes within 15 m of the first.
    const steps = [0, 0, 200, 0, 200, 200, 400, 200];
    expect(bendsPassed(steps, 0, 130, 130)).toBe(0);
    expect(bendsPassed(steps, 0, 140, 140)).toBe(1);
  });
  it('a walk that doubles back is not skipped by standing part way across it', () => {
    const double = [0, 0, 0, 200, 80, 200, 80, 0]; // start, two bends, place
    expect(bendsPassed(double, 0, 42, 0)).toBe(0);
    expect(bendsPassed(double, 0, 0, 0)).toBe(0);
  });
  it('a first bend 35 m from the start is not passed at the start', () => {
    expect(bendsPassed([0, 0, 0, 35, 200, 35], 0, 0, 0)).toBe(0);
    const r = trip([entryBody(walk(), viaBlock([at(0, 35), BEND2]))]);
    r.go(at(0, 0), 1000);
    expect(markerAt(r)).toEqual([0, 35]);
  });
  it('a straight cut across two bends passes both at once', () => {
    const zigzag = [0, 0, 300, 0, 300, 300, 600, 300, 900, 300];
    expect(bendsPassed(zigzag, 0, 500, 260)).toBe(2);
  });
  it('never goes back', () => {
    expect(bendsPassed(corner, 1, 0, 0)).toBe(1);
    expect(bendsPassed(corner, 1, 999, 0)).toBe(1);
  });
  it('walking back along the walk skips no bend, though the far side of the bay is nearer than the last part', () => {
    const u = [0, 0, 0, 400, 100, 400, 100, 0];
    expect(bendsPassed(u, 0, 0, 0)).toBe(0);
    expect(bendsPassed(u, 0, -60, 100)).toBe(0);
  });
  it('measures the walk left from each bend to the place', () => {
    const step = parse([bay()])[0]!;
    expect(metresBeyond(step, 0)).toBeCloseTo(800, 3);
    expect(metresBeyond(step, 1)).toBeCloseTo(400, 3);
    expect(metresBeyond(step, 2)).toBe(0);
  });
});

describe('nav vias: the marker of the current leg', () => {
  it('sits at the next bend, moves on as each is reached, ends at the place and never flips back', () => {
    const r = trip();
    expect(markerAt(r)).toEqual([0, 400]);
    r.go(at(0, 380)); // 20 m short
    expect(markerAt(r)).toEqual([0, 400]);
    r.go(at(0, 390));
    expect(markerAt(r)).toEqual([400, 400]);
    r.go(at(0, 350)); // back out of the bend's circle
    expect(markerAt(r)).toEqual([400, 400]);
    r.go(at(390, 400));
    expect(markerAt(r)).toEqual([400, 0]);
    expect([nextWaypoint(r.state)!.cell, nextWaypoint(r.state)!.z, nextWaypoint(r.state)!.beyond]).toEqual([PLACE.cell, 12, 0]);
    r.go(at(0, 365));
    expect(markerAt(r)).toEqual([400, 0]);
  });
  it('the end of the route is the place, never a bend', () => {
    const r = trip();
    expect(eastNorth(routeEnd(r.state)!).map(Math.round)).toEqual([400, 0]);
  });
  it('the beam, its label and the radar ring stand at the bend, with the walk left in metres', () => {
    const r = trip();
    const record = new MarkerRecord();
    const drawn: string[] = [];
    const overlay = new NavWaypointOverlay(record, (text) => { drawn.push(text); return { width: 100, height: 50 }; });
    const me = pinWorld({ cellId: at(0, 100).cell, x: at(0, 100).x, y: at(0, 100).y, z: 0 });
    const camera = { far: 4000, pos: [me.x, me.y, me.z] };
    expect(grayWaypoint(r.state)).not.toBeNull();
    overlay.update(r.state, me, false, at(0, 100).cell, null, camera);
    const bend = pinWorld({ cellId: BEND1.cell, x: BEND1.x, y: BEND1.y, z: 12 });
    expect([overlay.beam.x, overlay.beam.y, overlay.beam.z]).toEqual([bend.x, bend.y, bend.z]);
    expect(drawn.at(-1)).toBe(`1/1 Walk to Pin 2 ${formatDistance(1100)}`); // 300 m to the bend, 800 m of walk past it
    const dots: RadarDot[] = [];
    appendNavRadarDot(dots, r.state, me, at(0, 100).cell, null);
    expect(Math.hypot(dots[0]!.dx, dots[0]!.dz)).toBeCloseTo(300, 0);
    expect(dots[0]!.label).toBe(formatDistance(1100));
  });
  it('a kill task pin stands at the bend and moves on with it', () => {
    const r = navRig();
    const rows = new Map<string, KillTaskRow>([['kt1', { state: 0, directions: true } as unknown as KillTaskRow]]);
    const kill = new KillTaskDirections({ store: { supported: true, rows, subscribe: () => () => {} }, nav: () => r.session, tripRunning: () => false });
    kill.toggle('kt1');
    r.answer([bay()]);
    const first = kill.pin()!;
    expect(eastNorth({ cell: first.cellId, x: first.x, y: first.y }).map(Math.round)).toEqual([0, 400]);
    expect([first.beyondM, kill.pin() === first]).toEqual([800, true]);
    const version = kill.pinVersion;
    r.go(at(0, 390));
    const second = kill.pin()!;
    expect(eastNorth({ cell: second.cellId, x: second.x, y: second.y }).map(Math.round)).toEqual([400, 400]);
    expect(kill.pinVersion).toBe(version + 1);
  });
  it('tells the store\'s readers when the next bend moves, and not otherwise', () => {
    const r = trip();
    let told = 0;
    r.session.store.subscribe(() => { told++; });
    const state = r.state;
    const w = nextWaypoint(state);
    r.go(at(0, 100), 2000);
    expect([told, nextWaypoint(state) === w]).toEqual([0, true]);
    r.go(at(0, 390), 2000);
    expect([told, r.state === state]).toEqual([1, true]);
    expect(nextWaypoint(state)).not.toBe(w);
    expect(nextWaypoint(state)).toBe(nextWaypoint(state));
  });
});

describe('nav vias: the height of a bend', () => {
  it('is the higher of the place and the player until its terrain is loaded, then the ground, which is kept', () => {
    const r = trip([bay()], at(0, 0, 40));
    expect(nextWaypoint(r.state)!.z).toBe(40);
    r.terrain.height = 3;
    r.go(at(0, 10, 40));
    expect(nextWaypoint(r.state)!.z).toBe(3);
    expect(r.terrain.asked.at(-1)!.map(Math.round)).toEqual([0, 400]);
    r.terrain.height = null;
    r.go(at(0, 20, 40));
    expect(nextWaypoint(r.state)!.z).toBe(3);
  });
  it('the next bend does not inherit the last one\'s ground', () => {
    const r = trip();
    r.terrain.height = 90;
    r.go(at(0, 10));
    r.terrain.height = null;
    r.go(at(0, 390));
    expect(nextWaypoint(r.state)!.z).toBe(12);
  });
});

describe('nav vias: progress starts again', () => {
  it('with a new route', () => {
    const r = trip();
    r.go(at(0, 390));
    expect(passedBends(r.state)).toBe(1);
    r.go(at(0, 200));
    r.session.feed.startNav(2);
    r.answer([bay()]);
    expect(passedBends(r.state)).toBe(0);
    expect(markerAt(r)).toEqual([0, 400]);
  });
  it('when the step changes, from where the teleport landed', () => {
    const land = at(2000, 0);
    const portal = entryBody(walk({ kind: NavStepKind.Portal, at: PLACE, to: land, label: 'Take Portal' }), viaBlock([BEND1, BEND2]));
    const after = entryBody(walk({ at: at(2400, 0), label: 'Walk to Pin 2' }), viaBlock([at(2000, 400), at(2400, 400)]));
    const r = trip([portal, after]);
    r.go(at(0, 390));
    expect([passedBends(r.state), markerAt(r)]).toEqual([1, [400, 400]]);
    r.teleport(land);
    expect(r.state.kind === 'route' && r.state.current).toBe(1);
    expect([passedBends(r.state), markerAt(r)]).toEqual([0, [2000, 400]]);
  });
});

describe('nav vias: a bend is never an arrival', () => {
  it('a player pin trip goes on while the player stands on each bend, and arrives only at the place', () => {
    const r = trip();
    const asked = r.requests().length;
    r.go(BEND1, 20_000);
    expect(markerAt(r)).toEqual([400, 400]);
    r.setPins(pinEntry(PLACE));
    r.go(BEND2, 20_000);
    r.setPins(pinEntry(PLACE));
    r.pass(20_000);
    expect(r.state).toMatchObject({ kind: 'route', current: 0 });
    expect(r.requests()).toHaveLength(asked);
    r.go(at(400, 0, 12));
    expect(r.state).toMatchObject({ kind: 'cleared', reason: 2 });
  });
  it('the quest pin drawn at a bend is not the trip\'s pin: no re-ask, no arrival, no clear', () => {
    const r = navRig();
    const server: TrackerPin = { mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: PLACE.cell, x: PLACE.x, y: PLACE.y, z: PLACE.z, realmId: 1, label: 'Greeter', place: '' };
    const tracked = (n: number): QuestTrackerUpdate => ({
      version: 6, kind: 'tracker', serverNowUnix: 1000 + n, steps: [], pin: { ...server }, subSteps: null,
      quest: {
        hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
        currentStep: 0, availableAtUnix: 0, questId: 'q', title: 'q', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
        reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
      },
    });
    r.tracker.apply(tracked(0));
    const directions = new QuestDirections({
      nav: () => r.state, start: () => r.session.feed.startNav(0), stop: () => { r.session.feed.stopNav(); }, now: () => 0, tripRunning: () => false,
    });
    directions.toggle('q', 0);
    r.answer([bay()]);
    const asked = r.requests().length;
    const drawn = () => { const p = directions.pinFor(server, 'q', 0)!; return [eastNorth({ cell: p.cellId, x: p.x, y: p.y }).map(Math.round), p.beyondM]; };
    expect(drawn()).toEqual([[0, 400], 800]);
    const dots: RadarDot[] = [];
    const me = pinWorld({ cellId: at(0, 100).cell, x: at(0, 100).x, y: at(0, 100).y, z: 0 });
    appendQuestPinRadarDot(dots, directions.pinFor(server, 'q', 0), me, at(0, 100).cell);
    expect(dots[0]!.label).toMatch(/1\.1 km/);
    r.go(BEND1, 5000);
    expect(drawn()).toEqual([[400, 400], 400]);
    r.tracker.apply(tracked(1)); // any tracker message has the watch look at the pin again
    r.pass(10_000);
    r.go(BEND2, 5000);
    r.tracker.apply(tracked(2));
    r.pass(10_000);
    expect(drawn()).toEqual([[400, 0], undefined]);
    expect(r.state).toMatchObject({ kind: 'route', current: 0 });
    expect(r.requests()).toHaveLength(asked);
    expect(directions.active).toBe(true);
  });
  it('the follower still walks to the step\'s place', () => {
    const r = trip();
    const [x, y] = [0xa9 * 192, 0xb4 * 192];
    const action = decideFollow({ state: r.state, indicator: 2, me: { x, y, z: 0, realm: 1 }, last: null });
    expect(action).toMatchObject({ kind: 'walk', point: { x: x + 400, y, z: 12 } });
  });
});

describe('nav vias: the follower across a bend', () => {
  it('keeps its trip, its step and its walk target when the marker moves on', async () => {
    const r = trip();
    const me = { x: 0xa9 * 192, y: 0xb4 * 192, z: 0, realm: null };
    const walks: Array<{ step: number; point: { x: number; y: number; z: number }; ctl: ActionControl }> = [];
    let halts = 0;
    const never = (): Promise<HostResult> => new Promise<HostResult>(() => {});
    const host: TravelHost = {
      position: () => me,
      walk: (a, ctl) => { walks.push({ step: a.step, point: a.point, ctl }); return never(); },
      usePortal: never, talk: never, recall: never, useGem: never,
      halt: () => { halts++; },
    };
    const controller = new TravelController({
      store: r.session.store, host, now: () => 0, after: () => () => {},
      takeOver: () => { r.session.feed.takeOver(); },
    });
    let ended: unknown = null;
    void controller.follow().then((o) => { ended = o; });
    const flush = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    await flush();
    const target = { x: me.x + 400, y: me.y, z: 12 };
    expect(walks.map((w) => [w.step, w.point])).toEqual([[0, target]]);
    const version = r.session.store.version;
    me.y += 390;
    r.go(at(0, 390));
    await flush();
    expect([passedBends(r.state), r.session.store.version]).toEqual([1, version + 1]); // the store did wake its readers
    expect([walks.length, walks[0]!.ctl.alive(), halts, ended, controller.running]).toEqual([1, true, 0, null, true]);
    expect(walks[0]!.point).toEqual(target);
    expect(r.state).toMatchObject({ kind: 'route', current: 0 });
  });
});

describe('nav vias: the distance shown for a pin at a bend', () => {
  // A leg's pin as legPin makes it at a bend: 800 m of walk past the marker.
  const bendPin = (beyondM?: number): TrackerPin => ({
    mode: 'beam', gated: false, routeWaypoint: true, otherRealm: false, cellId: BEND1.cell, x: BEND1.x, y: BEND1.y, z: 0, realmId: 1,
    label: 'Walk to Pin 2', place: '', ...(beyondM === undefined ? {} : { beyondM }),
  });
  /** A viewer `d` metres south of the bend. */
  const south = (d: number) => { const w = pinWorld({ cellId: BEND1.cell, x: BEND1.x, y: BEND1.y, z: 0 }); return { x: w.x, y: w.y, z: w.z - d }; };
  let win: any;
  beforeAll(async () => { win = await loadDomWindow({ innerWidth: 1200, innerHeight: 800 }); });
  afterAll(() => { win?.close?.(); });

  it('on the screen direction marker it is the total', () => {
    const shown = (pin: TrackerPin): string => {
      const marker = new QuestDirectionMarker(win.document);
      const v = south(50);
      marker.setTarget(true, pin, v, false, BEND1.cell);
      marker.place(testCamera({ fovDeg: 90, aspect: 1.5, far: 2000, position: { x: v.x, y: v.y + 1.5, z: v.z }, yaw: 0 }), 1200, 800);
      const text = marker.element!.lastElementChild!.textContent!;
      marker.element!.remove();
      return text;
    };
    expect([shown(bendPin(800)), shown(bendPin())]).toEqual([formatPinDistance(850), formatPinDistance(50)]);
  });
  it('on the radar dot it is the total', () => {
    const shown = (pin: TrackerPin): string | undefined => {
      const dots: RadarDot[] = [];
      appendQuestPinRadarDot(dots, pin, south(50), BEND1.cell);
      return dots[0]!.label;
    };
    expect(shown(bendPin(800))).toBe(formatPinDistance(850));
    expect(shown(bendPin())).toBe(formatPinDistance(50));
  });
});

describe('nav vias: the map', () => {
  it('draws the current leg from the player through the bends still ahead', () => {
    const r = trip();
    const start = (p: WatchPos) => navStartCell(p.cell, false);
    expect(legs(navRouteMapPins(r.state, start(at(0, 0))))).toEqual([
      [mapCell(at(0, 0)), mapCell(BEND1)], [mapCell(BEND1), mapCell(BEND2)], [mapCell(BEND2), mapCell(PLACE)],
    ]);
    r.go(at(0, 390));
    expect(legs(navRouteMapPins(r.state, start(at(0, 390))))).toEqual([
      [mapCell(at(0, 390)), mapCell(BEND2)], [mapCell(BEND2), mapCell(PLACE)],
    ]);
  });
  it('with the player\'s cell unknown starts at the last passed bend', () => {
    const r = trip();
    r.go(at(0, 390));
    expect(legs(navRouteMapPins(r.state, null))).toEqual([[mapCell(BEND1), mapCell(BEND2)], [mapCell(BEND2), mapCell(PLACE)]]);
  });
  it('draws a later step\'s bends from the landing before it', () => {
    const land = at(2000, 0);
    const portal = entryBody(walk({ kind: NavStepKind.Portal, to: land, label: 'Take Portal' }));
    const after = entryBody(walk({ at: at(2400, 0) }), viaBlock([at(2000, 400)]));
    const r = trip([portal, after]);
    expect(legs(navRouteMapPins(r.state, navStartCell(at(0, 0).cell, false)))).toEqual([
      [mapCell(at(0, 0)), mapCell(PLACE)], [mapCell(land), mapCell(at(2000, 400))], [mapCell(at(2000, 400)), mapCell(at(2400, 0))],
    ]);
  });
  it('draws no walk for a NoWaypoint step, with or without vias', () => {
    const r = trip([entryBody(walk({ flags: NavStepFlag.NoWaypoint }), viaBlock([BEND1]))]);
    expect(navRouteMapPins(r.state, navStartCell(at(0, 0).cell, false))).toEqual([]);
    expect(nextWaypoint(r.state)).toBeNull();
  });
});

describe('nav vias: a straight walk is as before', () => {
  it('has its marker at the place, one leg on the map, and moving about says nothing new', () => {
    const r = trip([entryBody(walk())]);
    let told = 0;
    r.session.store.subscribe(() => { told++; });
    const w = nextWaypoint(r.state)!;
    expect([markerAt(r), w.beyond]).toEqual([[400, 0], 0]);
    r.go(at(0, 400), 5000);
    expect([told, nextWaypoint(r.state) === w, r.terrain.asked.length]).toEqual([0, true, 0]);
    expect(legs(navRouteMapPins(r.state, navStartCell(at(0, 0).cell, false)))).toEqual([[mapCell(at(0, 0)), mapCell(PLACE)]]);
  });
});
