/**
 * DreamWeave perf (off camera): limb posing (`?offcamerapose=`). The frustum test, the pose ends the reach is read from, the layer's reach over the real
 * dynamic band (`ServerObjects.offCameraBounds` / `DynamicParts.poseReach`), the feed's skip decision over that band, and the game's wiring of it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ItemType, ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import type { Animation } from '../packages/dat-parser/src/file-types/Animation.ts';
import type { Frame } from '../packages/dat-parser/src/file-types/Frame.ts';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedObject, type ObjectFeedSources } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import { createGameObjectFeed } from '../packages/renderer/src/dreamweave/acgl2/gameObjectFeed.ts';
import { objectKnobsFromSearch } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import {
  OFF_CAMERA_BODY_MARGIN_M, OFF_CAMERA_MIN_SUN_Y, OFF_CAMERA_SHADOW_SLACK_M, offCameraPoseStats, setOffCameraPoseOverride, type OffCameraHost,
} from '../packages/renderer/src/dreamweave/perf/offCameraPose.ts';
import { capsuleOutsideFrustum } from '../packages/renderer/src/dreamweave/perf/offCamera.ts';
import { AnimatedEntity, setAnimQuantum } from '../packages/renderer/src/animation/AnimatedEntity.ts';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.ts';
import { AnimationPlayer, poseBlendStats, type PoseEnds } from '../packages/world-geom/src/AnimationPlayer.ts';
import { PLACEMENT_RESTING, acFrameMatrix, resolveSetupParts, type SetupPartsSource } from '../packages/world-geom/src/index.js';
import { SHADOW_COVER_MIN_SUN_Y, SHADOW_COVER_SLACK_M } from '../packages/acgl2/src/draw/ShadowCoverage.ts';
import { PIPE_MESH_OPAQUE, ServerObjects, type ObjectRec, type PoseFrame, type ServerObjectLib } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { TestNode } from './_harness/testNode.js';
import { recordFromRoot } from './_harness/objectRecordFixture.ts';
import { hangCopy } from './_harness/heldCopyFixture.ts';

/** A frustum that is the half space nx*x + ny*y + nz*z + d >= 0 (the other five planes pass everything). */
const half = (nx: number, d = 0): Float64Array => new Float64Array([nx, 0, 0, d, ...Array.from({ length: 5 }, () => [0, 0, 0, 1]).flat()]);
const SEES_PLUS_X = half(1), SEES_MINUS_X = half(-1);

afterEach(() => { setOffCameraPoseOverride(null); setAnimQuantum(false); });

const fr = (x: number, y: number, z: number, o = { x: 0, y: 0, z: 0, w: 1 }): PoseFrame => ({ origin: { x, y, z }, orientation: o });
const G = (n: number): number => 0x01000000 + n;

// ------------------------------------------------------------------------------------------------------------- the real band

/** Meshes by GfxObj: [centre, radius]. 1 sits on its part's origin; 2 is 3 m above it; 3 is a long blade running 4 m out; 4 is a wide low-detail level of 1. */
const MESHES: Record<number, [[number, number, number], number]> = {
  1: [[0, 0, 0], 0.5], 2: [[0, 0, 3], 0.5], 3: [[4, 0, 0], 4], 4: [[0, 0, 0], 7],
};
const setupOf = (parts: number[], frames: PoseFrame[], holds: Record<number, { partId: number; frame: PoseFrame }> = {}, scales: Array<{ x: number; y: number; z: number }> = []): SetupPartsSource => ({
  parts: parts.map(G), placementFrames: new Map([[PLACEMENT_RESTING, { frames, hooks: [] }]]), defaultScale: scales, parentIndex: [],
  holdingLocations: new Map(Object.entries(holds).map(([k, v]) => [Number(k), v])), connectionPoints: new Map(),
}) as unknown as SetupPartsSource;

const BODY = 0x02000001, SWORD = 0x02000002, TALL = 0x02000003, LOD = 0x02000004, PEBBLE = 0x02000005;
const SETUPS = new Map<number, SetupPartsSource>([
  [BODY, setupOf([1, 2], [fr(0, 0, 0), fr(0, 0, 1)], { 1: { partId: 0, frame: fr(0.5, 0, 0) } })], // reach 1 + 3.5 = 4.5
  [SWORD, setupOf([3], [fr(0, 0, 0)])], // reach 4 + 4 = 8
  [TALL, setupOf([1, 2], [fr(0, 0, 0), fr(0, 0, 9)])], // reach 9 + 3.5 = 12.5
  [LOD, setupOf([1], [fr(0, 0, 0)])], // its chain has a second level of radius 7
  [PEBBLE, setupOf([1], [fr(0, 0, 0)])], // reach 0.5, shadow radius 2.5
]);

function band() {
  const r = rig();
  const chains = new Map<string, number>(), records = new Map<string, ObjectRec>();
  const chain = (gfx: number[]): number => {
    let c = chains.get(gfx.join());
    if (c === undefined) {
      const meshes = gfx.map((g) => {
        const m = addMesh(r, [PIPE_MESH_OPAQUE]), [[cx, cy, cz], radius] = MESHES[g];
        Object.assign(r.meshes[m], { cx, cy, cz, radius });
        return m;
      });
      c = addChain(r, meshes);
      chains.set(gfx.join(), c);
    }
    return c;
  };
  const objectFor = (id: number): ObjectRec => {
    let rec = records.get(String(id));
    if (!rec) {
      const parts = resolveSetupParts(SETUPS.get(id)!);
      rec = {
        objId: id, key: id * 2, refs: 0,
        parts: parts.map((p) => ({
          gfxId: p.gfxObjId, chain: chain(id === LOD ? [1, 4] : [p.gfxObjId - G(0)]), local: acFrameMatrix(p.frame.origin, p.frame.orientation, p.scale),
          index: p.partIndex, scale: p.scale ?? null,
        })),
      };
      records.set(String(id), rec);
    }
    return rec;
  };
  const lib: ServerObjectLib = { setupOf: (id) => SETUPS.get(id) ?? null, objectFor: (id) => objectFor(id), objectForParts: (id) => objectFor(id) };
  const so = new ServerObjects(r.w.dyn!, lib);
  return { r, so, dyn: r.w.dyn! };
}

const reachOf = (so: ServerObjects, h: number, from: PoseFrame[] | null = null, to: PoseFrame[] | null = from): number => {
  const out = new Float64Array(2);
  expect(so.offCameraBounds(h, from, to, out)).toBe(true);
  expect(out[1]).toBe(out[0]);
  return out[0];
};

describe('the reach of a body over the real dynamic band', () => {
  it('holds every part with its mesh off the part\'s origin, at every level its chain draws', () => {
    const { so } = band();
    expect(reachOf(so, so.create({ setupId: BODY }))).toBeCloseTo(4.5, 12);
    expect(reachOf(so, so.create({ setupId: LOD }))).toBeCloseTo(7, 12);
    expect(reachOf(so, so.create({ setupId: BODY, objScale: 2 }))).toBeCloseTo(9, 12);
    expect(reachOf(so, so.create({ setupId: BODY, objScale: 0.5 }))).toBeCloseTo(3.5, 12); // 2.25, floored at the shadow pass's radius
  });

  it('holds a pose between two frame arrays from either end, and a rest place for a part with no frame', () => {
    const { so } = band();
    const h = so.create({ setupId: BODY });
    const near = [fr(0, 0, 0), fr(0, 0, 1)], far = [fr(0, 0, 0), fr(0, 0, 10)];
    expect(reachOf(so, h, near, far)).toBeCloseTo(13.5, 12);
    expect(reachOf(so, h, far, near)).toBeCloseTo(13.5, 12);
    expect(reachOf(so, h, [fr(0, 0, 0)], [fr(0, 0, 0)])).toBeCloseTo(4.5, 12);
  });

  it('is never below the shadow pass\'s radius, which does not add to a held item', () => {
    const { so } = band();
    const folded = [fr(0, 0, 0), fr(0, 0, 0)];
    expect(reachOf(so, so.create({ setupId: TALL }), folded)).toBeCloseTo(11.5, 12); // the pose reaches 3.5
    expect(reachOf(so, so.create({ setupId: TALL, objScale: 0.5 }), folded)).toBeCloseTo(11.5, 12);
    const h = so.create({ setupId: BODY }), pebble = so.create({ setupId: PEBBLE });
    so.attach(h, pebble, 1);
    expect(reachOf(so, h, [fr(0, 0, 6), fr(0, 0, 1)])).toBeCloseTo(7, 12); // hand 6 + offset 0.5 + pebble 0.5
  });

  it('gives none for a dead handle, or for lights or glow on the body or on what it holds', () => {
    const { so } = band();
    const out = new Float64Array(2), h = so.create({ setupId: BODY }), item = so.create({ setupId: SWORD });
    expect(so.offCameraBounds(h + 999, null, null, out)).toBe(false);
    expect(so.attach(h, item, 1)).toBe(true);
    const objs = so as unknown as { lookup(h: number): { lightDefs: unknown[] | null; glow: unknown } };
    for (const k of [h, item]) {
      const o = objs.lookup(k);
      o.lightDefs = [1]; expect(so.offCameraBounds(h, null, null, out)).toBe(false); o.lightDefs = null;
      o.glow = new Float64Array(8); expect(so.offCameraBounds(h, null, null, out)).toBe(false); o.glow = null;
    }
    expect(so.offCameraBounds(h, null, null, out)).toBe(true);
  });

  it('holds a held item: the hand\'s reach plus the item\'s own at the item\'s own scale', () => {
    const { so } = band();
    const h = so.create({ setupId: BODY }), item = so.create({ setupId: SWORD });
    so.attach(h, item, 1);
    expect(reachOf(so, h)).toBeCloseTo(8.5, 12);
    so.setScale(item, 2);
    expect(reachOf(so, h)).toBeCloseTo(16.5, 12);
    expect(reachOf(so, h, [fr(0, 3, 4)])).toBeCloseTo(21.5, 12);
  });

  it('never falls short of the matrices the band composes, for scaled and turned holders, hands and items', () => {
    let seed = 7;
    const rnd = (a: number, b: number): number => { seed = (seed * 48271) % 2147483647; return a + (b - a) * (seed / 2147483647); };
    const quat = () => { const q = { x: rnd(-1, 1), y: rnd(-1, 1), z: rnd(-1, 1), w: rnd(-1, 1) }; const n = Math.hypot(q.x, q.y, q.z, q.w); q.x /= n; q.y /= n; q.z /= n; q.w /= n; return q; };
    const frame = (s: number): PoseFrame => fr(rnd(-s, s), rnd(-s, s), rnd(-s, s), quat());
    const vec = () => ({ x: rnd(0.3, 2.5), y: rnd(0.3, 2.5), z: rnd(0.3, 2.5) });
    let tight = 0;
    for (let trial = 0; trial < 200; trial++) {
      SETUPS.set(0x02000010, setupOf([1, 2], [frame(2), frame(2)], { 1: { partId: 1, frame: frame(1) } }, [vec(), vec()]));
      SETUPS.set(0x02000011, setupOf([3], [frame(2)], {}, [vec()]));
      const { so, dyn } = band();
      const h = so.create({ setupId: 0x02000010, objScale: rnd(0.4, 3) }), item = so.create({ setupId: 0x02000011, objScale: rnd(0.4, 3) });
      so.attach(h, item, 1);
      const a = [frame(4), frame(4)], b = [frame(4), frame(4)];
      const bound = reachOf(so, h, a, b);
      const t = rnd(0, 1);
      const mid = a.map((f, i) => fr(f.origin.x + (b[i].origin.x - f.origin.x) * t, f.origin.y + (b[i].origin.y - f.origin.y) * t, f.origin.z + (b[i].origin.z - f.origin.z) * t, b[i].orientation));
      so.setPose(h, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], mid);
      const d = dyn as unknown as { slotOfHandle(h: number): number; objFirst: Int32Array; objCount: Int32Array; objRec: ObjectRec[]; worldM: Float64Array };
      let far = 0;
      for (const k of [h, item]) {
        const x = d.slotOfHandle(k);
        for (let p = 0; p < d.objCount[x]; p++) {
          const m = d.worldM.subarray((d.objFirst[x] + p) * 16, (d.objFirst[x] + p) * 16 + 16);
          const [[cx, cy, cz], r] = MESHES[d.objRec[x].parts[p].gfxId - G(0)];
          for (let s = 0; s < 40; s++) {
            const u = [rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)], n = Math.hypot(u[0], u[1], u[2]);
            // The mesh sphere's surface, in the band's Y-up mesh axes (the centre's length and the radius are what the reach reads).
            const v = [cx + (u[0] / n) * r, cy + (u[1] / n) * r, cz + (u[2] / n) * r];
            far = Math.max(far, Math.hypot(m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12], m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13], m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14]));
          }
        }
      }
      expect(far).toBeLessThanOrEqual(bound + 1e-9);
      if (far > bound * 0.5) tight++;
    }
    expect(tight).toBeGreaterThan(25); // the control: the bound is not so loose that anything would pass it
  });

  it('allocates nothing over the real band, held item included', () => {
    const { so } = band();
    const h = so.create({ setupId: BODY }), item = so.create({ setupId: SWORD });
    so.attach(h, item, 1);
    const out = new Float64Array(2), a = [fr(0, 0, 0), fr(0, 0, 1)], b = [fr(0, 0, 1), fr(0, 0, 2)];
    const control = positiveControl();
    expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    const got = allocPerFrame(() => { for (let i = 0; i < 100; i++) so.offCameraBounds(h, a, b, out); });
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(64);
  });
});

// ------------------------------------------------------------------------------------------------------------- the pose ends

describe('the frame arrays a drawn pose lies between', () => {
  const anim = (xs: number[]): Animation => ({ numFrames: xs.length, partFrames: xs.map((x) => ({ frames: [fr(x, 0, 0)], hooks: [] })), posFrames: [] }) as unknown as Animation;
  const ends: PoseEnds = { from: [], to: [] };
  const within = (p: AnimationPlayer): void => {
    const before = poseBlendStats.computes;
    p.poseEnds(ends);
    expect(poseBlendStats.computes).toBe(before); // the ends never build the pose
    const x = p.getPartTransforms()[0].origin.x, a = (ends.from[0] as Frame).origin.x, b = (ends.to[0] as Frame).origin.x;
    expect(x).toBeGreaterThanOrEqual(Math.min(a, b) - 1e-9);
    expect(x).toBeLessThanOrEqual(Math.max(a, b) + 1e-9);
  };

  it('hold the pose through a loop, played backwards, and across a change of animation that starts far away', () => {
    for (const speed of [1, -1]) {
      const p = new AnimationPlayer();
      p.play(anim([0, 5, 2, 9]), 0, 3, 10, speed);
      for (let i = 0; i < 30; i++) { p.update(0.037); within(p); }
    }
    const p = new AnimationPlayer();
    p.play(anim([40, 40]), 0, 1, 10, 1);
    p.update(0.05); within(p);
    p.play(anim([0, 1, 2]), 0, 2, 10, 1);
    p.update(0.05);
    within(p);
    expect((ends.from[0] as Frame).origin.x).toBe(40); // the first step blends from the pose last drawn
    for (let i = 0; i < 10; i++) { p.update(0.04); within(p); }
  });

  it('are empty with nothing playing', () => {
    new AnimationPlayer().poseEnds(ends);
    expect([ends.from.length, ends.to.length]).toEqual([0, 0]);
  });

  it('are the held pose on the 30 Hz path, which the sequence has since left', () => {
    const e = new AnimatedEntity({} as never);
    const held = [fr(33, 0, 0)] as unknown as Frame[], live = [fr(1, 0, 0)] as unknown as Frame[];
    (e as unknown as { motionManager: unknown }).motionManager = {
      update() {}, getKeyframePose: () => held, getPartTransforms: () => live, poseEnds: (o: PoseEnds) => { o.from = live; o.to = live; },
    };
    e.everyFrame = false;
    e.poseEnds(ends);
    expect((ends.to[0] as Frame).origin.x).toBe(1);
    setAnimQuantum(true);
    e.update(0.001);
    e.poseEnds(ends);
    expect([(ends.from[0] as Frame).origin.x, (ends.to[0] as Frame).origin.x]).toEqual([33, 33]);
    expect((e.posedFrames()[0] as Frame).origin.x).toBe(33);
  });

  it('come from the server object manager for an animated object, a default animation and one at rest', () => {
    const of = (guid: number): number[] => {
      const self = {
        animatedObjects: new Map([[1, { poseEnds: (o: PoseEnds) => { o.from = [fr(1, 0, 0)] as unknown as Frame[]; o.to = o.from; } }]]),
        defaultAnims: new Map([[2, { player: { poseEnds: (o: PoseEnds) => { o.from = [fr(2, 0, 0), fr(2, 0, 0)] as unknown as Frame[]; o.to = o.from; } } }]]),
      };
      ServerObjectManager.prototype.partFrameEndsOf.call(self as never, guid, ends);
      return [ends.from.length, ends.to.length];
    };
    expect(of(1)).toEqual([1, 1]);
    expect(of(2)).toEqual([2, 2]);
    expect(of(3)).toEqual([0, 0]);
  });
});

// ------------------------------------------------------------------------------------------------------------------ limb posing

describe('the shared frustum test', () => {
  it('a capsule is outside only when both ends are further than its radius behind the same plane', () => {
    const c = (sx: number, ex: number, r: number): boolean => capsuleOutsideFrustum(SEES_PLUS_X, new Float64Array([sx, 0, 0, ex, 0, 0, r]));
    expect(c(-5, -5, 1)).toBe(true);
    expect(c(-5, -5, 6)).toBe(false);
    expect(c(-5, 3, 1)).toBe(false);
    expect(c(3, -5, 1)).toBe(false);
    expect(capsuleOutsideFrustum(new Float64Array(24), new Float64Array([-5, 0, 0, -5, 0, 0, 1]))).toBe(false); // no camera yet
  });
});

const GUID = 0x80000001;

function body(x: number, over: Partial<{ setupId: number; itemType: number; objectDescFlags: number; guid: number; cellId: number }> = {}): FeedObject {
  const record = Object.assign(new ObjectRecord(), { geometry: true, drawn: true, cellId: over.cellId ?? 0 });
  record.pos[0] = x;
  return { guid: GUID, setupId: BODY, itemType: ItemType.Creature, objectDescFlags: 0, record, physicsState: 0, ...over } as unknown as FeedObject;
}

interface RigOpts { shadow?: Partial<OffCameraHost['shadow']>; world?: Map<number, FeedObject>; noManager?: boolean; sources?: Partial<ObjectFeedSources> }

/** The game's feed (`createGameObjectFeed`) over the real band. */
function feedRig(obj: FeedObject | null, opts: RigOpts = {}) {
  setOffCameraPoseOverride(true);
  const { so } = band();
  const poses: Array<{ h: number; x: number }> = [], hides: number[] = [];
  const setPose = so.setPose.bind(so), hide = so.hide.bind(so);
  so.setPose = (h, entry, frames, cells, n) => { poses.push({ h, x: entry[12] }); return setPose(h, entry, frames, cells, n); };
  so.hide = (h, leave) => { hides.push(h); return hide(h, leave); };
  so.isFiled = () => true; // the rig has no landblocks to file into
  const view = { frustum: SEES_PLUS_X as ArrayLike<number> };
  const anim: { from: PoseFrame[]; to: PoseFrame[] } = { from: [], to: [] };
  const shadow = { valid: false, map: new Float64Array(16), charAnchored: true, wholeObjects: true, ...opts.shadow };
  const manager = { partFrameEndsOf: (_g: number, out: PoseEnds) => { out.from = anim.from as unknown as Frame[]; out.to = anim.to as unknown as Frame[]; } };
  const world = opts.world ?? new Map(obj ? [[obj.guid, obj]] : []);
  const feed = createGameObjectFeed(
    { objects: () => world, frames: () => null, ...opts.sources },
    { frustum: () => view.frustum, shadow, objects: () => (opts.noManager ? null : manager) },
  );
  feed.attach(so as unknown as Acgl2ObjectTarget);
  let frame = 0;
  const run = (n = 1): void => { for (let i = 0; i < n; i++) feed.update(++frame, objectKnobsFromSearch('')); };
  return { view, so, feed, poses, hides, anim, shadow, run, x: (v: number) => { obj!.record!.pos[0] = v; } };
}

/** Poses over three frames: 1 = posed once then skipped, 3 = never skipped. */
const posesAt = (x: number, opts: RigOpts = {}, over: Parameters<typeof body>[1] = {}): number => {
  const r = feedRig(body(x, over), opts);
  r.run(3);
  return r.poses.length;
};

describe('off-camera limb posing', () => {
  it('poses on the first frame, then hides once and stops posing while off camera', () => {
    const r = feedRig(body(-50));
    r.run(6);
    expect(r.poses.length).toBe(1);
    expect(r.hides.length).toBe(1);
    expect(r.feed.handleOf(GUID)).toBeGreaterThanOrEqual(0);
    expect(r.feed.counts.faults ?? 0).toBe(0);
  });

  it('a camera turn that reveals it poses it that same frame at its current place', () => {
    const r = feedRig(body(-50));
    r.run(2);
    r.x(-60); r.run(1);
    r.view.frustum = SEES_MINUS_X; r.run(1);
    expect(r.poses.length).toBe(2);
    expect(r.poses[1].x).toBe(-60);
  });

  it('the body margin, at its edge, around an off-centre mesh', () => {
    expect(OFF_CAMERA_BODY_MARGIN_M).toBe(2);
    expect(posesAt(-6.4)).toBe(3);
    expect(posesAt(-6.6)).toBe(1);
  });

  it('an animation that carries a part far out keeps the body posed', () => {
    const r = feedRig(body(-20));
    r.run(2);
    expect(r.poses.length).toBe(1);
    r.anim.from = [fr(0, 0, 0), fr(0, 0, 1)]; r.anim.to = [fr(0, 0, 0), fr(0, 0, 20)]; // reach 23.5
    r.run(2);
    expect(r.poses.length).toBe(3);
  });

  it('a long held item just outside a plane keeps its holder posed', () => {
    const run = (x: number): number => {
      const root = new TestNode();
      const part = new TestNode(); part.name = 'part_0'; root.add(part);
      const record = recordFromRoot(root, 0xa9b40001);
      record.pos[0] = x;
      const copy = new TestNode(); copy.name = 'wielded_1'; copy.userData.wieldedGuid = 0x90000001;
      hangCopy(part, copy);
      const holder = { guid: GUID, setupId: BODY, itemType: ItemType.Creature, objectDescFlags: 0, record, physicsState: 0 } as unknown as FeedObject;
      const item = { guid: 0x90000001, setupId: SWORD, itemType: 0x1, objectDescFlags: 0, wielderId: GUID, physicsState: 0, physics: { scale: 1 } } as unknown as FeedObject;
      const r = feedRig(null, { world: new Map([[GUID, holder], [item.guid, item]]) });
      r.run(3);
      expect(r.feed.counts.copies).toBe(1);
      return r.poses.length;
    };
    expect(run(-10.4)).toBe(3); // reach 8.5 + 2
    expect(run(-10.6)).toBe(1);
  });

  it('the shadow\'s length holds the body\'s height, the margin and the slack, at its edge', () => {
    const map = new Float64Array(16);
    map[2] = Math.SQRT1_2; map[6] = -Math.SQRT1_2; // toward the sun: (-1, 1, 0) / root 2, so the shadow runs toward +x
    // end = x + (4.5 + 2 + 2); outside when end < -6.5
    expect(posesAt(-14.9, { shadow: { valid: true, map } })).toBe(3);
    expect(posesAt(-15.1, { shadow: { valid: true, map } })).toBe(1);
    expect(posesAt(-14.9, { shadow: { valid: false, map } })).toBe(1);
  });

  it('keeps a body posed whose shadow the pass would still draw on lower ground, however small its pose or scale', () => {
    // Sun overhead (the map's sun axis is -y), and a camera that sees only what lies 20 m or more below the body's origin.
    const map = new Float64Array(16);
    map[6] = -1;
    const below = (d: number): Float64Array => new Float64Array([0, -1, 0, -d, ...Array.from({ length: 5 }, () => [0, 0, 0, 1]).flat()]);
    /** draw/ShadowPass.ts's anchored on-screen rule, from its own constants and the band's own radius. */
    const passDraws = (rad: number, cf: Float64Array, sunY = 1): boolean => {
      const len = (rad + SHADOW_COVER_SLACK_M) / Math.max(sunY, SHADOW_COVER_MIN_SUN_Y), ey = -sunY * len; // `objH` is `objRad`
      for (let k = 0; k < 24; k += 4) if (cf[k + 3] < -rad && cf[k + 1] * ey + cf[k + 3] < -rad) return false; // the origin is at (0, 0, 0)
      return true;
    };
    for (const [objScale, folded] of [[1, true], [0.5, false]] as const) {
      const posesBelow = (d: number): number => {
        const obj = body(0, { setupId: TALL });
        obj.record!.objScale = objScale;
        const r = feedRig(obj, { shadow: { valid: true, map } });
        r.view.frustum = below(d);
        if (folded) { r.anim.from = [fr(0, 0, 0), fr(0, 0, 0)]; r.anim.to = r.anim.from; }
        r.run(3);
        const h = r.poses[0].h;
        const rad = (r.so as unknown as { dyn: { w: { objRad: Float32Array }; slotOfHandle(h: number): number; objFirst: Int32Array } }).dyn;
        expect(passDraws(rad.w.objRad[rad.objFirst[rad.slotOfHandle(h)]], below(d))).toBe(d <= 20);
        return r.poses.length;
      };
      expect(posesBelow(20)).toBe(3);
      expect(posesBelow(40)).toBe(1); // the control: past both rules it is skipped
    }
  });

  it('skips nothing while the shadow has no character anchor or is not cast by whole objects', () => {
    expect(posesAt(-500, { shadow: { valid: true, charAnchored: false } })).toBe(3);
    expect(posesAt(-500, { shadow: { valid: true, wholeObjects: false } })).toBe(3);
    expect(posesAt(-500, { shadow: { valid: true } })).toBe(1);
    expect(posesAt(-500, { shadow: { valid: false, charAnchored: false } })).toBe(1);
  });

  it('skips creatures and players only, and counts the fixtures it posed instead', () => {
    offCameraPoseStats.fixtures = 0;
    expect(posesAt(-50, {}, { itemType: ItemType.Misc })).toBe(3);
    expect(offCameraPoseStats.fixtures).toBe(2);
    expect(posesAt(-50, {}, { itemType: 0, objectDescFlags: ObjectDescriptionFlag.Player })).toBe(1);
    expect(posesAt(-50)).toBe(1);
  });

  it('never skips the local player', () => {
    const me = body(-50, { guid: 0x50000001, objectDescFlags: ObjectDescriptionFlag.Player });
    const player = { guid: me.guid, obj: me, frames: null, record: me.record!, heldItem: () => undefined };
    const r = feedRig(null, { sources: { player: () => player } });
    r.run(4);
    expect(r.poses.length).toBe(4);
    expect(r.hides.length).toBe(0);
  });

  it('poses a body that walked indoors while it was skipped', () => {
    const obj = body(-50), r = feedRig(obj);
    r.run(3);
    expect(r.poses.length).toBe(1);
    obj.record!.cellId = 0xa9b40105 | 0; r.run(1);
    expect(r.poses.length).toBe(2);
    r.run(2);
    expect(r.poses.length).toBe(4);
  });

  it('a new look while skipped is a new layer object: posed once, then measured by its own reach', () => {
    const obj = body(-12), r = feedRig(obj);
    r.run(3);
    expect(r.poses.length).toBe(1);
    (obj as { setupId: number }).setupId = TALL; // reach 12.5: still seen from here
    r.run(3);
    expect(r.poses.length).toBe(4);
    expect(r.poses[1].h).not.toBe(r.poses[0].h);
    r.x(-50); r.run(1);
    (obj as { setupId: number }).setupId = BODY;
    r.run(3);
    expect(r.poses.length).toBe(5); // the rebuilt object is posed once although it is off camera
  });

  it('a body taken out of the layer and back while skipped is posed once again', () => {
    const obj = body(-50), r = feedRig(obj);
    r.run(3);
    (obj as { lostCell?: boolean }).lostCell = true; r.run(1);
    (obj as { lostCell?: boolean }).lostCell = false; r.run(3);
    expect(r.poses.length).toBe(2);
    expect(r.hides.length).toBeGreaterThanOrEqual(3);
  });

  it('a body that faulted while skipped is posed once when it is built again', () => {
    const r = feedRig(body(-50));
    r.run(3);
    const bounds = r.so.offCameraBounds.bind(r.so);
    r.so.offCameraBounds = () => { r.so.offCameraBounds = bounds; throw new Error('once'); };
    r.run(600); // past the backoff
    expect(r.poses.length).toBe(2);
    expect(r.poses[1].h).not.toBe(r.poses[0].h);
  });

  it('never skips a lit body, or one whose state or scale changed this frame', () => {
    const lit = feedRig(body(-50));
    lit.run(1);
    (lit.so as unknown as { lookup(h: number): { glow: unknown } }).lookup(lit.poses[0].h).glow = new Float64Array(8);
    lit.run(2);
    expect(lit.poses.length).toBe(3);
    const obj = body(-50), r = feedRig(obj);
    r.run(2);
    (obj as { physicsState: number }).physicsState = PhysicsState.Ethereal; r.run(1);
    expect(r.poses.length).toBe(2);
    r.run(1);
    expect(r.poses.length).toBe(2);
    obj.record!.objScale = 1.5; r.run(1);
    expect(r.poses.length).toBe(3);
  });

  it('a skipped body still counts as present: the frame stamp advances and the counts name it off camera', () => {
    const obj = body(-50), r = feedRig(obj);
    r.run(3);
    expect(r.feed.drewRecord(obj.record!)).toBe(true);
    expect(r.feed.isDrawn(obj.guid)).toBe(true);
    expect(r.feed.counts.offCamera).toBe(1);
    r.view.frustum = SEES_MINUS_X; r.run(1);
    expect(r.feed.counts.offCamera).toBe(0);
    expect(r.feed.counts.drawn).toBe(1);
  });

  it('shadows turned on or off take effect on the same frame', () => {
    const map = new Float64Array(16);
    map[2] = Math.SQRT1_2; map[6] = -Math.SQRT1_2;
    const r = feedRig(body(-12), { shadow: { map } });
    r.run(3);
    expect(r.poses.length).toBe(1);
    r.shadow.valid = true; r.run(1);
    expect(r.poses.length).toBe(2);
    r.shadow.valid = false; r.run(1);
    expect(r.poses.length).toBe(2);
  });

  it('poses every frame when switched off, or before the server object manager exists', () => {
    expect(posesAt(-50, { noManager: true })).toBe(3);
    const r = feedRig(body(-50));
    setOffCameraPoseOverride(false);
    r.run(4);
    expect(r.poses.length).toBe(4);
    expect(r.hides.length).toBe(0);
  });

  it('a feed given no pose ends skips nothing', () => {
    setOffCameraPoseOverride(true);
    const obj = body(-50);
    const feed = new Acgl2ObjectFeed({ objects: () => new Map([[obj.guid, obj]]), frames: () => null, offCamera: () => { throw new Error('not asked'); } });
    const { so } = band();
    so.isFiled = () => true;
    feed.attach(so as unknown as Acgl2ObjectTarget);
    feed.update(1, objectKnobsFromSearch(''));
    feed.update(2, objectKnobsFromSearch(''));
    expect(feed.counts.offCamera).toBe(0);
  });

  it('keeps the shadow pass\'s constants', () => {
    expect([OFF_CAMERA_SHADOW_SLACK_M, OFF_CAMERA_MIN_SUN_Y]).toEqual([SHADOW_COVER_SLACK_M, SHADOW_COVER_MIN_SUN_Y]);
  });
});
