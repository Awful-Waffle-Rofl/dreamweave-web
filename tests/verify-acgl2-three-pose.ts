/**
 * A5.5: three.js stops posing and walking the part nodes of the objects acgl2 draws (dreamweave/perf/threePose.ts).
 *
 * What is pinned is what the runtime does, not the records around it:
 *   - the feed skips a pose-capable root it drew (and only then), wakes it the moment it gives the object back to three (unfile, despawn, release,
 *     detach, a rebuilt mesh, the keepThreePose knob), and never skips the local player;
 *   - `AnimatedEntity.update` steps the animation but writes no part node while skipped; the owned matrix walk updates the root and its non-part
 *     children but not the part subtrees; the wake poses from the animation's current frame and brings the matrices exactly up to date;
 *   - a reader that still needs the part pose (an emitter riding a part) gets it, through `ensureThreePoseFor`;
 *   - the sun shadow pass casts server objects from the part matrices: no skip when a pass may draw them, and the net the shadow pass calls wakes a
 *     creature inside the cascade actually fitted;
 *   - the per-frame decision allocates nothing (allocPerFrame, with its positive control).
 */
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { ItemType } from '@ac/shared';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedFrame, type FeedObject, type ObjectFeedSources } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import { objectKnobsFromSearch, type Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.ts';
import { ownObjectWalk, setCreatureWalkOverride } from '../packages/renderer/src/dreamweave/perf/creatureWalk.ts';
import { nearCasterPoseNet, nearCasterRecord, shadowPassGate, sunShadowsLive, callNearCasterHook } from '../packages/renderer/src/dreamweave/gfx/shadows/live.ts';
import { makeEmitterFrameSource } from '../packages/renderer/src/effects/PhysicsScriptPlayer.ts';
import {
  ensureThreePoseFor, isThreePoseSkipped, registerThreePoseSource, setThreePoseSkipped, threePoseStats, wakeAllThreePose,
} from '../packages/renderer/src/dreamweave/perf/threePose.ts';
import { initObjectLights, objectLightsOf } from '../packages/renderer/src/effects/ObjectLights.ts';
import { allocPerFrame, positiveControl, describeAlloc, CONTROL_MIN_BYTES_PER_FRAME } from './_harness/allocProbe.ts';

const KNOBS = (over: Partial<Acgl2ObjectKnobs> = {}): Acgl2ObjectKnobs => ({ off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true, keepThreePose: false, ...over });

const PARTS = 4;

/** A server object's root as SetupModelRenderer builds one: `part_N` groups with one mesh each, placed in the world. */
function rootOf(x: number): THREE.Group {
  const g = new THREE.Group();
  for (let i = 0; i < PARTS; i++) { const p = new THREE.Group(); p.name = `part_${i}`; p.add(new THREE.Mesh()); g.add(p); }
  g.position.set(x, 1, 200);
  g.quaternion.setFromAxisAngle(new THREE.Vector3(0.2, 0.9, 0.3).normalize(), 0.7);
  return g;
}

/** The part frames an animation would hold at step `k` (AC axes), and what `applyPartTransforms` writes for them (position x, z, y). */
const frameAt = (i: number, k: number): FeedFrame => ({ origin: { x: i + k, y: 2 * i, z: 3 }, orientation: { x: 0, y: 0, z: 0, w: 1 } });

/** What the pose source writes: the part nodes at step `k`. */
function poseParts(root: THREE.Object3D, k: number): void {
  for (let i = 0; i < PARTS; i++) { const p = root.getObjectByName(`part_${i}`)!; const f = frameAt(i, k); p.position.set(f.origin.x, f.origin.z, f.origin.y); }
}

interface Fed extends FeedObject { mesh: THREE.Group }

/** A creature (or an item) the feed may take, with a pose source that counts its calls and writes the part nodes at the current `step`. */
function creature(guid: number, x: number, itemType: number = ItemType.Creature, withSource = true): { obj: Fed; poses: { n: number }; step: { k: number } } {
  const mesh = rootOf(x);
  const poses = { n: 0 }, step = { k: 0 };
  if (withSource) registerThreePoseSource(mesh, () => { poses.n++; poseParts(mesh, step.k); });
  const obj = {
    guid, setupId: 0x02000001, itemType, objectDescFlags: 0, mesh, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    wielderId: 0, placement: undefined, translucency: 0, physics: undefined,
  } as unknown as Fed;
  return { obj, poses, step };
}

/** An acgl2 object layer that accepts everything. */
class OkLayer implements Acgl2ObjectTarget {
  next = 1;
  create(): number { return this.next++; }
  setPose(): boolean { return true; }
  attach(): boolean { return true; }
  detach(): boolean { return true; }
  hide(): boolean { return true; }
  remove(): boolean { return true; }
  isFiled(): boolean { return true; }
  setScale(): boolean { return true; }
  setPhysicsState(): boolean { return true; }
  setTranslucency(): boolean { return true; }
  setLuminosity(): boolean { return true; }
  setDiffuse(): boolean { return true; }
}

function rig(objs: Fed[]): { feed: Acgl2ObjectFeed; world: Map<number, FeedObject>; run(n?: number, k?: Acgl2ObjectKnobs): void } {
  const world = new Map<number, FeedObject>();
  for (const o of objs) world.set(o.guid, o);
  const sources: ObjectFeedSources = { objects: () => world, frames: () => null as ArrayLike<FeedFrame> | null };
  const feed = new Acgl2ObjectFeed(sources);
  feed.attach(new OkLayer(), null);
  let frame = 0;
  return { feed, world, run(n = 1, k = KNOBS()) { for (let i = 0; i < n; i++) feed.update(++frame, k); } };
}

const SAVED = { sun: sunShadowsLive.on, gate: shadowPassGate.on, valid: nearCasterRecord.valid };
afterEach(() => {
  wakeAllThreePose();
  sunShadowsLive.on = SAVED.sun; shadowPassGate.on = SAVED.gate; nearCasterRecord.valid = SAVED.valid;
  nearCasterPoseNet.fn = null;
  setCreatureWalkOverride(null);
});

describe('the feed skips and wakes three\'s pose', () => {
  it('a creature acgl2 draws is skipped; an object with no pose source is not', () => {
    const a = creature(1, 100), b = creature(2, 110, ItemType.Creature, false);
    const r = rig([a.obj, b.obj]);
    r.run(2);
    expect(isThreePoseSkipped(a.obj.mesh)).toBe(true);
    expect(isThreePoseSkipped(b.obj.mesh)).toBe(false);
    expect(threePoseStats.skipped).toBe(1);
    expect(a.poses.n).toBe(0);
  });

  it('keepThreePose keeps three posing, and turning it on mid-run wakes the object with its current pose', () => {
    const a = creature(1, 100);
    const r = rig([a.obj]);
    r.run(2, KNOBS({ keepThreePose: true }));
    expect(isThreePoseSkipped(a.obj.mesh)).toBe(false);
    r.run(2);
    expect(isThreePoseSkipped(a.obj.mesh)).toBe(true);
    a.step.k = 5;
    r.run(1, KNOBS({ keepThreePose: true }));
    expect(isThreePoseSkipped(a.obj.mesh)).toBe(false);
    expect(a.poses.n).toBe(1);
    expect(a.obj.mesh.getObjectByName('part_0')!.position.x).toBe(frameAt(0, 5).origin.x);
  });

  it('?acgl2keepthreepose=1 is the URL spelling; the default is off', () => {
    expect(objectKnobsFromSearch('').keepThreePose).toBe(false);
    expect(objectKnobsFromSearch('?acgl2keepthreepose=1').keepThreePose).toBe(true);
  });

  it('the object goes back to three posed and walked the frame the feed gives it up (hidden root, despawn, release, detach, rebuilt mesh)', () => {
    const cases: Array<[string, (r: ReturnType<typeof rig>, o: Fed) => void]> = [
      ['hidden root', (_r, o) => { o.mesh.visible = false; }],
      ['despawn', (r, o) => { r.world.delete(o.guid); }],
      ['release', (r) => { r.feed.release(); }],
      ['detach', (r) => { r.feed.detach(); }],
      ['rebuilt mesh', (_r, o) => { (o as { mesh: THREE.Group }).mesh = rootOf(100); }],
    ];
    for (const [name, act] of cases) {
      const a = creature(1, 100);
      a.step.k = 7;
      const oldMesh = a.obj.mesh;
      const r = rig([a.obj]);
      r.run(2);
      expect(isThreePoseSkipped(oldMesh), name).toBe(true);
      act(r, a.obj);
      if (name !== 'release' && name !== 'detach') r.run(1); // release and detach act at once; the feed would take the object again on a later update
      expect(isThreePoseSkipped(oldMesh), name).toBe(false);
      expect(a.poses.n, name).toBe(1);
      expect(oldMesh.getObjectByName('part_1')!.position.x, name).toBe(frameAt(1, 7).origin.x);
      expect(threePoseStats.skipped, name).toBe(0);
    }
  });

  it('a frame three draws alone (the feed does not run) gives every skipped object back with its current pose; it costs nothing when none is skipped', () => {
    const a = creature(1, 100), b = creature(2, 110);
    a.step.k = 2; b.step.k = 3;
    const r = rig([a.obj, b.obj]);
    r.feed.givePosesBack(); // nothing skipped yet: no pose is written
    expect(a.poses.n + b.poses.n).toBe(0);
    r.run(2);
    expect(threePoseStats.skipped).toBe(2);
    r.feed.givePosesBack();
    expect(threePoseStats.skipped).toBe(0);
    expect([a.poses.n, b.poses.n]).toEqual([1, 1]);
    expect(b.obj.mesh.getObjectByName('part_2')!.position.x).toBe(frameAt(2, 3).origin.x);
    r.run(2); // the feed runs again: it takes them back
    expect(threePoseStats.skipped).toBe(2);
  });

  it('an object with object lights is never skipped (the light carrier follows its owner)', () => {
    const a = creature(1, 100), b = creature(2, 110);
    initObjectLights(a.obj.mesh, [{ viewerSpaceLocation: { origin: { x: 0, y: 0, z: 1 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }, color: 0xffffff, intensity: 1, falloff: 5, coneAngle: 0 }] as never, false, null);
    expect(objectLightsOf(a.obj.mesh).length).toBe(1);
    const r = rig([a.obj, b.obj]);
    r.run(2);
    expect(isThreePoseSkipped(a.obj.mesh)).toBe(false);
    expect(isThreePoseSkipped(b.obj.mesh)).toBe(true);
  });

  it('the local player is never skipped', () => {
    const p = creature(9, 100);
    const world = new Map<number, FeedObject>();
    const sources: ObjectFeedSources = {
      objects: () => world, frames: () => null,
      player: () => ({ guid: 9, obj: p.obj, frames: null, cell: 0, heldItem: () => undefined }),
    };
    const feed = new Acgl2ObjectFeed(sources);
    feed.attach(new OkLayer(), null);
    feed.update(1, KNOBS()); feed.update(2, KNOBS());
    expect(feed.isDrawn(9)).toBe(true);
    expect(isThreePoseSkipped(p.obj.mesh)).toBe(false);
  });
});

describe('the sun shadow pass casts server objects from the part matrices', () => {
  const setPass = (on: boolean): void => { sunShadowsLive.on = on; shadowPassGate.on = on; };
  const fit = (cx: number): void => { Object.assign(nearCasterRecord, { valid: true, cx, cy: 1, cz: 200, sx: 0, sy: 1, sz: 0, radius: 20, centerDepth: 0, pullback: 40, texel: 0.1 }); };

  it('with a pass expected: a non-creature is never skipped, a creature only outside the near cascade volume', () => {
    setPass(true); fit(100);
    const near = creature(1, 100), far = creature(2, 600), item = creature(3, 600, 0);
    const r = rig([near.obj, far.obj, item.obj]);
    r.run(2);
    expect(isThreePoseSkipped(near.obj.mesh)).toBe(false);
    expect(isThreePoseSkipped(far.obj.mesh)).toBe(true);
    expect(isThreePoseSkipped(item.obj.mesh)).toBe(false);
  });

  it('with no pass expected everything pose-capable is skipped', () => {
    setPass(false);
    const near = creature(1, 100), item = creature(3, 600, 0);
    const r = rig([near.obj, item.obj]);
    r.run(2);
    expect(isThreePoseSkipped(near.obj.mesh)).toBe(true);
    expect(isThreePoseSkipped(item.obj.mesh)).toBe(true);
  });

  it('the net (nearCasterPoseNet) wakes exactly the skipped creatures inside the volume just fitted, before any caster draws', () => {
    setPass(false);
    const near = creature(1, 100), far = creature(2, 600);
    near.step.k = 3;
    const r = rig([near.obj, far.obj]);
    r.run(2);
    expect(isThreePoseSkipped(near.obj.mesh) && isThreePoseSkipped(far.obj.mesh)).toBe(true);
    // The pass turns out to run this frame after all: it fits its cascade, then calls the hook.
    setPass(true); fit(100);
    callNearCasterHook();
    expect(isThreePoseSkipped(near.obj.mesh)).toBe(false);
    expect(near.poses.n).toBe(1);
    expect(near.obj.mesh.getObjectByName('part_2')!.position.x).toBe(frameAt(2, 3).origin.x);
    expect(isThreePoseSkipped(far.obj.mesh)).toBe(true);
    expect(far.poses.n).toBe(0);
  });

  it('a net that throws wakes everything instead of leaving a caster stale', () => {
    setPass(false);
    const a = creature(1, 100);
    const r = rig([a.obj]);
    r.run(2);
    expect(isThreePoseSkipped(a.obj.mesh)).toBe(true);
    setPass(true);
    fit(100);
    // The net's volume test reads the record; make that read throw (the pose and the walk never read it).
    Object.defineProperty(nearCasterRecord, 'cx', { get(): number { throw new Error('record unreadable'); }, configurable: true });
    try { callNearCasterHook(); } finally { Object.defineProperty(nearCasterRecord, 'cx', { value: 0, writable: true, enumerable: true, configurable: true }); }
    expect(isThreePoseSkipped(a.obj.mesh)).toBe(false);
    expect(a.poses.n).toBe(1);
  });
});

describe('what three does and does not do for a skipped root', () => {
  it('AnimatedEntity.update steps the animation but writes no part node while skipped, and the wake poses from the current frame', () => {
    const group = rootOf(100);
    const anim = new AnimatedEntity(group, {} as DatDatabase);
    let stepped = 0;
    let k = 1;
    const frames = (): Frame[] => Array.from({ length: PARTS }, (_, i) => frameAt(i, k) as unknown as Frame);
    (anim.motionManager as unknown as { update: () => void }).update = () => { stepped++; };
    (anim.motionManager as unknown as { getPartTransforms: () => Frame[] }).getPartTransforms = frames;
    const part0 = group.getObjectByName('part_0')!;

    anim.update(0.016);
    expect(part0.position.x).toBe(frameAt(0, 1).origin.x); // not skipped: written
    expect(setThreePoseSkipped(group, true)).toBe(true);
    k = 4;
    anim.update(0.016);
    expect(stepped).toBe(2); // the sequence still ran
    expect(part0.position.x).toBe(frameAt(0, 1).origin.x); // the node did not move
    ensureThreePoseFor(part0); // a reader holding a part
    expect(isThreePoseSkipped(group)).toBe(false);
    expect(part0.position.x).toBe(frameAt(0, 4).origin.x); // the source posed from the CURRENT frame
    k = 6;
    anim.update(0.016);
    expect(part0.position.x).toBe(frameAt(0, 6).origin.x); // un-skipped: written again
  });

  it('the owned matrix walk updates the root and its non-part children but leaves the part subtrees; the wake brings them exactly up to date', () => {
    setCreatureWalkOverride(true);
    const scene = new THREE.Scene();
    const root = rootOf(100);
    const anchor = new THREE.Object3D(); anchor.name = 'anchor'; anchor.position.set(0, 2, 0); root.add(anchor);
    registerThreePoseSource(root, () => poseParts(root, 1));
    ownObjectWalk(root);
    scene.add(root);
    scene.updateMatrixWorld(true);
    const part = root.getObjectByName('part_1')!;
    const mesh = part.children[0];
    const before = part.matrixWorld.clone();
    expect(setThreePoseSkipped(root, true)).toBe(true);
    root.position.set(150, 1, 220);
    scene.updateMatrixWorld(false);
    expect(root.matrixWorld.elements[12]).toBe(150); // the root moved
    expect(Array.from(anchor.matrixWorld.elements)).toEqual(Array.from(new THREE.Matrix4().multiplyMatrices(root.matrixWorld, anchor.matrix).elements)); // so did its non-part child
    expect(part.matrixWorld.equals(before)).toBe(true); // the part subtree was not walked
    expect(mesh.matrixWorld.equals(before)).toBe(true);
    ensureThreePoseFor(mesh);
    const expected = new THREE.Matrix4().multiplyMatrices(root.matrixWorld, new THREE.Matrix4().compose(part.position, part.quaternion, part.scale));
    expect(Array.from(part.matrixWorld.elements)).toEqual(Array.from(expected.elements));
    expect(Array.from(mesh.matrixWorld.elements)).toEqual(Array.from(expected.elements));
    scene.updateMatrixWorld(false);
    expect(Array.from(part.matrixWorld.elements)).toEqual(Array.from(expected.elements)); // and the next ordinary walk keeps them
  });

  it('an emitter riding a part of a skipped root gets the part\'s current world pose', () => {
    setCreatureWalkOverride(true);
    const scene = new THREE.Scene();
    const root = rootOf(100);
    let k = 0;
    registerThreePoseSource(root, () => poseParts(root, k));
    ownObjectWalk(root);
    scene.add(root);
    poseParts(root, 0);
    scene.updateMatrixWorld(true);
    setThreePoseSkipped(root, true);
    k = 9;
    const part = root.getObjectByName('part_3')!;
    const src = makeEmitterFrameSource(part, { x: 0, y: 0, z: 0 });
    const pos = new THREE.Vector3(), quat = new THREE.Quaternion();
    expect(src.getFrame(pos, quat)).toBe(true);
    const f = frameAt(3, 9);
    const want = new THREE.Vector3(f.origin.x, f.origin.z, f.origin.y).applyMatrix4(root.matrixWorld);
    expect(pos.distanceTo(want)).toBeLessThan(1e-9);
    expect(isThreePoseSkipped(root)).toBe(false);
  });
});

describe('allocation', () => {
  it('the per-frame skip decision allocates nothing for 80 objects (outdoors, shadows on, creatures inside and outside the volume)', () => {
    sunShadowsLive.on = true; shadowPassGate.on = true;
    Object.assign(nearCasterRecord, { valid: true, cx: 100, cy: 1, cz: 200, sx: 0, sy: 1, sz: 0, radius: 20, centerDepth: 0, pullback: 40, texel: 0.1 });
    const objs: Fed[] = [];
    for (let i = 0; i < 80; i++) objs.push(creature(i + 1, i < 40 ? 100 + i * 0.1 : 600 + i).obj);
    const r = rig(objs);
    const k = KNOBS();
    let f = 0;
    const step = (): void => { r.feed.update(++f, k); };
    const res = allocPerFrame(step, { frames: 2000, windows: 10 });
    const ctl = positiveControl({ frames: 2000, windows: 10 });
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    expect(res.bytesPerFrame / 80, describeAlloc(res)).toBeLessThan(8);
  });
});
