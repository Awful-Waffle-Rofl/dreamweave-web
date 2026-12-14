/**
 * C3-sc: a DAT static's or scenery's script anchor rides an ObjectRecord (world/StaticAnchorRecords), not a three node.
 *
 * - The frame an emitter on the anchor reads (root, then each part) is the one the OLD three read gave (`ANCHOR_CASES`: `matrixWorld.decompose` of a `part_N` node under a
 *   rotated, scaled anchor, from a scratch script outside tests/), whether the part frames come from the Setup's rest placement at `link` or from the anchor's `part_N`
 *   children at `sync` (a spinning or animated static).
 * - Release: `unlink` ends an emitter riding the record (the epoch moves) and gives the record back; `clear` frees every record; the store is private, so the server objects'
 *   feed never sees an anchor.
 * - The per-frame `sync` allocates nothing (allocation probe with its positive control).
 * - `shellBoundsOf`, the building footprint now taken from the collision parts, equals the old pooled exterior's box (`SHELL_GOLDEN`).
 * This file imports no three.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { StaticAnchorRecords, type AnchorNode, type AnchorSetup } from '../packages/renderer/src/world/StaticAnchorRecords.js';
import { NO_PART, makeRecordEmitterFrameSource } from '../packages/renderer/src/effects/RecordEmitterFrame.js';
import { linkedRecord, setStaticPartFramePublisher } from '../packages/renderer/src/models/PartRecordLink.js';
import { shellBoundsOf } from '../packages/renderer/src/world/LandblockObjectStreamer.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { ANCHOR_CASES, ANCHOR_REST, ANCHOR_SETUP_SCALE, SHELL_GOLDEN } from './_harness/staticAnchorGolden.js';

const EPS = 1e-9;
afterEach(() => setStaticPartFramePublisher(null));

interface MutableNode extends AnchorNode {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
  scale: { x: number };
  children: MutableNode[];
  name: string;
}
const node = (name: string, pos: number[], quat: number[], scale = 1): MutableNode => ({
  name, position: { x: pos[0], y: pos[1], z: pos[2] }, quaternion: { x: quat[0], y: quat[1], z: quat[2], w: quat[3] }, scale: { x: scale }, children: [],
});
/** A Setup whose Resting placement is ANCHOR_REST (the one the goldens were computed from). */
const SETUP = {
  parts: [0x01000001, 0x01000002, 0x01000003, 0x01000004],
  placementFrames: new Map([[0x65, { frames: ANCHOR_REST.map((f) => ({ origin: { ...f.origin }, orientation: { ...f.orientation } })) }]]),
  defaultScale: ANCHOR_SETUP_SCALE.map((s) => ({ ...s })),
  parentIndex: [],
} as unknown as AnchorSetup;

const P = () => ({ x: 0, y: 0, z: 0 });
const Q = () => ({ x: 0, y: 0, z: 0, w: 1 });
const near = (a: number, b: number, what: string): void => { expect(Math.abs(a - b), what).toBeLessThan(EPS); };
function expectSameRotation(a: { x: number; y: number; z: number; w: number }, b: number[], what: string): void {
  const dot = a.x * b[0] + a.y * b[1] + a.z * b[2] + a.w * b[3];
  expect(Math.abs(Math.abs(dot) - 1), what).toBeLessThan(EPS);
}
function anchorFor(c: (typeof ANCHOR_CASES)[number]): MutableNode {
  return node('static_script_1', c.root.pos, c.root.quat, c.root.scale);
}
/** The anchor's `part_N` children as StaticAnimationDriver / applyPartTransforms leaves them (Y-up: position (x, z, y), orientation (-x, -z, -y, w)). */
function addPartNodes(a: MutableNode): void {
  ANCHOR_REST.forEach((f, i) => {
    if (i === 0) return; // an identity rest frame has no node (recordAnchorParts elides it)
    a.children.push(node(`part_${i}`, [f.origin.x, f.origin.z, f.origin.y], [-f.orientation.x, -f.orientation.z, -f.orientation.y, f.orientation.w]));
  });
}
function expectGolden(rec: NonNullable<ReturnType<StaticAnchorRecords['recordOf']>>, c: (typeof ANCHOR_CASES)[number], what: string, unwritten = -1): void {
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
    it(`link: rest frames from the Setup, root ${c.root.pos[0]} scale ${c.root.scale}`, () => {
      const records = new StaticAnchorRecords();
      const a = anchorFor(c);
      const rec = records.link(a, SETUP);
      expect(linkedRecord(a)).toBe(rec);
      expect(records.recordOf(a)).toBe(rec);
      expectGolden(rec, c, 'link');
    });
    it(`sync: part frames from the anchor's part_N children (an emitter on a part), root ${c.root.pos[0]} scale ${c.root.scale}`, () => {
      const records = new StaticAnchorRecords();
      const a = anchorFor(c);
      addPartNodes(a);
      const rec = records.link(a, null); // no Setup frames: the nodes are the only source
      rec.wantPartFrames = 1;
      records.sync();
      expectGolden(rec, c, 'sync', 0);
    });
  }

  it('a root that moves after link (a looping static\'s spin, a ScaleHook) reaches the record at the next sync, and the part frames follow the new root', () => {
    const records = new StaticAnchorRecords();
    const c = ANCHOR_CASES[1];
    const a = anchorFor(c);
    const rec = records.link(a, SETUP);
    a.position.x += 4; a.scale.x = 2; a.quaternion.x = 0; a.quaternion.y = 0; a.quaternion.z = 0; a.quaternion.w = 1;
    expect(rec.pos[0]).toBe(c.root.pos[0]); // not before the sync
    records.sync();
    expect(rec.pos[0]).toBe(c.root.pos[0] + 4);
    expect(rec.objScale).toBe(2);
    const p = P(), q = Q();
    rec.partWorldFrameInto(1, p, q);
    // identity root rotation, scale 2: the part's local (x, z, y) offset, scaled
    near(p.x, c.root.pos[0] + 4 + 2 * ANCHOR_REST[1].origin.x, 'part 1 x');
    near(p.y, c.root.pos[1] + 2 * ANCHOR_REST[1].origin.z, 'part 1 y');
  });

  it('part frames are read off the nodes only while an emitter claims them (wantPartFrames), and a part with no node keeps its rest frame', () => {
    const records = new StaticAnchorRecords();
    const a = node('static_script_2', [0, 0, 0], [0, 0, 0, 1]);
    addPartNodes(a);
    const rec = records.link(a, SETUP);
    a.children[0].position.y = 99; // part_1 moved by an animation step
    records.sync();
    const p = P(), q = Q();
    rec.partWorldFrameInto(1, p, q);
    near(p.y, ANCHOR_REST[1].origin.z, 'unclaimed: still the rest frame');
    rec.wantPartFrames = 1;
    records.sync();
    rec.partWorldFrameInto(1, p, q);
    near(p.y, 99, 'claimed: the animated frame');
    rec.partWorldFrameInto(0, p, q); // identity rest part: no node, the rest frame
    near(p.y, 0, 'part 0 on the root');
  });

  it('an emitter that starts on a part gets this frame\'s part frames at once, through the publisher (not one frame late)', () => {
    const records = new StaticAnchorRecords();
    records.installPublisher();
    const a = node('static_script_3', [10, 20, 30], [0, 0, 0, 1]);
    addPartNodes(a);
    const rec = records.link(a, null);
    expect(rec.partFrameSet[1] ?? 0).toBe(0);
    const src = makeRecordEmitterFrameSource(a, rec, { x: 0, y: 0, z: 0 }, 1);
    expect(rec.wantPartFrames).toBe(1);
    const p = P(), q = Q();
    expect(src.getFrame(p, q)).toBe(true);
    near(p.x, 10 + ANCHOR_REST[1].origin.x, 'x');
    near(p.y, 20 + ANCHOR_REST[1].origin.z, 'y');
    src.release!();
    expect(rec.wantPartFrames).toBe(0);
  });
});

describe('release', () => {
  it('unlink ends an emitter riding the record, unlinks the anchor and hands the record back; linking twice gives one record', () => {
    const records = new StaticAnchorRecords();
    const a = node('static_script_4', [1, 2, 3], [0, 0, 0, 1]);
    const rec = records.link(a, SETUP);
    expect(records.link(a, SETUP)).toBe(rec);
    expect(records.size).toBe(1);
    const root = makeRecordEmitterFrameSource(a, rec, { x: 0, y: 0, z: 0 }, NO_PART);
    const p = P(), q = Q();
    expect(root.getFrame(p, q)).toBe(true);
    expect(records.unlink(a)).toBe(true);
    expect(root.getFrame(p, q)).toBe(false); // the epoch moved: the emitter ends instead of riding a recycled record
    expect(linkedRecord(a)).toBeUndefined();
    expect(records.recordOf(a)).toBeUndefined();
    expect(records.size).toBe(0);
    expect(records.store.size).toBe(0);
    expect(records.unlink(a)).toBe(false);
  });

  it('a recycled record is not written by the anchor that left it', () => {
    const records = new StaticAnchorRecords();
    const a = node('static_script_5', [1, 2, 3], [0, 0, 0, 1]);
    records.link(a, null);
    records.unlink(a);
    const b = node('static_script_6', [7, 8, 9], [0, 0, 0, 1]);
    const recB = records.link(b, null);
    a.position.x = 555;
    records.sync();
    expect(recB.pos[0]).toBe(7);
  });

  it('unlinking one of several keeps the others linked and synced', () => {
    const records = new StaticAnchorRecords();
    const ns = [1, 2, 3].map((i) => node(`static_script_${i}`, [i, 0, 0], [0, 0, 0, 1]));
    const recs = ns.map((n) => records.link(n, null));
    records.unlink(ns[0]);
    ns[1].position.x = 20; ns[2].position.x = 30;
    records.sync();
    expect(recs[1].pos[0]).toBe(20);
    expect(recs[2].pos[0]).toBe(30);
    expect(records.size).toBe(2);
  });

  it('clear frees every record and unlinks every anchor', () => {
    const records = new StaticAnchorRecords();
    const ns = [1, 2, 3].map((i) => node(`static_script_${i}`, [i, 0, 0], [0, 0, 0, 1]));
    ns.forEach((n) => records.link(n, SETUP));
    records.clear();
    expect(records.size).toBe(0);
    expect(records.store.size).toBe(0);
    for (const n of ns) expect(linkedRecord(n)).toBeUndefined();
  });
});

describe('the per-frame sync', () => {
  it('allocates nothing, with a part emitter claiming frames on every anchor (allocation probe with its positive control)', () => {
    const records = new StaticAnchorRecords();
    for (let i = 0; i < 40; i++) {
      const a = node(`static_script_${i}`, [i, 0, 0], [0, 0, 0, 1]);
      addPartNodes(a);
      records.link(a, SETUP).wantPartFrames = i % 2;
    }
    const r = allocPerFrame(() => records.sync(), {});
    expect(r.bytesPerFrame, describeAlloc(r)).toBeLessThanOrEqual(r.noiseFloor + 0.5);
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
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
