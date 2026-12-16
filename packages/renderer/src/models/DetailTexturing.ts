/**
 * DetailTexturing — retail's "Environment Detail Textures" pass
 * (CORE.17.h.g.c.b): a second, higher-frequency texture the EoL client
 * blends over every building shell and env-cell wall.
 *
 * Ground truth (decompiled acclient, build ac1_sep13 — reference/client-eol):
 *  - `SmartBox::SetDetailTexturing @ 00451df0` → `LScape::SetDetailTexturing
 *    @ 00506b40`(landscape, building = pref, environment = pref, object = 0):
 *    the one Config toggle `Render.BuildingDetailTextures` drives BOTH the
 *    building and the environment surface; landscape/object detailing is
 *    compiled out (`Render::UpdateFromPreferences` :325054 forces landscape
 *    false, object is passed 0). The 1999 client still draws the landscape
 *    pass behind its own checkbox: see "The landscape pass" below (webac#23).
 *  - `LScape::SetDetailTexturing` reads `TexMerge::GetDetailTiling(i)` /
 *    `GetDetailTex(i)` (@ 00503a10 / 005039e0) = `terrain_desc[i].terrain_tex
 *    ->detail_tex_tiling / detail_tex_gid` by LIST INDEX i — 0 landscape,
 *    1 building, 2 environment, 3 object — and `GenerateDetailSurface @
 *    00506230` wraps the 0x05 texture in a custom CSurface (type | 0x20000).
 *    EoL region 0x13000000: building = environment = 0x5001787 (256×256,
 *    dark RGB ≈ 42 with a low-mean alpha ≈ 34) at tiling 4.
 *  - `RenderDeviceD3D::DrawEnvCell @ 0059f170` / `DrawBuilding @ 0059f2a0`
 *    set `Render::curr_detail_surface` (+ tiling, src blend 9, dst blend 6)
 *    around the cell structure / building-part draws only — the objects
 *    inside a cell and everything else draw with it null.
 *  - `RenderDevice::m_caps.bCanDoSinglePassDetailing` is only ever assigned
 *    false (ctor @ 0059dcd0) in the EoL binary, and every runtime GfxObj /
 *    CEnvCell uses a built mesh (`use_built_mesh = 1` under
 *    `DBCache::IsRunTime`, :293681 / :300575), so the shipped path is the
 *    SECOND DRAW in `D3DPolyRender::RenderMeshSubset @ 0059ca10`:
 *    `ACRender::SetDetailSurfaceInternal(0) @ 006b6280` binds the detail
 *    texture to stage 0 (WRAP, LINEAR — the sampler pref promotion applies),
 *    blend (SRCBLEND 9 = D3DBLEND_DESTCOLOR, DESTBLEND 6 = INVSRCALPHA —
 *    `SetBlendFunction @ 005a2b90` passes the enum straight to
 *    SetRenderState 0x13/0x14), depth LESSEQUAL, then
 *    `SetStageFFTexCoordIndex(0, 1)` selects UV set 1 = `curr_detail_tiling`
 *    × UV set 0 (`SetDetailTiling @ 0059c150`, FVF 0x252) and the subset is
 *    drawn again. Stage 0 keeps `SetSurface @ 0059c4d0`'s ops: COLOROP
 *    MODULATE(TEXTURE, DIFFUSE), ALPHAOP MODULATE(TEXTURE, DIFFUSE) (enum
 *    values pass straight to SetTextureStageState). The vertex diffuse is
 *    the fixed-function LIT colour (SetFFLighting true; material colour from
 *    the vertex, whose alpha is 0xff — `ConstructMesh` writes 0xffffffff,
 *    `SetStaticLightingVertexColors @ 0059cfe0` ORs 0xff000000).
 *
 *    So per pixel, with dst = texel·L already in the frame buffer:
 *        src  = detail.rgb · L,   src.a = detail.a
 *        out  = src · dst + dst · (1 − src.a)
 *             = texel · L · (1 + detail.rgb · L − detail.a)
 *    — a signed modulation: the texture's alpha darkens, its RGB (scaled by
 *    the light) brightens, all in the D3D8 gamma space the base pass used.
 *  - The view-depth fade (`ACRender::get_alpha_for_z @ 006b6230`: alpha 255
 *    below MY_MIN_Z_TO_DETAIL = 10 m, 0 beyond MY_MAX_Z_TO_DETAIL = 50 m,
 *    .rdata 0x8067b0/0x8067b4, linear between) is written only by the
 *    immediate-mode `DrawPolyInternal` / `landPolyDraw` paths, which the
 *    runtime built-mesh path never takes — recorded, not implemented.
 *
 * acgl2 draws both passes from the DAT itself (packages/acgl2/src/gl/DetailTextures.ts, shaders/detailMirror.ts); what is here is the three-free state the Config page and the
 * boot drive (the toggles, the region's surfaces, whether the landscape texture is see-through) and the retail per-pixel equations the acgl2 shaders are pinned against.
 */
import {
  regionDetailSurfaces, type RegionDetailSurfaces, type TerrainDescLike,
} from '@ac/world-geom/detailSurfaces.js';

export type DetailKind = 'building' | 'environment';

/** An sRGB triple / quad in 0..1 (the D3D8 gamma space the passes ran in). */
export type Rgb = [number, number, number];
export type Rgba = [number, number, number, number];

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/**
 * One pixel of the retail detail pass. `texelSrgb` and `detail` are the
 * raw bytes / 255 (D3D8 gamma space), `light` the clamped lit vertex
 * diffuse. Returns the displayed sRGB value:
 *   clamp01( texel · L · (1 + detail.rgb · L − detail.a) )
 * which is exactly `clamp01( src·dst + dst·(1 − src.a) )` with
 * src = detail.rgb · L, src.a = detail.a, dst = texel · L.
 */
export function retailDetailModulation(texelSrgb: Rgb, light: Rgb, detail: Rgba): Rgb {
  const out: Rgb = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const dst = texelSrgb[c] * light[c];
    const src = clamp01(detail[c] * light[c]);
    out[c] = clamp01(src * dst + dst * (1 - detail[3]));
  }
  return out;
}

// ── The landscape pass (webac#23: the 1999 Performance panel's "Detail Texture: Landscape") ──
//
// 1999 client.exe (reference/ac1999/Client/decomp + disassembly):
//  - PerformancePanel @ 0x594e00 builds "Detail Texture" with a "Landscape" and an "Environment"
//    checkbox; ApplySettings @ 0x598430 passes (landscape, env, env, 0) to LScape_SetDetailTexturing
//    @ 0x44340f, which wraps GenerateDetailSurface(0) = terrain_desc[0]'s detail texture and sets
//    the landscape detail surface (0x65421c) and its tiling (0x61c504, the DetailTexTiling) — the
//    same LIST index 0 the EoL decomp reads (TexMerge::GetDetailTex @ 005039e0).
//  - The render-options defaults @ 0x42c236 zero all four flags: off until the player ticks it.
//  - The D3D device's block draw (0x57e9de) makes it the current detail surface, src blend 5
//    (SRCALPHA) / dst blend 6 (INVSRCALPHA), only for a block at full resolution (side == the
//    LandDefs side, 0x6573a0). Its triangle draw (0x583a58) then draws the land triangle a second
//    time when any vertex lies nearer than screen z 0.04: each vertex keeps its lit RGB, its alpha
//    is 255 below screen z 0.02, (1 − (z − 0.02) / 0.02) · 255 up to 0.04, 0 beyond, and its UVs
//    are the base cell UVs (CLandBlockStruct land_uvs, 0..1 across a cell) × the tiling. Screen z
//    is the camera z (which the 1999 view transform keeps divided by the focal length F) × F / 500
//    (0x61dbc8 = 0x61c4cc / 0x61c4d4 @ 0x57f87a), i.e. view depth / 500 m: 10 m to 20 m.
//  - Render_SetupD3DDevice @ 0x43d2a0 sets stage 0 COLOROP / ALPHAOP MODULATE(TEXTURE, DIFFUSE),
//    so per pixel, with dst = texel · L already drawn and a = detail.a · fade:
//        out = clamp(detail.rgb · L) · a + texel · L · (1 − a)
//  - The end-of-retail client keeps the same immediate-mode draw (ACRender::landPolyDraw
//    @ 006b6320, MY_MIN/MAX_Z_TO_DETAIL 10 / 50 m) but never reaches it: Render::
//    UpdateFromPreferences @ 0054d850 forces landscape detail off. EraWorldRules.
//    landscapeDetailTextures carries the era's fade; null: the era has no pass.
//

/** A landblock is 8 cells of 24 m (the landscape detail UV is one per cell). */
const LAND_CELL_SIZE = 24;

/** The per-vertex fade (0..1): the 1999 vertex alpha before its byte truncation. */
export function landscapeDetailFade(viewDepth: number, fade: { fadeMinZ: number; fadeMaxZ: number }): number {
  if (viewDepth < fade.fadeMinZ) return 1;
  if (viewDepth > fade.fadeMaxZ) return 0;
  return 1 - (viewDepth - fade.fadeMinZ) / (fade.fadeMaxZ - fade.fadeMinZ);
}

/**
 * One pixel of the landscape pass: `texelSrgb` and `detail` raw bytes / 255, `light` the clamped
 * lit vertex diffuse, `fade` the interpolated vertex alpha. SRCALPHA / INVSRCALPHA of
 * src = clamp(detail.rgb · L), src.a = detail.a · fade over dst = texel · L.
 */
export function retailLandscapeDetail(texelSrgb: Rgb, light: Rgb, detail: Rgba, fade: number): Rgb {
  const a = detail[3] * fade;
  const out: Rgb = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const dst = texelSrgb[c] * light[c];
    out[c] = clamp01(clamp01(detail[c] * light[c]) * a + dst * (1 - a));
  }
  return out;
}

/**
 * Whether a landscape detail texture is see-through enough to offer (webac#23): its mean alpha, the
 * pass's blend weight, is at most half (127 / 255). The retail detail textures weigh about 0.2
 * (1999 0x5001786: 51 everywhere; end of retail / Dark Majesty: 48-60). Classic Dereth 1.0 / 1.1
 * replace 0x5001786 with an opaque 512² image (alpha 255 everywhere), which would paint over the
 * ground near the camera, so those regions offer no option.
 */
export const LANDSCAPE_DETAIL_MAX_MEAN_ALPHA = 127;

export function landscapeDetailSeeThrough(rgba: { data: Uint8Array } | null): boolean {
  if (!rgba || rgba.data.length < 4) return false;
  let sum = 0;
  const n = rgba.data.length >> 2;
  for (let i = 3; i < rgba.data.length; i += 4) sum += rgba.data[i];
  return sum / n <= LANDSCAPE_DETAIL_MAX_MEAN_ALPHA;
}

/** The cell UV the 1999 land vertex carries (u east, v south, one per 24 m cell) × the tiling. */
export function landscapeDetailUv(worldX: number, worldNorth: number, tiling: number): [number, number] {
  return [worldX / LAND_CELL_SIZE * tiling, -worldNorth / LAND_CELL_SIZE * tiling];
}

/** Anything that can decode a 0x05 SurfaceTexture to RGBA (TextureManager.getRGBA). */
export interface DetailTextureSource {
  getRGBA(surfaceTextureId: number): { width: number; height: number; data: Uint8Array } | null;
}

/**
 * The live state of the pass: the Config toggles, the region's surfaces, and whether the era's landscape texture is see-through enough to offer.
 */
export class DetailTexturing {
  private enabled = true;
  private surfaces: RegionDetailSurfaces | null = null;
  /** webac#23 - the era's landscape pass (null: the era's client has none). */
  private landscapeRule: { fadeMinZ: number; fadeMaxZ: number } | null = null;
  /** The landscape checkbox (1999 default off, the render-options defaults @ 0x42c236). */
  private landscapeEnabled = false;
  /** The region's landscape detail texture would cover the ground (landscapeDetailSeeThrough false). */
  private landscapeOpaque = false;
  /** landscapeDetailSeeThrough per landscape detail GID (decoded once). */
  private readonly seeThroughByGid = new Map<number, boolean>();

  get isEnabled(): boolean {
    return this.enabled;
  }

  get loadedSurfaces(): RegionDetailSurfaces | null {
    return this.surfaces;
  }

  /**
   * webac#23 - the era's landscape pass rule (EraWorldRules.landscapeDetailTextures). Set once per page load: a region's landscape detail is only considered
   * where the era has the pass.
   */
  setLandscapeRule(rule: { fadeMinZ: number; fadeMaxZ: number } | null): void {
    this.landscapeRule = rule;
  }

  /** Whether the Config page offers the landscape row: the era has the pass and the loaded region's texture (if loaded yet) is see-through. */
  get landscapeAvailable(): boolean {
    return this.landscapeRule !== null && !this.landscapeOpaque;
  }

  get isLandscapeEnabled(): boolean {
    return this.landscapeEnabled;
  }

  /** The 1999 "Detail Texture: Landscape" checkbox -> LScape_SetDetailTexturing(landscape, ...). Returns whether it changed. */
  setLandscapeEnabled(on: boolean): boolean {
    if (this.landscapeEnabled === on) return false;
    this.landscapeEnabled = on;
    return true;
  }

  /** `Render.BuildingDetailTextures` -> `SmartBox::SetDetailTexturing(false, on)`. Returns whether it changed. */
  setEnabled(on: boolean): boolean {
    if (this.enabled === on) return false;
    this.enabled = on;
    return true;
  }

  /**
   * `LScape::SetDetailTexturing` for a region: the region's detail surfaces, and (only where the era has the landscape pass) whether terrain_desc[0]'s detail texture is
   * see-through (landscapeDetailSeeThrough), decoded once per GID.
   */
  loadSurfaces(texMerge: { terrainDesc: readonly TerrainDescLike[] }, source: DetailTextureSource): RegionDetailSurfaces {
    const surfaces = regionDetailSurfaces(texMerge);
    this.surfaces = surfaces;
    const land = this.landscapeRule ? surfaces.landscape : null;
    if (land && !this.seeThroughByGid.has(land.texGID)) {
      this.seeThroughByGid.set(land.texGID, landscapeDetailSeeThrough(source.getRGBA(land.texGID)));
    }
    this.landscapeOpaque = land !== null && !this.seeThroughByGid.get(land.texGID);
    return surfaces;
  }
}

export const detailTexturing = new DetailTexturing();
