/**
 * DreamWeave quest direction marker: the pure screen math (questDirectionMath), the visibility rule and the DOM marker
 * (QuestDirectionMarker) driven by three-free camera matrices (world-geom cameraMatrices), under happy-dom.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { testCamera, type TestCamera } from './_harness/worldCameraMatrices.js';
import {
  QUEST_DIRECTION_EDGE_INSET, QUEST_DIRECTION_HIDE_RADIUS, makePlacement, placeDirection, questDirectionWanted,
} from '../packages/renderer/src/dreamweave/quests/questDirectionMath.js';
import { KILL_TASK_DIRECTION_STYLE, QUEST_ARROW_PX, QUEST_DIRECTION_STYLE, QuestDirectionMarker } from '../packages/renderer/src/dreamweave/quests/QuestDirectionMarker.js';
import type { TrackerPin } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { KILL_TASK_PIN_COLOR, QUEST_PIN_COLOR, questDirectionMarkerVisible } from '../packages/renderer/src/dreamweave/quests/questPin.js';
import { questDirectionTarget, questDirectionPlace } from '../packages/renderer/src/dreamweave/quests/questDirectionFrame.js';
import { ZLayer, zLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';

const W = 1000, H = 600, I = QUEST_DIRECTION_EDGE_INSET;
// 90 degree vertical fov, aspect W/H: p5 = 1, p0 = H/W.
const P5 = 1, P0 = H / W;
const place = (x: number, y: number, z: number) => ({ ...placeDirection(x, y, z, P0, P5, W, H, I, makePlacement()) });

describe('placeDirection', () => {
  it('straight ahead is in view at the centre', () => {
    const p = place(0, 0, -10);
    expect(p.kind).toBe('inview');
    expect(p.x).toBeCloseTo(W / 2); expect(p.y).toBeCloseTo(H / 2);
  });
  it('in view right of and above centre projects to the right pixel', () => {
    const p = place(2, 1, -10); // ndc x = 2*0.6/10 = 0.12, ndc y = 0.1
    expect(p.kind).toBe('inview');
    expect(p.x).toBeCloseTo(W / 2 + 0.12 * (W / 2));
    expect(p.y).toBeCloseTo(H / 2 - 0.1 * (H / 2));
  });
  it('off the right edge clamps to the inset right edge, arrow pointing right', () => {
    const p = place(50, 0, -10);
    expect(p.kind).toBe('edge');
    expect(p.x).toBeCloseTo(W - I); expect(p.y).toBeCloseTo(H / 2);
    expect(p.angle).toBeCloseTo(0);
  });
  it('off the left edge', () => {
    const p = place(-50, 0, -10);
    expect(p.kind).toBe('edge');
    expect(p.x).toBeCloseTo(I);
    expect(Math.abs(p.angle)).toBeCloseTo(Math.PI);
  });
  it('above the top edge points up (negative screen y)', () => {
    const p = place(0, 50, -10);
    expect(p.kind).toBe('edge');
    expect(p.y).toBeCloseTo(I); expect(p.x).toBeCloseTo(W / 2);
    expect(p.angle).toBeCloseTo(-Math.PI / 2);
  });
  it('below the bottom edge points down', () => {
    const p = place(0, -50, -10);
    expect(p.kind).toBe('edge');
    expect(p.y).toBeCloseTo(H - I);
    expect(p.angle).toBeCloseTo(Math.PI / 2);
  });
  it('a corner direction lands on the inset rectangle', () => {
    const p = place(60, 60, -10);
    expect(p.kind).toBe('edge');
    expect(p.x).toBeGreaterThanOrEqual(I - 1e-6); expect(p.x).toBeLessThanOrEqual(W - I + 1e-6);
    expect(p.y).toBeGreaterThanOrEqual(I - 1e-6); expect(p.y).toBeLessThanOrEqual(H - I + 1e-6);
    expect(Math.min(W - I - p.x, p.x - I, H - I - p.y, p.y - I)).toBeCloseTo(0);
  });
  it('behind the camera and to the right keeps the arrow on the RIGHT (flipped from a naive projection)', () => {
    const p = place(10, 0, 10);
    expect(p.kind).toBe('edge');
    expect(p.x).toBeCloseTo(W - I);
    expect(p.angle).toBeCloseTo(0);
  });
  it('behind and to the left puts the arrow on the left', () => {
    const p = place(-10, 0, 10);
    expect(p.kind).toBe('edge'); expect(p.x).toBeCloseTo(I);
  });
  it('behind and above points up', () => {
    const p = place(0, 10, 10);
    expect(p.kind).toBe('edge'); expect(p.y).toBeCloseTo(I);
  });
  it('dead behind points down at the bottom edge, centred', () => {
    const p = place(0, 0, 10);
    expect(p.kind).toBe('edge');
    expect(p.x).toBeCloseTo(W / 2); expect(p.y).toBeCloseTo(H - I);
    expect(p.angle).toBeCloseTo(Math.PI / 2);
  });
  it('reuses the passed object', () => {
    const o = makePlacement();
    expect(placeDirection(0, 0, -5, P0, P5, W, H, I, o)).toBe(o);
  });
});

describe('near-hide', () => {
  it('hides within the radius and shows beyond it', () => {
    expect(questDirectionWanted(QUEST_DIRECTION_HIDE_RADIUS)).toBe(false);
    expect(questDirectionWanted(1)).toBe(false);
    expect(questDirectionWanted(QUEST_DIRECTION_HIDE_RADIUS + 0.01)).toBe(true);
    expect(questDirectionWanted(10, 20)).toBe(false);
  });
});

const OUTDOOR = 0xa9b40021;
const qpin = (over: Partial<TrackerPin> = {}): TrackerPin => ({
  mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0xa9b40001, x: 100, y: 100, z: 30, realmId: 0, label: 'Greeter', place: '', ...over,
});

describe('questDirectionMarkerVisible (viewer type x pin mode x landblock)', () => {
  const LB = 0xa9b4, OTHER = 0xaaaa;
  // viewer: outdoor (surface cell, not indoors), building (surface cell, indoors, not a dungeon), dungeon (dungeon landblock id).
  const viewers = {
    outdoor: { dungeon: false, cell: (lb: number) => ((lb << 16) | 0x0021) >>> 0 },
    building: { dungeon: false, cell: (lb: number) => ((lb << 16) | 0x0105) >>> 0 },
    dungeon: { dungeon: true, cell: (lb: number) => ((lb << 16) | 0xffff) >>> 0 },
  };
  // expected [same landblock, different landblock]
  const table: Array<[keyof typeof viewers, TrackerPin['mode'], boolean, boolean]> = [
    ['outdoor', 'beam', true, true], ['outdoor', 'indoor', true, false], ['outdoor', 'unreachable', false, false],
    ['building', 'beam', true, true], ['building', 'indoor', true, false], ['building', 'unreachable', false, false],
    ['dungeon', 'beam', true, false], ['dungeon', 'indoor', true, false], ['dungeon', 'unreachable', false, false],
  ];
  for (const [v, mode, same, diff] of table) {
    it(`${v} viewer, ${mode} pin: same landblock ${same}, different ${diff}`, () => {
      const vw = viewers[v];
      const pin = qpin({ mode, cellId: ((LB << 16) | (mode === 'indoor' ? 0x0105 : 0x0001)) >>> 0 });
      expect(questDirectionMarkerVisible(pin, vw.dungeon, vw.cell(LB))).toBe(same);
      expect(questDirectionMarkerVisible(pin, vw.dungeon, vw.cell(OTHER))).toBe(diff);
    });
  }
  it('no pin hides', () => { expect(questDirectionMarkerVisible(null, false, OUTDOOR)).toBe(false); });
});

describe('QuestDirectionMarker', () => {
  let win: any;
  beforeAll(async () => { win = await loadDomWindow({ innerWidth: W, innerHeight: H }); });
  afterAll(() => { win?.close?.(); });

  const cameraAt = (x: number, y: number, z: number, yaw = 0): TestCamera => testCamera({ fovDeg: 90, aspect: W / H, far: 2000, position: { x, y, z }, yaw });
  const go = (m: QuestDirectionMarker, enabled: boolean, pin: TrackerPin | null, v: { x: number; y: number; z: number }, cam: TestCamera): void => {
    questDirectionTarget(m, true, enabled, pin, v, false, OUTDOOR);
    questDirectionPlace(m, cam, W, H);
  };
  const pinAt = (over: Partial<TrackerPin> = {}) => qpin(over);
  const viewerNear = (pin: TrackerPin, dx: number, dz: number) => { const w = pinWorld(pin); return { x: w.x + dx, y: w.y, z: w.z + dz }; };

  it('in view: a diamond with the distance, no pointer events, on top of the page', () => {
    const m = new QuestDirectionMarker(win.document);
    const pin = pinAt();
    const v = viewerNear(pin, 0, 50); // viewer 50 m south of the pin; camera looks -z (north)
    const cam = cameraAt(v.x, v.y + 1.5, v.z);
    go(m, true, pin, v, cam);
    expect(m.visible).toBe(true);
    const root = m.element!;
    expect(root.style.pointerEvents).toBe('none');
    expect(root.style.display).toBe('block');
    expect(root.textContent).toContain('50 m');
    const svgs = root.querySelectorAll('svg') as unknown as HTMLElement[];
    expect(svgs[0]!.style.display).toBe('block'); // diamond
    expect(svgs[1]!.style.display).toBe('none');
  });
  it('behind the camera: shows the arrow, not the diamond', () => {
    const m = new QuestDirectionMarker(win.document);
    const pin = pinAt();
    const v = viewerNear(pin, 0, 50);
    const cam = cameraAt(v.x, v.y + 1.5, v.z, Math.PI); // facing south, pin is behind
    go(m, true, pin, v, cam);
    const svgs = m.element!.querySelectorAll('svg') as unknown as HTMLElement[];
    expect(svgs[0]!.style.display).toBe('none');
    expect(svgs[1]!.style.display).toBe('block');
  });
  it('hides when disabled, near, no pin, unreachable; re-shows after', () => {
    const m = new QuestDirectionMarker(win.document);
    const pin = pinAt();
    const v = viewerNear(pin, 0, 50);
    const cam = cameraAt(v.x, v.y + 1.5, v.z);
    go(m, true, pin, v, cam);
    expect(m.visible).toBe(true);
    go(m, false, pin, v, cam);
    expect(m.visible).toBe(false);
    go(m, true, pin, v, cam);
    expect(m.visible).toBe(true);
    go(m, true, pin, viewerNear(pin, 0, 2), cam);
    expect(m.visible).toBe(false);
    go(m, true, pin, v, cam);
    go(m, true, null, v, cam);
    expect(m.visible).toBe(false);
    go(m, true, pin, v, cam);
    go(m, true, pinAt({ mode: 'unreachable' }), v, cam);
    expect(m.visible).toBe(false);
  });
  it('the kill task marker: its own root and colour, its arrows further in than the quest pin\'s', () => {
    const quest = new QuestDirectionMarker(win.document);
    const kill = new QuestDirectionMarker(win.document, null, KILL_TASK_DIRECTION_STYLE);
    const pin = pinAt();
    const v = viewerNear(pin, 0, 50);
    const cam = cameraAt(v.x, v.y + 1.5, v.z, Math.PI / 2); // both targets off the right edge
    go(quest, true, pin, v, cam);
    go(kill, true, pin, v, cam);
    const xOf = (m: QuestDirectionMarker): number => Number(/translate\((-?\d+)px/.exec(m.element!.style.transform)![1]);
    expect([xOf(quest), xOf(kill)]).toEqual([W - QUEST_DIRECTION_STYLE.inset, W - KILL_TASK_DIRECTION_STYLE.inset]);
    expect(KILL_TASK_DIRECTION_STYLE.inset - QUEST_DIRECTION_STYLE.inset).toBeGreaterThan(QUEST_ARROW_PX);
    expect(kill.element!.id).not.toBe(quest.element!.id);
    const fills = (m: QuestDirectionMarker): (string | null)[] => Array.from(m.element!.querySelectorAll('path'), (p) => (p as Element).getAttribute('fill'));
    expect(fills(kill)).toEqual([KILL_TASK_PIN_COLOR, KILL_TASK_PIN_COLOR]);
    expect(fills(quest)).toEqual([QUEST_PIN_COLOR, QUEST_PIN_COLOR]);
  });
  it('a target near the edge is in view for both markers: only the kill task\'s arrows stand further in', () => {
    const pin = pinAt();
    const v = viewerNear(pin, 0, 50);
    const x = W - (QUEST_DIRECTION_STYLE.inset + KILL_TASK_DIRECTION_STYLE.inset) / 2; // between the two rings
    const cam = cameraAt(v.x, v.y + 1.5, v.z, Math.atan((x - W / 2) / (H / 2))); // vertical fov 90: focal length H / 2 px
    for (const look of [QUEST_DIRECTION_STYLE, KILL_TASK_DIRECTION_STYLE]) {
      const m = new QuestDirectionMarker(win.document, null, look);
      go(m, true, pin, v, cam);
      expect(m.element!.querySelectorAll('svg')[0]!.style.display).toBe('block'); // the diamond
      expect(Number(/translate\((-?\d+)px/.exec(m.element!.style.transform)![1])).toBe(x);
    }
  });
  it('never builds DOM while hidden', () => {
    const m = new QuestDirectionMarker(win.document);
    go(m, false, pinAt(), { x: 0, y: 0, z: 0 }, cameraAt(0, 0, 0));
    expect(m.element).toBeNull();
  });
  it('sits on its registry tier: above the HUD bars, below the floating panels, mounted where the caller says', () => {
    const host = win.document.createElement('div');
    const m = new QuestDirectionMarker(win.document, (el) => { host.appendChild(el); });
    const pin = pinAt(); const v = viewerNear(pin, 0, 50);
    go(m, true, pin, v, cameraAt(v.x, v.y + 1.5, v.z));
    expect(m.element!.parentElement).toBe(host);
    expect(m.element!.style.zIndex).toBe(zLayer(ZLayer.QUEST_DIRECTION));
    expect(ZLayer.QUEST_DIRECTION).toBeGreaterThan(ZLayer.HUD_COMBAT_BAR);
    expect(ZLayer.QUEST_DIRECTION).toBeGreaterThan(ZLayer.HUD_BOTTOM_BAR);
    expect(ZLayer.QUEST_DIRECTION).toBeGreaterThan(ZLayer.HUD_TOOLBAR);
    expect(ZLayer.QUEST_DIRECTION).toBeLessThan(ZLayer.PANEL_BASE);
  });
  it('place uses the camera passed at call time (a camera that moved after setTarget is honoured)', () => {
    const m = new QuestDirectionMarker(win.document);
    const pin = pinAt(); const v = viewerNear(pin, 0, 50);
    questDirectionTarget(m, true, true, pin, v, false, OUTDOOR);
    questDirectionPlace(m, cameraAt(v.x, v.y + 1.5, v.z), W, H);
    const before = m.element!.style.transform;
    questDirectionPlace(m, cameraAt(v.x, v.y + 1.5, v.z, 0.2), W, H); // turned left a little: the target moves right on screen
    expect(m.element!.style.transform).not.toBe(before);
  });
  it('the gate closed hides and clears the target; place then does nothing', () => {
    const m = new QuestDirectionMarker(win.document);
    const pin = pinAt(); const v = viewerNear(pin, 0, 50);
    const cam = cameraAt(v.x, v.y + 1.5, v.z);
    questDirectionTarget(m, true, true, pin, v, false, OUTDOOR);
    questDirectionPlace(m, cam, W, H);
    expect(m.visible).toBe(true);
    questDirectionTarget(m, false, true, pin, v, false, OUTDOOR);
    expect(m.visible).toBe(false); expect(m.hasTarget).toBe(false);
    questDirectionPlace(m, cam, W, H);
    expect(m.visible).toBe(false);
  });
  it('no pin or the toggle off: no target', () => {
    const m = new QuestDirectionMarker(win.document);
    const v = { x: 0, y: 0, z: 0 };
    questDirectionTarget(m, true, true, null, v, false, OUTDOOR);
    expect(m.hasTarget).toBe(false);
    questDirectionTarget(m, true, false, pinAt(), viewerNear(pinAt(), 0, 50), false, OUTDOOR);
    expect(m.hasTarget).toBe(false);
  });
  it('production (mirrored) camera: a target to the east of a north-facing camera is on the RIGHT, also when behind', () => {
    const m = new QuestDirectionMarker(win.document);
    const pin = pinAt();
    const w = pinWorld(pin);
    const east = (dx: number, dz: number) => ({ x: w.x + dx, y: w.y, z: w.z + dz });
    const camAt = (cx: number, cz: number): TestCamera => testCamera({ fovDeg: 60, aspect: W / H, far: 2000, mirror: true, position: { x: cx, y: w.y + 1.5, z: cz }, yaw: Math.PI });
    const tx = (): number => Number(/translate\((-?\d+)px/.exec(m.element!.style.transform)![1]);
    // World z grows north, so a north-facing camera is turned pi about y. Camera 10 m west and 10 m south of the pin: the pin is 10 m east, 10 m ahead.
    let v = east(-10, -10);
    questDirectionTarget(m, true, true, pin, v, false, OUTDOOR);
    questDirectionPlace(m, camAt(v.x, v.z), W, H);
    expect(tx()).toBeGreaterThan(W / 2);
    // Camera 10 m west and 10 m NORTH of the pin: the pin is east and behind: the arrow is on the right edge.
    v = east(-10, 10);
    questDirectionTarget(m, true, true, pin, v, false, OUTDOOR);
    questDirectionPlace(m, camAt(v.x, v.z), W, H);
    expect(tx()).toBe(W - QUEST_DIRECTION_EDGE_INSET);
  });
});
