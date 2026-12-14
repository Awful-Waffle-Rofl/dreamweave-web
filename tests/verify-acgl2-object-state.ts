/**
 * acgl2 host: selection blink, viewer fade and hidden objects on fed server objects (A4.7).
 *
 * GOLDENS. Three's numbers, recorded BEFORE this change by running three's own functions (SelectionLighting, cameraPlayerTranslucency, applyViewerFade), and
 * checked by hand against the decompiled client (11.4186) where each was derived:
 *   selection  LIGHT_HIGH (luminosity 0.99, diffuse 1.0), LIGHT_LOW (0.0, 0.35), SELECTION_FLIP_TIME 0.2 s, ends at flip count 5:
 *              `UIElement_SmartBoxWrapper::RecvNotice_SmartBoxObjectFound @ 004e5ad0` (HIGH at once, count 1, next flip +0.2), `Global_Loop @ 004e5620`
 *              (count 2 LOW, 3 HIGH, 4 LOW, 5 restore), `ApplyLighting @ 004e5320`, `CPhysicsPart::SetLighting @ 0050e400`. With frames every 1/16 s
 *              (exact in binary) the flips land on frames 4, 8, 12 and 16: 0.25 >= 0.2; 0.5 >= 0.25 + 0.2; 0.75 >= 0.5 + 0.2; 1.0 >= 0.75 + 0.2.
 *   viewer     `CameraSet::UpdateCamera @ 00458ae0`: in the head 1; a viewer closer than 0.45 m to the pivot gives t = 1 - (0.2 - d) / -0.25 (decompiled
 *              `1.0 - (0.2 - fVar2) / -0.24999999`), clamped to 0..1: d 0.45 -> 0, 0.325 -> 0.5 (hand-derived), 0.2 -> 1; farther -> 0. Only the PLAYER is
 *              faded (the only callers of `CPhysicsObj::SetTranslucencyHierarchical @ 005116c0` are UpdateCamera and SetPlayerWieldLocation).
 *   hidden     `CPhysicsObj::set_state @ 00514dd0` sends the NoDraw (0x20) edge to `set_nodraw @ 0050fca0`, which sets the no-draw bit of the object's OWN parts
 *              (`CPartArray::SetNoDrawInternal @ 00518300`), and the Hidden (0x4000) edge to `set_hidden @ 00514c60`, whose hide branch calls SetNoDrawInternal only
 *              inside its loop over the CHILDREN (the single call site at 00514ccf in the disassembly; the other, 00514d77, is the unhide loop), freezes the object and
 *              plays script 0x76. So a Hidden-only object is drawn, its held items are not; a NoDraw object is not drawn. Three draws a Hidden-only object too since #495.
 *
 * WHAT THE LAYER RECEIVES. A recording layer: the luminosity / diffuse / translucency values the feed hands acgl2 for the host states above, the hidden
 * object never posed and never in the drawn set (`isDrawn`) (the part the layer would draw), and the layer's own rows (the part texel acgl2's shader reads).
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ItemType, PhysicsState } from '@ac/shared';
import {
  HIDE_MASK, Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedObject, type ObjectFeedSources,
} from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import type { Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import {
  LIGHT_HIGH, LIGHT_LOW, SELECTION_FLIP_END_COUNT, SELECTION_FLIP_TIME, SearchReason, SelectionLighting, lightingLevelsForMode, type LightingMode,
} from '../packages/renderer/src/world/SelectionLighting.ts';
import { PHYSICS_NODRAW_MASK, ServerObjectManager, restoreHeldAttachments, takeHeldAttachments } from '../packages/renderer/src/world/ServerObjectManager.ts';
import { cameraPlayerTranslucency } from '../packages/renderer/src/scene/RetailCamera.ts';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { recordFromRoot } from './_harness/objectRecordFixture.ts';
import { hangCopy, takeCopyOff } from './_harness/heldCopyFixture.ts';
import { applyViewerFade } from '../packages/renderer/src/scene/ViewerFade.ts';
import {
  PHYSICS_STATE_KEY, PART_TRANSLUCENCY_KEY, PART_TRANSLUCENCY_Q_KEY, PART_UNDRAWN_KEY, TRANSLUCENCY_KEY, morphTranslucencyToOriginal, setObjectTranslucency, setPartTranslucency,
  setServerTranslucency, inheritPartTranslucency, carryPartTranslucency, drawAllParts, refreshRecord,
} from '../packages/renderer/src/models/ObjectTranslucency.ts';
import { AnimationHookType } from '@ac/dat-parser';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.ts';
import { initLocalPlayerObject } from '../packages/renderer/src/world/LocalPlayerObject.ts';
import { setPartMaterialValue } from '../packages/renderer/src/models/PartMaterialState.ts';
import { linkedRecord, linkPartRecord, unlinkPartRecord } from '../packages/renderer/src/models/PartRecordLink.ts';
import { attachHeldChild, destroyDrawnTree, WIELDED_PLACEMENT_KEY } from '../packages/renderer/src/models/WieldedItemVisual.ts';
import { dropHeldRecordsOf, heldRecordPoolSize } from '../packages/renderer/src/models/HeldRecords.ts';
import { elidePart, materializePart } from '../packages/renderer/src/models/ElidedParts.ts';
import { DIFFUSE_STEP, diffuseOfQ, diffuseQOf } from '../packages/acgl2/src/gl/DataTextures.js';
import { meshVertex } from '../packages/acgl2/src/shaders/mesh.js';
import { cellVertex } from '../packages/acgl2/src/shaders/cell.js';
import { addChain, addMesh, blockId, makeRec, matrix, rig as worldRig } from './_harness/acgl2WorldRig.ts';
import { PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';
import { drawnParts } from './_harness/drawnParts.ts';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';

const KNOBS: Acgl2ObjectKnobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true };

// ---------------------------------------------------------------------------------------------------------------- the recording layer

interface Mat { l: number; d: number; t: number }

class Layer implements Acgl2ObjectTarget {
  next = 1;
  readonly live = new Set<number>();
  readonly posed = new Set<number>();
  readonly attached = new Set<number>();
  readonly mat = new Map<number, Mat>();
  /** Every material write in order: [kind, handle, part, value]. */
  readonly log: Array<[string, number, number, number]> = [];
  hides = 0;
  create(): number { const h = this.next++; this.live.add(h); this.mat.set(h, { l: -1, d: 1, t: 0 }); return h; }
  setPose(h: number): boolean { if (this.attached.has(h)) return false; this.posed.add(h); return true; }
  attach(_holder: number, item: number): boolean { this.attached.add(item); return true; }
  detach(item: number): boolean { return this.attached.delete(item); }
  hide(h: number): boolean { this.hides++; this.posed.delete(h); return true; }
  remove(h: number): boolean { this.live.delete(h); this.posed.delete(h); this.attached.delete(h); return true; }
  isFiled(h: number): boolean { return this.posed.has(h); }
  setScale(): boolean { return true; }
  setPhysicsState(): boolean { return true; }
  setTranslucency(h: number, part: number, t: number): boolean { this.log.push(['t', h, part, t]); this.mat.get(h)!.t = t; return true; }
  setLuminosity(h: number, part: number, v: number): boolean { this.log.push(['l', h, part, v]); this.mat.get(h)!.l = v; return true; }
  setDiffuse(h: number, part: number, d: number): boolean { this.log.push(['d', h, part, d]); this.mat.get(h)!.d = d; return true; }
}

type Fed = FeedObject & { mesh: THREE.Group; record: ObjectRecord; lightLevels?: unknown; physicsState: number };

function creature(guid: number, x = 10): Fed {
  const g = new THREE.Group();
  g.name = `server_${guid.toString(16)}`;
  for (let i = 0; i < 4; i++) { const p = new THREE.Group(); p.name = `part_${i}`; p.add(new THREE.Mesh()); g.add(p); }
  g.position.set(x, 1, 20);
  const record = recordFromRoot(g);
  let ps = 0;
  const o = {
    guid, setupId: 0x02000001, itemType: ItemType.Creature, objectDescFlags: 0, mesh: g, record, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    wielderId: 0, placement: undefined, translucency: 0, physics: undefined,
  } as unknown as Fed;
  // The host's applyVisibility writes the record's Hidden bit from the object's physics state; here the state is a property that does the same on every write.
  Object.defineProperty(o, 'physicsState', { get: () => ps, set: (v: number) => { ps = v; record.hidden = (v & PhysicsState.Hidden) !== 0; }, enumerable: true });
  return o;
}

/** A layer that only counts (the allocation test: a log array would be the test's own allocation). */
class CountLayer extends Layer {
  writes = 0;
  setTranslucency(): boolean { this.writes++; return true; }
  setLuminosity(): boolean { this.writes++; return true; }
  setDiffuse(): boolean { this.writes++; return true; }
}

function rig(objs: Fed[], layer: Layer = new Layer()): { feed: Acgl2ObjectFeed; layer: Layer; run(n?: number): void; drawn(): THREE.Object3D[] } {
  const world = new Map<number, FeedObject>();
  for (const o of objs) world.set(o.guid, o);
  const sources: ObjectFeedSources = { objects: () => world, frames: () => null };
  const feed = new Acgl2ObjectFeed(sources);
  feed.attach(layer);
  let frame = 0;
  return {
    feed, layer,
    run(n = 1) { for (let i = 0; i < n; i++) feed.update(++frame, KNOBS); },
    drawn() { return drawnParts<THREE.Object3D>(feed, world.values()); },
  };
}

/** The log entries of one kind for the handle, as values. */
const valuesOf = (layer: Layer, kind: string, h: number): number[] => layer.log.filter((e) => e[0] === kind && e[1] === h).map((e) => e[3]);

// ---------------------------------------------------------------------------------------------------------------- goldens (three, recorded before the change)

describe('goldens: three\'s numbers, derived from the decompiled client', () => {
  it('selection: the retail levels and flip time (RecvNotice_SmartBoxObjectFound / Global_Loop / ApplyLighting)', () => {
    expect(LIGHT_HIGH).toEqual({ luminosity: 0.99, diffuse: 1.0 });
    expect(LIGHT_LOW).toEqual({ luminosity: 0.0, diffuse: 0.35 });
    expect(SELECTION_FLIP_TIME).toBe(0.2);
    expect(SELECTION_FLIP_END_COUNT).toBe(5);
    expect(lightingLevelsForMode('restore')).toBeNull();
  });

  it('selection: the blink is HIGH at once, then LOW, HIGH, LOW, restore, on frames 4, 8, 12, 16 at 16 frames a second (hand-derived)', () => {
    const seen: Array<[number, LightingMode]> = [];
    let f = 0;
    const sl = new SelectionLighting({ applyLighting: (_g, mode) => { seen.push([f, mode]); } });
    sl.objectFound(7, SearchReason.Select, 0);
    for (f = 1; f <= 20; f++) sl.loop(f / 16);
    expect(seen).toEqual([[0, 'high'], [4, 'low'], [8, 'high'], [12, 'low'], [16, 'restore']]);
  });

  it('viewer fade: the player\'s translucency from the viewer distance (CameraSet::UpdateCamera)', () => {
    expect(cameraPlayerTranslucency(true, 5)).toBe(1); // in the head
    expect(cameraPlayerTranslucency(false, 0.45)).toBe(0);
    expect(cameraPlayerTranslucency(false, 0.6)).toBe(0);
    expect(cameraPlayerTranslucency(false, 0.325)).toBeCloseTo(0.5, 12);
    expect(cameraPlayerTranslucency(false, 0.2)).toBeCloseTo(1, 12);
    expect(cameraPlayerTranslucency(false, 0.05)).toBe(1);
  });

  it('hidden: the feed\'s mask is NoDraw alone (set_nodraw @ 0050fca0) and three\'s host mask is the same since #495 (a Hidden-only object is drawn by both)', () => {
    expect(PHYSICS_NODRAW_MASK).toBe(0x20);
    expect(HIDE_MASK).toBe(0x20);
    expect(HIDE_MASK).toBe(PHYSICS_NODRAW_MASK);
    expect(PhysicsState.NoDraw).toBe(0x20);
    expect(PhysicsState.Hidden).toBe(0x4000);
  });
});

// ---------------------------------------------------------------------------------------------------------------- selection

describe('selection blink reaches acgl2 as part luminosity and diffuse', () => {
  it('the whole blink, driven by SelectionLighting: the layer gets (0.99, 1), (0, 0.35), (0.99, 1), (0, 0.35), then the defaults, once each, and the object is drawn throughout', () => {
    const a = creature(0x80000001), other = creature(0x80000002, 30);
    const r = rig([a, other]);
    r.run(2);
    const h = r.feed.handleOf(a.guid), ho = r.feed.handleOf(other.guid);
    const sl = new SelectionLighting({ applyLighting: (g, mode) => { if (g === a.guid) a.lightLevels = lightingLevelsForMode(mode) ?? undefined; } });
    sl.objectFound(a.guid, SearchReason.Select, 0);
    const drawnWhile: boolean[] = [];
    for (let f = 1; f <= 20; f++) { sl.loop(f / 16); r.run(1); drawnWhile.push(r.feed.isDrawn(a.guid)); }
    // objectFound set HIGH before the first run, so the layer saw it on frame 1; the log is per change, not per frame.
    expect(valuesOf(r.layer, 'l', h)).toEqual([0.99, 0, 0.99, 0, -1]);
    expect(valuesOf(r.layer, 'd', h)).toEqual([1, 0.35, 1, 0.35, 1]);
    expect(r.layer.log.filter((e) => e[1] === h && (e[0] === 'l' || e[0] === 'd')).every((e) => e[2] === -1)).toBe(true); // every part of the object
    expect(r.layer.log.filter((e) => e[1] === ho)).toEqual([]); // the other object is never touched
    expect(drawnWhile.every((x) => x)).toBe(true); // acgl2 keeps drawing it: the highlight is no longer a reason for three to take it back
    expect(new Set(r.drawn())).toEqual(new Set([...a.mesh.children, ...other.mesh.children]));
    expect(r.layer.mat.get(h)).toEqual({ l: -1, d: 1, t: 0 });
  });

  it('a held item selected: its own copy gets the levels, not the holder', () => {
    const holder = creature(0x80000010), item = creature(0x80000011); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new THREE.Group(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([holder, item]);
    r.run(2);
    const hh = r.feed.handleOf(holder.guid);
    expect(r.layer.attached.size).toBe(1);
    const hi = [...r.layer.attached][0];
    item.lightLevels = LIGHT_LOW;
    r.run(2);
    expect(valuesOf(r.layer, 'l', hi)).toEqual([0]);
    expect(valuesOf(r.layer, 'd', hi)).toEqual([0.35]);
    expect(r.layer.log.filter((e) => e[1] === hh)).toEqual([]);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------- fade

describe('a fade reaches acgl2 as part translucency', () => {
  it('the one writer keeps an integer mirror of each part\'s translucency (millionths, a Smi) beside the double, and the examine-clone reset deletes both', () => {
    const a = creature(0x80000019);
    setObjectTranslucency(a.mesh, 0.4);
    const parts = a.mesh.children.filter((c) => c.name.startsWith('part_'));
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.userData[PART_TRANSLUCENCY_KEY]).toBe(0.4);
      expect(p.userData[PART_TRANSLUCENCY_Q_KEY]).toBe(400000);
      expect(Number.isInteger(p.userData[PART_TRANSLUCENCY_Q_KEY])).toBe(true);
    }
    setObjectTranslucency(a.mesh, 0.123456789);
    expect(parts[0].userData[PART_TRANSLUCENCY_Q_KEY]).toBe(123457);
    morphTranslucencyToOriginal(a.mesh);
    for (const p of parts) { expect(p.userData[PART_TRANSLUCENCY_KEY]).toBeUndefined(); expect(p.userData[PART_TRANSLUCENCY_Q_KEY]).toBeUndefined(); }
  });

  it('a whole-object fade written by three\'s own setObjectTranslucency: the layer gets the value, then 1 (every part undrawn), then 0', () => {
    const a = creature(0x80000020);
    const r = rig([a]);
    r.run(1);
    const h = r.feed.handleOf(a.guid);
    setObjectTranslucency(a.mesh, 0.4); r.run(2);
    setObjectTranslucency(a.mesh, 1); r.run(2);
    setObjectTranslucency(a.mesh, 0); r.run(2);
    expect(valuesOf(r.layer, 't', h)).toEqual([0.4, 1, 0]);
    expect(r.feed.isDrawn(a.guid)).toBe(true); // at 1 the layer keeps the object filed and draws none of its parts
  });

  it('a Cloaked object: three leaves its parts as they are, so the layer is not told (the parts are the truth, not the recorded object value)', () => {
    const a = creature(0x80000021);
    a.mesh.userData[PHYSICS_STATE_KEY] = 0x100000;
    const r = rig([a]);
    r.run(1);
    setObjectTranslucency(a.mesh, 0.6); r.run(2);
    expect(r.layer.log).toEqual([]);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
  });

  it('per-part translucency (a PartTranslucency hook on one part) is drawn, that part written alone; uniform again, the one whole-object value', () => {
    const a = creature(0x80000022), b = creature(0x80000023, 40);
    const r = rig([a, b]);
    r.run(1);
    setPartTranslucency(a.mesh.getObjectByName('part_2')!, 0.5); r.run(1);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
    expect(new Set(r.drawn())).toEqual(new Set([...a.mesh.children, ...b.mesh.children]));
    expect(r.layer.log.filter((e) => e[0] === 't' && e[1] === r.feed.handleOf(a.guid) && e[2] === 2 && e[3] === 0.5).length).toBe(1);
    setObjectTranslucency(a.mesh, 0.5); r.run(2);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
    expect(valuesOf(r.layer, 't', r.feed.handleOf(a.guid)).slice(-1)).toEqual([0.5]);
  });

  it('the viewer fade (the camera\'s translucency on a fed object\'s root) is written as the retail value, and combines with the parts\' own', () => {
    const a = creature(0x80000024);
    const r = rig([a]);
    r.run(1);
    const h = r.feed.handleOf(a.guid);
    applyViewerFade(a.record, a.mesh, cameraPlayerTranslucency(false, 0.325)); // 0.5 at 0.325 m (golden above)
    r.run(2);
    setObjectTranslucency(a.mesh, 0.5); r.run(2); // three draws the two alphas multiplied: 1 - 0.5 * 0.5
    applyViewerFade(a.record, a.mesh, 0); r.run(2);
    const v = valuesOf(r.layer, 't', h);
    expect(v.length).toBe(3);
    expect(v[0]).toBeCloseTo(0.5, 12);
    expect(v[1]).toBeCloseTo(0.75, 12);
    expect(v[2]).toBeCloseTo(0.5, 12);
  });

  it('a fully faded root (viewer fade 1) stays filed and is written as translucency 1 (not drawn, not picked, as the local player\'s is): back to opaque when the fade ends', () => {
    const a = creature(0x80000025);
    const r = rig([a]);
    r.run(1);
    const h = r.feed.handleOf(a.guid);
    applyViewerFade(a.record, a.mesh, cameraPlayerTranslucency(true, 3)); r.run(2); // in the head: 1
    expect(a.mesh.visible).toBe(false); // the three root's mirror (the scene-graph consumers), not what the feed reads
    expect(r.feed.isDrawn(a.guid)).toBe(true);
    expect(valuesOf(r.layer, 't', h).slice(-1)).toEqual([1]);
    applyViewerFade(a.record, a.mesh, 0); r.run(2);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
    expect(valuesOf(r.layer, 't', h).slice(-1)).toEqual([0]);
  });
});

// ---------------------------------------------------------------------------------------------------------------- hidden

describe('hidden state, as retail has it (set_nodraw @ 0050fca0, set_hidden @ 00514c60)', () => {
  for (const [name, bit] of [['NoDraw', PhysicsState.NoDraw], ['Hidden | NoDraw', PhysicsState.Hidden | PhysicsState.NoDraw]] as const) {
    it(`${name} on a root three still shows (mesh.visible true): unfiled the frame it is set, never drawn while set, drawn again when it clears`, () => {
      const a = creature(0x80000030), b = creature(0x80000031, 40);
      const r = rig([a, b]);
      r.run(2);
      const h = r.feed.handleOf(a.guid);
      expect(r.layer.posed.has(h)).toBe(true); // the control: same root, same frame, no bit
      a.physicsState = bit;
      const hides = r.layer.hides;
      r.run(5);
      expect(a.mesh.visible).toBe(true);
      expect(r.layer.hides).toBe(hides + 1);
      expect(r.layer.posed.has(h)).toBe(false);
      expect(r.feed.isDrawn(a.guid)).toBe(false);
      expect(new Set(r.drawn())).toEqual(new Set(b.mesh.children));
      a.physicsState = 0;
      r.run(1);
      expect(r.layer.posed.has(h)).toBe(true);
      expect(new Set(r.drawn())).toEqual(new Set([...a.mesh.children, ...b.mesh.children]));
    });
  }

  for (const visible of [false, true]) it(`Hidden alone (no NoDraw): the feed does not read mesh.visible for a Hidden-only root (three draws it too since #495), mesh.visible=${visible}; a root culled by its cell is still not drawn`, () => {
    const a = creature(0x80000032), c = creature(0x80000035, 60);
    const r = rig([a, c]);
    r.run(2);
    const h = r.feed.handleOf(a.guid);
    a.physicsState = PhysicsState.Hidden;
    a.record.drawn = visible; // the feed must not depend on it
    r.run(5);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
    expect(r.layer.posed.has(h)).toBe(true);
    expect(new Set(r.drawn())).toEqual(new Set([...a.mesh.children, ...c.mesh.children]));
    expect(r.layer.hides).toBe(0);
    // control: Hidden and not placed (the host culled it by cell) is not drawn
    (a as { _culledByCell?: boolean })._culledByCell = true;
    r.run(1);
    expect(r.feed.isDrawn(a.guid)).toBe(false);
    (a as { _culledByCell?: boolean })._culledByCell = false;
    a.physicsState = 0; a.record.drawn = true;
    r.run(1);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
  });

  it('other state bits (Ethereal, LightingOn, Cloaked, Static) do not hide', () => {
    const a = creature(0x80000036);
    a.physicsState = PhysicsState.Ethereal | PhysicsState.LightingOn | PhysicsState.Cloaked | PhysicsState.Static;
    const r = rig([a]);
    r.run(2);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
  });

  function holderWithItem() {
    const holder = creature(0x80000033), item = creature(0x80000034); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new THREE.Group(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    return { holder, item };
  }

  it('a Hidden holder stays drawn and its held copy goes (set_hidden gives the CHILDREN NoDraw); when Hidden clears the copy is attached again', () => {
    const { holder, item } = holderWithItem();
    const r = rig([holder, item, creature(0x80000037, 70)]);
    r.run(2);
    const hh = r.feed.handleOf(holder.guid);
    expect(r.layer.attached.size).toBe(1);
    holder.physicsState = PhysicsState.Hidden;
    holder.record.drawn = false; // the host's cell / offscreen rule
    r.run(3);
    expect(r.layer.posed.has(hh)).toBe(true);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(r.layer.attached.size).toBe(0); // the copy is out of acgl2
    holder.physicsState = 0; holder.record.drawn = true;
    r.run(2);
    expect(r.layer.attached.size).toBe(1);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
  });

  it('a NoDraw holder takes its copy with it (kept from before: whether a held item draws under a NoDraw parent was not traced in the decomp)', () => {
    const { holder, item } = holderWithItem();
    const r = rig([holder, item]);
    r.run(2);
    const hi = [...r.layer.attached][0];
    holder.physicsState = PhysicsState.NoDraw;
    r.run(2);
    expect(r.layer.posed.has(r.feed.handleOf(holder.guid))).toBe(false);
    expect(r.layer.posed.has(hi)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------- what the shader receives (acgl2)

describe('part diffuse in the layer\'s part row (the texel the shaders read)', () => {
  function scene() {
    const r = worldRig();
    r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 3 })]);
    const h = r.w.dyn!.addObject(makeRec(7, [chain, chain], { indices: [4, 9] }));
    const o = { first: -1, count: -1 };
    expect(r.w.dyn!.rowsOf(h, o)).toBe(true);
    return { r, h, first: o.first };
  }

  it('dq packing: x = block + 4096 * round((1 - d) * 255); the default is the plain block index', () => {
    expect(diffuseQOf(1)).toBe(0);
    expect(diffuseQOf(0)).toBe(255);
    expect(diffuseQOf(0.35)).toBe(166); // round(0.65 * 255) = round(165.75)
    expect(diffuseOfQ(166)).toBeCloseTo(0.349, 2);
    expect(DIFFUSE_STEP).toBe(4096);
    expect(255 * 4096 + 4095).toBeLessThan(2 ** 24); // exact in float32
  });

  it('setPartDiffuse writes dq into x, keeps the block index, survives a move, and a freed row starts at the default', () => {
    const { r, h, first } = scene();
    const dyn = r.w.dyn!;
    const sh = (): Float32Array => r.a.parts!.tex.shadow;
    dyn.setObjectPose(h, matrix(50, 0, 50));
    const block = sh()[first * 16 + 12];
    expect(block).toBeLessThan(4096);
    expect(dyn.setPartDiffuse(h, 4, 0.35)).toBe(true);
    expect(sh()[first * 16 + 12]).toBe(block + 4096 * 166);
    expect(sh()[(first + 1) * 16 + 12]).toBe(block); // the other part keeps the default
    expect(dyn.partDiffuseOf(h, 4)).toBeCloseTo(0.349, 2);
    dyn.setObjectPose(h, matrix(51, 0, 50)); // a move rewrites the block index and keeps dq
    expect(sh()[first * 16 + 12]).toBe(block + 4096 * 166);
    dyn.setPartTranslucency(h, 4, 0.5); dyn.setPartLuminosity(h, 4, 0.25); // and the other two channels do not disturb it
    expect([sh()[first * 16 + 12], sh()[first * 16 + 14], sh()[first * 16 + 15]]).toEqual([block + 4096 * 166, 0.5, 0.25]);
    expect(dyn.setPartDiffuse(h, -1, 1)).toBe(true);
    expect([sh()[first * 16 + 12], sh()[(first + 1) * 16 + 12]]).toEqual([block, block]);
    expect(dyn.setPartDiffuse(h, 4, NaN)).toBe(false);
    expect(dyn.setPartDiffuse(h, 0, 0.5)).toBe(false); // not a Setup part index of this object
    dyn.setPartDiffuse(h, -1, 0);
    expect(dyn.removeObject(h)).toBe(true);
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 3 })]);
    const h2 = dyn.addObject(makeRec(9, [chain, chain]));
    dyn.setObjectPose(h2, matrix(50, 0, 50));
    expect(sh()[first * 16 + 12]).toBe(block);
  });

  it('PartMatrices.set and setPose, used directly, carry dq across a re-place (the dynamic band rewrites it itself, so this is the layer\'s own contract)', () => {
    const { r } = scene();
    const parts = r.a.parts!, sh = (): Float32Array => parts.tex.shadow;
    const m = matrix(5, 0, 5), origin = [0, 0, 0];
    const i = 900;
    parts.set(i, m, origin, 3);
    parts.setFadeFast(i, 0, -1, 166);
    expect(sh()[i * 16 + 12]).toBe(3 + 4096 * 166);
    parts.set(i, m, origin, 5); // the placement write again, another block
    expect(sh()[i * 16 + 12]).toBe(5 + 4096 * 166);
    parts.setPose(i, m, origin, 7);
    expect(sh()[i * 16 + 12]).toBe(7 + 4096 * 166);
    parts.setFadeFast(i, 0, -1, 0);
    expect(sh()[i * 16 + 12]).toBe(7);
    parts.release(i);
  });

  it('a diffuse set before the first pose lands with it', () => {
    const { r, h, first } = scene();
    r.w.dyn!.setPartDiffuse(h, 9, 0);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    const x = r.a.parts!.tex.shadow[(first + 1) * 16 + 12];
    expect(Math.floor(x / 4096)).toBe(255);
  });

  it('the mesh and cell vertex shaders hand the part diffuse to the light sum (sun and point lights, not the ambient), and decode the block index without the dq', () => {
    const P = { partsPerRow: 256, surfacesPerRow: 512 };
    for (const src of [meshVertex(P), cellVertex(P)]) {
      expect(src).toContain('partDiffuse()');
      expect(src).toContain('& 4095');
      expect(src).toContain('>> 12');
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------- allocation

describe('the material sync, allocation per frame (measured; the ceilings sit just above the measurements)', () => {
  /** 80 objects. `blink` flips object 0 between HIGH and LOW every frame (else it stays HIGH), `fade`: object 1's four parts carry a translucency, moved every frame when `move`. */
  function arm(blink: boolean, fade: boolean, move: boolean): { step: () => void; counting: CountLayer } {
    const objs: Fed[] = [];
    for (let i = 0; i < 80; i++) objs.push(creature(0x80000100 + i, i));
    const counting = new CountLayer();
    const r = rig(objs, counting);
    const levels = [LIGHT_HIGH, LIGHT_LOW];
    const qVals: number[] = [];
    for (let k = 0; k < 90; k++) qVals.push(k * 10000); // millionths: what ObjectTranslucency writes into the record
    const rec = objs[1].record, nParts = objs[1].mesh.children.length;
    objs[0].lightLevels = LIGHT_HIGH;
    if (fade) for (let p = 0; p < nParts; p++) rec.setPart(p, 400000, false, false, NaN, NaN);
    let n = 0;
    const step = (): void => {
      n++;
      if (blink) objs[0].lightLevels = levels[n & 1];
      if (move) { const q = qVals[n % 90]; for (let p = 0; p < nParts; p++) rec.setPart(p, q, false, false, NaN, NaN); }
      r.feed.update(n, KNOBS);
    };
    r.run(3);
    return { step, counting };
  }
  const opts = { frames: 1000, windows: 8, warmup: 30000 };

  it('a highlighted object that stays highlighted, nothing faded, nothing changing: 0 B per frame (the levels are written once)', () => {
    const a = arm(false, false, false);
    const res = allocPerFrame(a.step, opts);
    console.log(`A47_ALLOC steady ${res.bytesPerFrame.toFixed(2)} B/frame, floor ${res.noiseFloor.toFixed(2)}`);
    expect(a.counting.writes).toBeLessThanOrEqual(2);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
  });

  it('a blink that changes the levels every frame costs about one boxed double argument a frame (half the frames pass 0.35 or 0.99)', () => {
    const a = arm(true, false, false);
    const res = allocPerFrame(a.step, opts);
    console.log(`A47_ALLOC blink ${res.bytesPerFrame.toFixed(2)} B/frame`);
    expect(a.counting.writes).toBeGreaterThan(1000);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(32);
  });

  it('a faded object whose fade is not changing allocates nothing: the feed reads the integer mirror of the translucency, not the boxed double (F3 of the #488 review: it read 64 B per frame, 16 B a faded part, before)', () => {
    const a = arm(false, true, false);
    const res = allocPerFrame(a.step, opts);
    console.log(`A47_ALLOC faded-steady ${res.bytesPerFrame.toFixed(2)} B/frame`);
    expect(a.counting.writes).toBeLessThanOrEqual(3);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8); // measured 0.00 B/frame on node 22 (it was 64 with the double read)
  });

  it('a blink and a fade both changing every frame: the two costs add', () => {
    const a = arm(true, true, true);
    const res = allocPerFrame(a.step, opts);
    console.log(`A47_ALLOC both ${res.bytesPerFrame.toFixed(2)} B/frame`);
    expect(a.counting.writes).toBeGreaterThan(1500);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(48);
  });

  it('positive control: a step that allocates a scratch array every frame reads above 100 B per frame', () => {
    const control = positiveControl({ frames: 1000, windows: 8, warmup: 2000 });
    expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(100);
  });
});

// ---------------------------------------------------------------------------------------------------------------- C1a-2: the part writers file into the record

/**
 * C1a-2: the part writers (models/ObjectTranslucency, models/PartMaterialState, effects/PhysicsScriptPlayer) file an object's part state into its `ObjectRecord`, the thing the
 * acgl2 object feed reads. The writers find the record through the root they are linked to (models/PartRecordLink); every case runs the REAL writer against a linked root and reads the
 * record, and the last ones run the feed over the result. Pinned by writer: a whole-object translucency, a single part, a Cloaked object, a script's luminosity / diffusion, a mesh
 * built after the part state was set, a rebuilt part carrying the old one's state, drawAllParts and the examine reset on a LINKED root, the PhysicsScript hooks, and the link's
 * boundaries (a clone, a held copy's part and an unlinked old root write nothing).
 */
function figure(n = 3): { root: THREE.Group; parts: THREE.Group[]; meshes: THREE.Mesh[]; rec: ObjectRecord } {
  const root = new THREE.Group();
  const parts: THREE.Group[] = [], meshes: THREE.Mesh[] = [];
  for (let i = 0; i < n; i++) {
    const part = new THREE.Group(); part.name = `part_${i}`;
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial({ opacity: 1, transparent: false }));
    part.add(mesh); root.add(part); parts.push(part); meshes.push(mesh);
  }
  const rec = new ObjectRecord();
  linkPartRecord(root, rec);
  refreshRecord(root);
  return { root, parts, meshes, rec };
}
const q = (rec: ObjectRecord, i: number): number => rec.translucencyQ[i];

describe('a linked root: its parts are filed into the record when it is built', () => {
  it('every part_N child is a live slot at its Setup part index, with the defaults', () => {
    const { rec } = figure(3);
    expect(rec.partCount).toBe(3);
    expect(Array.from(rec.partLive.subarray(0, 3))).toEqual([1, 1, 1]);
    for (let i = 0; i < 3; i++) { expect(q(rec, i)).toBe(0); expect(rec.partHidden[i]).toBe(0); expect(rec.luminous[i]).toBeNaN(); }
  });
  it('a dormant part (no node) stays a dead slot: a reader must not count it as an undisturbed part', () => {
    const root = new THREE.Group();
    for (const i of [0, 2, 3]) { const p = new THREE.Group(); p.name = `part_${i}`; root.add(p); }
    const rec = new ObjectRecord(); linkPartRecord(root, rec); refreshRecord(root);
    expect(Array.from(rec.partLive.subarray(0, 4))).toEqual([1, 0, 1, 1]);
  });
  it('state a part already carries when the root is linked is filed too (a player model faded before its record exists)', () => {
    const root = new THREE.Group();
    const p = new THREE.Group(); p.name = 'part_0'; p.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial()));
    root.add(p);
    setPartTranslucency(p, 0.5);
    const rec = new ObjectRecord(); linkPartRecord(root, rec); refreshRecord(root);
    expect(q(rec, 0)).toBe(500000);
  });
});

describe('setObjectTranslucency / setServerTranslucency', () => {
  it('writes every part (millionths, rounded as the three mirror rounds) and the root\'s live translucency', () => {
    const { root, rec } = figure();
    setObjectTranslucency(root, 0.123456789);
    for (let i = 0; i < 3; i++) expect(q(rec, i)).toBe(123457);
    expect(rec.liveTranslucency).toBeCloseTo(0.123456789, 12);
  });
  it('1 hides every part (partHidden, and an undrawn mesh under it), 0 brings them back', () => {
    const { root, rec, meshes } = figure();
    setObjectTranslucency(root, 1);
    for (let i = 0; i < 3; i++) { expect(rec.partHidden[i]).toBe(1); expect(rec.undrawnKids[i]).toBe(1); }
    expect(meshes[0].visible).toBe(false); // the three mirror still hides its mesh
    setObjectTranslucency(root, 0);
    for (let i = 0; i < 3; i++) { expect(rec.partHidden[i]).toBe(0); expect(rec.undrawnKids[i]).toBe(0); expect(q(rec, i)).toBe(0); }
    expect(rec.liveTranslucency).toBe(0);
  });
  it('the server value is the floor: a later fade below it is clamped up, in the record as on the root', () => {
    const { root, rec } = figure();
    setServerTranslucency(root, 0.4);
    expect(q(rec, 0)).toBe(400000);
    setObjectTranslucency(root, 0.1);
    expect(q(rec, 1)).toBe(400000);
    expect(rec.liveTranslucency).toBeCloseTo(0.4, 12);
    expect(root.userData[TRANSLUCENCY_KEY]).toBeCloseTo(0.4, 12);
  });
  it('a Cloaked object: its parts are not written (as three leaves them), the object value is', () => {
    const { root, rec } = figure();
    root.userData[PHYSICS_STATE_KEY] = PhysicsState.Cloaked;
    setObjectTranslucency(root, 0.6);
    for (let i = 0; i < 3; i++) { expect(q(rec, i)).toBe(0); expect(rec.partHidden[i]).toBe(0); }
    expect(rec.liveTranslucency).toBeCloseTo(0.6, 12);
  });
  it('a bare root (no part_N child) has no slots; its translucency is the record\'s live value', () => {
    const root = new THREE.Group();
    const rec = new ObjectRecord(); linkPartRecord(root, rec); refreshRecord(root);
    setObjectTranslucency(root, 0.3);
    expect(rec.partCount).toBe(0);
    expect(rec.liveTranslucency).toBeCloseTo(0.3, 12);
  });
});

describe('a single part', () => {
  it('fade between 0 and 1 writes that slot alone; 1 hides it (no mesh of its own marked when it has none); back to 0 restores', () => {
    const { parts, rec, meshes } = figure();
    setPartTranslucency(parts[1], 0.5);
    expect([q(rec, 0), q(rec, 1), q(rec, 2)]).toEqual([0, 500000, 0]);
    setPartTranslucency(parts[1], 1);
    expect([rec.partHidden[0], rec.partHidden[1], rec.partHidden[2]]).toEqual([0, 1, 0]);
    expect(rec.undrawnKids[1]).toBe(1); expect(meshes[1].userData[PART_UNDRAWN_KEY]).toBe(true);
    setPartTranslucency(parts[1], 0);
    expect([rec.partHidden[1], rec.undrawnKids[1], q(rec, 1)]).toEqual([0, 0, 0]);
  });
  it('a mesh already undrawn by someone else is not marked, so the slot is hidden but its kids are not undrawn', () => {
    const { parts, rec, meshes } = figure();
    meshes[0].visible = false; // e.g. a degrade level swapped out
    setPartTranslucency(parts[0], 1);
    expect(rec.partHidden[0]).toBe(1);
    expect(rec.undrawnKids[0]).toBe(0);
  });
  it('a script\'s luminosity and diffusion are filed per part, each alone', () => {
    const { parts, rec } = figure();
    setPartMaterialValue('luminous', parts[2], 0.7);
    expect(rec.luminous[2]).toBeCloseTo(0.7, 6); expect(rec.diffuse[2]).toBeNaN(); expect(rec.luminous[1]).toBeNaN();
    setPartMaterialValue('diffuse', parts[2], 0.25);
    expect(rec.diffuse[2]).toBeCloseTo(0.25, 6);
  });
  it('a part not under the linked root (a held copy\'s part under a wielded node) writes nothing to the holder\'s record', () => {
    const { parts, rec } = figure();
    const copy = new THREE.Group(); copy.name = 'wielded_3';
    const cp = new THREE.Group(); cp.name = 'part_0'; cp.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial()));
    copy.add(cp); parts[1].add(copy);
    setPartTranslucency(cp, 1);
    setPartMaterialValue('luminous', cp, 1);
    expect([rec.partHidden[0], rec.partHidden[1], rec.luminous[0], rec.luminous[1]].map((x) => (Number.isNaN(x) ? 'n' : x))).toEqual([0, 0, 'n', 'n']);
  });
});

describe('a mesh built after the part state was set, and a rebuilt part', () => {
  it('inheritPartTranslucency: a lazily built level of a hidden part is undrawn and the slot says so', () => {
    const { parts, rec } = figure();
    setPartTranslucency(parts[0], 1);
    const built = new THREE.Group(); built.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial()));
    parts[0].add(built);
    inheritPartTranslucency(parts[0], built, []);
    expect(rec.partHidden[0]).toBe(1);
  });
  it('carryPartTranslucency: the part\'s replacement under the same root takes the old one\'s translucency and hidden bit, and the slot follows', () => {
    const { root, parts, rec } = figure();
    setPartTranslucency(parts[1], 0.5);
    setPartTranslucency(parts[2], 1);
    const n1 = new THREE.Group(); n1.name = 'part_1'; n1.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial()));
    const n2 = new THREE.Group(); n2.name = 'part_2'; n2.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial()));
    root.remove(parts[1]); root.remove(parts[2]); root.add(n1); root.add(n2);
    carryPartTranslucency(parts[1], n1); carryPartTranslucency(parts[2], n2);
    expect(q(rec, 1)).toBe(500000);
    expect(rec.partHidden[2]).toBe(1);
  });
});

describe('drawAllParts and the examine reset on a linked root keep the record in step', () => {
  it('drawAllParts clears every part\'s hidden state in the record', () => {
    const { root, rec } = figure();
    setObjectTranslucency(root, 1);
    drawAllParts(root);
    for (let i = 0; i < 3; i++) { expect(rec.partHidden[i]).toBe(0); expect(rec.undrawnKids[i]).toBe(0); }
  });
  it('morphTranslucencyToOriginal drops the parts\' state and applies the floor', () => {
    const { root, parts, rec } = figure();
    setServerTranslucency(root, 0.2);
    setPartTranslucency(parts[1], 0.8);
    morphTranslucencyToOriginal(root);
    expect([q(rec, 0), q(rec, 1), q(rec, 2)]).toEqual([200000, 200000, 200000]);
  });
});

describe('the link\'s boundaries', () => {
  it('a clone of a linked root has no record: writing it writes nothing, and the original is untouched', () => {
    const { root, rec } = figure();
    const clone = root.clone(true);
    setObjectTranslucency(clone, 1);
    drawAllParts(clone);
    morphTranslucencyToOriginal(clone);
    for (let i = 0; i < 3; i++) { expect(q(rec, i)).toBe(0); expect(rec.partHidden[i]).toBe(0); }
    expect(rec.liveTranslucency).toBeNaN();
  });
  it('an unlinked root (the old mesh of a rebuild, a deleted object) writes nothing, so a pooled record the next object owns stays its own', () => {
    const a = figure(), b = figure();
    unlinkPartRecord(a.root);
    setObjectTranslucency(a.root, 1);
    expect(a.rec.partHidden[0]).toBe(0);
    expect(a.rec.liveTranslucency).toBeNaN();
    // the next object takes the pooled record: only its own root writes it
    linkPartRecord(b.root, a.rec); refreshRecord(b.root);
    setObjectTranslucency(a.root, 0.2);
    expect(q(a.rec, 0)).toBe(0);
    setObjectTranslucency(b.root, 0.5);
    expect(q(a.rec, 0)).toBe(500000);
    expect(q(b.rec, 0)).toBe(0); // b's old record was left alone
  });
  it('linking a record to a second root (a rebuilt model) cuts the first one off', () => {
    const rec = new ObjectRecord();
    const a = new THREE.Group(), b = new THREE.Group();
    for (const r of [a, b]) { const p = new THREE.Group(); p.name = 'part_0'; p.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial())); r.add(p); }
    linkPartRecord(a, rec); refreshRecord(a);
    linkPartRecord(b, rec); refreshRecord(b);
    setPartTranslucency(a.children[0], 1); // the old model: its script still ticks
    expect(rec.partHidden[0]).toBe(0);
    setPartTranslucency(b.children[0], 1);
    expect(rec.partHidden[0]).toBe(1);
  });
  it('initLocalPlayerObject links the player model to its record, files its parts and starts it unfaded', () => {
    const rec = new ObjectRecord(); rec.viewerFadeQ = 1000000;
    const model = new THREE.Group();
    const p = new THREE.Group(); p.name = 'part_0'; p.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial())); model.add(p);
    initLocalPlayerObject(model, { name: 'me', setupId: 1, objScale: 1 } as never, rec);
    expect(rec.partLive[0]).toBe(1);
    setPartTranslucency(p, 0.5);
    expect(q(rec, 0)).toBe(500000);
    expect(rec.viewerFadeQ).toBe(0);
  });
});

describe('PhysicsScript hooks reach the record through the same writers', () => {
  function player(): PhysicsScriptPlayer {
    return new PhysicsScriptPlayer({
      spellEffects: {} as never, soundPlayer: {} as never, loadEmitterInfo: () => null, getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    } as never);
  }
  const script = (hook: object): never => ({ id: 0x33000071, steps: [{ startTime: 0, hook }] }) as never;

  it('a PartTranslucency ramp moves that slot, the others stay; a Transparent ramp moves them all and the live value', () => {
    const { root, rec } = figure();
    const sp = player();
    sp.play(script({ hookType: AnimationHookType.TransparentPart, direction: 0, part: 1, start: 0, end: 1, time: 1 }), scriptAnchor(root));
    sp.update(0.5);
    expect(q(rec, 1)).toBeGreaterThan(300000); expect(q(rec, 1)).toBeLessThan(700000);
    expect(q(rec, 0)).toBe(0);
    sp.update(0.5);
    expect(rec.partHidden[1]).toBe(1);
    sp.play(script({ hookType: AnimationHookType.Transparent, direction: 0, start: 0, end: 0.5, time: 1 }), scriptAnchor(root));
    sp.update(1);
    expect(rec.liveTranslucency).toBeCloseTo(0.5, 4);
    expect(q(rec, 0)).toBeCloseTo(500000, -2);
  });
  it('a LuminousPart ramp files the luminosity of its part', () => {
    const { root, rec } = figure();
    const sp = player();
    sp.play(script({ hookType: AnimationHookType.LuminousPart, direction: 0, part: 2, start: 0, end: 0.8, time: 1 }), scriptAnchor(root));
    sp.update(1);
    expect(rec.luminous[2]).toBeCloseTo(0.8, 4);
    expect(rec.luminous[0]).toBeNaN();
  });
});


describe('the feed over a record the real writers filled (C1a-2)', () => {
  it('a part hidden by the real writer is written to that part alone; unhidden, the whole-object value returns; a plain object takes no part write', () => {
    const a = creature(0x80000b01), b = creature(0x80000b02, 40);
    const r = rig([a, b]); r.run(2);
    const h = r.feed.handleOf(a.guid), hb = r.feed.handleOf(b.guid);
    expect(r.layer.log).toEqual([]);
    setPartTranslucency(a.mesh.getObjectByName('part_2')!, 1); r.run(2);
    expect(r.layer.log).toContainEqual(['t', h, 2, 1]);
    expect(r.layer.log.filter((e) => e[1] === h && e[0] === 't' && e[2] !== 2 && e[3] !== 0)).toEqual([]);
    expect(r.layer.log.filter((e) => e[1] === hb)).toEqual([]);
    setPartTranslucency(a.mesh.getObjectByName('part_2')!, 0); r.run(2);
    expect(r.layer.log.at(-1)).toEqual(['t', h, -1, 0]);
  });
  it('a script luminosity on a part is written to that part only', () => {
    const a = creature(0x80000b03);
    const r = rig([a]); r.run(2);
    const h = r.feed.handleOf(a.guid);
    setPartMaterialValue('luminous', a.mesh.getObjectByName('part_1')!, 0.6); r.run(2);
    const l = r.layer.log.filter((e) => e[0] === 'l' && e[1] === h);
    expect(l.length).toBeGreaterThan(0);
    expect(l.find((e) => e[2] === 1)![3]).toBeCloseTo(0.6, 6);
    expect(l.filter((e) => e[2] !== 1 && e[3] !== -1)).toEqual([]);
  });
  it('the feed reads the record only: part flags and a live translucency scribbled on the three nodes with the record untouched change nothing', () => {
    const a = creature(0x80000b04);
    const r = rig([a]); r.run(2);
    for (const p of a.mesh.children) { p.userData.acPartHidden = true; p.userData.acPartTranslucencyQ = 900000; p.userData.acScriptPartMaterial = { luminous: 1 }; }
    a.mesh.userData[TRANSLUCENCY_KEY] = 0.9;
    r.run(2);
    expect(r.layer.log).toEqual([]);
  });
  it('a refreshed record (every part re-filed from its node) tells the layer nothing new', () => {
    const a = creature(0x80000b05);
    const r = rig([a]); r.run(2);
    setPartTranslucency(a.mesh.getObjectByName('part_0')!, 0.5); r.run(2);
    const n = r.layer.log.length;
    refreshRecord(a.mesh); r.run(2);
    expect(r.layer.log.length).toBe(n);
  });
});

describe('a dormant part that becomes a node is filed (ElidedParts)', () => {
  it('materializePart gives the linked record a live slot for the new part, in its default state', () => {
    const { root, rec } = figure(2);
    elidePart(root, 5, { gfxObjId: 0x01000005, position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), scale: null });
    expect(rec.partLive[5] ?? 0).toBe(0);
    const node = materializePart(root, 5);
    expect(node).not.toBeNull();
    expect(rec.partLive[5]).toBe(1);
    expect(rec.translucencyQ[5]).toBe(0);
    expect(rec.partHidden[5]).toBe(0);
    // a write to the new part files too
    setPartTranslucency(node!, 0.5);
    expect(rec.translucencyQ[5]).toBeGreaterThan(0);
  });
  it('an object with no link: the part is built and nothing is filed', () => {
    const root = new THREE.Group();
    elidePart(root, 1, { gfxObjId: 0x01000001, position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), scale: null });
    expect(materializePart(root, 1)).not.toBeNull();
  });
});

/**
 * The host sites: an object built through the real ServerObjectManager is linked to its record, an appearance change re-files the new parts, and a delete cuts the old root off before
 * the pooled record is handed to the next object. The writers above only see a record the test linked itself; these are the call sites that link it in production.
 */
describe('ServerObjectManager: the record follows the object\'s part nodes (build, appearance change, delete)', () => {
  const data = (guid: number): never => ({
    guid, name: 'Figure', weenieClassId: 1, itemType: 0, position: null, setupId: 0x02000abc,
    motionTableId: 0, iconId: 0, physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0,
    wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0,
    maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0,
    velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0,
    defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0,
  }) as never;
  const desc = (guid: number, seq: number): never => ({
    guid, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], visualDescSequence: seq,
  }) as never;
  const group = (n: number): THREE.Group => {
    const g = new THREE.Group();
    for (let i = 0; i < n; i++) {
      const part = new THREE.Group(); part.name = `part_${i}`;
      part.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial({ opacity: 1, transparent: false })));
      g.add(part);
    }
    return g;
  };
  const makeSom = (parts: { n: number }): ServerObjectManager =>
    new ServerObjectManager({ createSetupMeshWithOverrides: () => (parts.n < 0 ? null : group(parts.n)), loadSetupModel: () => null } as never, { loadPaletteColors: () => null } as never, new THREE.Scene());
  const partNodes = (root: THREE.Object3D): THREE.Object3D[] => root.children.filter((c) => /^part_\d+$/.test(c.name));
  const qOfNode = (n: THREE.Object3D): number => (typeof n.userData[PART_TRANSLUCENCY_Q_KEY] === 'number' ? n.userData[PART_TRANSLUCENCY_Q_KEY] : 0);

  it('a built object has one live slot per part node, a faded part carries its translucency, and an appearance change re-files the NEW mesh\'s parts', () => {
    const parts = { n: 3 };
    const som = makeSom(parts);
    const obj = som.createObject(data(0x50000001))!;
    const rec = obj.record!;
    expect(rec).toBeDefined();
    const first = obj.mesh!;
    expect(partNodes(first)).toHaveLength(3);
    for (let i = 0; i < 3; i++) expect(rec.partLive[i]).toBe(1);
    setPartTranslucency(first.getObjectByName('part_1')!, 0.5);
    expect(rec.translucencyQ[1]).toBe(qOfNode(first.getObjectByName('part_1')!));
    expect(rec.translucencyQ[1]).toBeGreaterThan(0);
    // The appearance change builds a different mesh with MORE parts: the record's live slots are the new mesh's part nodes, not the old three.
    parts.n = 5;
    som.updateAppearance(desc(0x50000001, 1));
    const next = obj.mesh!;
    expect(next).not.toBe(first);
    expect(obj.record).toBe(rec);
    const nodes = partNodes(next);
    expect(nodes).toHaveLength(5);
    for (let i = 0; i < 5; i++) expect(rec.partLive[i], `slot ${i}`).toBe(1);
    for (let i = 0; i < 5; i++) expect(rec.translucencyQ[i], `q ${i}`).toBe(qOfNode(nodes[i]));
    // A fade written on the new mesh reaches the record; one written on the OLD (now unlinked) root does not.
    setPartTranslucency(next.getObjectByName('part_1')!, 0.25);
    const q = rec.translucencyQ[1];
    expect(q).toBe(qOfNode(next.getObjectByName('part_1')!));
    expect(q).toBeGreaterThan(0);
    setPartTranslucency(first.getObjectByName('part_1')!, 0.9);
    expect(rec.translucencyQ[1]).toBe(q);
    // And the other way: an appearance change to FEWER parts leaves exactly the new count live.
    parts.n = 2;
    som.updateAppearance(desc(0x50000001, 2));
    expect(partNodes(obj.mesh!)).toHaveLength(2);
    expect(rec.partLive[0]).toBe(1); expect(rec.partLive[1]).toBe(1);
    for (let i = 2; i < 5; i++) expect(rec.partLive[i] ?? 0, `slot ${i} after shrinking`).toBe(0);
  });

  it('a deleted object\'s old root writes nothing into the pooled record the next object re-acquires', () => {
    const parts = { n: 3 };
    const som = makeSom(parts);
    const a = som.createObject(data(0x50000011))!;
    const recA = a.record!;
    const stale = a.mesh!;
    som.deleteObject(0x50000011);
    const versionAtDelete = recA.version;
    expect(a.record).toBeUndefined();
    // The record is now in the pool, reset. A script that still holds the old anchor writes through the stale root BEFORE the next object acquires the record: the write must not land in it
    // (re-linking the record to the next object's root would cut the stale root off too late: the pooled record is not reset again on acquire).
    setPartTranslucency(stale.getObjectByName('part_1')!, 0.9);
    drawAllParts(stale);
    for (let i = 0; i < 3; i++) { expect(recA.translucencyQ[i] ?? 0, `pooled slot ${i}`).toBe(0); expect(recA.partLive[i] ?? 0, `pooled live ${i}`).toBe(0); }
    expect(recA.version).toBe(versionAtDelete); // nothing touched the pooled record
    const b = som.createObject(data(0x50000012))!;
    expect(b.record).toBe(recA); // the pool handed the same record to the next object: this is what a stale write would corrupt
    for (let i = 0; i < 3; i++) expect(recA.translucencyQ[i], `slot ${i}`).toBe(0);
    expect(recA.liveTranslucency).toSatisfy(Number.isNaN);
    // After the re-acquire the stale root is still cut off.
    setPartTranslucency(stale.getObjectByName('part_1')!, 0.8);
    for (let i = 0; i < 3; i++) expect(recA.translucencyQ[i], `slot ${i} after re-acquire`).toBe(0);
    // The new object's own parts still file.
    setPartTranslucency(b.mesh!.getObjectByName('part_1')!, 0.5);
    expect(recA.translucencyQ[1]).toBeGreaterThan(0);
  });

  it('part names are parsed exactly: part_007 files slot 7; part_x, part_ and part_1x file nothing', () => {
    const root = new THREE.Group();
    const rec = new ObjectRecord();
    linkPartRecord(root, rec);
    const mk = (name: string): THREE.Group => { const g = new THREE.Group(); g.name = name; root.add(g); return g; };
    const ok = mk('part_007'); mk('part_x'); mk('part_'); mk('part_1x'); mk('wielded_3'); mk('apart_2');
    setPartTranslucency(ok, 0.5);
    refreshRecord(root);
    expect(rec.partLive[7]).toBe(1);
    expect(rec.translucencyQ[7]).toBeGreaterThan(0);
    let live = 0; for (let i = 0; i < rec.partCount; i++) live += rec.partLive[i];
    expect(live).toBe(1);
  });

  // ---- held copies (C1b-1): each wielded_<n> copy has a record of its own, listed on its holder's record -----------------------------------------------------------------
  const wield = (holder: { mesh: THREE.Group | null }, guid: number, loc = 3, partName = 'part_1', nParts = 2): THREE.Group => {
    const item = group(nParts); item.userData[WIELDED_PLACEMENT_KEY] = 7;
    attachHeldChild(holder.mesh!, holder.mesh!.getObjectByName(partName)!, item, loc, guid);
    return item;
  };
  const hooks = { stop: () => undefined };

  it('a copy hung on a linked holder gets a record: guid, location, placement and its own parts; the holder\'s own slots are untouched by the copy\'s writes', () => {
    const som = makeSom({ n: 3 });
    const obj = som.createObject(data(0x50000021))!;
    const copy = wield(obj, 0x80000031, 3);
    const hrec = obj.record!;
    expect(hrec.held).toHaveLength(1);
    const crec = hrec.held[0];
    expect([crec.heldGuid, crec.heldLoc, crec.heldPlacement]).toEqual([0x80000031, 3, 7]);
    expect(crec.partCount).toBe(2);
    expect([crec.partLive[0], crec.partLive[1]]).toEqual([1, 1]);
    setPartTranslucency(copy.getObjectByName('part_0')!, 1);
    setPartMaterialValue('luminous', copy.getObjectByName('part_1')!, 0.5);
    expect([crec.partHidden[0], crec.partHidden[1]]).toEqual([1, 0]);
    expect(crec.luminous[1]).toBeCloseTo(0.5, 6);
    for (let i = 0; i < 3; i++) { expect(hrec.partHidden[i], `holder slot ${i}`).toBe(0); expect(hrec.luminous[i]).toSatisfy(Number.isNaN); }
    expect(hrec.heldGuid).toBe(0); // the holder is no copy
  });

  it('the copy\'s own live translucency (a held item\'s server translucency) is its record\'s, not the holder\'s', () => {
    const som = makeSom({ n: 3 });
    const obj = som.createObject(data(0x50000022))!;
    const item = group(2); item.userData[WIELDED_PLACEMENT_KEY] = 0;
    setServerTranslucency(item, 0.5); // built before the attach, as buildWieldedItemMesh does: the link files it when the copy is hung
    attachHeldChild(obj.mesh!, obj.mesh!.getObjectByName('part_1')!, item, 3, 0x80000032);
    const crec = obj.record!.held[0];
    expect(crec.liveTranslucency).toBeCloseTo(0.5, 6);
    expect(obj.record!.liveTranslucency).toSatisfy(Number.isNaN);
    expect(crec.translucencyQ[0]).toBeGreaterThan(0);
  });

  it('a second copy of the same item replaces the first: one entry, a new epoch, and the old copy writes nothing into the record the new one uses', () => {
    const som = makeSom({ n: 3 });
    const obj = som.createObject(data(0x50000023))!;
    const first = wield(obj, 0x80000033);
    const e1 = obj.record!.held[0].epoch;
    const second = wield(obj, 0x80000033);
    const hrec = obj.record!;
    expect(hrec.held).toHaveLength(1);
    expect(hrec.held[0].epoch).toBeGreaterThan(e1); // the feed takes the record for a NEW copy
    setPartTranslucency(first.getObjectByName('part_0')!, 1); // the replaced copy (a script anchored on it) writes through a stale root
    expect(hrec.held[0].partHidden[0]).toBe(0);
    setPartTranslucency(second.getObjectByName('part_0')!, 1);
    expect(hrec.held[0].partHidden[0]).toBe(1);
  });

  it('two items on two parts: each has its own record, in the order they were hung', () => {
    const som = makeSom({ n: 3 });
    const obj = som.createObject(data(0x50000024))!;
    wield(obj, 0x80000034, 1, 'part_0');
    wield(obj, 0x80000035, 2, 'part_2');
    expect(obj.record!.held.map((r) => [r.heldGuid, r.heldLoc])).toEqual([[0x80000034, 1], [0x80000035, 2]]);
    expect(obj.record!.held[0]).not.toBe(obj.record!.held[1]);
  });

  it('the wield step is the writer (C1b-3d-1): a copy hung by hand with no wield step has no record, and a refresh of the holder files no copy', () => {
    const som = makeSom({ n: 3 });
    const obj = som.createObject(data(0x50000041))!;
    const stray = group(1); stray.name = 'wielded_3'; stray.userData.wieldedGuid = 0x80000041;
    obj.mesh!.getObjectByName('part_1')!.add(stray);
    refreshRecord(obj.mesh!);
    expect(obj.record!.held).toHaveLength(0); // the tree is not walked: a node nobody filed is no copy
    const real = wield(obj, 0x80000042);
    refreshRecord(obj.mesh!);
    expect(obj.record!.held.map((r) => r.heldGuid)).toEqual([0x80000042]);
    void real;
  });

  it('a copy hung on a holder with no record (a clone, a preview figure) takes no record from the pool and writes no list', () => {
    const root = group(3);
    const before = heldRecordPoolSize();
    const item = group(1);
    attachHeldChild(root, root.getObjectByName('part_1')!, item, 3, 0x80000043);
    expect(linkedRecord(item)).toBeUndefined();
    expect(heldRecordPoolSize()).toBe(before);
  });

  it('a copy hung on a part of another copy (what a depth-first getObjectByName(\'part_N\') collision does to a dart: not intended, 3d-3 removes it) is listed on that copy\'s record, not the holder\'s; replacing the outer copy hands the inner record back with it', () => {
    const som = makeSom({ n: 3 });
    const obj = som.createObject(data(0x50000044))!;
    const atlatl = wield(obj, 0x80000044, 1, 'part_0');
    const dart = group(1); dart.userData[WIELDED_PLACEMENT_KEY] = 2;
    attachHeldChild(atlatl, atlatl.getObjectByName('part_0')!, dart, 1, 0x80000045);
    const arec = obj.record!.held[0];
    expect(obj.record!.held).toHaveLength(1);
    expect(arec.held.map((r) => [r.heldGuid, r.heldLoc, r.heldPlacement])).toEqual([[0x80000045, 1, 2]]);
    const drec = arec.held[0];
    const before = heldRecordPoolSize();
    for (const prior of attachHeldChild(obj.mesh!, obj.mesh!.getObjectByName('part_0')!, group(2), 1, 0x80000044)) destroyDrawnTree(prior, hooks);
    expect(obj.record!.held).toHaveLength(1);
    expect(obj.record!.held[0].held).toHaveLength(0);
    expect(drec.heldGuid === 0 || drec === obj.record!.held[0]).toBe(true); // handed back (reset), or reused by the new atlatl copy
    expect(heldRecordPoolSize()).toBeGreaterThanOrEqual(before - 1);
  });

  it('a replaced copy\'s record is handed back by the wield step itself, before anything destroys the old copy', () => {
    const som = makeSom({ n: 3 });
    const obj = som.createObject(data(0x50000045))!;
    const first = wield(obj, 0x80000046);
    const old = obj.record!.held[0];
    const second = group(2);
    const prior = attachHeldChild(obj.mesh!, obj.mesh!.getObjectByName('part_1')!, second, 3, 0x80000046);
    expect(prior).toEqual([first]);
    expect(linkedRecord(first)).toBeUndefined(); // the old copy's node no longer mirrors into a record
    expect(obj.record!.held).toHaveLength(1);
    expect(linkedRecord(second)).toBe(obj.record!.held[0]);
    expect(old === obj.record!.held[0] ? old.epoch : 1).toBeGreaterThan(0);
  });

  it('unwield: destroyDrawnTree on the copy hands its record back; the pool is the same size as before the wield', () => {
    const som = makeSom({ n: 3 });
    const obj = som.createObject(data(0x50000025))!;
    const before = heldRecordPoolSize();
    const copy = wield(obj, 0x80000036);
    const crec = obj.record!.held[0];
    expect(heldRecordPoolSize()).toBe(before === 0 ? 0 : before - 1);
    destroyDrawnTree(copy, hooks);
    expect(obj.record!.held).toHaveLength(0);
    expect(heldRecordPoolSize()).toBe(before === 0 ? 1 : before);
    expect(crec.heldGuid).toBe(0); // reset
    setPartTranslucency(copy.getObjectByName('part_0') ?? new THREE.Group(), 1); // a script still on the destroyed copy: nothing lands anywhere
    expect(crec.partHidden[0] ?? 0).toBe(0);
  });

  it('a destroyed holder (the local player\'s model on a relog) hands every copy back and its own record is NOT pooled or reset', () => {
    const root = group(3);
    const self = new ObjectRecord();
    linkPartRecord(root, self); refreshRecord(root);
    self.pos[0] = 5;
    const dart = group(1), atlatl = wield({ mesh: root }, 0x80000037, 1, 'part_0');
    attachHeldChild(root, atlatl.getObjectByName('part_0')!, dart, 1, 0x80000038); // a dart on its atlatl: only the outer copy hangs on the holder's own part
    expect(self.held).toHaveLength(1);
    const epoch = self.epoch;
    destroyDrawnTree(root, hooks);
    expect(self.held).toHaveLength(0);
    expect(self.epoch).toBe(epoch);
    expect(self.pos[0]).toBe(5);
  });

  it('a deleted holder hands its copies\' records back before its own is pooled; the copies\' stale roots write nothing', () => {
    const som = makeSom({ n: 3 });
    const obj = som.createObject(data(0x50000026))!;
    const before = heldRecordPoolSize();
    const copy = wield(obj, 0x80000039);
    const crec = obj.record!.held[0];
    som.deleteObject(0x50000026);
    expect(heldRecordPoolSize()).toBe(before === 0 ? 1 : before);
    setPartTranslucency(copy.getObjectByName('part_0')!, 1);
    expect(crec.partHidden[0] ?? 0).toBe(0);
    const next = som.createObject(data(0x50000027))!;
    expect(next.record!.held).toHaveLength(0); // a pooled holder record never carries the last holder's list
  });

  it('an appearance change while the copy is faded: the copy is put back on the new parts, its state (its own nodes) carries over, and writes after the rebuild reach the new record', () => {
    const parts = { n: 3 };
    const som = makeSom(parts);
    const obj = som.createObject(data(0x50000028))!;
    const copy = wield(obj, 0x8000003a, 3, 'part_1');
    setPartTranslucency(copy.getObjectByName('part_1')!, 1); // faded before the change
    setObjectTranslucency(obj.mesh!, 0.5);
    const before = obj.record!.held[0], epoch = before.epoch;
    som.updateAppearance(desc(0x50000028, 1));
    const hrec = obj.record!;
    expect(hrec.held).toHaveLength(1);
    const crec = hrec.held[0];
    expect(crec).toBe(before); // the copy is the same copy: its record and epoch are untouched by the holder's rebuild
    expect(crec.epoch).toBe(epoch);
    expect(crec.heldGuid).toBe(0x8000003a);
    expect(crec.partHidden[1]).toBe(1); // the copy's node kept its flag, and so did its record (nothing re-files it: the list never lost it)
    expect(crec.partHidden[0]).toBe(0);
    setPartTranslucency(copy.getObjectByName('part_0')!, 1);
    expect(crec.partHidden[0]).toBe(1);
    expect(hrec.partHidden[0]).toBe(0); // the holder's own parts are the holder's
  });

  it('a holder rebuild keeps every copy\'s record instance and epoch: refreshRecord while the copies are lifted (take / restore) drops nothing; only an unwield drops one', () => {
    const som = makeSom({ n: 3 });
    const obj = som.createObject(data(0x50000046))!;
    wield(obj, 0x80000047, 1, 'part_0', 1); // one-part copies: a copy with a part_1 of its own would take the second wield (the name lookup is depth first)
    wield(obj, 0x80000048, 3, 'part_1', 1);
    const before = [...obj.record!.held], epochs = before.map((r) => r.epoch);
    const lifted = takeHeldAttachments(obj.mesh!);
    expect(lifted).toHaveLength(2);
    refreshRecord(obj.mesh!); // the host refreshes the holder's parts while the copies are off the tree (updateAppearance does)
    expect(obj.record!.held.length === 2 && obj.record!.held.every((r, i) => r === before[i])).toBe(true);
    expect(restoreHeldAttachments(obj.mesh!, lifted)).toEqual([]);
    refreshRecord(obj.mesh!);
    expect(obj.record!.held).toHaveLength(2);
    obj.record!.held.forEach((r, i) => { expect(r).toBe(before[i]); expect(r.epoch).toBe(epochs[i]); });
    destroyDrawnTree(lifted[0].child, hooks); // a real unwield drops that copy alone
    expect(obj.record!.held).toHaveLength(1);
    expect(obj.record!.held[0]).toBe(before[1]);
    expect(before[1].epoch).toBe(epochs[1]);
  });

  it('an appearance change that leaves a copy no part to hang on: its record goes back and it writes nothing', () => {
    const parts = { n: 3 };
    const som = makeSom(parts);
    const obj = som.createObject(data(0x50000029))!;
    const copy = wield(obj, 0x8000003b, 3, 'part_2');
    const before = heldRecordPoolSize();
    const crec = obj.record!.held[0];
    parts.n = 2; // no part_2 any more
    som.updateAppearance(desc(0x50000029, 1));
    expect(obj.record!.held).toHaveLength(0);
    expect(heldRecordPoolSize()).toBeGreaterThanOrEqual(before + 1);
    setPartTranslucency(copy.getObjectByName('part_0')!, 1);
    expect(crec.partHidden[0] ?? 0).toBe(0);
  });

  it('an appearance change whose rebuild gives no mesh (the Setup would not load) and does not throw: the copies\' records go back and the holder keeps none', () => {
    const parts = { n: 3 };
    const som = makeSom(parts);
    const obj = som.createObject(data(0x5000002a))!;
    const copy = wield(obj, 0x8000003d, 3, 'part_1');
    const before = heldRecordPoolSize();
    const crec = obj.record!.held[0];
    parts.n = -1; // buildMesh answers null
    som.updateAppearance(desc(0x5000002a, 1));
    expect(obj.mesh).toBeNull();
    expect(obj.record!.held).toHaveLength(0);
    expect(heldRecordPoolSize()).toBeGreaterThanOrEqual(before + 1);
    setPartTranslucency(copy.getObjectByName('part_1')!, 1);
    expect(crec.partHidden[1] ?? 0).toBe(0);
  });

  it('a wield after the holder was faded: the holder\'s slots keep its fade, the copy starts at its own, and unwielding leaves the holder\'s fade alone', () => {
    const som = makeSom({ n: 3 });
    const obj = som.createObject(data(0x50000030))!;
    setObjectTranslucency(obj.mesh!, 0.5);
    const q = obj.record!.translucencyQ[0];
    expect(q).toBeGreaterThan(0);
    const copy = wield(obj, 0x8000003c);
    const crec = obj.record!.held[0];
    expect(crec.translucencyQ[0]).toBe(0);
    setObjectTranslucency(obj.mesh!, 0.25); // the fade goes on: parts only, never the objects it holds
    expect(crec.translucencyQ[0]).toBe(0);
    expect(obj.record!.translucencyQ[0]).toBeGreaterThan(0);
    destroyDrawnTree(copy, hooks);
    expect(obj.record!.translucencyQ[0]).toBeGreaterThan(0);
    expect(obj.record!.liveTranslucency).toBeCloseTo(0.25, 6);
  });
});

// ---------------------------------------------------------------------------------------------------------------- held copies in the feed (C1b-1)

describe('the feed reads a held copy\'s record', () => {
  function holderWith(copyParts: number) {
    const holder = creature(0x80000050), item = creature(0x80000051); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new THREE.Group(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    for (let i = 0; i < copyParts; i++) { const p = new THREE.Group(); p.name = `part_${i}`; p.add(new THREE.Mesh()); copy.add(p); }
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    return { holder, item, copy };
  }
  const attachedHandle = (r: ReturnType<typeof rig>): number => [...r.layer.attached][0];

  it('a part hidden on the copy AFTER it was attached is written to that part of the copy alone; shown again, the copy\'s whole value returns; the holder is never written', () => {
    const { holder, item, copy } = holderWith(3);
    const r = rig([holder, item]);
    r.run(3);
    const ch = attachedHandle(r), hh = r.feed.handleOf(holder.guid);
    r.layer.log.length = 0;
    setPartTranslucency(copy.getObjectByName('part_1')!, 1);
    r.run(2);
    expect(r.layer.log.filter((e) => e[0] === 't' && e[1] === ch)).toContainEqual(['t', ch, 1, 1]); // the first mixed frame writes every part; the hidden one at 1
    expect(r.layer.log.filter((e) => e[0] === 't' && e[1] === ch && e[3] === 1).map((e) => e[2])).toEqual([1]); // and only that part is at 1
    r.layer.log.length = 0;
    setPartTranslucency(copy.getObjectByName('part_1')!, 0);
    r.run(2);
    expect(r.layer.log.filter((e) => e[0] === 't' && e[1] === ch)).toContainEqual(['t', ch, -1, 0]);
    expect(r.layer.log.filter((e) => e[1] === hh)).toEqual([]);
  });

  it('a held item with a server translucency (a copy with no part_N child keeps the item\'s own value; with parts, the copy\'s live value) is drawn at it', () => {
    const { holder, item, copy } = holderWith(0);
    (item as { translucency: number }).translucency = 0.5;
    const r = rig([holder, item]);
    r.run(3);
    const ch = attachedHandle(r);
    expect(r.layer.log.filter((e) => e[0] === 't' && e[1] === ch).pop()).toEqual(['t', ch, -1, 0.5]);
    copy.userData[TRANSLUCENCY_KEY] = 0.25; refreshRecord(copy);
    r.run(3);
    expect(r.layer.log.filter((e) => e[0] === 't' && e[1] === ch).pop()).toEqual(['t', ch, -1, 0.25]);
  });

  it('the held item\'s OWN record (its mesh is out of the world and keeps a stale place and state) is never read for the copy: only the copy\'s record counts', () => {
    const { holder, item } = holderWith(2);
    const own = new ObjectRecord(); // what the item's ServerObject holds: stale, and it says everything is hidden and faded
    own.pos[0] = 999; own.drawn = false; own.liveTranslucency = 1; own.setPartCount(2); own.partLive.fill(1, 0, 2); own.partHidden.fill(1, 0, 2); own.translucencyQ.fill(1000000, 0, 2); own.touchParts();
    (item as { record: unknown }).record = own;
    const r = rig([holder, item]);
    r.run(3);
    expect(r.layer.attached.size).toBe(1);
    const ch = attachedHandle(r);
    expect(r.layer.log.filter((e) => e[0] === 't' && e[1] === ch && e[3] !== 0)).toEqual([]); // the copy is drawn at its own value (0), never the stale 1
    expect(own.pos[0]).toBe(999); // and the feed wrote nothing back into it
  });

  it('a copy replaced by a copy of the same item (a new record) is attached again; the old one leaves acgl2', () => {
    const { holder, item, copy } = holderWith(2);
    const r = rig([holder, item]);
    r.run(3);
    const first = attachedHandle(r);
    expect(r.layer.attached.size).toBe(1);
    const part = copy.parent!;
    takeCopyOff(copy);
    const again = new THREE.Group(); again.name = 'wielded_3'; again.userData.wieldedGuid = item.guid;
    hangCopy(part, again);
    r.run(3);
    expect(r.layer.attached.size).toBe(1);
    expect(attachedHandle(r)).not.toBe(first);
    expect(r.layer.live.has(first)).toBe(false);
  });

  it('a copy whose record has no item guid is no copy of anything: nothing is attached and the holder is not kept back', () => {
    const { holder } = holderWith(2);
    holder.record.held.push(new ObjectRecord());
    const r = rig([holder]);
    r.run(3);
    expect(r.layer.attached.size).toBe(0);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
  });
});
