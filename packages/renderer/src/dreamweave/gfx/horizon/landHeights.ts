/**
 * Enhanced Graphics horizon ring: the read-only landblock data source behind GfxWorldEnv.landHeights().
 *
 * `read(bx, by)` reads one landblock's raw heights and terrain words through TerrainManager.readBlockData, which neither
 * loads the block nor caches it; the horizon installer keeps its own bounded cache (horizon/index.ts). The arrays are
 * copied into typed arrays (81 bytes of heights, 162 of terrain words), which is what the installer's cache holds.
 *
 * `colorOf(t)` is the mean colour of terrain type t's base texture, in linear RGB (the far-terrain spike's
 * averageTextureColor, on the decoded RGBA bytes instead of a THREE texture, so no GPU texture is created for it). It is
 * cached per type once a texture is available; until then (a streamed world pack not yet resident) a neutral fallback is
 * returned and NOT cached, so a later call can still find the real colour.
 */
import { TerrainManager, type CellLandblockData } from '../../../terrain/TerrainManager.js';
import type { RingBlockData } from './ringGeometry.js';

/** The colour a type gets while its texture is unavailable (a muted grass green, linear). */
export const HORIZON_FALLBACK_COLOR: readonly [number, number, number] = [0.15, 0.2, 0.08];

export interface GfxLandHeights {
  /** One landblock's heights and terrain words, or null when the block is absent or unreadable. Not cached here. */
  read(bx: number, by: number): RingBlockData | null;
  /** The linear mean colour of terrain type `t`'s base texture (cached once known). */
  colorOf(t: number): [number, number, number];
}

export interface LandHeightsDeps {
  /** TerrainManager.readBlockData. */
  readBlockData(fileId: number): CellLandblockData | null;
  /** TerrainManager.getLandHeightTable, read on every block read (the region may set it after boot). */
  landHeightTable(): Float32Array | undefined;
  /** The base texture (SurfaceTexture id) of terrain type `t`, from the region's TexMerge terrain descs. */
  texGidOf(t: number): number | undefined;
  /** Decoded RGBA bytes of a SurfaceTexture (TextureManager.getRGBA), or null when unavailable. */
  rgbaOf(texGid: number): { width: number; height: number; data: Uint8Array } | null;
}

function srgbToLinear(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** Mean linear RGB of sRGB RGBA bytes, sampling at most about 4096 pixels. Null for no pixels. */
export function averageRgbaLinear(d: ArrayLike<number>): [number, number, number] | null {
  if (!d || d.length < 4) return null;
  let r = 0, g = 0, b = 0, n = 0;
  const step = Math.max(1, Math.floor(d.length / 4 / 4096)) * 4;
  for (let i = 0; i + 3 < d.length; i += step) {
    r += srgbToLinear(d[i]); g += srgbToLinear(d[i + 1]); b += srgbToLinear(d[i + 2]); n++;
  }
  return n ? [r / n, g / n, b / n] : null;
}

export function createLandHeights(deps: LandHeightsDeps): GfxLandHeights {
  const colors = new Map<number, [number, number, number]>();
  return {
    read(bx, by) {
      if (bx < 0 || bx > 0xff || by < 0 || by > 0xff) return null;
      const d = deps.readBlockData(TerrainManager.blockToFileId(bx, by));
      if (!d || !d.terrain || d.heights.length < 81 || d.terrain.length < 81) return null;
      return { heights: Uint8Array.from(d.heights), terrain: Uint16Array.from(d.terrain), landHeightTable: deps.landHeightTable() };
    },
    colorOf(t) {
      const known = colors.get(t);
      if (known) return known;
      const gid = deps.texGidOf(t);
      const rgba = gid === undefined ? null : deps.rgbaOf(gid);
      const c = rgba ? averageRgbaLinear(rgba.data) : null;
      if (!c) return [...HORIZON_FALLBACK_COLOR];
      colors.set(t, c);
      return c;
    },
  };
}
