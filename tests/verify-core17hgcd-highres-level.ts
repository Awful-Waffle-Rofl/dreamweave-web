/**
 * CORE.17.h.g.c.d — client_highres.dat is the Very High texture level.
 *
 * Retail anchors (reference/client-eol/decomp/acclient-decompiled.c):
 *   RenderTexture::DropUnwantedLevels @ 0044c390 — keeps every level of a
 *   SurfaceTexture at EnvironmentTextureDetail 0 only while
 *   RenderTexture::ShouldDropHighDetail @ 0044b830 finds the HiFi DAT
 *   (DBCache id 0x69466948 = "HiFi", client_highres.dat) mounted; otherwise
 *   level 0 falls through to the level-1 case and min(level, n−1) top
 *   entries are dropped.
 *   RenderTexture::ConstructTexture @ 0044ba70 — the D3D texture is sized at
 *   the FIRST retained level with one mip per retained level: index 0 is the
 *   highest-detail (highres) level, the last index the portal level.
 *   RenderTexture::GetSubDataIDs @ 0044c6c0 — index 0 of a multi-level list
 *   is an optional (qualifier 4) sub-DID.
 *   ACE DatManager.ITERATION_HIRES = 497; ACViewer TextureCache resolves a
 *   0x06 id from portal.dat first, then HighResDat.
 */
import { RGBAFormat, TestTexture } from './_harness/testNode.js';
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { HIFI_DAT_ID, VERY_HIGH_ENVIRONMENT_TEXTURE_DETAIL, retainedSurfaceTextureLevels, TextureSamplerPrefs, textureSamplerPrefs } from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { type RgbaImage } from '@ac/world-geom/TextureDecoder.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { DetailTexturing } from '../packages/renderer/src/models/DetailTexturing.js';
import { DatDatabase, DatReader } from '../packages/dat-parser/src/index.js';
import { SurfaceTexture } from '../packages/dat-parser/src/file-types/SurfaceTexture.js';
import { Texture, SurfacePixelFormat } from '../packages/dat-parser/src/file-types/Texture.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { openDat } from './_harness/dat.js';

const PORTAL_DAT = 'dat/client_portal.dat';
const HIGHRES_DAT = 'dat/client_highres.dat';

// ── synthetic DAT files ────────────────────────────────────────────────────

/** A 0x05 SurfaceTexture file: id, int32, uint8, int32 count, uint32 ids. */
function surfaceTextureBytes(id: number, levels: number[]): ArrayBuffer {
  const buf = new ArrayBuffer(4 + 4 + 1 + 4 + levels.length * 4);
  const v = new DataView(buf);
  let o = 0;
  v.setUint32(o, id, true); o += 4;
  v.setInt32(o, 0, true); o += 4;
  v.setUint8(o, 2); o += 1;
  v.setInt32(o, levels.length, true); o += 4;
  for (const l of levels) { v.setUint32(o, l, true); o += 4; }
  return buf;
}

/** A 0x06 Texture file in A8R8G8B8 filled with one colour. */
function textureBytes(id: number, width: number, height: number, argb: number): ArrayBuffer {
  const len = width * height * 4;
  const buf = new ArrayBuffer(24 + len);
  const v = new DataView(buf);
  v.setUint32(0, id, true);
  v.setInt32(4, 0, true);
  v.setInt32(8, width, true);
  v.setInt32(12, height, true);
  v.setUint32(16, SurfacePixelFormat.PFID_A8R8G8B8, true);
  v.setInt32(20, len, true);
  for (let i = 0; i < width * height; i++) v.setUint32(24 + i * 4, argb, true);
  return buf;
}

/** The minimal DatDatabase surface the TextureManager touches. */
function fakeDb(files: Map<number, ArrayBuffer>): DatDatabase {
  return {
    getFileData: (id: number) => files.get(id >>> 0) ?? null,
    hasFile: (id: number) => files.has(id >>> 0),
  } as unknown as DatDatabase;
}

const ST_TWO_LEVEL = 0x05000001;   // level 0 lives in client_highres.dat
const ST_SINGLE = 0x05000002;      // one level only
const ST_PORTAL_L0 = 0x05000003;   // level 0 lives in portal.dat itself (the ~740 cases)
const ST_ORPHAN_L0 = 0x05000004;   // level 0 exists nowhere (defensive)
const TEX_HI = 0x0600000a;
const TEX_PORTAL = 0x0600000b;
const TEX_SINGLE = 0x0600000c;
const TEX_PORTAL_L0 = 0x0600000d;
const TEX_ORPHAN = 0x0600000e;

function portalFiles(): Map<number, ArrayBuffer> {
  return new Map<number, ArrayBuffer>([
    [ST_TWO_LEVEL, surfaceTextureBytes(ST_TWO_LEVEL, [TEX_HI, TEX_PORTAL])],
    [ST_SINGLE, surfaceTextureBytes(ST_SINGLE, [TEX_SINGLE])],
    [ST_PORTAL_L0, surfaceTextureBytes(ST_PORTAL_L0, [TEX_PORTAL_L0, TEX_PORTAL])],
    [ST_ORPHAN_L0, surfaceTextureBytes(ST_ORPHAN_L0, [TEX_ORPHAN, TEX_PORTAL])],
    [TEX_PORTAL, textureBytes(TEX_PORTAL, 8, 8, 0xff102030)],
    [TEX_SINGLE, textureBytes(TEX_SINGLE, 8, 8, 0xff405060)],
    [TEX_PORTAL_L0, textureBytes(TEX_PORTAL_L0, 16, 16, 0xff708090)],
  ]);
}

function highResFiles(): Map<number, ArrayBuffer> {
  return new Map<number, ArrayBuffer>([
    [TEX_HI, textureBytes(TEX_HI, 16, 16, 0xffa0b0c0)],
  ]);
}

function rgba(width: number, height: number, fill = 0x80): RgbaImage {
  return { data: new Uint8Array(width * height * 4).fill(fill), width, height };
}

function dataTexture(img: RgbaImage): TestTexture {
  const tex = new TestTexture(img.data, img.width, img.height, RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}

const dims = (tex: TestTexture) => [(tex.image as RgbaImage).width, (tex.image as RgbaImage).height];
const px0 = (tex: TestTexture) => (tex.image as unknown as RgbaImage).data[0];

describe('CORE.17.h.g.c.d — RenderTexture::DropUnwantedLevels + the HiFi DAT id', () => {
  it('HiFi_String_As_Int is the little-endian "HiFi" and Very High is choice 0', () => {
    expect(HIFI_DAT_ID).toBe(Buffer.from('HiFi', 'ascii').readUInt32LE(0));
    expect(HIFI_DAT_ID).toBe(0x69466948);
    expect(VERY_HIGH_ENVIRONMENT_TEXTURE_DETAIL).toBe(0);
  });

  it('a single-level list is never touched', () => {
    for (const level of [0, 1, 2, 3, 4]) {
      expect(retainedSurfaceTextureLevels(['p'], level, true)).toEqual(['p']);
      expect(retainedSurfaceTextureLevels(['p'], level, false)).toEqual(['p']);
    }
    expect(retainedSurfaceTextureLevels([], 0, true)).toEqual([]);
  });

  it('two levels: Very High keeps the highres level only with the DAT mounted; every other choice keeps the portal level', () => {
    const levels = ['hi', 'portal'];
    expect(retainedSurfaceTextureLevels(levels, 0, true)).toEqual(['hi', 'portal']);
    expect(retainedSurfaceTextureLevels(levels, 0, false)).toEqual(['portal']);   // falls through to case 1
    for (const level of [1, 2, 3, 4]) {
      expect(retainedSurfaceTextureLevels(levels, level, true)).toEqual(['portal']);
      expect(retainedSurfaceTextureLevels(levels, level, false)).toEqual(['portal']);
    }
  });

  it('n levels: min(level, n − 1) entries dropped from the top; an unregistered choice drops nothing', () => {
    const levels = ['a', 'b', 'c', 'd'];
    expect(retainedSurfaceTextureLevels(levels, 1, false)).toEqual(['b', 'c', 'd']);
    expect(retainedSurfaceTextureLevels(levels, 2, false)).toEqual(['c', 'd']);
    expect(retainedSurfaceTextureLevels(levels, 3, false)).toEqual(['d']);
    expect(retainedSurfaceTextureLevels(levels, 4, false)).toEqual(['d']);
    expect(retainedSurfaceTextureLevels(levels, 0, true)).toEqual(['a', 'b', 'c', 'd']);
    expect(retainedSurfaceTextureLevels(levels, 0, false)).toEqual(['b', 'c', 'd']);
    expect(retainedSurfaceTextureLevels(levels, 7, false)).toEqual(['a', 'b', 'c', 'd']);
    expect(retainedSurfaceTextureLevels(levels, 2, false)).not.toBe(levels);
  });
});

describe('CORE.17.h.g.c.d — the prefs registry swaps the highres level in and out', () => {



});

describe('CORE.17.h.g.c.d — TextureManager resolves level 0 from portal.dat, then client_highres.dat', () => {
  const shared = textureSamplerPrefs;
  afterEach(() => {
    shared.set({ textureFiltering: 1, landscapeTextureDetail: 2, environmentTextureDetail: 1 });
    shared.setHighResMounted(false);
  });

  it('level lists, level ids and RGBA per level', () => {
    const tm = new TextureManager(fakeDb(portalFiles()));
    expect(tm.getSurfaceTextureLevels(ST_TWO_LEVEL)).toEqual([TEX_HI, TEX_PORTAL]);
    expect(tm.getSurfaceTextureLevels(ST_SINGLE)).toEqual([TEX_SINGLE]);
    expect(tm.getSurfaceTextureLevels(0x05009999)).toBeNull();
    // Portal level = the last entry; the highres level needs the file somewhere.
    expect(tm.resolveLevelTextureId(ST_TWO_LEVEL, 'portal')).toBe(TEX_PORTAL);
    expect(tm.resolveLevelTextureId(ST_TWO_LEVEL, 'hires')).toBeNull();      // no highres DAT mounted
    expect(tm.resolveLevelTextureId(ST_SINGLE, 'hires')).toBeNull();         // single level: nothing above the portal level
    expect(tm.resolveLevelTextureId(ST_PORTAL_L0, 'hires')).toBe(TEX_PORTAL_L0); // level 0 in portal.dat itself
    expect(tm.resolveLevelTextureId(ST_ORPHAN_L0, 'hires')).toBeNull();
    expect(tm.hasHighResLevel(ST_TWO_LEVEL)).toBe(false);
    expect(tm.getRGBA(ST_TWO_LEVEL)!.width).toBe(8);
    expect(tm.getHighResRGBA(ST_TWO_LEVEL)).toBeNull();
    expect(tm.getHighResRGBA(ST_PORTAL_L0)!.width).toBe(16);
    expect(tm.stats.highResMounted).toBe(false);

    tm.setHighResDb(fakeDb(highResFiles()));
    expect(tm.stats.highResMounted).toBe(true);
    expect(tm.hasHighResLevel(ST_TWO_LEVEL)).toBe(true);
    expect(tm.resolveLevelTextureId(ST_TWO_LEVEL, 'hires')).toBe(TEX_HI);
    const hi = tm.getHighResRGBA(ST_TWO_LEVEL)!;
    expect([hi.width, hi.height]).toEqual([16, 16]);
    expect([hi.data[0], hi.data[1], hi.data[2], hi.data[3]]).toEqual([0xa0, 0xb0, 0xc0, 0xff]);
    // The portal level is untouched by the mount, and the two are separate cache entries.
    const portal = tm.getRGBA(ST_TWO_LEVEL)!;
    expect([portal.width, portal.data[0]]).toEqual([8, 0x10]);
    expect(tm.getHighResRGBA(ST_TWO_LEVEL)).toBe(hi);
    // A raw 0x06 id that only exists in client_highres.dat resolves through the chain too.
    expect(tm.getDirectRGBA(TEX_HI)!.width).toBe(16);
    expect(tm.getDirectRGBA(TEX_ORPHAN)).toBeNull();
  });


});

describe.skipIf(!existsSync(PORTAL_DAT) || !existsSync(HIGHRES_DAT))('CORE.17.h.g.c.d — the EoL client_highres.dat against portal.dat', () => {
  let portal: DatDatabase;
  let highres: DatDatabase;
  let header: Buffer;
  beforeAll(() => {
    portal = openDat(PORTAL_DAT);
    const raw = readFileSync(HIGHRES_DAT);
    header = Buffer.from(raw.subarray(0x140, 0x140 + 0x50));
    highres = new DatDatabase(raw.buffer as ArrayBuffer);
  });
  afterEach(() => {
    textureSamplerPrefs.set({ textureFiltering: 1, landscapeTextureDetail: 2, environmentTextureDetail: 1 });
    textureSamplerPrefs.setHighResMounted(false);
  });

  it('is the EoL HiFi DAT: portal-style header, iteration 497 (ACE ITERATION_HIRES), 0x06 textures only', () => {
    expect(header.readUInt32LE(0)).toBe(0x5442);
    expect(header.readUInt32LE(4)).toBe(1024);
    expect(header.readUInt32LE(12)).toBe(1);       // DataSet: "client_portal.dat and client_highres.dat both have this value" (ACE DatDatabaseType.cs)
    expect(highres.totalIterations).toBe(497);
    const ids = highres.listFileIds();
    const textures = ids.filter((id) => (id >>> 24) === 0x06);
    expect(textures.length).toBe(2294);
    expect(ids.length - textures.length).toBe(1);   // + the iteration file
    expect(highres.hasFile(0xffff0001)).toBe(true);
    for (const id of textures) expect(portal.hasFile(id)).toBe(false);
  });

  it('every two-level SurfaceTexture has its level 0 in portal.dat or client_highres.dat, never both, never neither', () => {
    let single = 0, two = 0, inPortal = 0, inHighRes = 0;
    for (const id of portal.listFileIds(0x05)) {
      const st = SurfaceTexture.read(new DatReader(portal.getFileData(id)!));
      expect(st.textures.length).toBeGreaterThan(0);
      expect(st.textures.length).toBeLessThanOrEqual(2);
      if (st.textures.length === 1) { single++; continue; }
      two++;
      const p = portal.hasFile(st.textures[0]);
      const h = highres.hasFile(st.textures[0]);
      expect(p !== h).toBe(true);
      if (p) inPortal++; else inHighRes++;
      expect(portal.hasFile(st.textures[1])).toBe(true);
    }
    expect({ single, two, inPortal, inHighRes }).toEqual({ single: 4197, two: 3024, inPortal: 740, inHighRes: 2284 });
  });


  it('the EoL region\'s terrain textures are single-level (no highres landscape level to draw); the road/blend alpha maps have a same-size one', () => {
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    const merge = region.terrainInfo.landSurfaces.texMerge!;
    for (const d of merge.terrainDesc) {
      const st = SurfaceTexture.read(new DatReader(portal.getFileData(d.terrainTex.texGID)!));
      expect(st.textures.length).toBe(1);
    }
    const alphaIds = [...merge.roadMaps.map((m) => m.roadTexGID), ...merge.cornerTerrainMaps.map((m) => m.texGID), ...merge.sideTerrainMaps.map((m) => m.texGID)];
    expect(alphaIds.length).toBeGreaterThan(0);
    for (const id of alphaIds) {
      const st = SurfaceTexture.read(new DatReader(portal.getFileData(id)!));
      if (st.textures.length < 2) continue;
      const hi = Texture.read(new DatReader((portal.getFileData(st.textures[0]) ?? highres.getFileData(st.textures[0]))!));
      const lo = Texture.read(new DatReader(portal.getFileData(st.textures[1])!));
      expect([hi.width, hi.height]).toEqual([lo.width, lo.height]);
    }
  });
});
