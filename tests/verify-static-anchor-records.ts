/**
 * C3-sc: a DAT static's or scenery's script anchor rides an ObjectRecord (world/StaticAnchorRecords), not a three node.
 *
 * C13c: the anchor is the record and nothing else: there is no node to link, copy from or sync (`link`/`unlink`/`sync`/`recordOf` are gone).
 * - The frame an emitter on the anchor reads (root, then each part) is the one the OLD three read gave (`ANCHOR_CASES`: `matrixWorld.decompose` of a `part_N` node under a
 *   rotated, scaled anchor, from a scratch script outside tests/), from the Setup's rest placement at `make`. (C3-z: the animated part frames are written by the
 *   StaticAnimationDriver, tests/verify-static-animation-driver.ts; no `part_N` node is read.)
 * - A node-less record (`acquirePlain`: a static that only animates) carries the pose and the rest frames and is handed back by `releasePlain`.
 * - Release: `release` ends an emitter riding the record (the epoch moves), clears the static mark and gives the record back; `clear` frees every record; the store is private, so the server objects'
 *   feed never sees an anchor.
 * - `shellBoundsOf`, the building footprint now taken from the collision parts, equals the old pooled exterior's box (`SHELL_GOLDEN`).
 * This file imports no three.
 */
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { afterEach, describe, expect, it } from 'vitest';
import { StaticAnchorRecords, type AnchorSetup, type StaticAnchorSpec } from '../packages/renderer/src/world/StaticAnchorRecords.js';
import { isStaticAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';
import { NO_PART, makeRecordEmitterFrameSource } from '../packages/renderer/src/effects/RecordEmitterFrame.js';
import { setStaticPartFramePublisher } from '../packages/renderer/src/models/PartRecordLink.js';
import { shellBoundsOf } from '../packages/renderer/src/world/LandblockObjectStreamer.js';
import { ANCHOR_CASES, ANCHOR_REST, ANCHOR_SETUP_SCALE, SHELL_GOLDEN } from './_harness/staticAnchorGolden.js';

const EPS = 1e-9;
afterEach(() => setStaticPartFramePublisher(null));

const spec = (name: string, pos: number[], quat: number[], scale = 1, setup: AnchorSetup | null = SETUP_REF.current): StaticAnchorSpec =>
  ({ name, setupId: 0x02000001, scriptId: 0x33000001, setup, pose: [pos[0], pos[1], pos[2], quat[0], quat[1], quat[2], quat[3], scale] });
/** Holds SETUP for `spec`'s default (SETUP is declared below). */
const SETUP_REF: { current: AnchorSetup | null } = { current: null };
/** A Setup whose Resting placement is ANCHOR_REST (the one the goldens were computed from). */
const SETUP = {
  parts: [0x01000001, 0x01000002, 0x01000003, 0x01000004],
  placementFrames: new Map([[0x65, { frames: ANCHOR_REST.map((f) => ({ origin: { ...f.origin }, orientation: { ...f.orientation } })) }]]),
  defaultScale: ANCHOR_SETUP_SCALE.map((s) => ({ ...s })),
  parentIndex: [],
} as unknown as AnchorSetup;
SETUP_REF.current = SETUP;

const P = () => ({ x: 0, y: 0, z: 0 });
const Q = () => ({ x: 0, y: 0, z: 0, w: 1 });
const near = (a: number, b: number, what: string): void => { expect(Math.abs(a - b), what).toBeLessThan(EPS); };
function expectSameRotation(a: { x: number; y: number; z: number; w: number }, b: number[], what: string): void {
  const dot = a.x * b[0] + a.y * b[1] + a.z * b[2] + a.w * b[3];
  expect(Math.abs(Math.abs(dot) - 1), what).toBeLessThan(EPS);
}
const specFor = (c: (typeof ANCHOR_CASES)[number]): StaticAnchorSpec => spec('static_script_1', c.root.pos, c.root.quat, c.root.scale);
function expectGolden(rec: ObjectRecord, c: (typeof ANCHOR_CASES)[number], what: string, unwritten = -1): void {
  for (let i = 0; i < c.parts.length; i++) {
    const p = P(), q = Q();
    // an unwritten slot answers the root's own frame (false): part 0 has an identity rest frame, so the node path had no node for it either
    expect(rec.partWorldFrameInto(i, p, q), `${what} part ${i} written`).toBe(i !== unwritten);
    near(p.x, c.parts[i].pos[0], `${what} part ${i} x`); near(p.y, c.parts[i].pos[1], `${what} part ${i} y`); near(p.z, c.parts[i].pos[2], `${what} part ${i} z`);
    expectSameRotation(q, c.parts[i].quat, `${what} part ${i} rotation`);
  }
}

describe('an anchor record gives the frame the old node read gave', () => {
  for (const c of ANCHOR_CASES) {
    it(`make: rest frames from the Setup, root ${c.root.pos[0]} scale ${c.root.scale}`, () => {
      const records = new StaticAnchorRecords();
      const a = records.make(specFor(c));
      expect(records.anchorOf(a.rec)).toBe(a);
      expect(isStaticAnchor(a.rec)).toBe(true);
      expect(a.rec.objScale).toBe(c.root.scale);
      expectGolden(a.rec, c, 'make');
    });
  }

  it('an emitter that starts on a part reads the part\'s rest frame at once, through the publisher', () => {
    const records = new StaticAnchorRecords();
    let published = 0;
    records.installPublisher(() => { published++; });
    const a = records.make(spec('static_script_3', [10, 20, 30], [0, 0, 0, 1]));
    const src = makeRecordEmitterFrameSource(undefined, a.rec, { x: 0, y: 0, z: 0 }, 1, false);
    expect(a.rec.wantPartFrames).toBe(1);
    expect(published).toBe(1); // the animation step's publish ran for this anchor (and only for a record of this store)
    const p = P(), q = Q();
    expect(src.getFrame(p, q)).toBe(true);
    near(p.x, 10 + ANCHOR_REST[1].origin.x, 'x');
    near(p.y, 20 + ANCHOR_REST[1].origin.z, 'y');
    src.release!();
    expect(a.rec.wantPartFrames).toBe(0);
  });

  it('the cell flags of an anchor never say land cell: it answered false when it was a node with no LAND_CELL_KEY, and a record outdoors would say true', () => {
    const records = new StaticAnchorRecords();
    const a = records.make(spec('static_script_9', [1, 2, 3], [0, 0, 0, 1]));
    const keep = makeRecordEmitterFrameSource(undefined, a.rec, { x: 0, y: 0, z: 0 }, NO_PART, false);
    const follow = makeRecordEmitterFrameSource(undefined, a.rec, { x: 0, y: 0, z: 0 }, NO_PART);
    expect(a.rec.inCell).toBe(false);
    expect(keep.inLandCell!()).toBe(false);
    expect(follow.inLandCell!()).toBe(true); // what any other node-less owner says: the control, so the override is what makes the first false
    expect(keep.ownerCell!()).toBe(0);
    expect(keep.inCell!()).toBe(false);
  });
});

describe('a node-less record (acquirePlain)', () => {
  const POSE = [3, 4, 5, 0, 0, 0, 1, 2];
  it('carries the pose, the scale and the Setup\'s rest frames, and is not an anchor entry', () => {
    const records = new StaticAnchorRecords();
    const rec = records.acquirePlain(POSE, SETUP);
    expect([rec.pos[0], rec.pos[1], rec.pos[2], rec.objScale]).toEqual([3, 4, 5, 2]);
    expect([rec.quat[0], rec.quat[1], rec.quat[2], rec.quat[3]]).toEqual([0, 0, 0, 1]);
    const p = P(), q = Q();
    expect(rec.partWorldFrameInto(1, p, q)).toBe(true);
    near(p.x, 3 + 2 * ANCHOR_REST[1].origin.x, 'part 1 x');
    near(p.y, 4 + 2 * ANCHOR_REST[1].origin.z, 'part 1 y');
    expect(records.plainSize).toBe(1);
    expect(records.size).toBe(0);
    expect(records.store.size).toBe(1);
  });
  it('is private to the store, and without a Setup it carries the root only', () => {
    const records = new StaticAnchorRecords();
    const rec = records.acquirePlain(POSE, null);
    expect(rec.partWorldFrameInto(1, P(), Q())).toBe(false);
    expect(records.store.size).toBe(1);
  });
  it('releasePlain hands the record back (the epoch moves, an emitter on it ends); a second release or a foreign record is refused', () => {
    const records = new StaticAnchorRecords();
    const rec = records.acquirePlain(POSE, SETUP);
    const src = makeRecordEmitterFrameSource(undefined, rec, { x: 0, y: 0, z: 0 }, NO_PART);
    const p = P(), q = Q();
    expect(src.getFrame(p, q)).toBe(true);
    expect(records.releasePlain(rec)).toBe(true);
    expect(src.getFrame(p, q)).toBe(false);
    expect(records.plainSize).toBe(0);
    expect(records.store.size).toBe(0);
    expect(records.releasePlain(rec)).toBe(false);
  });
  it('clear frees plain records too', () => {
    const records = new StaticAnchorRecords();
    records.acquirePlain(POSE, SETUP); records.acquirePlain(POSE, null);
    records.clear();
    expect(records.plainSize).toBe(0);
    expect(records.store.size).toBe(0);
  });
});

describe('release', () => {
  it('release ends an emitter riding the record, clears the static mark and hands the record back; a second release is refused', () => {
    const records = new StaticAnchorRecords();
    const a = records.make(spec('static_script_4', [1, 2, 3], [0, 0, 0, 1]));
    expect(records.size).toBe(1);
    const root = makeRecordEmitterFrameSource(undefined, a.rec, { x: 0, y: 0, z: 0 }, NO_PART, false);
    const p = P(), q = Q();
    expect(root.getFrame(p, q)).toBe(true);
    expect(records.release(a)).toBe(true);
    expect(a.live).toBe(false);
    expect(root.getFrame(p, q)).toBe(false); // the epoch moved: the emitter ends instead of riding a recycled record
    expect(isStaticAnchor(a.rec)).toBe(false);
    expect(records.anchorOf(a.rec)).toBeUndefined();
    expect(records.size).toBe(0);
    expect(records.store.size).toBe(0);
    expect(records.release(a)).toBe(false);
  });

  it('a recycled record carries no static mark into its next life', () => {
    const records = new StaticAnchorRecords();
    const a = records.make(spec('static_script_5', [1, 2, 3], [0, 0, 0, 1], 1, null));
    const rec = a.rec;
    records.release(a);
    const b = records.make(spec('static_script_6', [7, 8, 9], [0, 0, 0, 1], 1, null));
    expect(b.rec).toBe(rec); // the pool hands the same instance back
    expect(b.rec.pos[0]).toBe(7);
    records.release(b);
    expect(isStaticAnchor(rec)).toBe(false);
  });

  it('releasing one of several keeps the others held and findable', () => {
    const records = new StaticAnchorRecords();
    const as = [1, 2, 3].map((i) => records.make(spec(`static_script_${i}`, [i, 0, 0], [0, 0, 0, 1], 1, null)));
    records.release(as[0]);
    expect(records.size).toBe(2);
    expect(records.anchorOf(as[1].rec)).toBe(as[1]);
    expect(records.anchorOf(as[2].rec)).toBe(as[2]);
    records.release(as[1]); // the swap-remove kept the indices current: the last one is still releasable by index
    expect(records.release(as[2])).toBe(true);
    expect(records.size).toBe(0);
  });

  it('clear frees every record and clears every mark', () => {
    const records = new StaticAnchorRecords();
    const as = [1, 2, 3].map((i) => records.make(spec(`static_script_${i}`, [i, 0, 0], [0, 0, 0, 1])));
    records.clear();
    expect(records.size).toBe(0);
    expect(records.store.size).toBe(0);
    for (const a of as) { expect(isStaticAnchor(a.rec)).toBe(false); expect(a.live).toBe(false); }
  });
});

describe('shellBoundsOf: a building\'s footprint from its collision parts', () => {
  const f64 = (e: number[]): Float64Array => Float64Array.from(e);
  it('equals the old pooled exterior\'s box: each part\'s geometry box through its world matrix, joined', () => {
    const parts = SHELL_GOLDEN.geoms.map((g, i) => ({ positions: Float32Array.from(g.pos), indices: Uint32Array.from(g.idx), world: f64(SHELL_GOLDEN.worlds[i]) }));
    const box = shellBoundsOf(parts as never)!;
    for (let k = 0; k < 3; k++) {
      near([box.min.x, box.min.y, box.min.z][k], SHELL_GOLDEN.min[k], `min ${k}`);
      near([box.max.x, box.max.y, box.max.z][k], SHELL_GOLDEN.max[k], `max ${k}`);
    }
  });
  it('an unindexed part reads every vertex; no part and no vertex give null (no footprint)', () => {
    const w = f64([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1]);
    const box = shellBoundsOf([{ positions: Float32Array.from([0, 0, 0, 1, 2, 3]), indices: null, world: w }] as never)!;
    expect([box.min.x, box.max.x, box.max.y, box.max.z]).toEqual([5, 6, 2, 3]);
    expect(shellBoundsOf([])).toBeNull();
    expect(shellBoundsOf([{ positions: new Float32Array(0), indices: null, world: w }] as never)).toBeNull();
  });
});
