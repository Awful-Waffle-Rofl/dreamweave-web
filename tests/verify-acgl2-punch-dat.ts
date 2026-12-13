/**
 * acgl2 building punch over the REAL Holtburg buildings (needs the client dats). `WorldLoader.punchFor` builds one punch mesh per building part GfxObj from its drawing-BSP
 * portal polygons and records, per polygon, its index sub-range and its plane and portal_side (`PunchSides.doorwaySide`); `World.addPart` places the planes by the part
 * matrix. Pinned here against an oracle written from the dats alone (the model's drawing BSP walked here, `retailPortalPunchDrawn` for the edge guard, `makeGatePortalPoly` on
 * the polygon's WORLD vertices for the plane):
 *   - the sub-ranges tile the punch's index buffer exactly: contiguous from 0, each one a double-sided fan (6 * (vertices - 2) indices), summing to the arena range;
 *   - every doorway polygon of every single-part building the oracle can place has a world plane and side in the world's part planes that equals the oracle's.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, PART_BUILDING } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { LandblockInfo } from '../packages/dat-parser/src/file-types/LandblockInfo.js';
import { acFrameMatrix, makeGatePortalPoly, retailPortalPunchDrawn } from '../packages/world-geom/src/index.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
/** Holtburg's landblock: the town's buildings (cottages, the inn, the arch) with doorway portals. */
const BLOCK = 0xa9b4ffff;
const STRIDE = 7;
const TOL = 1e-6;

type V = { x: number; y: number; z: number };
interface Expected { nx: number; ny: number; nz: number; d: number; req: number }

describe.skipIf(!HAS_DATS)('acgl2 building punch over real Holtburg buildings (needs DAT files)', () => {
  let a: Acgl2;
  let info: LandblockInfo;

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    a = new Acgl2({ gl: createFakeGl().gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: cellDb, portal: portalDb as never, region: regionDesc });
    a.loadBlock(BLOCK >>> 0, true);
    info = new LandblockInfo(new DatReader(cellDb.getFileData(((BLOCK & 0xffff0000) | 0xfffe) >>> 0)!));
  }, 300_000);

  /** The building parts that carry a punch: [part index, punch id]. */
  function punchedParts(): Array<[number, number]> {
    const w = a.world!;
    const out: Array<[number, number]> = [];
    for (let i = 0; i < w.alive.length; i++) if (w.alive[i] && (w.flags[i] & PART_BUILDING) !== 0 && w.punchOf[i] >= 0) out.push([i, w.punchOf[i]]);
    return out;
  }

  it('the sub-ranges of every building punch tile its index buffer exactly', () => {
    const w = a.world!;
    const parts = punchedParts();
    expect(parts.length, 'Holtburg buildings with a punch').toBeGreaterThan(0);
    let polygons = 0;
    for (const id of new Set(parts.map((p) => p[1]))) {
      const sides = w.punchSidesOf(id);
      expect(sides, `punch ${id} has side data`).not.toBeNull();
      const range = w.punchRange(id);
      expect(sides!.length % STRIDE).toBe(0);
      let at = 0;
      for (let k = 0; k < sides!.length; k += STRIDE) {
        const off = sides![k], count = sides![k + 1];
        expect(off, `punch ${id} polygon ${k / STRIDE} starts where the last one ended`).toBe(at);
        expect(count % 6, 'a double-sided fan: 2 windings * 3 indices per triangle').toBe(0);
        expect(count).toBeGreaterThanOrEqual(6);
        at += count;
        polygons++;
        expect(Math.hypot(sides![k + 2], sides![k + 3], sides![k + 4]), 'a unit normal').toBeCloseTo(1, 6);
      }
      expect(at, `punch ${id}: the sub-ranges sum to the arena range`).toBe(range.count);
    }
    expect(polygons).toBeGreaterThan(0);
  });

  it('each polygon\'s world plane and side equal makeGatePortalPoly on the polygon\'s world-transformed vertices', () => {
    const w = a.world!;
    const lib = w.store as unknown as { objectFor(id: number, building: boolean): { parts: Array<{ gfxId: number; local: ArrayLike<number>; scale: unknown }> } | null; gfxObj(id: number): never };
    const ox = ((BLOCK >>> 24) & 0xff) * 192, oz = ((BLOCK >>> 16) & 0xff) * 192;
    const expected: Expected[] = [];
    let buildings = 0;
    for (const b of info.buildings) {
      if (!b.modelId || info.numCells === 0) continue;
      const rec = lib.objectFor(b.modelId, true);
      if (!rec || rec.parts.length !== 1 || rec.parts[0].scale) continue; // one part at the building frame: its matrix is the frame's, which the oracle can place
      const l = rec.parts[0].local;
      if (!(l[0] === 1 && l[5] === 1 && l[10] === 1 && l[12] === 0 && l[13] === 0 && l[14] === 0)) continue;
      const gfx = lib.gfxObj(rec.parts[0].gfxId) as unknown as {
        drawingBSP?: { rootNode: unknown }; polygonMap: Map<number, { vertexIndices: number[] }>; vertexArray: { vertices: Map<number, { origin: V }> };
      };
      if (!gfx?.drawingBSP) continue;
      const m = acFrameMatrix(b.frame.origin, b.frame.orientation, null);
      m[12] += ox; m[14] += oz;
      const refs: Array<{ portalIndex: number; polygonId: number }> = [];
      const walk = (n: { inPortals?: typeof refs; posNode?: unknown; negNode?: unknown } | null | undefined): void => {
        if (!n) return;
        if (n.inPortals) refs.push(...n.inPortals);
        walk(n.posNode as typeof n); walk(n.negNode as typeof n);
      };
      walk(gfx.drawingBSP.rootNode as never);
      let any = false;
      for (const ref of refs) {
        if (ref.portalIndex < 0 || ref.portalIndex >= b.portals.length) continue;
        const poly = gfx.polygonMap.get(ref.polygonId);
        if (!poly) continue;
        const local = poly.vertexIndices.map((vi) => gfx.vertexArray.vertices.get(vi)!.origin);
        if (local.length < 3 || !retailPortalPunchDrawn(local)) continue;
        // The vertex in the mesh's space is (x, z, y); the part matrix takes it to the world, and the world's (x, y_up, z) is AC (x, z, y).
        const wv = local.map((v) => {
          const px = v.x, py = v.z, pz = v.y;
          const X = m[0] * px + m[4] * py + m[8] * pz + m[12], Y = m[1] * px + m[5] * py + m[9] * pz + m[13], Z = m[2] * px + m[6] * py + m[10] * pz + m[14];
          return { x: X, y: Z, z: Y };
        });
        const gp = makeGatePortalPoly(wv, b.portals[ref.portalIndex].flags);
        if (!gp) continue;
        expected.push({ nx: gp.plane.nx, ny: gp.plane.ny, nz: gp.plane.nz, d: gp.plane.d, req: gp.requirePositive ? 1 : 0 });
        any = true;
      }
      if (any) buildings++;
    }
    expect(buildings, 'buildings with doorway polygons the oracle placed').toBeGreaterThan(0);

    // The world's planes, converted from the world's (x, y_up, z) to AC (x, z, y).
    const actual: Expected[] = [];
    for (const [i] of punchedParts()) {
      const pl = w.punchPlanesOf(i);
      if (!pl) continue;
      for (let k = 0; k < pl.length; k += STRIDE) actual.push({ nx: pl[k + 2], ny: pl[k + 4], nz: pl[k + 3], d: pl[k + 5], req: pl[k + 6] });
    }
    const used = new Set<number>();
    for (const e of expected) {
      const at = actual.findIndex((x, j) => !used.has(j) && x.req === e.req && Math.abs(x.nx - e.nx) < TOL && Math.abs(x.ny - e.ny) < TOL && Math.abs(x.nz - e.nz) < TOL && Math.abs(x.d - e.d) < 1e-4);
      expect(at, `a world plane for oracle polygon n=(${e.nx.toFixed(3)}, ${e.ny.toFixed(3)}, ${e.nz.toFixed(3)}) d=${e.d.toFixed(3)} req=${e.req}`).toBeGreaterThanOrEqual(0);
      used.add(at);
    }
    expect(actual.length).toBeGreaterThanOrEqual(expected.length);
  });
});
