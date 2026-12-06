/**
 * DreamWeave Nav-to W4/W5: the next waypoint on the world beam, the radar and the map (dreamweave/nav, pins), and the indoor quest
 * pin's map dot. Scene bookkeeping only: no renderer, no canvas.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { landblockX, landblockY } from '@ac/shared';
import { NavStore } from '../packages/renderer/src/dreamweave/nav/navStore.js';
import { NavStepFlag, NavStepKind, type NavRouteMsg, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import {
  NAV_BEAM_HEIGHT, NAV_BEAM_RADIUS, NAV_COLUMN_HEIGHT, NAV_COLUMN_RADIUS, NavWaypointOverlay, quantiseNavDistance,
} from '../packages/renderer/src/dreamweave/nav/NavWaypointOverlay.js';
import { NAV_COLOR, nextWaypoint, navTargetOf, type NavTarget } from '../packages/renderer/src/dreamweave/nav/navWaypoint.js';
import { navMapPins } from '../packages/renderer/src/dreamweave/nav/navMapPins.js';
import { pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { PIN_BEAM_HEIGHT } from '../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { appendNavRadarDot, feedPinRadar, type PinRadarFeed } from '../packages/renderer/src/dreamweave/pins/pinRadar.js';
import { combineMapPins, questMapPin } from '../packages/renderer/src/dreamweave/pins/pinMapView.js';
import { pinMapMarkers } from '../packages/renderer/src/dreamweave/pins/pinMapChat.js';
import { houseToMapHouse } from '../packages/renderer/src/dreamweave/map/mapCells.js';
import { MAP_MARKER_AREA, getOutsideLcoord } from '../packages/renderer/src/ui/MapMarkers.js';
import { RadarBlipShape, type RadarDot } from '../packages/renderer/src/ui/RadarBlips.js';
import type { TrackerPin } from '../packages/renderer/src/dreamweave/quests/questTracker.js';

const OUT_A = 0xa9b40021; // outdoor cells of landblock A9B4
const OUT_P = 0xa9b40010;
const OUT_Q = 0xa9b50001; // another landblock
const OUT_T = 0xa9b50024;
const DUNGEON = 0x00070145; // an indoor cell
const DUNGEON_LB = 0x0007ffff; // the viewer cell id form inside a dungeon

const step = (over: Partial<NavStep> = {}): NavStep => ({
  kind: NavStepKind.Walk, flags: 0, cell: OUT_A, x: 10, y: 20, z: 30, realm: 1, distance: 0, toCell: 0, toX: 0, toY: 0, toZ: 0, label: 'Walk to Pin 2', ...over,
});
const portal = (over: Partial<NavStep> = {}): NavStep => step({
  kind: NavStepKind.Portal, cell: OUT_P, x: 30, y: 40, z: 31, toCell: OUT_Q, toX: 12, toY: 13, toZ: 5, label: 'Take Portal to Holtburg', ...over,
});
/** The 4-step route of the mockup: recall (no waypoint), walk to the portal, portal, walk to the target. */
const route4 = (): NavStep[] => [
  step({ kind: NavStepKind.Recall, flags: NavStepFlag.NoWaypoint, label: 'Recall: /tn Town Network', toCell: OUT_P, toX: 30, toY: 40 }),
  step({ label: 'Walk to Portal to Holtburg', cell: OUT_P, x: 5, y: 5 }),
  portal(),
  step({ cell: OUT_Q, x: 12, y: 13, z: 5, label: 'Walk to Hagra' }),
];
const store = (steps: NavStep[], current: number, indicator = 0): NavStore => {
  const s = new NavStore();
  const msg: NavRouteMsg = { kind: 'snapshot', indicator, serverNowUnix: 0, current, reason: 0, steps };
  s.apply(msg);
  return s;
};
const target: NavTarget = { cellId: OUT_T, x: 60, y: 70, z: 9 };

function setup() {
  const scene = new THREE.Scene();
  const drawn: string[] = [];
  const overlay = new NavWaypointOverlay(scene, (text) => {
    drawn.push(text);
    return { texture: new THREE.Texture(), width: 100, height: 50 };
  });
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
  return { scene, overlay, camera, drawn };
}
/** A viewer `d` metres west of (cell, x, y, z), with the camera on it. */
function westOf(cellId: number, x: number, y: number, z: number, d: number, camera: THREE.PerspectiveCamera) {
  const w = pinWorld({ cellId, x, y, z });
  const v = { x: w.x - d, y: w.y, z: w.z };
  camera.position.set(v.x, v.y, v.z);
  return v;
}
const OUTDOOR_VIEW = OUT_A; // a viewer cell id that is outdoors

describe('nav waypoint: the next waypoint position', () => {
  it('follows currentStep: a Portal step marks its own start, and advancing moves the marker', () => {
    const s = store(route4(), 1);
    const w = nextWaypoint(s.state, target)!;
    // step 1 is a Walk: its marker is where the walk ENDS, the next step's start (the portal)
    expect([w.cell, w.x, w.y]).toEqual([OUT_P, 30, 40]);
    expect([w.index, w.total]).toEqual([1, 4]);
    const s2 = store(route4(), 2);
    const w2 = nextWaypoint(s2.state, target)!;
    expect([w2.cell, w2.x, w2.y, w2.step.kind]).toEqual([OUT_P, 30, 40, NavStepKind.Portal]);
    expect(w2.index).toBe(2);
  });
  it('a last Walk ends at the target, or marks nothing without one', () => {
    const s = store(route4(), 3);
    expect(nextWaypoint(s.state, target)).toMatchObject({ cell: OUT_T, x: 60, y: 70, z: 9 });
    expect(nextWaypoint(s.state, null)).toBeNull();
  });
  it('a NoWaypoint step, no route and a cleared route have no waypoint', () => {
    expect(nextWaypoint(store(route4(), 0).state, target)).toBeNull();
    expect(nextWaypoint(new NavStore().state, target)).toBeNull();
    const cleared = new NavStore();
    cleared.apply({ kind: 'pending', indicator: 0, serverNowUnix: 0, current: 0, reason: 0, steps: [] });
    expect(nextWaypoint(cleared.state, target)).toBeNull();
  });
  it('navTargetOf: 0 is the quest pin, 1-5 the pin slot, null without an indicator', () => {
    const entries = [{ slot: 2, cellId: OUT_A, x: 1, y: 2, z: 3 }];
    expect(navTargetOf(0, entries, target)).toBe(target);
    expect(navTargetOf(2, entries, target)).toBe(entries[0]);
    expect(navTargetOf(3, entries, target)).toBeNull();
    expect(navTargetOf(null, entries, target)).toBeNull();
  });
});

describe('NavWaypointOverlay: the world marker', () => {
  it('draws a thin beam at the waypoint with the label "x/n label dist"', () => {
    const { scene, overlay, camera } = setup();
    const s = store(route4(), 2);
    const v = westOf(OUT_P, 30, 40, 31, 340, camera);
    overlay.update(s.state, target, v, false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.mode).toBe('beam');
    expect(overlay.text).toBe('3/4 Take Portal to Holtburg 340 m');
    const w = pinWorld({ cellId: OUT_P, x: 30, y: 40, z: 31 });
    const b = overlay.beamMesh;
    expect([b.position.x, b.position.y, b.position.z]).toEqual([w.x, w.y, w.z]);
    expect(b.visible).toBe(true);
    // half the pin beam's height; the radius is the least one (camera is 340 m away: 340 * 0.0015 = 0.51, above 0.25)
    expect(b.scale.y * PIN_BEAM_HEIGHT).toBe(NAV_BEAM_HEIGHT);
    expect(NAV_BEAM_HEIGHT).toBe(PIN_BEAM_HEIGHT / 2);
    expect(b.scale.x).toBeCloseTo(Math.max(NAV_BEAM_RADIUS, 340 * 0.0015), 5);
    expect(overlay.ringMesh.visible).toBe(false); // the ring is for the last 60 m
    expect(scene.children.filter((c) => c.visible)).toHaveLength(2); // beam and label
  });
  it('the label reads step x of n for the current step (2/4 on index 1 with a portal next is the walk to it)', () => {
    const { overlay, camera } = setup();
    const s = store(route4(), 1);
    const v = westOf(OUT_P, 30, 40, 31, 340, camera);
    overlay.update(s.state, target, v, false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.text).toBe('2/4 Walk to Portal to Holtburg 340 m');
  });
  it('the ring shows within 60 m', () => {
    const { overlay, camera } = setup();
    const s = store(route4(), 2);
    overlay.update(s.state, target, westOf(OUT_P, 30, 40, 31, 40, camera), false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.ringMesh.visible).toBe(true);
  });
  it('a steady frame builds no texture; a changed rounded text builds one', () => {
    const { overlay, camera, drawn } = setup();
    const s = store(route4(), 2);
    overlay.update(s.state, target, westOf(OUT_P, 30, 40, 31, 340, camera), false, OUTDOOR_VIEW, 1, camera);
    overlay.update(s.state, target, westOf(OUT_P, 30, 40, 31, 340, camera), false, OUTDOOR_VIEW, 1, camera);
    overlay.update(s.state, target, westOf(OUT_P, 30, 40, 31, 343, camera), false, OUTDOOR_VIEW, 1, camera); // still "340 m"
    expect(overlay.textureDraws).toBe(1);
    overlay.update(s.state, target, westOf(OUT_P, 30, 40, 31, 360, camera), false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.textureDraws).toBe(2);
    expect(drawn.at(-1)).toBe('3/4 Take Portal to Holtburg 360 m');
  });
  it('quantises the distance as the text shows it', () => {
    expect([quantiseNavDistance(40.4), quantiseNavDistance(343), quantiseNavDistance(1234)]).toEqual([40, 340, 1200]);
  });
  it('a NoWaypoint step draws nothing, and the marker returns when the route advances', () => {
    const { scene, overlay, camera } = setup();
    const v = westOf(OUT_P, 30, 40, 31, 100, camera);
    overlay.update(store(route4(), 0).state, target, v, false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.mode).toBe('none');
    expect(scene.children.filter((c) => c.visible)).toHaveLength(0);
    overlay.update(store(route4(), 2).state, target, v, false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.mode).toBe('beam');
  });
  it('a step in another realm draws nothing; an unknown player realm (null) does not filter', () => {
    const { overlay, camera } = setup();
    const s = store(route4(), 2);
    const v = westOf(OUT_P, 30, 40, 31, 100, camera);
    overlay.update(s.state, target, v, false, OUTDOOR_VIEW, 2, camera);
    expect(overlay.mode).toBe('none');
    overlay.update(s.state, target, v, false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.mode).toBe('beam');
    overlay.update(s.state, target, v, false, OUTDOOR_VIEW, null, camera);
    expect(overlay.mode).toBe('beam');
  });
  it('an indoor step is a small gray column while the viewer is indoors in that landblock, and nothing otherwise', () => {
    const { scene, overlay, camera } = setup();
    const steps = [step({ kind: NavStepKind.Talk, flags: NavStepFlag.Indoor, cell: DUNGEON, x: 60, y: -80, z: 0, label: 'Talk to Marae' })];
    const s = store(steps, 0);
    const v = westOf(DUNGEON, 60, -80, 0, 8, camera);
    overlay.update(s.state, null, v, true, DUNGEON_LB, 1, camera);
    expect(overlay.mode).toBe('column');
    const b = overlay.beamMesh;
    expect(b.scale.x).toBe(NAV_COLUMN_RADIUS);
    expect(b.scale.y * PIN_BEAM_HEIGHT).toBeCloseTo(NAV_COLUMN_HEIGHT, 5);
    expect(overlay.ringMesh.visible).toBe(true);
    expect(overlay.text).toBe('1/1 Talk to Marae 8 m');
    // from outdoors, or from another landblock's dungeon, nothing
    overlay.update(s.state, null, v, false, OUTDOOR_VIEW, 1, camera);
    expect(overlay.mode).toBe('none');
    overlay.update(s.state, null, v, true, 0x01c9ffff, 1, camera);
    expect(overlay.mode).toBe('none');
    expect(scene.children.filter((c) => c.visible)).toHaveLength(0);
  });
  it('an outdoor step draws no beam while the viewer is indoors (beams never draw there)', () => {
    const { overlay, camera } = setup();
    overlay.update(store(route4(), 2).state, target, westOf(OUT_P, 30, 40, 31, 100, camera), true, DUNGEON_LB, 1, camera);
    expect(overlay.mode).toBe('none');
  });
  it('clear() hides it', () => {
    const { overlay, camera } = setup();
    overlay.update(store(route4(), 2).state, target, westOf(OUT_P, 30, 40, 31, 100, camera), false, OUTDOOR_VIEW, 1, camera);
    overlay.clear();
    expect(overlay.mode).toBe('none');
    expect(overlay.beamMesh.visible).toBe(false);
  });
});

describe('nav waypoint on the radar', () => {
  const viewerFor = (cell: number, x: number, y: number, east: number, south: number) =>
    ({ x: landblockX(cell) * 192 + x - east, y: 31, z: landblockY(cell) * 192 + y - south });
  it('is one hollow gray ring at the waypoint offset, with the live distance', () => {
    const out: RadarDot[] = [];
    // viewer 30 m west and 40 m north of the waypoint: dx +30 (east), dz -40 (the waypoint is 40 m south of it... dz = viewer.z - wp.z)
    const v = viewerFor(OUT_P, 30, 40, 30, 40);
    expect(appendNavRadarDot(out, store(route4(), 2).state, target, v, OUT_P, 1)).toBe(true);
    expect(out).toHaveLength(1);
    const d = out[0]!;
    expect(d.dx).toBe(30);
    expect(d.dz).toBe(-40);
    expect(d.shape).toBe(RadarBlipShape.AllegianceMember);
    expect(d.color).toBe(NAV_COLOR);
    expect(d.edge).toBe(true);
    expect(d.label).toBe('50 m');
    expect(d.name).toBe('Take Portal to Holtburg');
  });
  it('shows nothing for a NoWaypoint step, another realm, no route, or an indoor waypoint seen from outdoors', () => {
    const v = viewerFor(OUT_P, 30, 40, 30, 40);
    const out: RadarDot[] = [];
    expect(appendNavRadarDot(out, store(route4(), 0).state, target, v, OUT_P, 1)).toBe(false);
    expect(appendNavRadarDot(out, store(route4(), 2).state, target, v, OUT_P, 2)).toBe(false);
    expect(appendNavRadarDot(out, new NavStore().state, target, v, OUT_P, 1)).toBe(false);
    const ind = store([step({ kind: NavStepKind.Talk, flags: NavStepFlag.Indoor, cell: DUNGEON, x: 60, y: -80, z: 0 })], 0);
    expect(appendNavRadarDot(out, ind.state, null, v, OUT_P, 1)).toBe(false);
    expect(appendNavRadarDot(out, ind.state, null, v, DUNGEON_LB, 1)).toBe(true);
    expect(out).toHaveLength(1);
  });
  it('feedPinRadar adds it through the feed, with the pins feature off', () => {
    const out: RadarDot[] = [];
    const feed: PinRadarFeed = {
      isDreamWeave: true, store: null, viewer: viewerFor(OUT_P, 30, 40, 30, 40), playerInDungeon: false, dungeonLandblockId: 0, currentSurfaceCellId: OUT_P,
      nav: { state: store(route4(), 2).state, target, playerRealm: 1 },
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
  const A = cellOf(OUT_A, 10, 20);
  const P = cellOf(OUT_P, 30, 40);
  const P5 = cellOf(OUT_P, 5, 5);
  const Q = cellOf(OUT_Q, 12, 13);
  const T = cellOf(OUT_T, 60, 70);
  const brief = (pins: ReturnType<typeof navMapPins>) => pins.map((p) => ({ kind: p.kind, at: p.cell, to: p.to }));

  it('the whole remaining route: circles at the waypoints, dashed walking legs, a dotted arc per jump', () => {
    // A walk A -> portal, the portal P -> Q, then a walk Q -> target. Nothing is drawn for the step before the current one.
    const steps = [
      step({ cell: OUT_A, x: 10, y: 20 }),
      portal(),
      step({ cell: OUT_Q, x: 12, y: 13 }),
    ];
    expect(brief(navMapPins(store(steps, 0).state, target, 1))).toEqual([
      { kind: 'nav', at: A, to: undefined },
      { kind: 'nav-walk', at: A, to: P },
      { kind: 'nav', at: P, to: undefined },
      { kind: 'nav-jump', at: P, to: Q },
      { kind: 'nav', at: Q, to: undefined },
      { kind: 'nav-walk', at: Q, to: T },
    ]);
    expect(brief(navMapPins(store(steps, 1).state, target, 1))).toEqual([
      { kind: 'nav', at: P, to: undefined },
      { kind: 'nav-jump', at: P, to: Q },
      { kind: 'nav', at: Q, to: undefined },
      { kind: 'nav-walk', at: Q, to: T },
    ]);
    for (const p of navMapPins(store(steps, 0).state, target, 1)) expect(p.color).toBe(NAV_COLOR);
  });
  it('the mockup route: a NoWaypoint recall has its arc but no circle, and the walk goes to the portal', () => {
    expect(brief(navMapPins(store(route4(), 0).state, target, 1))).toEqual([
      { kind: 'nav-jump', at: A, to: P },
      { kind: 'nav', at: P5, to: undefined },
      { kind: 'nav-walk', at: P5, to: P },
      { kind: 'nav', at: P, to: undefined },
      { kind: 'nav-jump', at: P, to: Q },
      { kind: 'nav', at: Q, to: undefined },
      { kind: 'nav-walk', at: Q, to: T },
    ]);
  });
  it('draws nothing at or to a dungeon end, and nothing for a route in another realm', () => {
    const steps = [
      step({ kind: NavStepKind.Recall, flags: NavStepFlag.NoWaypoint | NavStepFlag.ToIndoor, cell: OUT_A, toCell: DUNGEON, toX: 70, toY: -85 }),
      portal({ cell: DUNGEON, flags: NavStepFlag.Indoor, x: 60, y: -80, toCell: OUT_Q }), // starts in the dungeon
      step({ cell: OUT_Q, x: 12, y: 13, flags: NavStepFlag.Indoor }),
    ];
    // the recall lands indoors (no arc); the portal starts indoors (nothing); the last walk ends at an outdoor target: dashed
    expect(brief(navMapPins(store(steps, 0).state, target, 1))).toEqual([
      { kind: 'nav', at: Q, to: undefined },
      { kind: 'nav-walk', at: Q, to: T },
    ]);
    const indoorTarget: NavTarget = { cellId: DUNGEON, x: 1, y: 2, z: 0 };
    expect(brief(navMapPins(store(steps, 2).state, indoorTarget, 1))).toEqual([{ kind: 'nav', at: Q, to: undefined }]);
    expect(navMapPins(store(steps, 0).state, target, 2)).toEqual([]);
    expect(navMapPins(new NavStore().state, target, 1)).toEqual([]);
  });
  it('combineMapPins puts the route under the pins and leaves them untouched', () => {
    const players = [{ cell: A, color: '#f00', label: 'Camp' }];
    const nav = navMapPins(store([step()], 0).state, target, 1);
    const all = combineMapPins(players, null, nav);
    expect(all.slice(0, nav.length)).toEqual(nav);
    expect(all.at(-1)).toBe(players[0]);
    expect(combineMapPins(players, null)).toBe(players);
  });
});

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
