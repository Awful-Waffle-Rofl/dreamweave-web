/**
 * CORE.17.h.g.c.a — Landscape Texture Detail sets retail's TexMerge window,
 * not a texture downscale.
 *
 * Retail (acclient-decompiled.c, build ac1_sep13): Render::UpdateFromPreferences
 * @ 0054d850 → ImgTex::fLandTextureScale = level − 1 (0 → FULL_RES);
 * TexMerge::RestoreSurface @ 00504910 / MakeNewSurface @ 005049b0 build each
 * cell's texture at M = base_tex_size >> ImageShift[scale] (ImageShift
 * [0,1,2,4,8], floor min_tex_size 8), and ImgTex::TileCSI @ 0053e740 /
 * MergeTexture @ 0053e870 copy the 512-px terrain pixels into it 1:1 —
 * High 1024 = two tiles per cell, Medium 512 = one, Low / Very Low = the
 * top-left 256² / 64² corner once. MergeTexture rotates only the alpha map
 * and reads it nearest-neighbour.
 *
 * These tests assert the TexMerge window and repeats each level produces and the
 * crop / point-subsample images. C3-tr: the cases that drove the three.js
 * TerrainRenderer material builders and OverlayMergePool (texels per cell on the
 * built materials, the unrotated uv1 channel) went with them.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { landscapeMergedSize, landscapeRepeatsPerCell, landscapeTerrainImageSize, textureSamplerPrefs, EOL_REGION_BASE_TEX_SIZE, RETAIL_DEFAULT_LANDSCAPE_TEXTURE_DETAIL, TEXTURE_DETAIL_VALUES } from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { cropRGBA, pointSubsampleRGBA } from '@ac/world-geom/TextureDecoder.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { DatDatabase, DatReader, SurfaceTexture, Texture } from '../packages/dat-parser/src/index.js';
import { openDat } from './_harness/dat.js';

const PORTAL_DAT = 'dat/client_portal.dat';
const LEVELS = [0, 1, 2, 3, 4];

/** A w×h RGBA image whose texel (x, y) encodes x and y. */
function coordImage(w: number, h: number): { data: Uint8Array; width: number; height: number } {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      data[i] = x & 0xff; data[i + 1] = y & 0xff; data[i + 2] = (x >> 8) | ((y >> 8) << 4); data[i + 3] = 255;
    }
  }
  return { data, width: w, height: h };
}

/** texel (x, y) of an RGBA image → [x, y] decoded from coordImage. */
function texelXY(img: { data: Uint8Array; width: number }, x: number, y: number): [number, number] {
  const i = (y * img.width + x) * 4;
  return [img.data[i] | ((img.data[i + 2] & 0xf) << 8), img.data[i + 1] | ((img.data[i + 2] >> 4) << 8)];
}

afterEach(() => {
  textureSamplerPrefs.set({ landscapeTextureDetail: RETAIL_DEFAULT_LANDSCAPE_TEXTURE_DETAIL });
});

describe('CORE.17.h.g.c.a — the TexMerge window per Landscape Texture Detail level', () => {
  it('M = base_tex_size >> ImageShift[level − 1]: Very High 1024, High 1024, Medium 512, Low 256, Very Low 64', () => {
    expect([...TEXTURE_DETAIL_VALUES].sort().map((l) => landscapeMergedSize(l))).toEqual([1024, 1024, 512, 256, 64]);
    expect(landscapeMergedSize(RETAIL_DEFAULT_LANDSCAPE_TEXTURE_DETAIL)).toBe(512);
    // RestoreSurface floors the window at ImgTex::min_tex_size (8).
    expect(landscapeMergedSize(4, 64)).toBe(8);
    expect(landscapeMergedSize(3, 64)).toBe(16);
  });

  it('the 512-px terrain texture is copied 1:1: two repeats per cell at M 1024, one at 512, the top-left corner below that', () => {
    expect(LEVELS.map((l) => landscapeRepeatsPerCell(landscapeMergedSize(l), 512))).toEqual([2, 2, 1, 1, 1]);
    expect(LEVELS.map((l) => landscapeTerrainImageSize(landscapeMergedSize(l), 512))).toEqual([512, 512, 512, 256, 64]);
  });

  it('cropRGBA keeps the top-left window; pointSubsampleRGBA takes the first texel of each block; both return the source when nothing changes', () => {
    const src = coordImage(512, 512);
    const crop = cropRGBA(src, 64, 64);
    expect([crop.width, crop.height]).toEqual([64, 64]);
    expect(texelXY(crop, 0, 0)).toEqual([0, 0]);
    expect(texelXY(crop, 63, 17)).toEqual([63, 17]);
    const sub = pointSubsampleRGBA(src, 256, 256);
    expect([sub.width, sub.height]).toEqual([256, 256]);
    expect(texelXY(sub, 1, 0)).toEqual([2, 0]);
    expect(texelXY(sub, 255, 100)).toEqual([510, 200]);
    expect(cropRGBA(src, 512, 512)).toBe(src);
    expect(pointSubsampleRGBA(src, 1024, 1024)).toBe(src);
  });
});

describe.skipIf(!existsSync(PORTAL_DAT))('CORE.17.h.g.c.a — EoL RegionDesc 0x13000000 TexMerge', () => {
  let region: RegionDesc;
  let db: DatDatabase;
  beforeAll(() => {
    db = openDat(PORTAL_DAT);
    region = new RegionDesc(new DatReader(db.getFileData(0x13000000)!));
  });

  it('base_tex_size 1024 over single-level 512² terrain textures: High\'s window is exactly texTiling (2) tiles, Medium\'s exactly one', () => {
    const merge = region.terrainInfo.landSurfaces.texMerge!;
    expect(merge.baseTexSize).toBe(1024);
    for (const d of merge.terrainDesc) {
      const st = SurfaceTexture.read(new DatReader(db.getFileData(d.terrainTex.texGID)!));
      expect(st.textures.length).toBe(1);
      const tex = Texture.read(new DatReader(db.getFileData(st.textures[0])!));
      expect([tex.width, tex.height]).toEqual([512, 512]);
      expect(landscapeRepeatsPerCell(landscapeMergedSize(1, merge.baseTexSize), tex.width)).toBe(d.terrainTex.texTiling);
      expect(landscapeRepeatsPerCell(landscapeMergedSize(2, merge.baseTexSize), tex.width)).toBe(1);
    }
  });
});
