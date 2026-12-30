/**
 * acgl2 world markers (M6): a frame with the meshes and textures uploaded allocates nothing. `MarkerPass.draw` (scratch uniform arrays, one pipeline per blend and cull, no closure or
 * iterator) and the host adopter's walk of the four overlays (a bound visitor, listeners made outside the per-frame functions). Its own file, away from the behaviour tests (type
 * feedback; allocation probes need a quiet fake GL and a warm function), modelled on verify-acgl2-horizon-ring-alloc.ts.
 */
import { describe, expect, it } from 'vitest';
import { MARKER_BLEND_ADDITIVE, MARKER_BLEND_NORMAL, MARKER_BLEND_OPAQUE, MARKER_QUAD, MARKER_SHADE_SPRITE } from '../packages/acgl2/src/world/Markers.ts';
import { MarkerAdopter, type MarkerItemShape, type MarkerTarget } from '../packages/renderer/src/dreamweave/acgl2/markerAdopter.js';
import { QuestMarkerOverlay, type QuestMatcapFactory } from '../packages/renderer/src/dreamweave/quests/QuestMarkerOverlay.js';
import { QuestStatus } from '../packages/renderer/src/dreamweave/quests/questStatus.js';
import { PinBeamOverlay } from '../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { NavWaypointOverlay } from '../packages/renderer/src/dreamweave/nav/NavWaypointOverlay.js';
import { NavStepKind, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { PatrolMarkerOverlay } from '../packages/renderer/src/dreamweave/autoplay/PatrolMarkerOverlay.js';
import { AgentRouteOverlay } from '../packages/renderer/src/dreamweave/autoplay/AgentRouteOverlay.js';
import { WalkRouteTracker } from '../packages/renderer/src/agent/walkRoute.js';
import { MarkerRecord } from '@ac/world-geom/records/markers.js';
import { NavLinesOverlay } from '../packages/renderer/src/scene/NavLines.js';
import { NametagOverlay } from '../packages/renderer/src/scene/Nametags.js';
import { createRynthRoute } from '../packages/renderer/src/dreamweave/rynthlink/route/rynthRoute.js';
import { draw3dBody, triangleShape } from './_harness/fakeRynth.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

describe('the marker pass allocates nothing per frame once uploaded', () => {
  it('MarkerPass.draw over 12 items of every blend, a sprite and a polygon offset: under the probe ceiling, with a positive control', () => {
    const r = rig();
    const m = r.a.markers!;
    const f = frame([0, 0, 0]);
    m.beginFrame(f.view);
    for (let id = 1; id <= 4; id++) m.defineMesh(id, [0, 0, id, 1, 0, id, 0, 1, id], [0, 1, 2]);
    m.defineTexture(1, { width: 2, height: 2, data: new Uint8Array(16).fill(255) });
    const cam = new Float64Array([0, 0, 0]);
    const queue = (): void => {
      m.begin(); m.active = true;
      for (let i = 0; i < 12; i++) {
        const it = m.next();
        it.mesh = i % 5 === 4 ? MARKER_QUAD : 1 + (i % 4);
        it.z = 5 + i; it.blend = i % 3 === 0 ? MARKER_BLEND_OPAQUE : i % 3 === 1 ? MARKER_BLEND_ADDITIVE : MARKER_BLEND_NORMAL;
        it.order = i & 1;
        if (it.mesh === MARKER_QUAD) { it.shade = MARKER_SHADE_SPRITE; it.tex = 1; }
        if (i === 7) { it.offsetFactor = -2; it.offsetUnits = -2; }
      }
    };
    queue();
    expect(m.draw(cam)).toBeGreaterThan(0); // uploads
    expect(m.stats.meshUploads).toBeGreaterThan(0);
    r.fake.setQuiet(true);
    const step = (): void => { m.beginFrame(f.view); queue(); m.draw(cam); };
    for (let i = 0; i < 8; i++) step();
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`MarkerPass.draw: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    r.fake.setQuiet(false);
  });

  it('Pins and Nav: update + emit + the adopter copy loop over two pins and the Nav beam, steady: under the probe ceiling', () => {
    const CELL = 0xa9b4001c;
    const base = pinWorld({ cellId: CELL, x: 60, y: 60, z: 30 });
    const viewer = { x: base.x, y: base.y + 1.7, z: base.z };
    const camera = { far: 6000, pos: [viewer.x, viewer.y, viewer.z] };
    const label = (text: string) => ({ width: 10 + text.length * 6, height: 16 });
    const rec = new MarkerRecord();
    const pins = new PinBeamOverlay(rec, label);
    const nav = new NavWaypointOverlay(rec, label);
    const pinEntries = [1, 2].map((slot) => ({ slot, flags: 0, cellId: CELL, x: 60 + (slot - 1) * 6, y: 60 + 14 + (slot - 1) * 4, z: base.y, realmId: 1, label: slot === 1 ? 'Home' : 'Away', place: '' }));
    const step: NavStep = { kind: NavStepKind.Walk, flags: 0, cell: CELL, x: 60 + 1, y: 60 + 8, z: base.y, realm: 1, distance: 0, toCell: 0, toX: 0, toY: 0, toZ: 0, label: 'Reach the shrine' };
    const navState = { kind: 'route', indicator: 2, current: 0, steps: [step] } as const;

    // a target that hands out one reused item, as acgl2's `next()` does
    const items: MarkerItemShape[] = [];
    let n = 0;
    const target: MarkerTarget = {
      active: false,
      defineMesh: () => true, removeMesh: () => true, defineTexture: () => true, removeTexture: () => true,
      begin: () => { n = 0; },
      next: () => {
        if (n === items.length) items.push({ mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, depth: 0, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0 });
        return items[n++];
      },
    };
    const adopter = new MarkerAdopter(rec);
    const sink = { n: 0 };
    const emitStep = (): void => { pins.emit(); nav.emit(); sink.n = adopter.frame(target); };
    const updateStep = (): void => {
      pins.update(pinEntries, viewer, false, camera);
      nav.update(navState, viewer, false, CELL, null, camera);
      emitStep();
    };
    for (let i = 0; i < 8; i++) updateStep();
    expect(sink.n).toBeGreaterThanOrEqual(5); // 2 pins (beam + pool + label each) and the Nav beam and label
    const got = allocPerFrame(emitStep, { frames: 2000, warmup: 20000 });
    console.log(`Pins/Nav emit + MarkerAdopter.frame: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    // the same with the per-frame `update` calls in front: a steady frame builds nothing (each slot and the Nav overlay keep a placement scratch)
    const upd = allocPerFrame(updateStep, { frames: 2000, warmup: 20000 });
    console.log(`Pins/Nav update + emit + MarkerAdopter.frame: ${describeAlloc(upd)}`);
    expect(upd.bytesPerFrame, describeAlloc(upd)).toBeGreaterThan(-1);
    // Fresh process (tsx): about 0 B/frame. In the shared vitest worker the same step reads 0 alone and a constant 32 B (one small object) after other classes warmed the shapes, the case allocProbe's header describes,
    // so the ceiling here is one small object per frame; emit + copy above stay under 8.
    expect(upd.bytesPerFrame, describeAlloc(upd)).toBeLessThan(40);
    // the positive control: the probe is sighted here (a closure and a fresh array per frame read far above the limit)
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    const leaky = allocPerFrame(() => { sink.n = 0; const visit = (): void => { sink.n++; }; [1].forEach(() => visit()); pins.emit(); nav.emit(); adopter.frame(target); }, { frames: 2000, warmup: 20000 });
    expect(leaky.bytesPerFrame, describeAlloc(leaky)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
  it('Quest markers: QuestMarkerOverlay.follow + emit + the adopter copy loop over two glyphs, steady: under the probe ceiling', () => {
    const rec = new MarkerRecord();
    const quest = new QuestMarkerOverlay(rec, (() => ({ width: 8, height: 8 })) as QuestMatcapFactory);
    quest.setMarkers([{ guid: 1, status: QuestStatus.Available, lift: 1, dist: 8 }, { guid: 2, status: QuestStatus.TurnIn, lift: 1.5, dist: 8 }], new Set([2]));
    const places: Record<number, { x: number; y: number; z: number }> = { 1: { x: -1, y: 0, z: 6 }, 2: { x: 2, y: 0, z: 4 } };
    const posOf = (g: number) => places[g] ?? null;
    const items: MarkerItemShape[] = [];
    let n = 0;
    const target: MarkerTarget = {
      active: false,
      defineMesh: () => true, removeMesh: () => true, defineTexture: () => true, removeTexture: () => true,
      begin: () => { n = 0; },
      next: () => {
        if (n === items.length) items.push({ mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, depth: 0, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0 });
        return items[n++];
      },
    };
    const adopter = new MarkerAdopter(rec);
    let queued = 0;
    const step = (): void => { rec.begin(); quest.follow(posOf, 0, 0); quest.emit(); queued = adopter.frame(target); };
    for (let i = 0; i < 8; i++) step();
    expect(queued).toBe(4); // two markers, body + outline shell each
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`QuestMarkers follow + emit + copy: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
  it('Patrol: PatrolMarkerOverlay.emit + the adopter copy loop over three rings and a ribbon, steady: under the probe ceiling', () => {
    const rec = new MarkerRecord();
    const patrol = new PatrolMarkerOverlay(rec);
    patrol.setPoints([{ x: 0, y: 0, z: 5 }, { x: 2, y: 0, z: 9 }, { x: 6, y: 0, z: 13 }], 0);
    const b = patrol.ribbonBuffers;
    for (let i = 0; i < 3; i++) { b.position.set([i, 0, 5, i + 1, 0, 5], i * 6); b.color.set([1, 1, 1, 1, 1, 1], i * 6); }
    patrol.showRibbon(6);
    const items: MarkerItemShape[] = [];
    let n = 0;
    const target: MarkerTarget = {
      active: false,
      defineMesh: () => true, removeMesh: () => true, defineTexture: () => true, removeTexture: () => true,
      begin: () => { n = 0; },
      next: () => {
        if (n === items.length) items.push({ mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, depth: 0, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0 });
        return items[n++];
      },
    };
    const adopter = new MarkerAdopter(rec);
    let queued = 0;
    const step = (): void => { rec.begin(); patrol.emit(); queued = adopter.frame(target); };
    for (let i = 0; i < 8; i++) step();
    expect(queued).toBe(4); // the ribbon and three rings
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`Patrol emit + copy: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
  it('RynthLink route: RynthRoute.emit + the adopter copy loop over a set that does not change, the camera still: under the probe ceiling', () => {
    const rec = new MarkerRecord();
    let t = 0;
    const route = createRynthRoute({ now: () => (t += 40), log: () => {}, windows: { wanted: true, viewWidth: 800, viewHeight: 600 } });
    let sent = 0;
    route.connected(() => { sent++; });
    route.receive(draw3dBody(0xa9b40000, [
      triangleShape(0xffff0000, [10, 1, 20], [11, 1, 20], [10, 1, 21]), triangleShape(0x8000ff00, [30, 1, 20], [31, 1, 20], [30, 1, 21]),
    ]));
    const camera = { viewProj: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) };
    const items: MarkerItemShape[] = [];
    let n = 0;
    const target: MarkerTarget = {
      active: false,
      defineMesh: () => true, removeMesh: () => true, defineTexture: () => true, removeTexture: () => true,
      begin: () => { n = 0; },
      next: () => {
        if (n === items.length) items.push({ mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, depth: 0, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0 });
        return items[n++];
      },
    };
    const adopter = new MarkerAdopter(rec);
    let queued = 0;
    const step = (): void => { route.world(true, 0xa9b40019); rec.begin(); route.emit(rec, camera); queued = adopter.frame(target); };
    for (let i = 0; i < 8; i++) step();
    expect(queued).toBe(2); // one item per opacity
    expect(sent).toBe(1); // the camera did not move
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`Rynth route emit + copy: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(40);
    expect(sent).toBe(1);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
  it('Agent route: AgentRouteOverlay.update + emit + the adopter copy loop over a route of legs, a jump, a doorway, a portal and landings, steady: under the probe ceiling', () => {
    const rec = new MarkerRecord();
    const overlay = new AgentRouteOverlay(rec);
    const tracker = new WalkRouteTracker();
    tracker.setEnabled(true);
    const token = tracker.begin();
    const jump = { from: { x: 10, y: 0, z: 5 }, to: { x: 14, y: 0, z: 5 }, dir: { x: 1, y: 0 }, power: 0.8, holdMs: 400, walk: false, flight: 0.8, damage: 0 };
    const ctx = { inDungeon: false, lbX: 0, lbY: 0, offX: 0, offY: 0, feetY: 5, viewX: 0, viewY: 5, viewZ: 0, groundY: () => 5 };
    const items: MarkerItemShape[] = [];
    let n = 0;
    const target: MarkerTarget = {
      active: false,
      defineMesh: () => true, removeMesh: () => true, defineTexture: () => true, removeTexture: () => true,
      begin: () => { n = 0; },
      next: () => {
        if (n === items.length) items.push({ mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, depth: 0, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0 });
        return items[n++];
      },
    };
    const adopter = new MarkerAdopter(rec);
    let queued = 0;
    // The tracker's observe runs each walk tick with the arrays it already holds (unchanged: no new snapshot); the overlay re-lays the snapshot a few times a second.
    const legs = [{ x: 9, y: 0, z: 5 }, { ...jump.to, jump }, { x: 30, y: 4, z: 5 }];
    const route = [{ x: 5, y: 0, z: 5 }];
    const portal = { x: 40, y: 0, z: 5 };
    tracker.observe(token, legs, route, portal, true);
    tracker.landed(token, 'jump', jump.to, { x: 12, y: 1, z: 5 }, true);
    const snap = tracker.snapshot();
    // The per-frame work: the walker's tick feeding the tracker (nothing changed), and the overlay's emit + the adopter's copy.
    const step = (): void => { tracker.observe(token, legs, route, portal, true); rec.begin(); overlay.emit(); queued = adopter.frame(target); };
    overlay.update(snap, ctx);
    for (let i = 0; i < 8; i++) step();
    expect(queued).toBe(overlay.count);
    expect(queued).toBeGreaterThan(30);
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`Agent route observe + emit + copy: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    // The layout runs a few times a second, not per frame: measured and reported, held to a small bound (a few boxed numbers per call), never to zero.
    const lay = allocPerFrame(() => overlay.update(snap, ctx), { frames: 2000, warmup: 20000 });
    console.log(`Agent route update: ${describeAlloc(lay)}`);
    expect(lay.bytesPerFrame, describeAlloc(lay)).toBeLessThan(1024);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
  it('Nav Lines: NavLinesOverlay.emit + the adopter copy loop over a shown route, steady (the mesh already copied): under the probe ceiling', () => {
    const rec = new MarkerRecord();
    const lines = new NavLinesOverlay(rec);
    lines.update({ points: [{ x: 0, z: 0, y: 1 }, { x: 10, z: 0, y: 1 }, { x: 10, z: 10, y: null }], circular: true, current: 1, radius: 2, outdoor: false }, () => 1);
    expect(lines.visible).toBe(true);
    const items: MarkerItemShape[] = [];
    let n = 0;
    const target: MarkerTarget = {
      active: false,
      defineMesh: () => true, removeMesh: () => true, defineTexture: () => true, removeTexture: () => true,
      begin: () => { n = 0; },
      next: () => {
        if (n === items.length) items.push({ mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, depth: 0, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0 });
        return items[n++];
      },
    };
    const adopter = new MarkerAdopter(rec);
    let queued = 0;
    const step = (): void => { rec.begin(); lines.emit(); queued = adopter.frame(target); };
    for (let i = 0; i < 8; i++) step();
    expect(queued).toBe(1);
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`NavLines emit + copy: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
  it('Nametags: NametagOverlay.emit + the adopter copy loop over 64 tags with tickers, steady (the textures already copied): 0 B/frame under the probe ceiling', () => {
    const rec = new MarkerRecord();
    const tags = new NametagOverlay(rec, (text) => ({ width: text.length * 6, height: 12 }));
    const display = { enabled: true, tagColor: -65536, tagSize: 0.15, tickerColor: -16711936, tickerSize: 0.1 };
    const entries = Array.from({ length: 64 }, (_, i) => ({ guid: 100 + i, type: 'Monster' as const, tag: `Drudge ${i} [${i}]`, ticker: i % 2 ? '<Monarch>' : null, lift: 2, dist: i, display }));
    tags.setTags(entries);
    const items: MarkerItemShape[] = [];
    let n = 0;
    const target: MarkerTarget = {
      active: false,
      defineMesh: () => true, removeMesh: () => true, defineTexture: () => true, removeTexture: () => true,
      begin: () => { n = 0; },
      next: () => {
        if (n === items.length) items.push({ mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, depth: 0, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0 });
        return items[n++];
      },
    };
    const adopter = new MarkerAdopter(rec);
    let tick = 0;
    // Fractional values that change every frame (a boxed double would show as an allocation).
    const posOf = (guid: number, out: { x: number; y: number; z: number }): boolean => { tick++; out.x = guid + tick * 0.1234567; out.y = 1.5 + tick * 0.0071; out.z = 2.25 - tick * 0.0313; return true; };
    let queued = 0;
    const step = (): void => { rec.begin(); tags.emit(posOf); queued = adopter.frame(target); };
    for (let i = 0; i < 8; i++) step();
    expect(queued).toBe(64 + 32);
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`Nametags emit + copy: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
});
