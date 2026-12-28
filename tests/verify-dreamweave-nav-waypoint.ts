/**
 * DreamWeave Nav-to W4/W5: the next waypoint on the world beam, the radar and the map (dreamweave/nav, pins), and the indoor quest
 * pin's map dot. Scene bookkeeping only: no renderer, no canvas. The route data is the contract's golden snapshot, parsed through
 * parseNavRoute (a server-shaped route: [Recall, Portal, Walk]), not hand-built.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NavPart } from '../packages/renderer/src/dreamweave/nav/NavWaypointOverlay.ts';
import { MarkerRecord } from '@ac/world-geom/records/markers.js';
import { pinBeamGeometry } from '../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { landblockX, landblockY } from '@ac/shared';
import { NavStore } from './_harness/navMessageStore.js';
import { NavStepFlag, NavStepKind, parseNavRoute, type NavRouteMsg, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import {
  NAV_BEAM_HEIGHT, NAV_BEAM_RADIUS, NAV_COLUMN_HEIGHT, NAV_COLUMN_RADIUS, NavWaypointOverlay, quantiseNavDistance,
} from '../packages/renderer/src/dreamweave/nav/NavWaypointOverlay.js';
import { NAV_COLOR, nextWaypoint } from '../packages/renderer/src/dreamweave/nav/navWaypoint.js';
import { navMapPins, navStartCell } from '../packages/renderer/src/dreamweave/nav/navMapPins.js';
import { pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { PIN_BEAM_HEIGHT } from '../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { appendNavRadarDot, feedPinRadar, type PinRadarFeed } from '../packages/renderer/src/dreamweave/pins/pinRadar.js';
import { combineMapPins, questMapPin } from '../packages/renderer/src/dreamweave/pins/pinMapView.js';
import { pinMapMarkers } from '../packages/renderer/src/dreamweave/pins/pinMapChat.js';
import { houseToMapHouse } from '../packages/renderer/src/dreamweave/map/mapCells.js';
import { MAP_MARKER_AREA, getOutsideLcoord } from '../packages/renderer/src/ui/MapMarkers.js';
import { RadarBlipShape, type RadarDot } from '../packages/renderer/src/ui/RadarBlips.js';
import type { TrackerPin } from '../packages/renderer/src/dreamweave/quests/questTracker.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const goldenLine = (name: string): string => {
  for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (m && m[1] === name) return m[2]!;
  }
  throw new Error(`golden line ${name} missing`);
};
const parsed = parseNavRoute(fromHex(goldenLine('snapshot')));
if (!parsed.ok) throw new Error('golden snapshot does not parse');
/** The contract's golden snapshot: indicator 2, current 1, [Recall (NoWaypoint, to indoor), Portal (Indoor, to outdoor), Walk to the pin], realm 1. */
const GOLDEN: NavRouteMsg = parsed.msg;
const GOLD_OUT = 0xa9b4001c; // the outdoor cell the golden's Recall starts at, the Portal lands at and the Walk ends at
const GOLD_DUNGEON = 0x00070145;
const DUNGEON_LB = 0x0007ffff; // the viewer cell id form inside a dungeon
const OUTDOOR_VIEW = GOLD_OUT;

const store = (msg: NavRouteMsg = GOLDEN, current = msg.current): NavStore => {
  const s = new NavStore();
  s.apply({ ...msg, current });
  return s;
};

const GOLD_SHOP = 0xa9b40105; // a building's interior cell in the Walk's landblock
/** A player-pin route whose one leg is a Walk to an NPC inside a building: an interior cell WITHOUT the Indoor flag (the server sets that for a dungeon only). */
const inBuilding = (): NavRouteMsg => ({ ...GOLDEN, current: 0, steps: [{ ...GOLDEN.steps[2]!, cell: GOLD_SHOP }] });

function setup() {
  const record = new MarkerRecord();
  const drawn: string[] = [];
  const overlay = new NavWaypointOverlay(record, (text) => {
    drawn.push(text);
    return { width: 100, height: 50 };
  });
  const camera = { far: 4000, pos: [0, 0, 0] };
  const items = () => { record.begin(); overlay.emit(); return record.items.slice(0, record.itemCount); };
  return { record, overlay, camera, drawn, items };
}
/** The shown parts as three meshes' visible/position/scale reads (the pre-record test shape). */
const mesh = (p: NavPart) => ({ visible: p.on, position: { x: p.x, y: p.y, z: p.z }, scale: { x: p.sx, y: p.sy, z: p.sz } });
/** A viewer `d` metres west of (cell, x, y, z), with the camera on it. */
function westOf(cellId: number, x: number, y: number, z: number, d: number, camera: { pos: number[] }) {
  const w = pinWorld({ cellId, x, y, z });
  const v = { x: w.x - d, y: w.y, z: w.z };
  camera.pos[0] = v.x; camera.pos[1] = v.y; camera.pos[2] = v.z;
  return v;
}

describe('the golden snapshot parses to the server shape', () => {
  it('is [Recall (NoWaypoint), Portal (Indoor), Walk] with the places the steps must reach', () => {
    expect(GOLDEN.steps.map((st) => st.kind)).toEqual([NavStepKind.Recall, NavStepKind.Portal, NavStepKind.Walk]);
    expect(GOLDEN.current).toBe(1);
    expect(GOLDEN.steps[1]).toMatchObject({ cell: GOLD_DUNGEON, x: 60, y: -80, toCell: GOLD_OUT, distance: 10 });
    expect(GOLDEN.steps[2]).toMatchObject({ cell: GOLD_OUT, x: 100.5, y: 50.25, z: 12, label: 'Walk to Pin 2' });
  });
});

describe('nav waypoint: the next waypoint position', () => {
  it('is the current step\'s own cell and position, for every kind', () => {
    const portal = nextWaypoint(store().state)!;
    expect([portal.cell, portal.x, portal.y, portal.z, portal.indoor, portal.index, portal.total]).toEqual([GOLD_DUNGEON, 60, -80, 0, true, 1, 3]);
    const walk = nextWaypoint(store(GOLDEN, 2).state)!;
    expect([walk.cell, walk.x, walk.y, walk.z, walk.indoor, walk.step.kind]).toEqual([GOLD_OUT, 100.5, 50.25, 12, false, NavStepKind.Walk]);
  });
  it('a NoWaypoint step, no route and a cleared route have no waypoint', () => {
    expect(nextWaypoint(store(GOLDEN, 0).state)).toBeNull();
    expect(nextWaypoint(new NavStore().state)).toBeNull();
    const pending = new NavStore();
    pending.apply({ kind: 'pending', indicator: 0, serverNowUnix: 0, current: 0, reason: 0, requestId: 0, steps: [] });
    expect(nextWaypoint(pending.state)).toBeNull();
  });
});

describe('NavWaypointOverlay: the world marker', () => {
  it('draws a thin beam at the final Walk\'s own position with the label "x/n label dist" (no target, no pin needed)', () => {
    const { items, overlay, camera } = setup();
    const v = westOf(GOLD_OUT, 100.5, 50.25, 12, 340, camera);
    overlay.update(store(GOLDEN, 2).state, v, false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.mode).toBe('beam');
    expect(overlay.text).toBe('3/3 Walk to Pin 2 340 m');
    const w = pinWorld({ cellId: GOLD_OUT, x: 100.5, y: 50.25, z: 12 });
    const b = mesh(overlay.beam);
    expect([b.position.x, b.position.y, b.position.z]).toEqual([w.x, w.y, w.z]);
    // half the pin beam's height; the radius is the least one (camera is 340 m away: 340 * 0.0015 = 0.51, above 0.25)
    expect(b.scale.y * PIN_BEAM_HEIGHT).toBe(NAV_BEAM_HEIGHT);
    expect(NAV_BEAM_HEIGHT).toBe(PIN_BEAM_HEIGHT / 2);
    expect(b.scale.x).toBeCloseTo(Math.max(NAV_BEAM_RADIUS, 340 * 0.0015), 5);
    expect(mesh(overlay.ring).visible).toBe(false); // the ring is for the last 60 m
    expect(items()).toHaveLength(2); // beam and label
  });
  it('the waypoint beam is not lifted: it still starts at y 0 at the flat 0.55 base (origin/main values)', () => {
    const { overlay, camera, items } = setup();
    overlay.update(store(GOLDEN, 2).state, westOf(GOLD_OUT, 100.5, 50.25, 12, 340, camera), false, OUTDOOR_VIEW, 1, camera);
    const g = pinBeamGeometry(PIN_BEAM_HEIGHT, false);
    let minY = Infinity;
    for (let i = 0; i < g.positions.length; i += 3) minY = Math.min(minY, g.positions[i + 1]);
    expect(minY).toBe(0);
    expect(g.colors[0]).toBeCloseTo(0.55, 6);
    // the overlay's beam is that mesh, from y 0 (not the pin's lifted beam)
    expect(items()[0].mesh).toBeGreaterThan(0);
  });
  it('the ring shows within 60 m', () => {
    const { overlay, camera } = setup();
    overlay.update(store(GOLDEN, 2).state, westOf(GOLD_OUT, 100.5, 50.25, 12, 40, camera), false, OUTDOOR_VIEW, 1, camera);
    expect(mesh(overlay.ring).visible).toBe(true);
  });
  it('a steady frame builds no texture; a changed rounded text builds one', () => {
    const { overlay, camera, drawn } = setup();
    const s = store(GOLDEN, 2);
    const at = (d: number) => overlay.update(s.state, westOf(GOLD_OUT, 100.5, 50.25, 12, d, camera), false, OUTDOOR_VIEW, 1, camera);
    at(340); at(340); at(343); // still "340 m"
    expect(overlay.textureDraws).toBe(1);
    at(360);
    expect(overlay.textureDraws).toBe(2);
    expect(drawn.at(-1)).toBe('3/3 Walk to Pin 2 360 m');
  });
  it('quantises the distance as the text shows it', () => {
    expect([quantiseNavDistance(40.4), quantiseNavDistance(343), quantiseNavDistance(1234)]).toEqual([40, 340, 1200]);
  });
  it('a NoWaypoint step (the Recall) draws nothing, and the marker returns when the route advances', () => {
    const { items, overlay, camera } = setup();
    const v = westOf(GOLD_OUT, 100.5, 50.25, 12, 100, camera);
    overlay.update(store(GOLDEN, 0).state, v, false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.mode).toBe('none');
    expect(items()).toHaveLength(0);
    overlay.update(store(GOLDEN, 2).state, v, false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.mode).toBe('beam');
  });
  it('a step in another realm draws nothing; an unknown player realm (null) does not filter', () => {
    const { overlay, camera } = setup();
    const s = store(GOLDEN, 2);
    const v = westOf(GOLD_OUT, 100.5, 50.25, 12, 100, camera);
    overlay.update(s.state, v, false, OUTDOOR_VIEW, 2, camera);
    expect(overlay.mode).toBe('none');
    overlay.update(s.state, v, false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.mode).toBe('beam');
    overlay.update(s.state, v, false, OUTDOOR_VIEW, null, camera);
    expect(overlay.mode).toBe('beam');
  });
  it('the golden Portal (inside the hub) is a small gray column while the viewer is indoors in that landblock, and nothing otherwise', () => {
    const { items, overlay, camera } = setup();
    const s = store(); // current 1: the Portal at 0x00070145
    const v = westOf(GOLD_DUNGEON, 60, -80, 0, 8, camera);
    overlay.update(s.state, v, true, DUNGEON_LB, 1, camera);
    expect(overlay.mode).toBe('column');
    const b = mesh(overlay.beam);
    expect(b.scale.x).toBe(NAV_COLUMN_RADIUS);
    expect(b.scale.y * PIN_BEAM_HEIGHT).toBeCloseTo(NAV_COLUMN_HEIGHT, 5);
    expect(mesh(overlay.ring).visible).toBe(true);
    expect(overlay.text).toBe('2/3 Take Portal to Holtburg 8 m');
    overlay.update(s.state, v, false, OUTDOOR_VIEW, 1, camera); // from outdoors
    expect(overlay.mode).toBe('none');
    overlay.update(s.state, v, true, 0x01c9ffff, 1, camera); // another landblock's dungeon
    expect(overlay.mode).toBe('none');
    expect(items()).toHaveLength(0);
  });
  it('a waypoint inside a building is a beam from outside, near or far, and a column once the viewer is inside', () => {
    const { overlay, camera } = setup();
    const s = store(inBuilding());
    const v = westOf(GOLD_SHOP, 100.5, 50.25, 12, 100, camera);
    overlay.update(s.state, v, false, OUTDOOR_VIEW, 1, camera); // outside, same landblock
    expect(overlay.mode).toBe('beam');
    overlay.update(s.state, v, false, 0xa8b40001, 1, camera); // outside, the next landblock
    expect(overlay.mode).toBe('beam');
    overlay.update(s.state, v, true, 0xa9b40106, 1, camera); // inside
    expect(overlay.mode).toBe('column');
    overlay.update(s.state, v, true, 0xa8b40106, 1, camera); // inside another landblock's building
    expect(overlay.mode).toBe('none');
  });
  it('an outdoor step draws no beam while the viewer is indoors (beams never draw there)', () => {
    const { overlay, camera } = setup();
    overlay.update(store(GOLDEN, 2).state, westOf(GOLD_OUT, 100.5, 50.25, 12, 100, camera), true, DUNGEON_LB, 1, camera);
    expect(overlay.mode).toBe('none');
  });
  it('clear() hides it', () => {
    const { overlay, camera } = setup();
    overlay.update(store(GOLDEN, 2).state, westOf(GOLD_OUT, 100.5, 50.25, 12, 100, camera), false, OUTDOOR_VIEW, 1, camera);
    overlay.clear();
    expect(overlay.mode).toBe('none');
    expect(mesh(overlay.beam).visible).toBe(false);
  });
});

describe('nav waypoint on the radar', () => {
  const viewerFor = (cell: number, x: number, y: number, east: number, south: number) =>
    ({ x: landblockX(cell) * 192 + x - east, y: 12, z: landblockY(cell) * 192 + y - south });
  it('is one hollow gray ring at the waypoint offset, with the live distance', () => {
    const out: RadarDot[] = [];
    // viewer 30 m west and 40 m north of the final Walk's place: dx +30 (east), dz = viewer.z - waypoint.z = -40
    const v = viewerFor(GOLD_OUT, 100.5, 50.25, 30, 40);
    expect(appendNavRadarDot(out, store(GOLDEN, 2).state, v, GOLD_OUT, 1)).toBe(true);
    expect(out).toHaveLength(1);
    const d = out[0]!;
    expect(d.dx).toBe(30);
    expect(d.dz).toBe(-40);
    expect(d.shape).toBe(RadarBlipShape.AllegianceMember);
    expect(d.color).toBe(NAV_COLOR);
    expect(d.edge).toBe(true);
    expect(d.label).toBe('50 m');
    expect(d.name).toBe('Walk to Pin 2');
  });
  it('a waypoint inside a building has its ring from outside, in its landblock and the next', () => {
    const v = viewerFor(GOLD_SHOP, 100.5, 50.25, 30, 40);
    for (const cell of [GOLD_OUT, 0xa8b40001]) {
      const out: RadarDot[] = [];
      expect(appendNavRadarDot(out, store(inBuilding()).state, v, cell, 1)).toBe(true);
      expect(out[0]!.label).toBe('50 m');
    }
  });
  it('shows nothing for a NoWaypoint step, another realm, no route, or a dungeon waypoint seen from outdoors', () => {
    const v = viewerFor(GOLD_OUT, 100.5, 50.25, 30, 40);
    const out: RadarDot[] = [];
    expect(appendNavRadarDot(out, store(GOLDEN, 0).state, v, GOLD_OUT, 1)).toBe(false);
    expect(appendNavRadarDot(out, store(GOLDEN, 2).state, v, GOLD_OUT, 2)).toBe(false);
    expect(appendNavRadarDot(out, new NavStore().state, v, GOLD_OUT, 1)).toBe(false);
    expect(appendNavRadarDot(out, store().state, v, GOLD_OUT, 1)).toBe(false); // the hub portal, viewer outdoors
    expect(appendNavRadarDot(out, store().state, v, DUNGEON_LB, 1)).toBe(true);
    expect(out).toHaveLength(1);
  });
  it('feedPinRadar adds it with the pins feature off and the quest pin hidden (it needs neither)', () => {
    const out: RadarDot[] = [];
    const feed: PinRadarFeed = {
      isDreamWeave: true, store: null, questPin: null, viewer: viewerFor(GOLD_OUT, 100.5, 50.25, 30, 40), playerInDungeon: false, dungeonLandblockId: 0,
      currentSurfaceCellId: GOLD_OUT, nav: { state: store(GOLDEN, 2).state, playerRealm: 1 },
    };
    expect(feedPinRadar(out, feed)).toBe(true);
    expect(out).toHaveLength(1);
    feed.nav = null;
    out.length = 0;
    expect(feedPinRadar(out, feed)).toBe(false);
  });
});

describe('nav route on the map', () => {
  const cellOf = (cell: number, x: number, y: number) => {
    const l = getOutsideLcoord({ cell, x, y })!;
    return houseToMapHouse(l.x, l.y);
  };
  const brief = (pins: ReturnType<typeof navMapPins>) => pins.map((p) => ({ kind: p.kind, at: p.cell, to: p.to }));
  const step = (over: Partial<NavStep>): NavStep => ({
    kind: NavStepKind.Walk, flags: 0, cell: GOLD_OUT, x: 0, y: 0, z: 0, realm: 1, distance: 0, toCell: 0, toX: 0, toY: 0, toZ: 0, label: '', ...over,
  });
  // An all-outdoor server-shaped route: Recall cast at S (drops at D), Portal at P (lands at Q), final Walk to T.
  const S = 0xa9b40021, D = 0xa9b40010, P = 0xa9b40012, Q = 0xa9b50001, T = 0xa9b50024;
  const outdoor: NavRouteMsg = {
    ...GOLDEN, current: 0, steps: [
      step({ kind: NavStepKind.Recall, flags: NavStepFlag.NoWaypoint, cell: S, x: 10, y: 20, toCell: D, toX: 5, toY: 5 }),
      step({ kind: NavStepKind.Portal, cell: P, x: 30, y: 40, distance: 60, toCell: Q, toX: 12, toY: 13 }),
      step({ cell: T, x: 60, y: 70, distance: 90 }),
    ],
  };
  const cS = cellOf(S, 10, 20), cD = cellOf(D, 5, 5), cP = cellOf(P, 30, 40), cQ = cellOf(Q, 12, 13), cT = cellOf(T, 60, 70);

  it('a server-shaped route: a leg from each previous landing to the step\'s place, a circle there, an arc per jump', () => {
    expect(brief(navMapPins(store(outdoor).state, null, 1))).toEqual([
      { kind: 'nav-jump', at: cS, to: cD }, // the NoWaypoint recall: no circle, no leg, but its jump
      { kind: 'nav-walk', at: cD, to: cP }, // drop -> portal
      { kind: 'nav', at: cP, to: undefined },
      { kind: 'nav-jump', at: cP, to: cQ },
      { kind: 'nav-walk', at: cQ, to: cT }, // landing -> the target (the final Walk's own place)
      { kind: 'nav', at: cT, to: undefined },
    ]);
    for (const p of navMapPins(store(outdoor).state, null, 1)) expect(p.color).toBe(NAV_COLOR);
  });
  it('the first step\'s leg starts at the player\'s cell; later steps start at the previous landing; done steps are not drawn', () => {
    const start = cellOf(S, 1, 1);
    expect(brief(navMapPins(store(outdoor, 1).state, start, 1)).slice(0, 2)).toEqual([
      { kind: 'nav-walk', at: cD, to: cP }, // from the previous step's landing, not `start`
      { kind: 'nav', at: cP, to: undefined },
    ]);
    const walkOnly: NavRouteMsg = { ...outdoor, steps: [outdoor.steps[2]!] };
    expect(brief(navMapPins(store(walkOnly).state, start, 1))).toEqual([
      { kind: 'nav-walk', at: start, to: cT },
      { kind: 'nav', at: cT, to: undefined },
    ]);
    expect(brief(navMapPins(store(walkOnly).state, null, 1))).toEqual([{ kind: 'nav', at: cT, to: undefined }]);
  });
  it('the golden snapshot: no recall or hub drawing (indoor ends), the landing-to-pin leg and the pin circle', () => {
    const land = cellOf(GOLD_OUT, 96, 48);
    const pin = cellOf(GOLD_OUT, 100.5, 50.25);
    expect(brief(navMapPins(store(GOLDEN, 0).state, null, 1))).toEqual([
      { kind: 'nav-walk', at: land, to: pin },
      { kind: 'nav', at: pin, to: undefined },
    ]);
  });
  it('an end inside a building is drawn at the building', () => {
    const at = cellOf(GOLD_OUT, 100.5, 50.25), start = cellOf(GOLD_OUT, 1, 1);
    expect(brief(navMapPins(store(inBuilding()).state, start, 1))).toEqual([
      { kind: 'nav-walk', at: start, to: at },
      { kind: 'nav', at, to: undefined },
    ]);
  });
  it('draws nothing at a dungeon place, and nothing for another realm or no route', () => {
    const indoorTarget: NavRouteMsg = { ...outdoor, steps: [step({ cell: GOLD_DUNGEON, x: 1, y: 2, flags: NavStepFlag.Indoor })] };
    expect(navMapPins(store(indoorTarget).state, cellOf(S, 1, 1), 1)).toEqual([]);
    expect(navMapPins(store(outdoor).state, null, 2)).toEqual([]);
    expect(navMapPins(new NavStore().state, null, 1)).toEqual([]);
  });
  it('navStartCell is the player\'s outdoor cell, none indoors', () => {
    expect(navStartCell(S, false)).toEqual(cellOf(S, 100, 10)); // 0x21 is cell (4,0) of the landblock, which holds (100, 10)
    expect(navStartCell(S, false)).not.toBeNull();
    expect(navStartCell(S, true)).toBeNull();
    expect(navStartCell(0, false)).toBeNull();
  });
  it('combineMapPins puts the route under the pins and leaves them untouched', () => {
    const players = [{ cell: cS, color: '#f00', label: 'Camp' }];
    const nav = navMapPins(store(outdoor).state, null, 1);
    const all = combineMapPins(players, null, nav);
    expect(all.slice(0, nav.length)).toEqual(nav);
    expect(all.at(-1)).toBe(players[0]);
    expect(combineMapPins(players, null)).toBe(players);
  });
});

const OUT_Q = 0xa9b50001; // another landblock

describe('W5: an indoor quest pin has no map dot from outside its landblock', () => {
  const INDOOR = 0xa9b40105;
  const indoorPin: TrackerPin = {
    mode: 'indoor', gated: false, routeWaypoint: false, otherRealm: false, cellId: INDOOR, x: 100, y: 100, z: 30, realmId: 0, label: 'Dungeon NPC', place: '',
  };
  it('questMapPin: none from outdoors elsewhere, a dot from inside the landblock', () => {
    expect(questMapPin(indoorPin, OUT_Q)).toBeNull();
    expect(questMapPin(indoorPin, 0xa9b4ffff)).toMatchObject({ kind: 'quest', label: 'Dungeon NPC' });
    expect(questMapPin(indoorPin, INDOOR)).not.toBeNull();
    expect(questMapPin(indoorPin)).toBeNull();
  });
  it('the map panel icons follow the same rule', () => {
    expect(pinMapMarkers([], MAP_MARKER_AREA, 'eor', indoorPin, OUT_Q)).toEqual([]);
    expect(pinMapMarkers([], MAP_MARKER_AREA, 'eor', indoorPin)).toEqual([]);
    expect(pinMapMarkers([], MAP_MARKER_AREA, 'eor', indoorPin, 0xa9b4ffff)).toHaveLength(1);
  });
  it('beam and unreachable pins are unaffected by the viewer', () => {
    const beam = { ...indoorPin, mode: 'beam' as const, cellId: 0xa9b40001 };
    expect(questMapPin(beam, OUT_Q)).not.toBeNull();
    expect(questMapPin({ ...beam, mode: 'unreachable' as const }, OUT_Q)!.kind).toBe('quest-x');
  });
});
