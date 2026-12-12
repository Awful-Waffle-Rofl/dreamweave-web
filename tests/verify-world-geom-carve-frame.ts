/**
 * @ac/world-geom acFrame carve: the AC (Z-up) frame -> world (Y-up) matrix SceneryInstancer.getPartList built inline.
 * Expected matrices come from tools/wg-carve-golden-gen.ts run on the pre-carve commit
 * (tests/_harness/worldGeomGoldenValues.ts): the old getPartList over the same 1925 frames, element for element,
 * with the sign of zero kept.
 */
import { describe, it, expect } from 'vitest';
import { acFrameMatrix } from '@ac/world-geom/acFrame.js';
import { SceneryInstancer } from '../packages/renderer/src/terrain/SceneryInstancer.js';
import { GOLDEN } from './_harness/worldGeomGoldenValues.js';
import * as G from './_harness/worldGeomGrids.js';

const direct = G.frameMatrices((c) => acFrameMatrix(c.origin, c.quat, c.scale));
const instancer = new SceneryInstancer({ createMesh: () => null }, { loadSetupModel: () => G.frameCaseSetup() as never });
const viaInstancer = G.frameMatricesViaInstancer(instancer);
const text = (m: Map<string, number[]>, name: string): string => (m.get(name) as number[]).map((v) => (Object.is(v, -0) ? '-0' : String(v))).join(' ');

describe('world-geom acFrame', () => {
  it('acFrameMatrix returns the old composed matrix for 1925 origin x orientation x scale cases (55 orientations incl. 40 fixed-seed random ones, 7 scales)', () => {
    expect(G.FRAME_CASES.length).toBe(1925);
    expect(G.frameDigest(direct)).toBe(GOLDEN.frameDigest);
  });

  it('pins ten matrices as readable literals (identity, translation, quarter turns, scales, -0, a non-unit quaternion)', () => {
    for (const name of G.FRAME_LITERAL_CASES) expect(text(direct, name), name).toBe(GOLDEN.frameLiterals[name as keyof typeof GOLDEN.frameLiterals]);
    expect(text(direct, 'o0q0s0')).toBe('1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1');
    // AC (1, 2, 3) -> world (1, 3, 2)
    expect(text(direct, 'o1q0s0')).toBe('1 0 0 0 0 1 0 0 0 0 1 0 1 3 2 1');
  });

  it('is a fresh Float64Array(16) each call', () => {
    const a = acFrameMatrix({ x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: 0, w: 1 });
    const b = acFrameMatrix({ x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: 0, w: 1 });
    expect(a).toBeInstanceOf(Float64Array);
    expect(a.length).toBe(16);
    expect(a).not.toBe(b);
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it('a missing scale is unit scale', () => {
    const q = { x: 0.1, y: 0.2, z: 0.3, w: 0.9 };
    expect(Array.from(acFrameMatrix({ x: 1, y: 2, z: 3 }, q))).toEqual(Array.from(acFrameMatrix({ x: 1, y: 2, z: 3 }, q, { x: 1, y: 1, z: 1 })));
    expect(Array.from(acFrameMatrix({ x: 1, y: 2, z: 3 }, q, null))).toEqual(Array.from(acFrameMatrix({ x: 1, y: 2, z: 3 }, q)));
  });

  it('SceneryInstancer.getPartList still produces the old matrices (the consumer, not just the function)', () => {
    expect(G.frameDigest(viaInstancer)).toBe(GOLDEN.frameDigest);
    for (const name of G.FRAME_LITERAL_CASES) expect(text(viaInstancer, name), name).toBe(GOLDEN.frameLiterals[name as keyof typeof GOLDEN.frameLiterals]);
  });
});
