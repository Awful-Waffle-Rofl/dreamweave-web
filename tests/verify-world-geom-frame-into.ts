/**
 * @ac/world-geom acFrameMatrixInto / mul4Into: the allocation-free twins of acFrameMatrix and Matrix4.multiplyMatrices
 * (prep for per-frame use by the acgl2 renderer). Expected values are the existing allocating function over the 1925-case
 * frame grid (the same grid verify-world-geom-carve-frame.ts pins to the pre-carve golden), and three's own multiply.
 */
import * as v8 from 'node:v8';
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { acFrameMatrix, acFrameMatrixInto, mul4Into } from '@ac/world-geom/acFrame.js';
import * as G from './_harness/worldGeomGrids.js';

const bits = (m: ArrayLike<number>): string => Array.from(m as ArrayLike<number>, (v) => (Object.is(v, -0) ? '-0' : String(v))).join(' ');

/** Bytes the heap GREW by across `frames` calls of `step`, summed over 2000-call windows (a window with a scavenge reads as a drop and is skipped: a lower bound). */
function heapGrowthBytes(step: () => void, frames: number): number {
  // Warm up first: before V8 optimises a function, its float intermediates are boxed (a HeapNumber each), which reads as an allocation.
  for (let i = 0; i < 300000; i++) step();
  let growth = 0;
  let last = v8.getHeapStatistics().used_heap_size;
  for (let i = 1; i <= frames; i++) {
    step();
    if (i % 2000 === 0) {
      const now = v8.getHeapStatistics().used_heap_size;
      if (now > last) growth += now - last;
      last = now;
    }
  }
  return growth;
}

/** The smallest of three probe runs: a collection or a probe-side allocation inflates one run, a per-call allocation inflates all three. */
const leastGrowth = (step: () => void, frames: number): number => Math.min(heapGrowthBytes(step, frames), heapGrowthBytes(step, frames), heapGrowthBytes(step, frames));

describe('acFrameMatrixInto', () => {
  it('equals acFrameMatrix element for element (sign of zero kept) over all 1925 grid cases, into a poisoned array', () => {
    expect(G.FRAME_CASES.length).toBe(1925);
    const out = new Float64Array(16);
    for (const c of G.FRAME_CASES) {
      out.fill(NaN);
      const r = acFrameMatrixInto(out, c.origin, c.quat, c.scale);
      expect(r).toBe(out);
      expect(bits(out), c.name).toBe(bits(acFrameMatrix(c.origin, c.quat, c.scale)));
    }
  });

  it('a null or missing scale is unit scale, and a plain number[] works as the target', () => {
    const q = { x: 0.1, y: 0.2, z: 0.3, w: 0.9 };
    const o = { x: 1, y: 2, z: 3 };
    const a = acFrameMatrixInto(new Float64Array(16), o, q);
    expect(bits(acFrameMatrixInto(new Float64Array(16), o, q, null))).toBe(bits(a));
    expect(bits(acFrameMatrixInto(new Float64Array(16), o, q, { x: 1, y: 1, z: 1 }))).toBe(bits(a));
    expect(bits(acFrameMatrixInto(new Array<number>(16).fill(0), o, q))).toBe(bits(a));
  });

  it('allocates nothing per call, and the probe can see an allocation (positive control: acFrameMatrix)', () => {
    const out = new Float64Array(16);
    const c = G.FRAME_CASES[777];
    const into = leastGrowth(() => { acFrameMatrixInto(out, c.origin, c.quat, c.scale); }, 200000);
    const control = heapGrowthBytes(() => { (globalThis as { __sink?: unknown }).__sink = acFrameMatrix(c.origin, c.quat, c.scale); }, 200000);
    expect(control).toBeGreaterThan(1_000_000);
    expect(into).toBeLessThan(131072);
  });
});

describe('mul4Into', () => {
  const mats = G.FRAME_CASES.filter((_, i) => i % 37 === 0).map((c) => acFrameMatrix(c.origin, c.quat, c.scale));

  /** The reference product: out[col*4+row] = sum over k of a[k*4+row] * b[col*4+k], accumulated left to right from the first term. */
  function reference(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
    const out: number[] = [];
    for (let col = 0; col < 4; col++) {
      for (let row = 0; row < 4; row++) {
        let acc = a[row] * b[col * 4];
        for (let k = 1; k < 4; k++) acc += a[k * 4 + row] * b[col * 4 + k];
        out.push(acc);
      }
    }
    return out;
  }

  it('equals the reference multiply and three Matrix4.multiplyMatrices for every ordered pair of grid matrices', () => {
    expect(mats.length).toBeGreaterThan(40);
    const out = new Float64Array(16);
    const ta = new THREE.Matrix4(), tb = new THREE.Matrix4(), tr = new THREE.Matrix4();
    for (let i = 0; i < mats.length; i++) {
      for (let j = 0; j < mats.length; j++) {
        out.fill(NaN);
        expect(mul4Into(out, mats[i], mats[j])).toBe(out);
        expect(bits(out), `${i}x${j} reference`).toBe(bits(reference(mats[i], mats[j])));
        tr.multiplyMatrices(ta.fromArray(Array.from(mats[i])), tb.fromArray(Array.from(mats[j])));
        expect(bits(out), `${i}x${j} three`).toBe(bits(tr.elements));
      }
    }
  });

  it('is not commutative and has the identity as a unit (the operand order is a * b)', () => {
    const I = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const out = new Float64Array(16);
    expect(bits(mul4Into(out, mats[5], I))).toBe(bits(mats[5]));
    expect(bits(mul4Into(out, I, mats[5]))).toBe(bits(mats[5]));
    const ab = bits(mul4Into(new Float64Array(16), mats[3], mats[9]));
    const ba = bits(mul4Into(new Float64Array(16), mats[9], mats[3]));
    expect(ab).not.toBe(ba);
  });

  it('out may alias either operand, or both, for every ordered pair of grid matrices', () => {
    for (let i = 0; i < mats.length; i++) {
      for (let j = 0; j < mats.length; j++) {
        const want = bits(mul4Into(new Float64Array(16), mats[i], mats[j]));
        const a = Float64Array.from(mats[i]);
        expect(bits(mul4Into(a, a, mats[j])), `${i}x${j} out===a`).toBe(want);
        const b = Float64Array.from(mats[j]);
        expect(bits(mul4Into(b, mats[i], b)), `${i}x${j} out===b`).toBe(want);
      }
      const m = Float64Array.from(mats[i]);
      const wantSq = bits(mul4Into(new Float64Array(16), mats[i], mats[i]));
      expect(bits(mul4Into(m, m, m)), `${i} out===a===b`).toBe(wantSq);
    }
  });

  it('allocates nothing per call, and the probe can see an allocation (positive control: a fresh result array per call)', () => {
    const out = new Float64Array(16);
    const a = mats[3], b = mats[9];
    const into = leastGrowth(() => { mul4Into(out, a, b); }, 200000);
    const control = heapGrowthBytes(() => { (globalThis as { __sink?: unknown }).__sink = mul4Into(new Float64Array(16), a, b); }, 200000);
    expect(control).toBeGreaterThan(1_000_000);
    expect(into).toBeLessThan(131072);
  });
});
