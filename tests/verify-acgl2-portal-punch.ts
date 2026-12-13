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
