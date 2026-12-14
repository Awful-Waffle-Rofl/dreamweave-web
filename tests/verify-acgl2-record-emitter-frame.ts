/**
 * C5b: an emitter on a server object reads its parent frame from the object's record, not from a three node.
 *
 * - The part frames the animation step writes (`writePartFrames`) compose with the record's root pose (`partWorldFrameInto`) to the frames the OLD three read gave
 *   (`GOLDEN_CASES`: `matrixWorld.decompose` of a part node under a rotated, scaled root, at four animation times).
 * - They are the frame acgl2 DRAWS: the same part composed the way the band does (entry x diag(objScale), then `acFrameMatrixInto` of the frame with the Setup scale)
 *   has the translation and rotation the emitter reads, for an animating part, in the same frame (no lag: the root pose and the animation frame are the same inputs).
 * - The frame source: root and part emitters, the unwritten-slot fallback, a pooled record ends the emitter, the part-frame claim (`wantPartFrames`) is taken for a part
 *   emitter only and given back once, and the publisher is asked at creation.
 * This file imports no three.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ObjectRecord, ObjectRecordStore } from '@ac/world-geom/records/objectRecord.js';
import { acFrameMatrixInto, mul4Into } from '@ac/world-geom';
import { writePartFrames } from '../packages/renderer/src/world/PartFrameWriter.js';
import { NO_PART, makeRecordEmitterFrameSource } from '../packages/renderer/src/effects/RecordEmitterFrame.js';
import { setPartFramePublisher } from '../packages/renderer/src/models/PartRecordLink.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { GOLDEN_CASES, GOLDEN_REST, GOLDEN_SETUP_SCALE } from './_harness/recordEmitterGolden.js';

const EPS = 1e-9;
afterEach(() => setPartFramePublisher(null));

function recordFor(c: (typeof GOLDEN_CASES)[number]): ObjectRecord {
  const r = new ObjectRecord();
  r.pos.set(c.root.pos);
  r.quat.set(c.root.quat);
  r.objScale = c.root.scale;
  return r;
}

const P = () => ({ x: 0, y: 0, z: 0 });
const Q = () => ({ x: 0, y: 0, z: 0, w: 1 });
const near = (a: number, b: number, what: string): void => { expect(Math.abs(a - b), what).toBeLessThan(EPS); };
/** Quaternions double-cover rotations: equal when the dot product is +-1. */
function expectSameRotation(a: { x: number; y: number; z: number; w: number }, b: number[], what: string): void {
  const dot = a.x * b[0] + a.y * b[1] + a.z * b[2] + a.w * b[3];
  expect(Math.abs(Math.abs(dot) - 1), what).toBeLessThan(EPS);
}

describe('part frames in the record match the old three matrixWorld read', () => {
  for (const c of GOLDEN_CASES) {
    it(`root ${c.root.pos[0]} scale ${c.root.scale}, animation time ${c.t}`, () => {
      const rec = recordFor(c);
      writePartFrames(rec, c.frames, GOLDEN_REST, 7);
      expect(rec.partFrameStamp).toBe(7);
      for (let i = 0; i < c.res.length; i++) {
        const p = P(), q = Q();
        expect(rec.partWorldFrameInto(i, p, q), `part ${i} written`).toBe(true);
        near(p.x, c.res[i].pos[0], `part ${i} x`); near(p.y, c.res[i].pos[1], `part ${i} y`); near(p.z, c.res[i].pos[2], `part ${i} z`);
        expectSameRotation(q, c.res[i].quat, `part ${i} rotation`);
      }
    });
  }

  it('a part with no animation frame stands at its rest placement (part 0 in every case)', () => {
    const c = GOLDEN_CASES[0];
    expect(c.frames[0]).toBeNull();
    const rec = recordFor(c);
    writePartFrames(rec, c.frames, GOLDEN_REST, 1);
    const p = P(), q = Q();
    rec.partWorldFrameInto(0, p, q);
    near(p.x, c.res[0].pos[0], 'x'); near(p.y, c.res[0].pos[1], 'y'); near(p.z, c.res[0].pos[2], 'z');
  });
});

describe('the emitter frame is the frame acgl2 draws', () => {
  // acgl2's band: entry = the record's pose with ObjScale multiplied into the rotation columns, part = acFrameMatrixInto(frame, Setup scale), world = entry x part.
  function drawn(rec: ObjectRecord, f: { origin: { x: number; y: number; z: number }; orientation: { x: number; y: number; z: number; w: number } }, scale: { x: number; y: number; z: number }): { pos: number[]; quat: number[] } {
    const p = rec.pos, q = rec.quat, s = rec.objScale;
    const x = q[0], y = q[1], z = q[2], w = q[3];
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
    const e = new Float64Array(16);
    e[0] = 1 - (yy + zz); e[1] = xy + wz; e[2] = xz - wy;
    e[4] = xy - wz; e[5] = 1 - (xx + zz); e[6] = yz + wx;
    e[8] = xz + wy; e[9] = yz - wx; e[10] = 1 - (xx + yy);
    e[12] = p[0]; e[13] = p[1]; e[14] = p[2]; e[15] = 1;
    for (let c = 0; c < 12; c++) e[c] *= s;
    const m = mul4Into(new Float64Array(16), e, acFrameMatrixInto(new Float64Array(16), f.origin, f.orientation, scale));
    // The rotation of a column-scaled matrix: normalise the columns (the scales are positive), then the standard matrix -> quaternion.
    const c0 = Math.hypot(m[0], m[1], m[2]), c1 = Math.hypot(m[4], m[5], m[6]), c2 = Math.hypot(m[8], m[9], m[10]);
    const m11 = m[0] / c0, m21 = m[1] / c0, m31 = m[2] / c0, m12 = m[4] / c1, m22 = m[5] / c1, m32 = m[6] / c1, m13 = m[8] / c2, m23 = m[9] / c2, m33 = m[10] / c2;
    const tr = m11 + m22 + m33;
    let qx: number, qy: number, qz: number, qw: number;
    if (tr > 0) { const S = Math.sqrt(tr + 1) * 2; qw = 0.25 * S; qx = (m32 - m23) / S; qy = (m13 - m31) / S; qz = (m21 - m12) / S; }
    else if (m11 > m22 && m11 > m33) { const S = Math.sqrt(1 + m11 - m22 - m33) * 2; qw = (m32 - m23) / S; qx = 0.25 * S; qy = (m12 + m21) / S; qz = (m13 + m31) / S; }
    else if (m22 > m33) { const S = Math.sqrt(1 + m22 - m11 - m33) * 2; qw = (m13 - m31) / S; qx = (m12 + m21) / S; qy = 0.25 * S; qz = (m23 + m32) / S; }
    else { const S = Math.sqrt(1 + m33 - m11 - m22) * 2; qw = (m21 - m12) / S; qx = (m13 + m31) / S; qy = (m23 + m32) / S; qz = 0.25 * S; }
    return { pos: [m[12], m[13], m[14]], quat: [qx, qy, qz, qw] };
  }

  for (const c of GOLDEN_CASES) {
    it(`animating part, root ${c.root.pos[0]}, time ${c.t}: the emitter's position and rotation are the drawn part's`, () => {
      const rec = recordFor(c);
      writePartFrames(rec, c.frames, GOLDEN_REST, 3);
      const src = makeRecordEmitterFrameSource({ userData: {}, parent: null }, rec, { x: 0, y: 0, z: 0 }, 1);
      const p = P(), q = Q();
      expect(src.getFrame(p, q)).toBe(true);
      const d = drawn(rec, c.frames[1] ?? GOLDEN_REST[1], GOLDEN_SETUP_SCALE[1]);
      near(p.x, d.pos[0], 'x'); near(p.y, d.pos[1], 'y'); near(p.z, d.pos[2], 'z');
      expectSameRotation(q, d.quat, 'rotation');
    });
  }

  it('the emitter follows the root the same frame: a root that moved after the frames were written still composes with them', () => {
    const c = GOLDEN_CASES[1];
    const rec = recordFor(c);
    writePartFrames(rec, c.frames, GOLDEN_REST, 3);
    const src = makeRecordEmitterFrameSource({ userData: {}, parent: null }, rec, { x: 0, y: 0, z: 0 }, 1);
    rec.pos[0] += 5; // the host moves the root after the animation step
    const p = P(), q = Q();
    src.getFrame(p, q);
    const d = drawn(rec, c.frames[1] ?? GOLDEN_REST[1], GOLDEN_SETUP_SCALE[1]);
    near(p.x, d.pos[0], 'x follows the moved root');
  });
});

describe('the record frame source', () => {
  const ROOT = (): { userData: Record<string, unknown>; parent: null } => ({ userData: {}, parent: null });

  it('a root emitter (part NO_PART) rides the record pose and claims no part frames', () => {
    const rec = new ObjectRecord();
    rec.pos.set([1, 2, 3]); rec.quat.set([0, 0.6, 0, 0.8]);
    const src = makeRecordEmitterFrameSource(ROOT(), rec, { x: 0.1, y: 0.2, z: 0.3 }, NO_PART);
    const p = P(), q = Q();
    expect(src.getFrame(p, q)).toBe(true);
    expect([p.x, p.y, p.z, q.x, q.y, q.z, q.w]).toEqual([1, 2, 3, 0, 0.6, 0, 0.8]);
    expect(src.offset).toEqual({ x: 0.1, y: 0.2, z: 0.3 });
    expect(rec.wantPartFrames).toBe(0);
  });

  it('a part emitter claims part frames once and gives the claim back once; the publisher is asked at creation', () => {
    const asked: ObjectRecord[] = [];
    setPartFramePublisher((_root, r) => { asked.push(r); });
    const rec = new ObjectRecord();
    const a = makeRecordEmitterFrameSource(ROOT(), rec, { x: 0, y: 0, z: 0 }, 2);
    const b = makeRecordEmitterFrameSource(ROOT(), rec, { x: 0, y: 0, z: 0 }, 2);
    expect(rec.wantPartFrames).toBe(2);
    expect(asked).toEqual([rec, rec]);
    a.release!(); a.release!();
    expect(rec.wantPartFrames).toBe(1);
    b.release!();
    expect(rec.wantPartFrames).toBe(0);
  });

  it('a part whose frame was never written falls back to the root frame (the first frame of a new emitter)', () => {
    const rec = new ObjectRecord();
    rec.pos.set([4, 5, 6]);
    const src = makeRecordEmitterFrameSource(ROOT(), rec, { x: 0, y: 0, z: 0 }, 5);
    const p = P(), q = Q();
    expect(src.getFrame(p, q)).toBe(true);
    expect([p.x, p.y, p.z]).toEqual([4, 5, 6]);
  });

  it('a record handed back to the pool ends the emitter, even when another object takes the record', () => {
    const store = new ObjectRecordStore();
    const rec = store.acquire(0x50000001);
    rec.pos.set([9, 9, 9]);
    const src = makeRecordEmitterFrameSource(ROOT(), rec, { x: 0, y: 0, z: 0 }, 1);
    rec.wantPartFrames = 1;
    expect(src.getFrame(P(), Q())).toBe(true);
    store.remove(0x50000001);
    expect(src.getFrame(P(), Q())).toBe(false);
    const next = store.acquire(0x50000002);
    expect(next).toBe(rec); // the pool handed the same record to another object
    next.wantPartFrames = 1;
    expect(src.getFrame(P(), Q())).toBe(false);
    src.release!();
    expect(next.wantPartFrames).toBe(1); // the stale claim is not taken from the new owner
  });

  it('rebind (a rebuilt mesh) keeps the frame: the record does not change', () => {
    const rec = new ObjectRecord();
    rec.pos.set([7, 8, 9]);
    const a = ROOT(), b = ROOT();
    const src = makeRecordEmitterFrameSource(a, rec, { x: 0, y: 0, z: 0 }, NO_PART);
    src.rebind!(a, b);
    const p = P();
    expect(src.getFrame(p, Q())).toBe(true);
    expect(p.x).toBe(7);
  });

  it('the flag reads (cell, land cell) still come from the owner root', () => {
    const rec = new ObjectRecord();
    const root = { userData: { emitterCellId: 0xa9b40105 } as Record<string, unknown>, parent: null };
    const src = makeRecordEmitterFrameSource(root, rec, { x: 0, y: 0, z: 0 }, NO_PART);
    expect(src.ownerCell!()).toBe(0xa9b40105);
    expect(src.inCell!()).toBe(false);
  });

  it('the per-frame read allocates nothing: the part-frame write and getFrame, through the allocation probe (with its positive control)', () => {
    const c = GOLDEN_CASES[0];
    const rec = recordFor(c);
    writePartFrames(rec, c.frames, GOLDEN_REST, 1);
    const src = makeRecordEmitterFrameSource(ROOT(), rec, { x: 0, y: 0, z: 0 }, 1);
    const p = P(), q = Q();
    let n = 0;
    const step = (): void => { writePartFrames(rec, c.frames, GOLDEN_REST, ++n); src.getFrame(p, q); };
    const r = allocPerFrame(step, {});
    expect(r.bytesPerFrame, describeAlloc(r)).toBeLessThanOrEqual(r.noiseFloor + 0.5);
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
});

describe('ObjectRecord part frames', () => {
  it('reset clears the claim, the stamp and the written slots, and bumps the epoch', () => {
    const rec = new ObjectRecord();
    rec.ensurePartFrames(3);
    rec.setPartFrame(2, 1, 2, 3, 0, 0, 0, 1);
    rec.wantPartFrames = 2; rec.partFrameStamp = 9;
    const e = rec.epoch;
    rec.reset();
    expect(rec.wantPartFrames).toBe(0);
    expect(rec.partFrameStamp).toBe(0);
    expect(rec.partFrameSet[2]).toBe(0);
    expect(rec.epoch).toBe(e + 1);
  });

  it('a slot past the arrays answers the root frame and false', () => {
    const rec = new ObjectRecord();
    rec.pos.set([1, 1, 1]);
    const p = P();
    expect(rec.partWorldFrameInto(40, p, Q())).toBe(false);
    expect(p.x).toBe(1);
  });
});
