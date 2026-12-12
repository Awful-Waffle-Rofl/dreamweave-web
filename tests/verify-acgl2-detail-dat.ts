/**
 * acgl2 detail textures (A4.6) over the REAL region and a real Holtburg landblock: what the building and cell programs receive for real surfaces.
 *
 *  - the region's detail surfaces (terrain_desc list index 1 = building, 2 = environment, read the way `LScape::SetDetailTexturing` @ 00506b40 reads them)
 *    become the detail slots, with the dat's own tiling, and the image decoded from the dat is uploaded with its whole mip chain;
 *  - a real Holtburg building shell part carries the building mark in its part row, every other part of the landblock (statics, scenery) does not, and the
 *    terrain has no part row at all and no detail path: the landscape draws plain (retail EoL forces landscape detail off, `Render::UpdateFromPreferences`
 *    @ 0054d850), although the dat names a landscape detail texture at list index 0 (which this feature never reads);
 *  - a real env cell (the inn, 0xA9B40101): its own structure part reads the environment tiling (light set below the object range), its stabs do not;
 *  - the option off draws with tiling 0 in the Frame block.
 * Needs the client dats (describe.skipIf).
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Acgl2, FRAME_FLOATS, LIGHT_SET_OBJECT_BASE, PART_BUILDING, PART_CELL, PART_CELL_MESH, PART_DETAIL_BUILDING, TEX_UNIT_DETAIL_BUILDING, TEX_UNIT_DETAIL_ENV,
  type Acgl2Dats, type CellFrameInput, type FrameInput,
} from '../packages/acgl2/src/index.js';
import { programSources } from '../packages/acgl2/src/index.js';
import { PART_SCENERY } from '../packages/acgl2/src/world/World.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const HOLTBURG = ((0xa9 << 24) | (0xb4 << 16) | 0xffff) >>> 0;
const INN = 0xa9b40101;
const TEXTURE0 = 0x84c0;
const programSourcesOf = (name: string): string => { const s = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((x) => x.name === name)!; return s.vertex + s.fragment; };

vi.setConfig({ testTimeout: 120_000 });

function frameAt(x: number, y: number, z: number): FrameInput {
  const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -x, -y, -z, 1]);
  view[2] = 0; view[10] = -1; view[14] = z;
  const f = 1 / Math.tan((100 * Math.PI) / 360), near = 0.5, far = 3000, asp = 1.5;
  const proj = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array([x, y, z]),
    env: { sunDir: new Float32Array([0.3, 0.8, 0.4]), sunColor: new Float32Array([0.8, 0.8, 0.8]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo: 1, detailTexturing: true,
  };
}

/** A frame whose camera stands at (x, y, z) looking along one of the four horizontal axes (k = 0..3). */
function frameYawed(x: number, y: number, z: number, k: number): FrameInput {
  const f = frameAt(x, y, z);
  const c = Math.round(Math.cos((k * Math.PI) / 2)), s = Math.round(Math.sin((k * Math.PI) / 2));
  // view = Ry(k * 90 deg) * (the base view); the base view looks along +z with a z flip, so rotate its columns' x/z parts.
  const v = f.view, o = Float64Array.from(v);
  for (let col = 0; col < 4; col++) {
    const x0 = o[col * 4], z0 = o[col * 4 + 2];
    v[col * 4] = c * x0 + s * z0; v[col * 4 + 2] = -s * x0 + c * z0;
  }
  return f;
}

class Ids {
  ids = new Uint32Array(8);
  count = 0;
  set(v: number[]): this { this.count = v.length; v.forEach((x, i) => { this.ids[i] = x; }); return this; }
  has(id: number): boolean { for (let i = 0; i < this.count; i++) if (this.ids[i] === id) return true; return false; }
}

describe.skipIf(!HAS_DATS)('acgl2 detail textures over the real region and Holtburg (needs DAT files)', () => {
  let dats: Acgl2Dats;
  let region: RegionDesc;
  let a: Acgl2;
  let fake: ReturnType<typeof createFakeGl>;

  beforeAll(() => {
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    dats = { cell: cellDb, portal: portalDb, region } as unknown as Acgl2Dats;
    fake = createFakeGl();
    a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats(dats);
  }, 300_000);

  it('the building and environment slots are the region\'s terrain_desc entries 1 and 2, with the dat\'s own gid and tiling, and the image is decoded from the dat', () => {
    const list = region.terrainInfo.landSurfaces.texMerge!.terrainDesc;
    for (const [kind, i] of [['building', 1], ['environment', 2]] as const) {
      const t = list[i].terrainTex;
      expect(t.detailTexGID, kind).toBeGreaterThan(0);
      expect(t.detailTexGID >>> 0, kind).not.toBe(0xffffffff);
      expect(a.detail!.gid(kind), kind).toBe(t.detailTexGID >>> 0);
      expect(a.detail!.tiling(kind), kind).toBe(t.detailTexTiling >>> 0);
      expect(a.detail!.tiling(kind), kind).toBeGreaterThan(0);
    }
    // the same image is not uploaded twice when both kinds name it
    a.detail!.flush();
    const sameImage = a.detail!.gid('building') === a.detail!.gid('environment');
    expect(a.detail!.texturesCreated).toBe(sameImage ? 1 : 2);
    const tex = fake.textures.find((t) => t === (a.detail!.texture('building') as never))!;
    const st = tex.storage!;
    expect(st[3]).toBeGreaterThanOrEqual(2); // a real image, not a 1 x 1 placeholder
    expect(tex.uploads.length).toBe(st[1]); // one upload per mip level
    expect(tex.uploads[0].bytes).toBe((st[3] as number) * (st[4] as number) * 4);
  });

  it('the landscape detail entry (list index 0) exists in the dat and is never read: no slot, no sampler in the land program, no part row for terrain', () => {
    const land = region.terrainInfo.landSurfaces.texMerge!.terrainDesc[0].terrainTex;
    expect(land.detailTexGID).toBeGreaterThan(0); // the dat does name one
    // the detail object holds only the two kinds the EoL client draws (list indices 1 and 2); index 0 and 3 are never read
    expect(Object.keys((a.detail as unknown as { slots: object }).slots).sort()).toEqual(['building', 'environment']);
    const landSource = programSourcesOf('land');
    expect(landSource.includes('sampler2D u_detail')).toBe(false);
  });

  it('a Holtburg landblock: every building shell part is marked, every other part is not; drawn with the option on the program receives tilings and both units', () => {
    expect(a.loadBlock(HOLTBURG, true)).toBe(true);
    const w = a.world!;
    const sh = a.parts!.tex.shadow;
    let buildings = 0, others = 0, scenery = 0;
    for (let i = 0; i < w.partLimit; i++) {
      if (!w.alive[i]) continue;
      const y = sh[i * 16 + 13];
      if (w.flags[i] & PART_BUILDING) { buildings++; expect(y, `building part ${i}`).toBe(PART_DETAIL_BUILDING); } else {
        others++;
        if (w.flags[i] & PART_SCENERY) scenery++;
        expect(y, `non-building part ${i}`).toBe(-1);
      }
    }
    expect(buildings).toBeGreaterThan(5); // Holtburg has a dozen buildings and each has at least one shell part
    expect(others).toBeGreaterThan(100); // scenery and statics
    void scenery; // (scenery rows exist only when the loader generates them; the rule under test is that no non-building row is marked)

    const from = 0; // the first test already flushed the detail textures; the cache then skips the repeat binds, so read the whole log
    a.beginFrame(frameAt(0xa9 * 192 + 96, 40, 0xb4 * 192 + 96));
    a.drawOpaque({ framebuffer: null, width: 64, height: 64 });
    a.drawAlpha({ framebuffer: null, width: 64, height: 64 });
    const fb = fake.bufferBytes(a.ubos!.frameBuffer)!;
    const fl = new Float32Array(fb.buffer, fb.byteOffset, FRAME_FLOATS);
    expect(fl[36]).toBe(a.detail!.tiling('building'));
    expect(fl[37]).toBe(a.detail!.tiling('environment'));
    expect(fl[36]).toBeGreaterThan(0);
    let active = 0; const bound = new Map<number, unknown>();
    for (const c of fake.since(from)) {
      if (c.name === 'activeTexture') active = c.args[0] as number;
      if (c.name === 'bindTexture' && c.args[0] === 0x0de1) bound.set(active - TEXTURE0, c.args[1]);
    }
    expect(bound.get(TEX_UNIT_DETAIL_BUILDING)).toBe(a.detail!.texture('building'));
    expect(bound.get(TEX_UNIT_DETAIL_ENV)).toBe(a.detail!.texture('environment'));
    expect(w.stats.partsDrawn).toBeGreaterThan(0);
  });

  it('option off: the same landblock draws with tiling 0 in the Frame block (a program that reads 0 takes the plain path)', () => {
    const off = { ...frameAt(0xa9 * 192 + 96, 40, 0xb4 * 192 + 96), detailTexturing: false };
    a.beginFrame(off);
    const fb = fake.bufferBytes(a.ubos!.frameBuffer)!;
    const fl = new Float32Array(fb.buffer, fb.byteOffset, FRAME_FLOATS);
    expect([fl[36], fl[37]]).toEqual([0, 0]);
  });

  it('a real env cell (the Holtburg inn): once drawn, its structure part is below the object light range and its stabs at or above it', () => {
    expect(a.loadCell(INN)).toBe(true);
    const w = a.world!;
    const owned = w.cellOwnedParts(INN);
    const mesh = owned.filter((i) => w.flags[i] & PART_CELL_MESH);
    const stabs = owned.filter((i) => !(w.flags[i] & PART_CELL_MESH));
    expect(mesh.length).toBe(1);
    expect(stabs.length).toBeGreaterThan(0);
    expect(w.flags[mesh[0]] & PART_CELL).toBeTruthy();
    // The light-set value is written when the cell walk draws a part, so draw the cell from the middle of its stabs, looking four ways.
    const p = new Float64Array(3); let cx = 0, cy = 0, cz = 0;
    for (const s of stabs) { w.partWorldPos(s, p); cx += p[0]; cy += p[1]; cz += p[2]; }
    cx /= stabs.length; cy /= stabs.length; cz /= stabs.length;
    const cf: CellFrameInput = { mode: 0, frameNo: 1, landscape: true, drawn: new Ids().set([INN]), rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: new Ids().set([INN]) };
    const sh = a.parts!.tex.shadow;
    const meshY = new Set<number>(); const stabY = new Set<number>();
    for (let k = 0; k < 4; k++) {
      cf.frameNo = 10 + k;
      a.setCellFrame(cf);
      a.beginFrame(frameYawed(cx, cy, cz, k));
      meshY.add(sh[mesh[0] * 16 + 13]);
      for (const s of stabs) stabY.add(sh[s * 16 + 13]);
    }
    // the cell mesh's own light set is -1 until a cell light set is assigned: below the object range, so the cell program reads the environment tiling for it
    for (const y of meshY) expect(y, `mesh y ${[...meshY]}`).toBeLessThan(LIGHT_SET_OBJECT_BASE - 1);
    const drawnStabs = [...stabY].filter((y) => y !== -1);
    expect(drawnStabs.length, `stab y ${[...stabY]}`).toBeGreaterThan(0);
    for (const y of drawnStabs) expect(y).toBeGreaterThanOrEqual(LIGHT_SET_OBJECT_BASE - 1);
    expect([...meshY].every((y) => y !== PART_DETAIL_BUILDING)).toBe(true);
  });
});
