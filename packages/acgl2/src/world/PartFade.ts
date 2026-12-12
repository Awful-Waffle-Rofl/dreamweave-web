/**
 * Per-part translucency and luminosity (A4.0): the retail rules, as pure functions plus the two part flags the draw-list fill reads.
 *
 * ---- Retail (build 11.4186; the 11.6096 exe players run was not disassembled for this) ----------------------------------------
 *  Set:      CPhysicsObj::SetTranslucency @ 005115f0 / SetTranslucencyInternal @ 0050f960 (the value is floored at the object's
 *            `translucencyOriginal`, the server's PhysicsDesc Translucency) -> CPartArray::SetTranslucencyInternal @ 00518340 ->
 *            CPhysicsPart::SetTranslucency @ 0050e670, per part from the PartTranslucency hook (CPhysicsObj::SetPartTranslucency @ 00511730).
 *            A part of a CLOAKED object (`physobj->state & 0x100000`) ignores the call: that is the HOST's rule (it owns PhysicsState).
 *  t == 1    `draw_state |= 1`: CPhysicsPart::Draw @ 0050d7a0 returns before it draws anything. The part is UNDRAWN (no list record at all).
 *  t != 1    the bit is cleared; `curTranslucency = t`; when t and the part's diffuse and luminosity equal the GfxObj material's own
 *            (CurSettingsAreDefault @ 0050d9e0) the part's material copy is dropped (RestoreMaterial @ 0050df70), else CopyMaterial @ 0050d630 +
 *            CMaterial::SetTranslucencySimple @ 005396f0: Ambient.a = Diffuse.a = Specular.a = Emissive.a = 1 - t, then CheckAlphaValues @ 005396a0:
 *            `has_alpha` = any of those four is below 1.0 (single precision, so a t below ~6e-8 leaves it false).
 *  Draw:     RenderDeviceD3D::SetCurrentMaterial @ 0059fee0 (called by CPhysicsPart::Draw) installs the material and takes diffuse and ambient from it
 *            (SetFFDiffuseColorSource FromMaterial), so the vertex alpha of an object's mesh is replaced by 1 - t; stage 0 alpha is
 *            MODULATE(texture, diffuse) (D3DPolyRender::SetSurface @ 0059c4d0, SetStageFFAlphaSource stage 0). The output alpha is therefore
 *            textureAlpha x (1 - t). The surface's OWN translucency is a separate, OPEN question: SetSurface computes `curr_alpha` = (1 - translucency) * 255
 *            (disassembly 0059c792-0059c7a6) but only returns it, and RenderMeshSubset @ 0059ca10 discards the return, so the code read shows no alpha reaching
 *            a textured mesh draw from it. acgl2 and three both multiply (1 - surface translucency) in anyway, and so does the shader here; see the README.
 *  List:     D3DPolyRender::DrawMesh @ 0059d4a0, per subset, in this order: (1) not while drawing the sky, with s_AlphaDelayMask != 0 (0x820d88 = 14) and
 *            no detail surface; (2) a surface whose tag is in the mask goes to its own list (clip tag 8 -> the CLIP list, alpha / translucent tags -> the
 *            ALPHA list); (3) otherwise `s_AlphaDelayMask & 4` with the current material set and `has_alpha` -> AddMeshToAlphaList @ 0059c230 with
 *            clip = false: the ALPHA list. An opaque subset of a faded part therefore moves to the alpha list; a clip subset stays in the clip list; an
 *            alpha subset stays where it was. @ac/world-geom `classifySurface` is the same rule (its `materialHasAlpha`).
 *  State:    D3DPolyRender::SetSurface @ 0059c4d0 (the branch on the current material's `has_alpha`): unless the surface already blends WITHOUT an alpha
 *            test, the blend becomes SRCALPHA / INVSRCALPHA, the alpha test is switched off and depth writes are off (`local_8 = false`). A surface that
 *            already blends keeps its factors (an additive one stays additive). So a faded opaque or clip part draws as PIPE_MESH_ALPHA.
 *  Luminous: CPhysicsPart::SetLuminosity @ 0050e5f0 / SetLighting @ 0050e400 -> CMaterial::SetLuminositySimple @ 00539720 (Emissive.rgb = value).
 *            D3DPolyRender::RenderMeshSubset @ 0059ca10: a surface whose own `luminosity` is above 0 REPLACES the material's emissive with its own
 *            for that subset (saved and restored around the draw); a surface with no luminosity draws with the part's. So the emissive term is
 *            `surface > 0 ? surface : part` - the part value does NOT override a luminous surface, and it is never added to one. The emissive is summed
 *            into the vertex light before the [0, 1] clamp (RetailLighting's RETAIL_LIGHT_LINE, here `retailColor`).
 *
 * ---- Flags -----------------------------------------------------------------------------------------------------------------
 *  PART_FADED    the part's `has_alpha`: the draw-list fill puts its opaque subsets in the alpha list and its clip subsets in the clip list as alpha
 *                (`fadedPipeline`). `World.flags[i] & PART_FADED` is the per-part input `World.visitPart` hands to `ListFill.setPart`, which classifies the part's rows.
 *  PART_UNDRAWN  t == 1: the part draws nothing and is not counted as drawn.
 */

import { PIPE_CELL, PIPE_CELL_ALPHA, PIPE_CELL_CLIP, PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE } from '../draw/Pipelines.js';

/** Part flag: the part's material has alpha (translucency above 0): its subsets are classified as alpha / clip-as-alpha. */
export const PART_FADED = 32;
/** Part flag: translucency 1, the part's draw_state no-draw bit: nothing is drawn and it does not count as drawn. */
export const PART_UNDRAWN = 64;

/** Clamp a translucency to 0..1; NaN reads as 0 (callers that must refuse NaN check first). */
export function clampUnit(v: number): number {
  return v >= 1 ? 1 : v > 0 ? v : 0;
}

/**
 * The flag bits for part translucency `t`: PART_UNDRAWN at 1 (CPhysicsPart::SetTranslucency, `param_1 == 1.0`), PART_FADED when CheckAlphaValues
 * would see an alpha below 1.0 in single precision (`Math.fround(1 - t) < 1`), none otherwise.
 */
export function fadeBitsOf(t: number): number {
  if (t >= 1) return PART_UNDRAWN;
  return Math.fround(1 - t) < 1 ? PART_FADED : 0;
}

/**
 * Part material alpha: 1 - t in single precision (SetTranslucencySimple stores a float). The multiplier the alpha pass applies on top of the texture
 * alpha and the surface's own translucency.
 */
export function partAlphaOf(t: number): number {
  return Math.fround(1 - t);
}

/**
 * The emissive term of one subset: the surface's luminosity when it is above 0, else the part's (-1 = no part material = 0).
 * RenderMeshSubset @ 0059ca10; mirrored by `partEmissive` in the mesh and cell fragment shaders.
 */
export function emissiveOf(surfaceLuminosity: number, partLuminosity: number): number {
  return surfaceLuminosity > 0 ? surfaceLuminosity : partLuminosity > 0 ? partLuminosity : 0;
}

/**
 * The pipeline a batch row draws with when its part is faded (SetSurface's has_alpha branch): an opaque or clip subset becomes the plain alpha blend
 * (the same pipeline in the `mesh` and the `cell` family), every other pipeline keeps its own blend. Which LIST it goes to is the caller's: an opaque
 * row goes to the alpha list, a clip row stays in the clip segment of the op list (see `World.cull`).
 */
export function fadedPipeline(pipeline: number): number {
  switch (pipeline) {
    case PIPE_MESH_OPAQUE: case PIPE_MESH_CLIP: return PIPE_MESH_ALPHA;
    case PIPE_CELL: case PIPE_CELL_CLIP: return PIPE_CELL_ALPHA;
    default: return pipeline;
  }
}
