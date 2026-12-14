/**
 * Shadow-caster classification (M6 step S1). This module only decides, at load / bind time, WHICH parts and batches
 * would cast into the host's sun-shadow cascade maps, so the later steps (depth-only draw into the host's cascade targets, S2) read a flag instead of
 * re-deriving the rule per frame. Nothing here changes a frame.
 *
 * ---- The rule being mirrored (the host's old three caster rule, deleted with the three shadow pass in C7: `casterClassOf`, `meshCasterClass`, `resolveCasters`; acgl2 is now the only implementation) ---------------------------
 *  - A material casts when its retail-lighting kind is `object` (never landscape, env-cell structure or sky; `cellobject` casters, the stabs in env cells, are
 *    EXCLUDED here on purpose, owner 2026-12-13: their shadows fall on cell floors, which do not receive), it is not additive
 *    (SRCALPHA / ONE) and it is not CULL_NONE (particles, the portal tunnel: neither is a World part).
 *  - An opaque surface casts. A clip-map surface (alpha test WITH depth write) casts with its alpha ref. A surface whose ONLY blend source is the
 *    Translucent bit (no Alpha / InvAlpha / Additive / Base1ClipMap bit, and a texture with no texel of alpha below 128) casts as an opaque one when its
 *    opacity (1 - the surface's translucency) is at least `CASTER_MIN_TRANSLUCENT_OPACITY`; any other blended surface never casts.
 *  - The host decides this per THREE MESH and a mesh casts only when ALL its materials qualify. The host's model renderer builds one mesh per
 *    (surface, clamp, sidedness) group of a GfxObj, each with ONE material (`ModelRenderer.createMesh`; pooled scenery, statics and buildings share the same
 *    sub-meshes in an InstancedMesh per sub-mesh), so the unit that must qualify is a single surface: acgl2's BATCH ROW (one per (surface, clamp) of a mesh).
 *    A part with one opaque and one additive batch therefore casts with its opaque batch only; the part-level flags below say "at least one batch
 *    casts", and `ModelLib.batchCaster` answers per batch for the draw.
 *  - Size: the host tests the sub-mesh's geometry bounding sphere times `mesh.scale`. That geometry is the WHOLE GfxObj's vertex buffer (every sub-mesh
 *    shares it), and `mesh.scale` is 1 for a sub-mesh (a Setup part's scale sits on the part's group node, an instance's scale in its matrix), so the radius is
 *    the part's level-0 mesh `radius` with NO part, instance or ObjScale factor. Below `CASTER_MIN_RADIUS` (0.5 m) a mesh never casts; below
 *    `CASTER_FAR_MIN_RADIUS` (1 m) it casts into the near cascade only.
 *  - Character parts (a creature's or the player's, and anything attached under them: a held item) cast into the near cascade only, at any size.
 *
 * ---- Per frame, not at load ---------------------------------------------------------------------------------------------------------------------
 *  `CasterCursor` skips a row that is not drawn at all: a freed row, a dynamic row that is not posed (hidden object), and PART_UNDRAWN (translucency 1,
 *  the host sets `mesh.visible = false` there). A FADED part (PART_FADED) is still listed and carries `CASTER_FADED` in the cursor's flags: the host keeps
 *  `castShadow` on a mesh that fades after it was classified (the fade only swaps the material copy), so the part still casts there; the bit is for the
 *  census and for S2 to decide.
 *
 * ---- Known granularity gaps (documented, pinned by tests) ---------------------------------------------------------------------------------------
 *  - The class is read from the part's LEVEL-0 mesh. A lower degrade level that drops a surface is not looked at.
 *  - A surface slot's class is fixed when its binding is made. A binding refused for texture-array space (degraded) is classified as having cut-outs
 *    (the host does the same for an unreadable image) and keeps that class after it is upgraded; an ObjDesc remap changes a batch's texture at draw time,
 *    the class stays the base surface's.
 *  - The host's doorway cull re-shows its hidden casters for the shadow pass; acgl2 has no doorway cull of its own over this list, so there is nothing to mirror.
 */
import { SurfaceType } from '@ac/dat-parser/file-types/Surface.js';
import { D3DBlend, surfaceDrawState } from '@ac/world-geom';
import { PART_UNDRAWN, PART_FADED } from './PartFade.js';
import type { World } from './World.js';

/** Part-level caster bits (`World.casterFlags`): the part has at least one batch casting into the near cascade / the far cascade / with an alpha test. */
export const CASTER_NEAR = 1;
export const CASTER_FAR = 2;
export const CASTER_CLIP = 4;
/** Cursor-only bit (never stored): the part is faded now (PART_FADED). */
export const CASTER_FADED = 8;

/** A surface slot's caster class. */
export const SURF_NO_CAST = 0;
export const SURF_OPAQUE = 1;
export const SURF_CLIP = 2;

/** `SH_MIN_CASTER_RADIUS_M`, `SH_FAR_MIN_CASTER_RADIUS_M`, `SH_MIN_TRANSLUCENT_CASTER_OPACITY` (the host's old gfx/shadows/constants.ts, deleted in C7). */
export const CASTER_MIN_RADIUS = 0.5;
export const CASTER_FAR_MIN_RADIUS = 1.0;
export const CASTER_MIN_TRANSLUCENT_OPACITY = 0.25;

export const CASCADE_NEAR = 0;
export const CASCADE_FAR = 1;

const OTHER_BLEND_BITS = SurfaceType.Alpha | SurfaceType.InvAlpha | SurfaceType.Additive | SurfaceType.Base1ClipMap;

/** Whether the surface's blend comes only from the Translucent bit (the host's TRANSLUCENT_SURFACE_KEY, before the texture cut-out test). */
export function isTranslucentOnlyType(type: number): boolean {
  return (type & SurfaceType.Translucent) !== 0 && (type & OTHER_BLEND_BITS) === 0;
}

/** Whether an RGBA image has a texel with alpha below 128 (the host's `textureHasCutouts`). */
export function hasCutoutTexels(data: ArrayLike<number>, width: number, height: number): boolean {
  const n = width * height * 4;
  if (data.length < n || n === 0) return true; // not a readable RGBA image counts as having cut-outs
  for (let i = 3; i < n; i += 4) if (data[i] < 128) return true;
  return false;
}

/**
 * The caster class of one surface: `type` its SurfaceType bits, `translucency` its own translucency (0..1), `textured` whether it has a texture to alpha-test
 * (the host's clip alpha test needs one), `cutouts` whether that texture has cut-out texels (read only for a Translucent-only surface).
 */
export function surfaceCasterClass(type: number, translucency: number, textured: boolean, cutouts: boolean): number {
  const st = surfaceDrawState(type);
  if (!st.blend) return SURF_OPAQUE;
  if (st.src === D3DBlend.SrcAlpha && st.dst === D3DBlend.One) return SURF_NO_CAST; // AdditiveBlending
  if (st.alphaTest && st.depthWrite && textured) return SURF_CLIP;
  if (isTranslucentOnlyType(type) && !cutouts && 1 - translucency >= CASTER_MIN_TRANSLUCENT_OPACITY) return SURF_OPAQUE;
  return SURF_NO_CAST;
}

/**
 * The part-level bits for a mesh whose batches have classes `classOf(k)` (k in [0, n)) and whose geometry radius is `radius`.
 * A character part casts near-only at any size; anything else needs `radius` of at least 0.5 m for the near cascade and 1 m for the far one.
 */
export function partCasterBits(n: number, classOf: (k: number) => number, radius: number, character: boolean): number {
  let any = false, clip = false;
  for (let k = 0; k < n; k++) {
    const c = classOf(k);
    if (c === SURF_NO_CAST) continue;
    any = true;
    if (c === SURF_CLIP) clip = true;
  }
  if (!any) return 0;
  let bits = 0;
  if (character || radius >= CASTER_MIN_RADIUS) bits |= CASTER_NEAR;
  if (!character && radius >= CASTER_FAR_MIN_RADIUS) bits |= CASTER_FAR;
  if (bits !== 0 && clip) bits |= CASTER_CLIP;
  return bits;
}

/**
 * The read-only caster query: `begin(cascade)`, then `next()` until -1. Each `next()` returns the part row of the next caster of the cascade and sets
 * `flags` (CASTER_NEAR / FAR / CLIP of the part, plus CASTER_FADED while it is faded). It allocates nothing and is the PRE-CULL list: every live caster
 * whether or not the camera sees it (the shadow camera's own frustum test is the consumer's). One cursor iterates at a time; make a second one for a nested
 * walk. The order is ascending part row (dynamic band first), stable between calls.
 */
export class CasterCursor {
  private at = 0;
  private mask = CASTER_NEAR;
  /** Flags of the row `next` returned last. */
  flags = 0;
  constructor(private readonly w: World) {}

  begin(cascade: number): void {
    this.mask = cascade === CASCADE_FAR ? CASTER_FAR : CASTER_NEAR;
    this.at = 0; this.flags = 0;
  }

  next(): number {
    const w = this.w, cf = w.casterFlags, alive = w.alive, fl = w.flags, n = w.partLimit, mask = this.mask, band = w.dynCap, dyn = w.dyn;
    for (let i = this.at; i < n; i++) {
      const f = cf[i];
      if ((f & mask) === 0 || alive[i] === 0) continue;
      const wf = fl[i];
      if ((wf & PART_UNDRAWN) !== 0) continue;
      if (i < band && (dyn === null || !dyn.isRowPosed(i))) continue;
      this.at = i + 1;
      this.flags = (wf & PART_FADED) !== 0 ? f | CASTER_FADED : f;
      return i;
    }
    this.at = n; this.flags = 0;
    return -1;
  }
}
