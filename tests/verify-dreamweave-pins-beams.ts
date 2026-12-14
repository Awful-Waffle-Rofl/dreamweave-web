/**
 * DreamWeave world pins: the beam overlay (dreamweave/pins/PinBeamOverlay). Three-free: the overlay's slots and the items it writes into the marker record. No renderer, no canvas.
 */
import { describe, expect, it } from 'vitest';
import { PinFlag, type PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { PIN_COLORS, beamPlacement, beamPlacementInto, pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { PIN_BEAM_HEIGHT, PIN_LABEL_RANGE, PinBeamOverlay, type CameraLike } from '../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.js';
import { pinBeamsActive, pinViewerIndoors, type PinBeamGateInput } from '../packages/renderer/src/dreamweave/pins/pinViewer.js';
import { linearOfHex } from '../packages/renderer/src/dreamweave/markerGeometry.js';
import { BLEND_ADDITIVE, BLEND_NORMAL, MARKER_QUAD, MarkerRecord, SHADE_SPRITE } from '@ac/world-geom/records/markers.js';

const pin = (over: Partial<PinEntry> = {}): PinEntry => ({
  slot: 1, flags: 0, cellId: 0xa9b4ffff, x: 10, y: 20, z: 30, realmId: 0, label: 'Camp', place: '', ...over,
});

function setup() {
  const record = new MarkerRecord();
  const drawn: string[] = [];
  const overlay = new PinBeamOverlay(record, (text) => {
    drawn.push(text);
    return { width: 100, height: 50 };
  });
  const camera: CameraLike & { far: number; position: { x: number; y: number; z: number } } = { far: 4000, position: { x: 0, y: 0, z: 0 } };
  /** The items the overlay writes for the current state. */
  const items = () => { record.begin(); overlay.emit(); return record.items.slice(0, record.itemCount); };
  return { record, overlay, camera, drawn, items };
}

/** A viewer `d` metres east of pin `p` (same height). */
function near(p: PinEntry, d: number) {
  const w = pinWorld(p);
  return { x: w.x - d, y: w.y, z: w.z };
}

describe('PinBeamOverlay', () => {
  it('update_createsOneBeamPerVisiblePin', () => {
    const { overlay, camera, items } = setup();
    const a = pin({ slot: 1 });
    const b = pin({ slot: 3, x: 40 });
    overlay.update([a, b], near(a, 500), false, camera);
    expect(overlay.visibleCount).toBe(2);
    expect(items().filter((i) => i.blend === BLEND_ADDITIVE && i.sy === 1)).toHaveLength(2);
    expect(PIN_BEAM_HEIGHT).toBe(400);
    const w = pinWorld(a);
    const m = overlay.slotOf(1)!;
    expect([m.bx, m.by, m.bz]).toEqual([w.x, w.y, w.z]);
  });

  it('update_reusesSlots_noNewMeshesOrTexturesOnLaterCalls', () => {
    const { record, overlay, camera } = setup();
    const a = pin({ slot: 1 });
    const b = pin({ slot: 2, x: 40 });
    overlay.update([a, b], near(a, 30), false, camera);
    const meshes = record.meshDefs.length, texes = record.textureDefs.length;
    overlay.update([a, b], near(a, 31), false, camera);
    overlay.update([b], near(a, 31), false, camera);
    overlay.update([a, b], near(a, 32), false, camera);
    expect(record.meshDefs.length).toBe(meshes);
    expect(meshes).toBe(2); // one beam mesh and one pool mesh, shared by every slot
    expect(record.textureDefs.length).toBe(texes);
  });

  it('pool_hiddenWhenViewerIndoors_afterClear_andWhenSlotDropped', () => {
    const { overlay, camera } = setup();
    const a = pin();
    overlay.update([a], near(a, 30), false, camera);
    expect(overlay.slotOf(1)!.poolOn).toBe(true);
    overlay.update([a], near(a, 30), true, camera);
    expect(overlay.slotOf(1)!.poolOn).toBe(false);
    overlay.update([a], near(a, 30), false, camera);
    expect(overlay.slotOf(1)!.poolOn).toBe(true);
    overlay.update([], near(a, 30), false, camera);
    expect(overlay.slotOf(1)!.poolOn).toBe(false);
    overlay.update([a], near(a, 30), false, camera);
    expect(overlay.slotOf(1)!.poolOn).toBe(true);
    overlay.clear();
    expect(overlay.slotOf(1)!.poolOn).toBe(false);
  });

  it('update_noPins_drawsNothing', () => {
    const { overlay, camera, items } = setup();
    overlay.update([], { x: 0, y: 0, z: 0 }, false, camera);
    expect(items()).toHaveLength(0);
  });

  it('update_hiddenPin_noBeam', () => {
    const { overlay, camera } = setup();
    const v = { x: 0, y: 0, z: 0 };
    overlay.update([pin({ slot: 1, flags: PinFlag.Hidden }), pin({ slot: 2, flags: PinFlag.Indoor }),
      pin({ slot: 3, flags: PinFlag.OtherRealm }), pin({ slot: 4, flags: PinFlag.Quest })], v, false, camera);
    expect([1, 2, 3, 4, 5].filter((s) => overlay.slotOf(s)!.beamOn)).toEqual([4]);
  });

  it('update_viewerIndoors_hidesAll', () => {
    const { overlay, camera, items } = setup();
    const a = pin();
    overlay.update([a], near(a, 10), false, camera);
    expect(overlay.visibleCount).toBe(1);
    overlay.update([a], near(a, 10), true, camera);
    expect(items()).toHaveLength(0);
    overlay.update([a], near(a, 10), false, camera);
    expect(overlay.visibleCount).toBe(1);
  });

  it('beam_usesSlotColour', () => {
    const { overlay, camera, items } = setup();
    const a = pin();
    const all = [1, 2, 3, 4, 5].map((slot) => pin({ slot }));
    overlay.update(all, near(a, 500), false, camera);
    const got = items();
    expect(got).toHaveLength(5);
    got.forEach((it, i) => {
      const want = linearOfHex(PIN_COLORS[i]);
      expect([it.r, it.g, it.b]).toEqual(want);
      expect(it.blend).toBe(BLEND_ADDITIVE);
      expect(it.far).toBe(false);
    });
    expect(new Set(got.map((g) => `${g.r},${g.g},${g.b}`)).size).toBe(5);
  });

  it('label_onlyWithin60m', () => {
    const { overlay, camera, drawn, items } = setup();
    const a = pin();
    expect(PIN_LABEL_RANGE).toBe(60);
    overlay.update([a], near(a, 59), false, camera);
    expect(items().filter((i) => i.shade === SHADE_SPRITE)).toHaveLength(1);
    expect(overlay.slotOf(1)!.poolOn).toBe(true);
    expect(drawn).toEqual(['Camp 60 m']);
    overlay.update([a], near(a, 61), false, camera);
    expect(items().filter((i) => i.shade === SHADE_SPRITE)).toHaveLength(0);
    expect(overlay.slotOf(1)!.poolOn).toBe(false);
    expect(overlay.slotOf(1)!.beamOn).toBe(true);
  });

  it('label_item: a normal-blended sprite quad on the slot texture, standing on its anchor, order 11', () => {
    const { overlay, camera, items } = setup();
    const a = pin();
    overlay.update([a], near(a, 41), false, camera);
    const label = items().find((i) => i.shade === SHADE_SPRITE)!;
    const s = overlay.slotOf(1)!;
    expect(label.mesh).toBe(MARKER_QUAD);
    expect(label.blend).toBe(BLEND_NORMAL);
    expect(label.tex).toBe(s.tex);
    expect(label.order).toBe(11);
    expect(label.sx / label.sy).toBeCloseTo(100 / 50, 9); // the canvas aspect
    // the quad's centre sits half its height above the anchor (three's sprite centre (0.5, 0))
    expect(label.y).toBeCloseTo(s.by + 2.2 + label.sy * 0.5, 9);
  });

  it('label_rebuiltOnlyWhenTextChanges', () => {
    const { overlay, camera, drawn } = setup();
    const a = pin();
    overlay.update([a], near(a, 41), false, camera);
    overlay.update([a], near(a, 43), false, camera);
    overlay.update([a], near(a, 44), false, camera);
    expect(drawn).toEqual(['Camp 40 m']);
    overlay.update([a], near(a, 46), false, camera);
    expect(drawn).toEqual(['Camp 40 m', 'Camp 50 m']);
    overlay.update([pin({ label: 'Gate' })], near(a, 46), false, camera);
    expect(drawn).toEqual(['Camp 40 m', 'Camp 50 m', 'Gate 50 m']);
  });

  it('far_beamIsClampedAndKeepsOnScreenWidth', () => {
    const { overlay, camera } = setup();
    const a = pin();
    const v = near(a, 3000);
    camera.position.x = v.x; camera.position.y = v.y; camera.position.z = v.z;
    overlay.update([a], v, false, camera);
    const beam = overlay.slotOf(1)!;
    expect(beam.beamOn).toBe(true);
    expect(Math.hypot(beam.bx - v.x, beam.bz - v.z)).toBeCloseTo(1500, 3);
    expect(beam.poolOn).toBe(false);
    const ratio = beam.radius / 1500;
    // Farther plane (less haze): wider in metres, the same width on screen.
    camera.far = 1000; // haze: the limit drops to 800 m
    overlay.update([a], v, false, camera);
    expect(Math.hypot(beam.bx - v.x, beam.bz - v.z)).toBeCloseTo(800, 3);
    expect(beam.radius / 800).toBeCloseTo(ratio, 6);
    expect(beam.radius).toBeGreaterThan(0.5);
    // A near beam keeps its true width.
    const n = near(a, 20);
    camera.position.x = n.x; camera.position.y = n.y; camera.position.z = n.z;
    overlay.update([a], n, false, camera);
    expect(beam.radius).toBe(0.5);
  });

  it('far_beamIsFlaggedFarOnItsItem_nearBeamIsNot', () => {
    // The clamped far beam sits at <= 1500 m, so real depth would put it in front of any hill or mountain beyond that: its item carries `far`, and acgl2 draws it at far-plane depth.
    const { overlay, camera, items } = setup();
    const a = pin();
    const farViewer = near(a, 3000);
    camera.position.x = farViewer.x; camera.position.y = farViewer.y; camera.position.z = farViewer.z;
    overlay.update([a], farViewer, false, camera);
    expect(items()[0].far).toBe(true);
    // Back in range: the beam stands at its true position with ordinary depth.
    const n = near(a, 20);
    camera.position.x = n.x; camera.position.y = n.y; camera.position.z = n.z;
    overlay.update([a], n, false, camera);
    expect(items().find((i) => i.sy === 1 && i.blend === BLEND_ADDITIVE && i.sx === 0.5)!.far).toBe(false);
    // Out again.
    overlay.update([a], farViewer, false, camera);
    expect(items()[0].far).toBe(true);
  });

  it('far_beamFlagIsPerSlot', () => {
    // One viewer, one pin beside it and one 4 km away: only the distant slot is drawn at far-plane depth.
    const { overlay, camera } = setup();
    const a = pin({ slot: 1 });
    const b = pin({ slot: 2, x: a.x + 4000 });
    const v = near(a, 10);
    camera.position.x = v.x; camera.position.y = v.y; camera.position.z = v.z;
    overlay.update([a, b], v, false, camera);
    expect(overlay.slotOf(2)!.beamOn).toBe(true);
    expect(overlay.slotOf(1)!.far).toBe(false);
    expect(overlay.slotOf(2)!.far).toBe(true);
  });

  it('clear_hidesAndDispose_releasesRecordObjects', () => {
    const { record, overlay, camera, items } = setup();
    const a = pin();
    overlay.update([a], near(a, 10), false, camera);
    expect(record.textureDefs.length).toBeGreaterThanOrEqual(1);
    overlay.clear();
    expect(items()).toHaveLength(0);
    overlay.update([a], near(a, 10), false, camera);
    overlay.dispose();
    expect(record.meshDefs).toHaveLength(0);
    expect(record.textureDefs).toHaveLength(0);
  });

  it('syncFromStore_reads_entries', () => {
    const { overlay, camera } = setup();
    const store = new PinStore();
    store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [pin({ slot: 2 })] });
    overlay.update(store.entries(), { x: 0, y: 0, z: 0 }, false, camera);
    expect(overlay.visibleCount).toBe(1);
  });

  it('label_factoryFails_oldTextNotReshown_noRetryPerFrame', () => {
    const record = new MarkerRecord();
    let fail = false;
    let calls = 0;
    const overlay = new PinBeamOverlay(record, () => {
      calls++;
      return fail ? null : { width: 100, height: 50 };
    });
    const camera: CameraLike = { far: 4000, position: { x: 0, y: 0, z: 0 } };
    const a = pin();
    overlay.update([a], near(a, 41), false, camera);
    const s = overlay.slotOf(1)!;
    expect(s.labelOn).toBe(true);
    expect(record.hasTexture(s.tex)).toBe(true);
    fail = true;
    overlay.update([a], near(a, 51), false, camera); // text changes to 50 m, the build fails
    expect(s.labelOn).toBe(false);
    expect(record.hasTexture(s.tex)).toBe(false);
    const before = calls;
    overlay.update([a], near(a, 52), false, camera);
    overlay.update([a], near(a, 53), false, camera);
    expect(calls).toBe(before);
    expect(s.labelOn).toBe(false);
    expect(s.beamOn).toBe(true);
    fail = false;
    overlay.update([a], near(a, 21), false, camera); // next text change draws again
    expect(s.labelOn).toBe(true);
  });

});

describe('beamPlacementInto', () => {
  it('writes the same placement as beamPlacement into the caller scratch, near and far, and returns that scratch', () => {
    const out = { x: 0, y: 0, z: 0, distance: 0, far: false };
    const viewer = { x: 10, y: 5, z: -20 };
    for (const pin of [{ x: 40, y: 9, z: 0 }, { x: 4000, y: 9, z: -3000 }]) {
      const want = beamPlacement(viewer, pin, 4000);
      expect(beamPlacementInto(out, viewer, pin, 4000)).toBe(out);
      expect(out).toEqual(want);
    }
    expect(out.far).toBe(true);
    expect(out.distance).toBeCloseTo(Math.hypot(4000 - 10, 9 - 5, -3000 + 20), 6);
  });
});

describe('pinViewer', () => {
  const on: PinBeamGateInput = {
    isDreamWeave: true, hasStore: true, storeEnabled: true, gameStarted: true, hasObjects: true,
    worldHiddenByPortalSpace: false, teleportBusy: false,
  };
  it('pinBeamsActive_allConditionsMet', () => {
    expect(pinBeamsActive(on)).toBe(true);
  });
  it('pinBeamsActive_eachConditionGates', () => {
    for (const k of ['isDreamWeave', 'hasStore', 'storeEnabled', 'gameStarted', 'hasObjects'] as const) {
      expect(pinBeamsActive({ ...on, [k]: false }), k).toBe(false);
    }
    expect(pinBeamsActive({ ...on, worldHiddenByPortalSpace: true })).toBe(false);
    expect(pinBeamsActive({ ...on, teleportBusy: true })).toBe(false);
  });
  it('pinViewerIndoors_matchesRadar', () => {
    expect(pinViewerIndoors(false, 0)).toBe(false);
    expect(pinViewerIndoors(false, 0xa9b40021)).toBe(false); // outdoor cell
    expect(pinViewerIndoors(false, 0xa9b40100)).toBe(true); // a building cell
    expect(pinViewerIndoors(true, 0)).toBe(true); // a dungeon
  });
});
