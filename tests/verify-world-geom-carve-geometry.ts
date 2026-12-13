/**
 * @ac/world-geom reversedVertices carve and the GfxObjMesh move: the reversed (negated-normal) vertex builder moved
 * out of dreamweave/perf/oneProgramMesh, and GfxObjMesh moved into the package with only its type import redirected.
 * Expected values come from tools/wg-carve-golden-gen.ts run on the pre-carve commit
 * (tests/_harness/worldGeomGoldenValues.ts), not from the moved code. The 24 real EoL GfxObjs need the client dats
 * and skip without them (one test).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { attachReversed, buildReversedVertices, MAX_INDEXED_VERTICES } from '@ac/world-geom/reversedVertices.js';
import { buildGfxObjGeometry, clampedSurfaceBatches } from '@ac/world-geom/GfxObjMesh.js';
import * as oneProgram from '../packages/renderer/src/dreamweave/perf/oneProgramMesh.js';
import * as meshShim from '../packages/renderer/src/models/GfxObjMesh.js';
import * as geomMesh from '@ac/world-geom/GfxObjMesh.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { GOLDEN } from './_harness/worldGeomGoldenValues.js';
import * as G from './_harness/worldGeomGrids.js';
import { canon, Digest } from './_harness/worldGeomGolden.js';

describe('world-geom reversedVertices', () => {
  it('buildReversedVertices matches the old result (arrays, reversedOf, counts) for the synthetic geometries', () => {
    const geoms = G.syntheticGeoms();
    const got: Record<string, string | null> = {};
    for (const [name, g] of Object.entries(geoms)) {
      const r = buildReversedVertices(g as never);
      got[name] = r === null ? null : new Digest().add(r).hex();
    }
    expect(got).toEqual(GOLDEN.reversedDigests);
  });

  it('a small result, in full', () => {
    expect(canon(buildReversedVertices(G.syntheticGeoms().shared as never))).toBe(GOLDEN.reversedShared);
  });

  it('no double-sided triangle gives null; the 16-bit index limit is 65536 vertices inclusive', () => {
    const geoms = G.syntheticGeoms();
    expect(MAX_INDEXED_VERTICES).toBe(65536);
    expect(buildReversedVertices(geoms.none as never)).toBeNull();
    expect(buildReversedVertices(geoms.empty as never)).toBeNull();
    expect(buildReversedVertices(geoms.limitFits as never)?.baseCount).toBe(65530);
    expect(buildReversedVertices(geoms.limitOver as never)).toBeNull();
  });

  it('attachReversed matches the old result, caches on the geometry and leaves the base vertices as views', () => {
    const got: Record<string, string | null> = {};
    for (const [name, g] of Object.entries(G.syntheticGeoms())) {
      const r = attachReversed(g as never);
      got[name] = new Digest().add({ positions: g.positions, normals: g.normals, uvs: g.uvs, reversed: r }).hex();
      expect(attachReversed(g as never)).toBe(r);
    }
    expect(got).toEqual(GOLDEN.attachedDigests);
  });

  it('oneProgramMesh keeps exporting the same functions', () => {
    expect(oneProgram.buildReversedVertices).toBe(buildReversedVertices);
    expect(oneProgram.attachReversed).toBe(attachReversed);
    expect(oneProgram.MAX_INDEXED_VERTICES).toBe(MAX_INDEXED_VERTICES);
  });
});

/**
 * The geometry as the old build made it: `pickBothSides` (A5.3b, pick-only, added after these digests were taken) is left out of the digest and checked on
 * its own, exactly (`expectedPickSides`).
 */
function drawnPart(g: ReturnType<typeof buildGfxObjGeometry>): Omit<ReturnType<typeof buildGfxObjGeometry>, 'pickBothSides'> {
  const { pickBothSides: _pick, ...rest } = g;
  return rest;
}
/**
 * `pickBothSides` computed from the parsed polygons, in emission order: a polygon of n >= 3 vertices gives n - 2 fan triangles flagged `sidesType !== 0`
 * (retail's `CPolygon::polygon_hits_ray @ 005395e0` culls only SidesType 0), and a SidesType 2 polygon another n - 2 for its negative copy, flagged true.
 */
function expectedPickSides(o: { vertexArray: unknown; polygons: Array<{ sidesType: number; vertexIndices: number[] }> }): boolean[] {
  const out: boolean[] = [];
  if (!o.vertexArray) return out;
  for (const p of o.polygons) {
    const n = p.vertexIndices.length;
    if (n < 3) continue;
    for (let i = 2; i < n; i++) out.push(p.sidesType !== 0);
    if (p.sidesType === 2) for (let i = 2; i < n; i++) out.push(true);
  }
  return out;
}

describe('world-geom GfxObjMesh (moved verbatim)', () => {
  it('buildGfxObjGeometry matches the old geometry for synthetic GfxObjs (UV sets, SidesType 1 and 2, physics-only, no vertices)', () => {
    const got: Record<string, string> = {};
    for (const [name, o] of Object.entries(G.syntheticGfxObjs())) {
      const g = buildGfxObjGeometry(o as GfxObj);
      expect(g.pickBothSides, name).toEqual(expectedPickSides(o as GfxObj));
      got[name] = new Digest().add(drawnPart(g)).hex();
    }
    expect(got).toEqual(GOLDEN.gfxGeomDigests);
  });

  it('clampedSurfaceBatches keeps its old answers (stippling 1..127 un-clamps a batch)', () => {
    const clamped = clampedSurfaceBatches(G.STIPPLE_POLYS);
    expect([0, 1, 2, 3, 4, 5, 6, 99].map((i) => clamped(i))).toEqual(GOLDEN.clampedByIndex);
  });

  it('the renderer path is a shim over the package', () => {
    expect(Object.keys(meshShim).sort()).toEqual(Object.keys(geomMesh).sort());
    for (const k of Object.keys(geomMesh)) expect((meshShim as Record<string, unknown>)[k]).toBe((geomMesh as Record<string, unknown>)[k]);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('world-geom on real EoL GfxObjs (DAT)', () => {
  let portal: DatDatabase;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });

  it('geometry and reversed vertices of 24 real GfxObjs (16 with double-sided triangles) match the old build', () => {
    expect(GOLDEN.realGfx.length).toBe(24);
    const got: Array<[number, string]> = [];
    let withDouble = 0;
    for (const [id] of GOLDEN.realGfx) {
      const gfx = new GfxObj(new DatReader(portal.getFileData(id)!));
      const g = buildGfxObjGeometry(gfx);
      expect(g.pickBothSides, id.toString(16)).toEqual(expectedPickSides(gfx));
      if (g.doubleSided.some(Boolean)) withDouble++;
      got.push([id, new Digest().add(drawnPart(g)).add(buildReversedVertices(g)).hex()]);
    }
    expect(withDouble).toBe(16);
    expect(got).toEqual(GOLDEN.realGfx.map(([id, h]) => [id, h]));
  });
});
