import { RETAIL_MIN_TEX_SIZE } from '@ac/world-geom/TextureDecoder.js';

/**
 * CORE.17.h.g.c — the Config tab's Rendering Quality texture preferences
 * (Render.TextureFiltering / Render.LandscapeTextureDetail /
 * Render.EnvironmentTextureDetail) applied to the world's samplers, the way
 * the retail client's `Render::m_RenderPrefs` reaches Direct3D.
 *
 * Retail (reference/client-eol/decomp/acclient-decompiled.c, build ac1_sep13):
 *
 * - `RenderDeviceD3D::SetSamplerFilterMode` @ 005a3350 (:404975-405010) sets
 *   D3DSAMP_MINFILTER (6) / MAGFILTER (5) / MIPFILTER (7) per sampler from
 *   the material's requested modes and `m_RenderPrefs.TextureFiltering`:
 *   choice 3 (Anisotropic) promotes a LINEAR min/mag request to ANISOTROPIC
 *   (caps permitting); choice 0 (Bilinear) demotes a LINEAR mip request to
 *   POINT; 1 (Trilinear) leaves LINEAR/LINEAR/LINEAR.
 * - `RenderDeviceD3D::BeginScene` @ 0059fc80 (:402012-402028) sets
 *   D3DSAMP_MIPMAPLODBIAS (8) on all 16 samplers every scene: −1.4 when
 *   TextureFiltering == 2 (Sharp), else the device default.
 * - `Render::UpdateFromPreferences` @ 0054d850 (:325024-325046): the two
 *   detail levels become texture SCALES — level 0 → FULL_RES (0), else
 *   level − HALF_RES (= level − 1; objdump 54d8ff `dec eax` / `xor eax,eax`):
 *   `ImgTex::fLandTextureScale` for the landscape, and
 *   `fClipmapTextureScale` = `fRGBATextureScale` = `fIndexedTextureScale`
 *   for everything else (CSurface::SetTextureAndPalette @ 00535fb0 picks the
 *   one matching the surface's texture type).
 * - `ImgTex::CreateD3DTexture` @ 0053edb0 (:309641-309670) allocates the
 *   D3D texture at `width >> scale`, `height >> scale`, clamped at
 *   `ImgTex::min_tex_size` (.data 0x81e918 = 8) unless the source is smaller.
 * - `TexMerge::RestoreSurface` @ 00504910 / `MakeNewSurface` @ 005049b0
 *   (:251377 / :251411) size the merged landscape textures at
 *   `base_tex_size >> ImageShift[fLandTextureScale]` (ImageShift = .rdata
 *   0x7c638c = [0, 1, 2, 4, 8, …]; EoL region base_tex_size = 1024, the 512 px
 *   terrain textures tile twice per cell → 1024 is the 1:1 texel density).
 * - `RenderTexture::DropUnwantedLevels` @ 0044c390 (:78769-78840) drops the
 *   top min(level, n−1) entries of a SurfaceTexture's level list — level 0
 *   (Very High) drops nothing when `RenderTexture::ShouldDropHighDetail`
 *   @ 0044b830 finds the HiFi DAT 0x69466948 (client_highres.dat) mounted in
 *   `DBCache::s_pCache`, and falls through to the level-1 case (drop one)
 *   without it. `RenderTexture::ConstructTexture` @ 0044ba70 (:78130) then
 *   allocates the D3D texture at the FIRST retained level's width/height
 *   with one mip per retained level (index 0 = the top mip), so the list is
 *   ordered highest-detail first: index 0 is the highres level (present in
 *   client_highres.dat, or in portal.dat itself for ~500 of the 3,024
 *   two-level SurfaceTextures), index 1 the portal level retail draws at
 *   High. `RenderTexture::GetSubDataIDs` @ 0044c6c0 (:78978) qualifies
 *   index 0 as optional (qualifier 4) when the list has more than one level,
 *   so a missing highres entry never fails the load. CORE.17.h.g.c.d: the
 *   TextureManager mounts client_highres.dat as a second DatDatabase and
 *   hands every environment texture a lazy level-0 source; acgl2's texture
 *   source (`usesHighResLevel`) takes it under Very High (0) while the HiFi DAT is mounted and
 *   falls back to the portal level otherwise — exactly retail's Very High =
 *   High without the DAT. Landscape textures keep the portal level at every
 *   level: the EoL terrain SurfaceTextures (RegionDesc 0x13000000 TexMerge)
 *   list a single 512×512 A8R8G8B8 level, so there is no highres level to
 *   swap in.
 *
 * The environment shifts below are RELATIVE to the retail default High (1),
 * whose scale is 0 = the full portal-level texture.
 *
 * CORE.17.h.g.c.a — the landscape is NOT a downscale. TexMerge builds one
 * M×M texture per cell, M = base_tex_size >> ImageShift[fLandTextureScale]
 * (≥ min_tex_size), and copies the terrain pixels into it 1:1 — nothing
 * resamples them:
 * - `FillTempTexBuffer` @ 00504450 → `CopyAndTile` @ 00503580 →
 *   `ImgTex::TileCSI` @ 0053e740 (:309232) writes the whole source image
 *   tex_tiling × tex_tiling times at the merged row pitch M. At M = 1024
 *   (High / Very High) that is exactly two 512-px tiles per cell; at a
 *   smaller M the later tiles land outside the M×M window, so the cell
 *   keeps the top-left M×M of the source (shifted down 512/M rows by the
 *   second tile's wrapped write — 1..8 texels, not reproduced).
 * - `ImgTex::MergeTexture` @ 0053e870 (:309317), the terrain/road overlays,
 *   reads the terrain texture straight (`local_34 += width` per row, wrapped
 *   modulo its width/height) — tex_tiling is ignored, only the ALPHA map is
 *   rotated and resampled nearest-neighbour to M (`param_3 / width`
 *   replication when M is larger, a `width / param_3` texel step when smaller).
 * So every level keeps the source texel size in the merged texture and
 * changes how much of the terrain texture a cell shows: M / 512 repeats per
 * cell (High 2, Medium 1) or the top-left M×M corner once (Low 256, Very
 * Low 64). Retail's default Medium therefore draws each terrain texture
 * ONCE per 24 m cell — twice the world-space size of our pre-CORE.17.h.g.c.a
 * output, which tiled it twice at every level ≥ Medium. `landscapeMergedSize`
 * / `landscapeRepeatsPerCell` below + the landscape layout
 * reproduce that: terrain images are cropped (never filtered) to min(M, S)
 * and their per-cell UV repeat is M / min(M, S); alpha maps are point-
 * subsampled to M when M is smaller.
 */

export const TEXTURE_FILTERING = {
  BILINEAR: 0,
  TRILINEAR: 1,
  SHARP: 2,
  ANISOTROPIC: 3,
} as const;

export type TextureFilteringMode = 0 | 1 | 2 | 3;

/** Render.TextureFiltering registered without a value table → choice indices. */
export const TEXTURE_FILTERING_VALUES: readonly TextureFilteringMode[] = [0, 1, 2, 3];
/** Render_LandscapeTextureDetail_Values / Render_EnvironmentTextureDetail_Values (.data 0x3ca960 / 0x3ca974). */
export const TEXTURE_DETAIL_VALUES: readonly number[] = [4, 3, 2, 1, 0];

/** gmConfigUI::InitOptions SetDefaultValue (decomp :158684-158729). */
export const RETAIL_DEFAULT_TEXTURE_FILTERING: TextureFilteringMode = 1;
export const RETAIL_DEFAULT_LANDSCAPE_TEXTURE_DETAIL = 2;
export const RETAIL_DEFAULT_ENVIRONMENT_TEXTURE_DETAIL = 1;

/** RenderDeviceD3D::BeginScene: D3DSAMP_MIPMAPLODBIAS for Sharp. */
export const SHARP_MIP_LOD_BIAS = -1.4;
/** ImageShift (.rdata 0x7c638c), indexed by the landscape texture scale. */
export const LANDSCAPE_IMAGE_SHIFT: readonly number[] = [0, 1, 2, 4, 8];
/** DDDManager.HiFi_String_As_Int ("HiFi") — the DBCache id RenderTexture::ShouldDropHighDetail probes for client_highres.dat. */
export const HIFI_DAT_ID = 0x69466948;
/** The Environment Texture Detail choice that keeps the highres level (Very High). */
export const VERY_HIGH_ENVIRONMENT_TEXTURE_DETAIL = 0;

/**
 * RenderTexture::DropUnwantedLevels @ 0044c390: the levels a SurfaceTexture
 * keeps (highest detail first) for an Environment Texture Detail choice —
 * level 0 keeps everything while the HiFi DAT is mounted and otherwise
 * behaves as level 1; every other level drops min(level, n − 1) entries
 * from the top. A list of one level is never touched.
 */
export function retainedSurfaceTextureLevels<T>(levels: readonly T[], environmentTextureDetail: number, hiFiMounted: boolean): T[] {
  const n = levels.length;
  if (n <= 1) return [...levels];
  let drop: number;
  if (environmentTextureDetail === VERY_HIGH_ENVIRONMENT_TEXTURE_DETAIL) {
    if (hiFiMounted) return [...levels];
    drop = 1;
  } else if (Number.isInteger(environmentTextureDetail) && environmentTextureDetail >= 1 && environmentTextureDetail <= 4) {
    drop = environmentTextureDetail;
  } else {
    return [...levels]; // switch default: untouched
  }
  if (drop >= n) drop = n - 1;
  return levels.slice(drop);
}
/** TexMerge::base_tex_size of the EoL region (0x13000000), for documentation/tests. */
export const EOL_REGION_BASE_TEX_SIZE = 1024;

/**
 * 'landscape' = a terrain colour texture drawn through TexMerge (cropped +
 * re-tiled per Landscape Texture Detail), 'landscapeAlpha' = a TexMerge
 * terrain/road alpha map (point-subsampled to the merge size),
 * 'environment' = everything else (ImgTex::CreateD3DTexture's shift).
 */
export type TextureKind = 'landscape' | 'landscapeAlpha' | 'environment';

export interface TexturePrefValues {
  textureFiltering: TextureFilteringMode;
  landscapeTextureDetail: number;
  environmentTextureDetail: number;
}

/** Render.TextureFiltering: an integer choice 0..3, anything else = the retail default (Trilinear). */
export function normalizeTextureFiltering(v: unknown): TextureFilteringMode {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 3
    ? (v as TextureFilteringMode)
    : RETAIL_DEFAULT_TEXTURE_FILTERING;
}

/** A texture-detail level is one of the registered values [4,3,2,1,0]; anything else = the given default. */
export function normalizeTextureDetail(v: unknown, fallback: number): number {
  return typeof v === 'number' && TEXTURE_DETAIL_VALUES.includes(v) ? v : fallback;
}

/**
 * Render::UpdateFromPreferences: a detail level becomes a texture scale —
 * 0 → FULL_RES (0), otherwise level − HALF_RES (1).
 */
export function retailTextureScale(level: number): number {
  return level === 0 ? 0 : level - 1;
}

/** ImgTex::CreateD3DTexture: environment textures are allocated at width >> scale. */
export function retailEnvironmentShift(level: number): number {
  return retailTextureScale(level);
}

/** TexMerge: the merged landscape textures are base_tex_size >> ImageShift[scale]. */
export function retailLandscapeShift(level: number): number {
  const scale = retailTextureScale(level);
  return LANDSCAPE_IMAGE_SHIFT[Math.min(scale, LANDSCAPE_IMAGE_SHIFT.length - 1)];
}

/**
 * Our shift for environment textures, relative to the retail default High
 * (1) whose scale is 0 — today's full portal-level texture. [0,0,1,2,3].
 */
export function environmentDetailShift(level: number): number {
  return Math.max(0, retailEnvironmentShift(level) - retailEnvironmentShift(RETAIL_DEFAULT_ENVIRONMENT_TEXTURE_DETAIL));
}

/**
 * TexMerge::RestoreSurface @ 00504910 / MakeNewSurface @ 005049b0: the side
 * of the merged per-cell landscape texture, `base_tex_size >>
 * ImageShift[scale]` floored at min_tex_size (the landblock-LOD divisor
 * CLandBlockStruct::GetCellRotation packs into bits 28+ of the surface code
 * is 1 for full 8×8-cell landblocks; reduced-LOD blocks use 4, which
 * TerrainRenderer models by registering their clones at base_tex_size / 4 —
 * DECOMP.terrain-lod). EoL (1024):
 * Very High 1024, High 1024, Medium 512, Low 256, Very Low 64.
 */
export function landscapeMergedSize(level: number, baseTexSize = EOL_REGION_BASE_TEX_SIZE): number {
  const size = baseTexSize >> retailLandscapeShift(level);
  return size < RETAIL_MIN_TEX_SIZE ? RETAIL_MIN_TEX_SIZE : size;
}

/**
 * The part of a terrain texture a merged cell shows: TileCSI / MergeTexture
 * copy source pixels 1:1, so an M-px cell holds the top-left min(M, S) px
 * of an S-px texture.
 */
export function landscapeTerrainImageSize(mergedSize: number, sourceSize: number): number {
  return Math.min(mergedSize, sourceSize);
}

/**
 * How many times that image repeats across one cell: M / min(M, S) — two
 * 512-px tiles at M = 1024, one at 512, one (cropped) below that. The
 * cell's texel count is always M.
 */
export function landscapeRepeatsPerCell(mergedSize: number, sourceSize: number): number {
  return mergedSize / landscapeTerrainImageSize(mergedSize, sourceSize);
}

/** How a texture's mip chain is sampled: `linear` (trilinear), `nearest` (Bilinear: the mip filter demoted to POINT) or `none` (no mip chain). */
export type MipFilter = 'linear' | 'nearest' | 'none';

export interface SamplerFilters {
  mipFilter: MipFilter;
  anisotropy: number;
}

/**
 * RenderDeviceD3D::SetSamplerFilterMode for a LINEAR/LINEAR/LINEAR request
 * (the world material default, :74076-74078): Bilinear demotes the mip
 * filter to POINT; Trilinear and Sharp keep LINEAR mips (Sharp adds the LOD
 * bias, see `mipLodBiasFor`); Anisotropic promotes min + mag to
 * ANISOTROPIC at the device's cap (D3D's MAXANISOTROPY is left at the
 * device value, so the degree is the driver's - ours uses the WebGL max).
 */
export function samplerFilters(mode: TextureFilteringMode, maxAnisotropy: number): SamplerFilters {
  const aniso = Math.max(1, Math.floor(maxAnisotropy));
  switch (mode) {
    case TEXTURE_FILTERING.BILINEAR:
      return { mipFilter: 'nearest', anisotropy: 1 };
    case TEXTURE_FILTERING.ANISOTROPIC:
      return { mipFilter: 'linear', anisotropy: aniso };
    case TEXTURE_FILTERING.SHARP:
    case TEXTURE_FILTERING.TRILINEAR:
    default:
      return { mipFilter: 'linear', anisotropy: 1 };
  }
}

/** The mip LOD bias BeginScene programs for a filtering choice. */
export function mipLodBiasFor(mode: TextureFilteringMode): number {
  return mode === TEXTURE_FILTERING.SHARP ? SHARP_MIP_LOD_BIAS : 0;
}

/**
 * Where an era's world samplers come from (EraWorldRules.textureSampling).
 *
 * - `'prefs'` (end of retail and the classic eras, which run its exe): the Config page's Texture
 *   Filtering choice through `samplerFilters`, mipmapped.
 * - `'bilinearNoMips'` (AC1999, BUG.ac1999-bilinear-no-mips): the Nov 1999 client's D3D6 path.
 *   Render_SetupD3DDevice @ 0x43d2a0 sets stage 0 MINFILTER (0x11) and MAGFILTER (0x10) to
 *   D3DTFN_LINEAR (2) and never sets MIPFILTER (0x12), which stays D3DTFP_NONE; the only other
 *   SetTextureStageState call is ADDRESS (0x0c, ACRender_SetSurface @ 0x5807a0). Every D3D texture
 *   is made by ImgTex_InitOther @ 0x42a34f with DDSD flags 0x1007 (CAPS | HEIGHT | WIDTH |
 *   PIXELFORMAT: no MIPMAPCOUNT) and caps 0x1800 / 0x5800 (TEXTURE + system / video memory: no
 *   MIPMAP or COMPLEX), so there is one level and nothing to mip. The client has no filtering
 *   option (its strings name no filter; PerformancePanel @ 0x594e00 offers texture resolution
 *   only), so the choice is fixed.
 */
export type TextureSamplingRule = 'prefs' | 'bilinearNoMips';

/** The filters an era's rule fixes, or null when the Config page's choice decides (`'prefs'`). */
export function fixedSamplerFilters(rule: TextureSamplingRule): SamplerFilters | null {
  return rule === 'bilinearNoMips'
    ? { mipFilter: 'none', anisotropy: 1 }
    : null;
}

/**
 * Holds the three preference values and the live sampler state (the era's rule, the anisotropy boost and cap, the HiFi mount, the era's environment shifts): what the
 * Config page chose, as acgl2's world samplers read it every frame. Retail's Render::UpdateFromPreferences + FlushGraphicsResources, minus the texture re-upload
 * (acgl2 owns its textures).
 */
export class TextureSamplerPrefs {
  private filtering: TextureFilteringMode = RETAIL_DEFAULT_TEXTURE_FILTERING;
  private landscapeDetail = RETAIL_DEFAULT_LANDSCAPE_TEXTURE_DETAIL;
  private environmentDetail = RETAIL_DEFAULT_ENVIRONMENT_TEXTURE_DETAIL;
  private maxAnisotropy = 1;
  /** RenderTexture::ShouldDropHighDetail's DBCache probe: client_highres.dat is mounted. */
  private hiFiMounted = false;
  /** The mip LOD bias (Sharp: -1.4; an era's fixed samplers: 0). */
  private bias = mipLodBiasFor(this.filtering);
  /** The era's fixed samplers (EraWorldRules.textureSampling), or null for the Config page's choice. */
  private fixed: SamplerFilters | null = null;
  /** Enhanced Graphics' maximum-anisotropy boost (setAnisotropyBoost); off = the Config page's choice alone. */
  private anisoBoost = false;

  get values(): TexturePrefValues {
    return {
      textureFiltering: this.filtering,
      landscapeTextureDetail: this.landscapeDetail,
      environmentTextureDetail: this.environmentDetail,
    };
  }

  get textureFiltering(): TextureFilteringMode { return this.filtering; }
  get landscapeTextureDetail(): number { return this.landscapeDetail; }
  get environmentTextureDetail(): number { return this.environmentDetail; }
  get mipLodBias(): number { return this.bias; }

  /**
   * The era's sampling rule (EraWorldRules.textureSampling), set once at boot before the first
   * world texture: `'bilinearNoMips'` samples every world texture bilinear, no mip chain, anisotropy 1 and no LOD bias,
   * whatever Texture Filtering a session of another era stored (the stored value is kept).
   * Returns whether it changed.
   */
  setSamplingRule(rule: TextureSamplingRule): boolean {
    const next = fixedSamplerFilters(rule);
    if ((next === null) === (this.fixed === null)) return false;
    this.fixed = next;
    this.bias = next ? 0 : mipLodBiasFor(this.filtering);
    return true;
  }

  /** The current rule: whether the Config page's Texture Filtering choice reaches the samplers. */
  get samplingRule(): TextureSamplingRule { return this.fixed ? 'bilinearNoMips' : 'prefs'; }

  /**
   * Enhanced Graphics' anisotropy boost: while on (and no era fixes the samplers) every world texture
   * uses the device's maximum anisotropy, whatever Texture Filtering the Config page chose; off puts the
   * Config page's choice back. The 1999 era rule ignores it. Returns whether it changed anything.
   */
  setAnisotropyBoost(on: boolean): boolean {
    if (on === this.anisoBoost) return false;
    this.anisoBoost = on;
    return !this.fixed;
  }

  get anisotropyBoost(): boolean { return this.anisoBoost; }

  /** The device cap (renderer.capabilities.getMaxAnisotropy()). */
  setMaxAnisotropy(max: number): void {
    this.maxAnisotropy = Math.max(1, Math.floor(max));
  }

  getMaxAnisotropy(): number { return this.maxAnisotropy; }

  /**
   * The anisotropy every world texture is sampled at right now: 1 under a fixed era
   * rule (AC1999's bilinear), else the Config page's filtering (the device cap for Anisotropic) or the device cap under the Enhanced
   * boost. acgl2 reads this every frame, so it allocates nothing.
   */
  effectiveAnisotropy(): number {
    if (this.fixed) return this.fixed.anisotropy;
    const own = this.filtering === TEXTURE_FILTERING.ANISOTROPIC ? Math.max(1, Math.floor(this.maxAnisotropy)) : 1;
    return this.anisoBoost && own < this.maxAnisotropy ? this.maxAnisotropy : own;
  }

  /**
   * The mip filter every world texture is sampled with right now: Bilinear demotes the mip
   * filter to POINT ('nearest'), the 1999 era's fixed sampler has no mips ('none'), every other choice keeps linear mips. Allocation-free: acgl2 reads it every frame.
   */
  effectiveMipFilter(): MipFilter {
    if (this.fixed) return this.fixed.mipFilter;
    return this.filtering === TEXTURE_FILTERING.BILINEAR ? 'nearest' : 'linear';
  }

  /** Whether client_highres.dat is mounted (the HiFi DAT ShouldDropHighDetail looks for). */
  get highResMounted(): boolean { return this.hiFiMounted; }

  /** Mount / unmount the HiFi DAT. Retail mounts it at startup when the file exists; ours fetches it on demand. Returns whether it changed. */
  setHighResMounted(mounted: boolean): boolean {
    if (mounted === this.hiFiMounted) return false;
    this.hiFiMounted = mounted;
    return true;
  }

  /**
   * DropUnwantedLevels for a kind: the highres level is drawn only for
   * environment textures at Very High with the HiFi DAT mounted.
   */
  usesHighResLevel(kind: TextureKind): boolean {
    return kind === 'environment'
      && this.environmentDetail === VERY_HIGH_ENVIRONMENT_TEXTURE_DETAIL
      && this.hiFiMounted;
  }

  /**
   * The shift a kind currently uses: the environment texture shift, or for
   * the landscape kinds retail's merge shift (ImageShift[scale]).
   */
  shiftFor(kind: TextureKind): number {
    return kind === 'environment'
      ? this.envShifts?.get(this.environmentDetail) ?? environmentDetailShift(this.environmentDetail)
      : retailLandscapeShift(this.landscapeDetail);
  }

  /** The era's environment shift per detail value, or null for end of retail's (environmentDetailShift). */
  private envShifts: ReadonlyMap<number, number> | null = null;

  /** The era's environment shifts as setEnvironmentShifts last took them (null: end of retail's); a worker's copy mirrors them. */
  get environmentShifts(): ReadonlyMap<number, number> | null { return this.envShifts; }

  /**
   * The era's environment-texture shifts (EraWorldRules.textureDetailMenu): `shifts[i]` for
   * `values[i]`. 1999 shifts every non-landscape texture by .rdata 0x5f75a8 = {0, 1, 2, 4}[item]
   * (0x0042a732), so its coarsest item ("1/8") is a 4-bit shift where end of retail's Very Low is 3.
   * Null keeps end of retail's. Set once at boot.
   */
  setEnvironmentShifts(menu: { values: readonly number[]; shifts: readonly number[] } | null): boolean {
    const next = menu ? new Map(menu.values.map((v, i) => [v, menu.shifts[i]] as const)) : null;
    const same = next === null ? this.envShifts === null
      : this.envShifts !== null && next.size === this.envShifts.size && [...next].every(([k, v]) => this.envShifts!.get(k) === v);
    if (same) return false;
    this.envShifts = next;
    return true;
  }

  /** The current merged per-cell landscape texture size for a region's base_tex_size. */
  landscapeMergedSize(baseTexSize = EOL_REGION_BASE_TEX_SIZE): number {
    return landscapeMergedSize(this.landscapeDetail, baseTexSize);
  }

  /**
   * Adopt (partial) preference values; invalid values fall back to the
   * retail defaults. Returns true when anything changed.
   */
  set(prefs: Partial<Record<keyof TexturePrefValues, unknown>>): boolean {
    const next: TexturePrefValues = {
      textureFiltering: 'textureFiltering' in prefs ? normalizeTextureFiltering(prefs.textureFiltering) : this.filtering,
      landscapeTextureDetail: 'landscapeTextureDetail' in prefs
        ? normalizeTextureDetail(prefs.landscapeTextureDetail, RETAIL_DEFAULT_LANDSCAPE_TEXTURE_DETAIL)
        : this.landscapeDetail,
      environmentTextureDetail: 'environmentTextureDetail' in prefs
        ? normalizeTextureDetail(prefs.environmentTextureDetail, RETAIL_DEFAULT_ENVIRONMENT_TEXTURE_DETAIL)
        : this.environmentDetail,
    };
    const changed = next.textureFiltering !== this.filtering
      || next.landscapeTextureDetail !== this.landscapeDetail
      || next.environmentTextureDetail !== this.environmentDetail;
    if (!changed) return false;
    this.filtering = next.textureFiltering;
    this.landscapeDetail = next.landscapeTextureDetail;
    this.environmentDetail = next.environmentTextureDetail;
    this.bias = this.fixed ? 0 : mipLodBiasFor(this.filtering);
    return true;
  }
}

/** The one live preference set (retail: the static Render::m_RenderPrefs). */
export const textureSamplerPrefs = new TextureSamplerPrefs();
