/**
 * @ac/acgl2 portal punch (owner report 2026-12-13: building interiors missing from outside, an archway hollow). Retail's `DrawPortalPolyInternal @ 0059bc90` draws each portal
 * polygon with DEPTHTEST_ALWAYS, depth write on and every vertex at z = 0.99999899, which ERASES the terrain's depth inside the doorway so the cells drawn next show through
 * the terrain. acgl2's punch used the real polygon depth under LESS: it stamped the doorway plane, and every interior surface behind that plane failed the depth test.
 * What the GL receives is pinned here (the pipeline state and the punch program's z); the real-pixel counterpart is the "punch" scenarios of tools/acgl2-gl-smoke.ts.
 */
import { describe, expect, it } from 'vitest';
import { PORTAL_PUNCH_D3D_Z } from '@ac/world-geom';
import { PIPE_LAND, PIPE_MESH_OPAQUE, PIPE_PUNCH, makeStandardPipelines } from '../packages/acgl2/src/draw/Pipelines.js';
import type { ProgramSet } from '../packages/acgl2/src/gl/ProgramSet.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { PUNCH_NDC_Z } from '../packages/acgl2/src/shaders/punch.js';
import { placePunchPlanes } from '../packages/acgl2/src/world/PunchSides.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const programs = { get: () => ({}), programs: new Map() } as unknown as ProgramSet;

describe('portal punch: retail DrawPortalPolyInternal (depth ALWAYS, far plane, no colour)', () => {
  it('the punch pipeline tests ALWAYS, writes depth and no colour; the opaque and land pipelines stay LESS (the control)', () => {
    const { gl } = createFakeGl();
    const table = makeStandardPipelines(gl, programs);
    const punch = table[PIPE_PUNCH];
    expect(punch.depthFunc).toBe(gl.ALWAYS);
    expect(punch.depthTest).toBe(true);
    expect(punch.depthWrite).toBe(true);
    expect(punch.colorWrite).toBe(false);
    expect(table[PIPE_MESH_OPAQUE].depthFunc).toBe(gl.LESS);
    expect(table[PIPE_LAND].depthFunc).toBe(gl.LESS);
    expect(punch.depthFunc).not.toBe(table[PIPE_MESH_OPAQUE].depthFunc);
  });

  it('the punch program puts every vertex at retail\'s z (0.99999899 in D3D depth = 2 z - 1 in NDC), in the plain and the multi-draw variant', () => {
    expect(PUNCH_NDC_Z).toBeCloseTo(2 * PORTAL_PUNCH_D3D_Z - 1, 12);
    expect(PUNCH_NDC_Z).toBeGreaterThan(0.99999);
    expect(PUNCH_NDC_Z).toBeLessThan(1);
    for (const multiDraw of [false, true]) {
      const src = programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw });
      const vs = src.find((s) => s.name === (multiDraw ? 'punchMulti' : 'punch'))!.vertex;
      // The force must come AFTER `gl_Position` is assigned from the view-projection (a force above it is overwritten and the punch stays at its real depth).
      const m = /gl_Position\s*=\s*u_viewProj[^;]*;[\s\S]*?gl_Position\.z\s*=\s*([0-9.]+)\s*\*\s*gl_Position\.w/.exec(vs);
      expect(m, `punch vertex (multiDraw ${multiDraw}) forces z after the u_viewProj assignment`).not.toBeNull();
      expect(Number(m![1])).toBeCloseTo(PUNCH_NDC_Z, 7);
      // control: the geometry programs that depth-test against the punch do not force their z
      for (const other of src.filter((s) => ['land', 'mesh', 'cell', 'meshMulti', 'cellMulti'].includes(s.name))) expect(/gl_Position\.z\s*=/.test(other.vertex), other.name).toBe(false);
    }
  });
});

describe('portal punch: planes placed by a part matrix (PunchSides.placePunchPlanes)', () => {
  // A tilted plane through the local point (1, 0, 0): normal (1, 0, 1) / sqrt 2, so d = -1 / sqrt 2. [offset, count, nx, ny, nz, d, requirePositive]
  const R2 = Math.SQRT1_2;
  const SIDES = [0, 6, R2, 0, R2, -R2, 1];
  const signed = (pl: Float64Array, p: [number, number, number]): number => pl[2] * p[0] + pl[3] * p[1] + pl[4] * p[2] + pl[5];

  it('under a non-uniform part scale the plane stays the image of the local plane, and its sides are kept (inverse-transpose normal)', () => {
    // scale (1, 1, 2) and a translation, column-major
    const m = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 2, 0, 5, 6, 7, 1]);
    const pl = placePunchPlanes(SIDES, m);
    expect(Math.hypot(pl[2], pl[3], pl[4])).toBeCloseTo(1, 12);
    const world = (p: [number, number, number]): [number, number, number] => [m[0] * p[0] + m[12], m[5] * p[1] + m[13], m[10] * p[2] + m[14]];
    // Points ON the local plane (x + z = 1) map onto the world plane.
    for (const p of [[1, 0, 0], [0, 3, 1], [-2, -1, 3], [0.5, 4, 0.5]] as Array<[number, number, number]>) expect(Math.abs(signed(pl, world(p))), `on-plane ${p}`).toBeLessThan(1e-9);
    // A point on the local positive side stays positive, one on the negative side stays negative.
    expect(signed(pl, world([1 + R2, 0, R2]))).toBeGreaterThan(0.1);
    expect(signed(pl, world([1 - R2, 0, -R2]))).toBeLessThan(-0.1);
    // The uniform-scale shortcut (n' = R n) would keep the 45 degree tilt; stretching z by 2 leans the normal toward x (n' ~ (1, 0, 1/2)).
    expect(pl[2]).toBeGreaterThan(pl[4] * 1.9);
    expect(pl[6]).toBe(1);
    expect(pl[0]).toBe(0); expect(pl[1]).toBe(6);
  });

  it('a rotated and scaled part: world points on the plane stay on it', () => {
    const c = Math.cos(0.7), sn = Math.sin(0.7);
    // M = R S: R about y, the third column scaled by 2
    const m = new Float64Array([c, 0, -sn, 0, 0, 1, 0, 0, 2 * sn, 0, 2 * c, 0, 10, -3, 4, 1]);
    const pl = placePunchPlanes(SIDES, m);
    const world = (p: [number, number, number]): [number, number, number] => [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
    for (const p of [[1, 0, 0], [0, 3, 1], [-2, -1, 3]] as Array<[number, number, number]>) expect(Math.abs(signed(pl, world(p)))).toBeLessThan(1e-9);
    expect(signed(pl, world([1 + R2, 0, R2]))).toBeGreaterThan(0.1);
  });
});
