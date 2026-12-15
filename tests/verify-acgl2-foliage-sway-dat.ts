/**
 * acgl2 foliage sway on REAL dat objects (needs the DAT files): which landscape objects the loader calls vegetation, checked against the DAT surface data read a second, independent way.
 *
 * How vegetation is identified (the PR body says the same): `ModelLib.isFoliage` asks whether any part of the object has a LEVEL-0 mesh that draws a surface of the alpha-tested kind
 * (`SurfaceType.Base1ClipMap`, the type the dat gives a leaf card or a blade of grass). It never reads a texture name. Here, for every landscape object of two real blocks (Holtburg
 * 0xA9B4 and the Eastham square 0xCE94: every object of the two kinds that reach the loader as landscape: scenery and landblock statics, no buildings; only scenery may sway), the same question is answered from the dat alone (Setup -> part GfxObjs -> Surface ids -> `Surface.type`),
 * and the two must agree object by object: no flagged object without a clip-map surface, no unflagged SCENERY object with one, and no flagged static at all. A clip-map surface that also carries an Alpha/InvAlpha/Additive
 * bit draws as 'alpha' (`surfaceDelayList`'s precedence), so it does not count as a clip surface on either side.
 *
 * The census it prints (one line per object: id, parts, flagged, height, clip-map surfaces / surfaces) is what the live check and the PR body quote.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2 } from '../packages/acgl2/src/index.js';
import { PART_BUILDING, PART_CELL, PART_SCENERY } from '../packages/acgl2/src/world/PartFlags.js';
import { PART_SWAY_FLAG } from '../packages/acgl2/src/gl/DataTextures.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { Surface } from '../packages/dat-parser/src/file-types/Surface.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { surfaceDelayList } from '../packages/world-geom/src/surfaceState.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const BLOCKS = [0xa9b4ffff, 0xce94ffff];

interface Census { objId: number; parts: number; flagged: boolean; height: number; scenery: boolean; clip: number; surfaces: number }

describe.skipIf(!HAS_DATS)('the loader\'s vegetation call against the dat surface types (real blocks)', () => {
  const census: Census[] = [];

  beforeAll(() => {
    const portal = openDat(DAT_PATHS.portal);
    const cell = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    const a = new Acgl2({ gl: createFakeGl().gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell, portal: portal as never, region });
    for (const b of BLOCKS) a.loadBlock(b, true);
    const w = a.world!, parts = a.parts!;
    expect(parts.swayPending).toBeGreaterThan(0); // the loader kept the records aside (the switch never turned on)
    parts.activateSway(); // the first frame with the switch on: write them, so the census reads what the draw side would receive
    // independent reading of the dat: the clip-map surface count of a model's level-0 GfxObjs
    const surfaceTypes = (id: number): number[] => {
      const d = portal.getFileData(id);
      if (!d) return [];
      const kind = (id >>> 24) & 0xff;
      const gfxIds = kind === 0x02 ? new SetupModel(new DatReader(d)).parts : [id];
      const out: number[] = [];
      for (const g of gfxIds) {
        const gd = portal.getFileData(g);
        if (!gd) continue;
        const gfx = new GfxObj(new DatReader(gd));
        // only a surface some drawing polygon uses is drawn (the loader batches polygons by surface index; a listed-but-unused surface draws nothing)
        const used = new Set<number>();
        for (const poly of gfx.polygons) { if (poly.posSurface >= 0) used.add(poly.posSurface); if (poly.negSurface >= 0) used.add(poly.negSurface); }
        gfx.surfaces.forEach((sid, idx) => {
          if (!used.has(idx)) return;
          const sd = sid ? portal.getFileData(sid) : null;
          if (sd) out.push(Surface.read(new DatReader(sd)).type);
        });
      }
      return out;
    };
    const byObj = new Map<number, { parts: number; flagged: number; top: number; scenery: boolean }>();
    for (let i = 0; i < w.partLimit; i++) {
      if (!w.alive[i] || (w.flags[i] & PART_BUILDING) !== 0 || (w.flags[i] & PART_CELL) !== 0) continue; // not a building, not a cell part
      const id = w.objOf[i] >>> 0;
      const e = byObj.get(id) ?? { parts: 0, flagged: 0, top: 0, scenery: (w.flags[i] & PART_SCENERY) !== 0 };
      e.parts++;
      if (((parts.tex.shadow[i * 16 + 12] | 0) >> 12) & PART_SWAY_FLAG) { e.flagged++; const o = { rise: 0, height: 0, phase: 0 }; parts.swayOf(i, o); e.top = Math.max(e.top, o.height); }
      byObj.set(id, e);
    }
    for (const [objId, e] of byObj) {
      const types = surfaceTypes(objId);
      census.push({ objId, parts: e.parts, flagged: e.flagged > 0, height: e.top, scenery: e.scenery, surfaces: types.length, clip: types.filter((t) => surfaceDelayList(t) === 'clip').length });
    }
    census.sort((x, y) => x.objId - y.objId);
    // eslint-disable-next-line no-console
    console.log(`foliage census (${census.length} objects, ${census.filter((c) => c.flagged).length} flagged):\n` + census.map((c) => `  0x${c.objId.toString(16).padStart(8, '0')} ${c.scenery ? 'scenery' : 'static '} parts=${c.parts} flagged=${c.flagged ? 'Y' : 'n'} h=${c.height.toFixed(2)} clip=${c.clip}/${c.surfaces}`).join('\n'));
  }, 600_000);

  it('the blocks hold landscape objects, and some of them are vegetation (otherwise this file proves nothing)', () => {
    expect(census.length).toBeGreaterThan(5);
    expect(census.filter((c) => c.flagged && c.scenery).length).toBeGreaterThan(0);
    expect(census.filter((c) => !c.flagged).length).toBeGreaterThan(0);
  });

  it('every flagged object has a clip-map surface in the dat, and every SCENERY object with one is flagged: the two readings agree object by object', () => {
    const wrongFlag = census.filter((c) => c.flagged && c.clip === 0).map((c) => c.objId.toString(16));
    const missed = census.filter((c) => c.scenery && !c.flagged && c.clip > 0).map((c) => c.objId.toString(16));
    expect({ wrongFlag, missed }).toEqual({ wrongFlag: [], missed: [] });
  });

  it('only scenery sways: no landblock static (or building) is flagged, whatever its surfaces', () => {
    expect(census.filter((c) => c.flagged && !c.scenery).map((c) => c.objId.toString(16))).toEqual([]);
  });

  it('a flagged object\'s recorded height is a plausible height (0.06 m .. 64 m): trees of several metres are in the set', () => {
    const f = census.filter((c) => c.flagged);
    for (const c of f) { expect(c.height, c.objId.toString(16)).toBeGreaterThanOrEqual(0.0625); expect(c.height, c.objId.toString(16)).toBeLessThan(64); }
    expect(Math.max(...f.map((c) => c.height))).toBeGreaterThan(4);
  });
});
