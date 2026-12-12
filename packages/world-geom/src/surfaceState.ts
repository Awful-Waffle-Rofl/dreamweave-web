/**
 * Retail's per-surface draw decisions, three-free: D3DPolyRender::SetSurface @ 0059c4d0's blend / alpha-test /
 * depth-write state for a SurfaceType, the delayed list a batch goes to, the alpha-test reference, the
 * textured test and which texture (and palette) a surface asks for. The three.js renderer (MaterialFactory,
 * ModelRenderer) and the acgl2 renderer share this copy.
 */
import { SurfaceType } from '@ac/dat-parser/file-types/Surface.js';

/**
 * VISUAL.night-sky-clouds-vs-retail — whether retail blends a surface
 * additively (D3D SRCALPHA/ONE or ONE/ONE). `D3DPolyRender::SetSurface`
 * @ 0059c4d0 picks the Additive (0x10000) destination factor first, but a
 * Translucent (0x10) surface that is also alpha-tested (Base1ClipMap 0x4)
 * is then forced to SRCALPHA/INVSRCALPHA with the alpha test off. In the EoL
 * portal.dat that is exactly one surface: the Cloudy/Rainy cloud dome's
 * 0x08000023 (type 0x10114), which therefore composites like any alpha
 * cloud layer instead of glowing over the stars.
 */
export function surfaceBlendsAdditive(type: number): boolean {
  return surfaceDrawState(type).dst === D3DBlend.One;
}

/** The D3DBLEND factors D3DPolyRender::SetSurface @ 0059c4d0 chooses between. */
export const D3DBlend = { Zero: 1, One: 2, SrcAlpha: 5, InvSrcAlpha: 6 } as const;
export type D3DBlendFactor = (typeof D3DBlend)[keyof typeof D3DBlend];

/** D3DPolyRender::s_256AlphaTestRef (globals.tsv: 100) — palettized textures. */
export const ALPHA_TEST_REF_256 = 100;
/** D3DPolyRender::s_ddsAlphaTestRef (globals.tsv: 200) — every other texture. */
export const ALPHA_TEST_REF_DDS = 200;

/** The render state SetSurface leaves for one surface batch. */
export interface SurfaceDrawState {
  /** SetAlphaBlendEnable. */
  blend: boolean;
  src: D3DBlendFactor;
  dst: D3DBlendFactor;
  /** SetAlphaTestEnable (ALPHATESTFUNC_GREATEREQUAL against the test ref). */
  alphaTest: boolean;
  /** SetDepthBufferMode(zfunc, depthWrite) → D3DRS_ZWRITEENABLE. */
  depthWrite: boolean;
  /** SetFFFogAlphaDisabled(!fog) → D3DRS_FOGENABLE. */
  fog: boolean;
}

/**
 * RENDER.translucent-writes-depth — `D3DPolyRender::SetSurface` @ 0059c4d0's
 * blend / alpha-test / depth-write decision for a surface type, with the
 * per-draw inputs at their normal values (param_4 false: RenderPrefs
 * MultiPassAlpha is false; `skipChk` 0; no part material alpha — a faded
 * part is ObjectTranslucency's business):
 *
 *  - Alpha 0x100 → SRCALPHA / (Additive ? ONE : INVSRCALPHA), blended;
 *    else no InvAlpha 0x200 → ONE / (Additive ? ONE, blended : ZERO, opaque);
 *    else InvAlpha → INVSRCALPHA / (Additive ? ONE : SRCALPHA), blended.
 *  - Base1ClipMap 0x4 → alpha test on, blend on (ONE / INVSRCALPHA when
 *    nothing above blended).
 *  - Translucent 0x10 → when not blended yet or alpha-tested:
 *    SRCALPHA / INVSRCALPHA, blended, alpha test OFF (curr_alpha =
 *    1 − translucency, whatever its value — 0 included).
 *  - depth write = alpha-tested || not blended (`local_8`).
 *  - fog off for Additive (SetFFFogAlphaDisabled(true)).
 */
export function surfaceDrawState(type: number): SurfaceDrawState {
  const additive = (type & SurfaceType.Additive) !== 0;
  let src: D3DBlendFactor;
  let dst: D3DBlendFactor;
  let blend: boolean;
  if ((type & SurfaceType.Alpha) !== 0) {
    src = D3DBlend.SrcAlpha; dst = additive ? D3DBlend.One : D3DBlend.InvSrcAlpha; blend = true;
  } else if ((type & SurfaceType.InvAlpha) === 0) {
    src = D3DBlend.One;
    if (additive) { dst = D3DBlend.One; blend = true; } else { dst = D3DBlend.Zero; blend = false; }
  } else {
    src = D3DBlend.InvSrcAlpha; dst = additive ? D3DBlend.One : D3DBlend.SrcAlpha; blend = true;
  }
  let alphaTest = false;
  if ((type & SurfaceType.Base1ClipMap) !== 0) {
    if (!blend) { src = D3DBlend.One; dst = D3DBlend.InvSrcAlpha; }
    blend = true;
    alphaTest = true;
  }
  if ((type & SurfaceType.Translucent) !== 0 && (!blend || alphaTest)) {
    src = D3DBlend.SrcAlpha; dst = D3DBlend.InvSrcAlpha; blend = true; alphaTest = false;
  }
  return { blend, src, dst, alphaTest, depthWrite: alphaTest || !blend, fog: !additive };
}

/**
 * SetSurface's alpha-test reference (0-255, ALPHATESTFUNC_GREATEREQUAL): s_256AlphaTestRef when the texture is
 * palettized (ImgTex::m_pPalette set), s_ddsAlphaTestRef otherwise.
 */
export function alphaTestRef(paletted: boolean): number {
  return paletted ? ALPHA_TEST_REF_256 : ALPHA_TEST_REF_DDS;
}

/**
 * RENDER.clip-map-deferral — which of retail's delayed lists a surface's
 * batch goes to. D3DPolyRender::ConstructMesh @ 0059dfa0 tags each batch:
 * Alpha / InvAlpha / Additive (0x10300) → 2, else Base1ClipMap → 8, else
 * Translucent → 4, else 0; DrawMesh @ 0059d4a0 delays a batch whose tag is
 * in s_AlphaDelayMask (.data 0x820d88 = 14) — tag 8 to the CLIP list, 2 / 4
 * to the ALPHA list (AddMeshToAlphaList @ 0059c230) — and FlushAlphaList
 * @ 0059d2e0 draws the clip list, then the alpha list, after the scene.
 */
export function surfaceDelayList(type: number): 'none' | 'clip' | 'alpha' {
  if ((type & (SurfaceType.Alpha | SurfaceType.InvAlpha | SurfaceType.Additive)) !== 0) return 'alpha';
  if ((type & SurfaceType.Base1ClipMap) !== 0) return 'clip';
  if ((type & SurfaceType.Translucent) !== 0) return 'alpha';
  return 'none';
}

/**
 * D3DPolyRender::DrawMesh @ 0059d4a0's textured test: `(surface->type & 6) != 0`
 * (Base1Image | Base1ClipMap). An unreadable surface counts as textured, so
 * it still draws (as the magenta fallback) instead of silently vanishing.
 */
export function surfaceIsTextured(surface: { type: number } | null): boolean {
  return !surface || (surface.type & 6) !== 0;
}

/** Which texture a surface asks the texture manager for: its id, the palette it is decoded with, and whether it is a clip map. */
export interface SurfaceTextureSource {
  /** The texture to decode: the surface's own, or its substitute from the ObjDesc's texture changes (one lookup, not a chain). */
  textureId: number;
  /**
   * The palette file to decode an indexed texture with: the override when one is given (0 included: an override of 0 means
   * "no palette", it does not fall back to the surface's own), else the surface's `origPaletteId`; undefined for none.
   * Always undefined when `paletteColors` is set.
   */
  paletteId: number | undefined;
  /** A composite palette (an ObjDesc's sub-palettes applied to the base palette) to decode with instead of a palette file. Wins over any palette id. */
  paletteColors: number[] | undefined;
  /** Base1ClipMap: the texture is decoded as a clip map (the alpha-tested cut-out path). */
  isClip: boolean;
}

/**
 * MaterialFactory.createMaterialFromSurface's texture choice, three-free. A surface that is not textured (neither Base1Image
 * nor Base1ClipMap) or carries no texture id asks for no texture (null; it draws its colour value). Otherwise the surface's
 * texture id is swapped through `textureOverrides` (an ObjDesc's TextureMapChange for this part, old SurfaceTexture id to new),
 * and the palette is the composite `paletteColors` if given (an empty array counts), else `paletteOverride ?? origPaletteId`
 * with 0 meaning none.
 */
export function surfaceTextureSource(
  surface: { type: number; origTextureId: number; origPaletteId: number },
  paletteOverride: number | undefined,
  textureOverrides: Map<number, number> | undefined,
  paletteColors: number[] | undefined,
): SurfaceTextureSource | null {
  const isClip = (surface.type & SurfaceType.Base1ClipMap) !== 0;
  const hasTexture = (surface.type & SurfaceType.Base1Image) !== 0 || isClip;
  if (!hasTexture || !surface.origTextureId) return null;
  let textureId = surface.origTextureId;
  if (textureOverrides?.has(textureId)) {
    textureId = textureOverrides.get(textureId)!;
  }
  if (paletteColors) return { textureId, paletteId: undefined, paletteColors, isClip };
  const paletteId = paletteOverride ?? surface.origPaletteId;
  return { textureId, paletteId: paletteId || undefined, paletteColors: undefined, isClip };
}
