/**
 * DreamWeave quest direction marker: the pure screen math (questDirectionMath), the visibility rule and the DOM marker
 * (QuestDirectionMarker) driven by a real PerspectiveCamera, under happy-dom.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { loadDomWindow } from './_harness/dom.js';
import {
  QUEST_DIRECTION_EDGE_INSET, QUEST_DIRECTION_HIDE_RADIUS, makePlacement, placeDirection, questDirectionWanted,
} from '../packages/renderer/src/dreamweave/quests/questDirectionMath.js';
import { QuestDirectionMarker, questDirectionTargetVisible } from '../packages/renderer/src/dreamweave/quests/QuestDirectionMarker.js';
import type { TrackerPin } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';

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

describe('questDirectionTargetVisible', () => {
  it('beam pin outdoors shows; no pin, unreachable and an indoor pin seen from outside do not', () => {
    expect(questDirectionTargetVisible(qpin(), false, OUTDOOR)).toBe(true);
    expect(questDirectionTargetVisible(null, false, OUTDOOR)).toBe(false);
    expect(questDirectionTargetVisible(qpin({ mode: 'unreachable' }), false, OUTDOOR)).toBe(false);
    expect(questDirectionTargetVisible(qpin({ mode: 'indoor' }), false, OUTDOOR)).toBe(false);
  });
  it('an indoor pin shows to a viewer indoors in the same landblock only', () => {
    expect(questDirectionTargetVisible(qpin({ mode: 'indoor', cellId: 0xa9b40105 }), true, 0xa9b4ffff)).toBe(true);
    expect(questDirectionTargetVisible(qpin({ mode: 'indoor', cellId: 0xa9b40105 }), true, 0xaaaaffff)).toBe(false);
  });
});

describe('QuestDirectionMarker', () => {
  let win: any;
  beforeAll(async () => { win = await loadDomWindow({ innerWidth: W, innerHeight: H }); });
  afterAll(() => { win?.close?.(); });

  const cameraAt = (x: number, y: number, z: number, yaw = 0): THREE.PerspectiveCamera => {
    const c = new THREE.PerspectiveCamera(90, W / H, 0.1, 2000);
    c.position.set(x, y, z);
    c.rotation.y = yaw;
    c.updateMatrixWorld();
    return c;
  };
  const pinAt = (over: Partial<TrackerPin> = {}) => qpin(over);
  const viewerNear = (pin: TrackerPin, dx: number, dz: number) => { const w = pinWorld(pin); return { x: w.x + dx, y: w.y, z: w.z + dz }; };

  it('in view: a diamond with the distance, no pointer events, on top of the page', () => {
    const m = new QuestDirectionMarker(win.document);
    const pin = pinAt();
    const v = viewerNear(pin, 0, 50); // viewer 50 m south of the pin; camera looks -z (north)
    const cam = cameraAt(v.x, v.y + 1.5, v.z);
    m.update(true, pin, v, false, OUTDOOR, cam, W, H);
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
    m.update(true, pin, v, false, OUTDOOR, cam, W, H);
    const svgs = m.element!.querySelectorAll('svg') as unknown as HTMLElement[];
    expect(svgs[0]!.style.display).toBe('none');
    expect(svgs[1]!.style.display).toBe('block');
  });
  it('hides when disabled, near, no pin, unreachable; re-shows after', () => {
    const m = new QuestDirectionMarker(win.document);
    const pin = pinAt();
    const v = viewerNear(pin, 0, 50);
    const cam = cameraAt(v.x, v.y + 1.5, v.z);
    m.update(true, pin, v, false, OUTDOOR, cam, W, H);
    expect(m.visible).toBe(true);
    m.update(false, pin, v, false, OUTDOOR, cam, W, H);
    expect(m.visible).toBe(false);
    m.update(true, pin, v, false, OUTDOOR, cam, W, H);
    expect(m.visible).toBe(true);
    m.update(true, pin, viewerNear(pin, 0, 2), false, OUTDOOR, cam, W, H);
    expect(m.visible).toBe(false);
    m.update(true, pin, v, false, OUTDOOR, cam, W, H);
    m.update(true, null, v, false, OUTDOOR, cam, W, H);
    expect(m.visible).toBe(false);
    m.update(true, pin, v, false, OUTDOOR, cam, W, H);
    m.update(true, pinAt({ mode: 'unreachable' }), v, false, OUTDOOR, cam, W, H);
    expect(m.visible).toBe(false);
  });
  it('never builds DOM while hidden', () => {
    const m = new QuestDirectionMarker(win.document);
    m.update(false, pinAt(), { x: 0, y: 0, z: 0 }, false, OUTDOOR, cameraAt(0, 0, 0), W, H);
    expect(m.element).toBeNull();
  });
});
