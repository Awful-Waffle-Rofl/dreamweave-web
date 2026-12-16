/**
 * The examine portrait's framing box from the figure itself (C1b-2b): `figureBoundsAc` (world-geom) over the figure's Setup, its ObjDesc part changes, the part frames the view
 * poses it with and the GfxObj vertex boxes. It replaces the CPU clone of the live mesh the host boxed with `Box3.setFromObject`; no scene graph and no three.js.
 *
 * The GfxObj boxes come from the host's geometry cache (`ModelRenderer.getGeometry`), kept here as six numbers each. A GfxObj that draws nothing (geometry with no triangles) is
 * not kept and adds nothing, as the old figure had no part for it. A GfxObj that is not readable now (`geometryOf` null: a streamed file not resident yet) is a different
 * thing: the box cannot be known, so the answer is false (the draw is refused, the canvas left empty) rather than a smaller box, and a later draw finds it once it lands.
 * The same holds for a part's degrade level-0 GfxObj.
 */
import { figureBoundsAc, gfxObjLocalBox, type FigureBoundsOptions, type FigureDegrade, type FigureFrame } from '@ac/world-geom/figureBounds.js';
import type { SetupPartsSource } from '@ac/world-geom/setupParts.js';
import type { Out } from '@ac/world-geom/math/types.js';
import { LruMap } from '@ac/world-geom/LruMap.js';
import type { CreatureFigure } from '../dreamweave/acgl2/creatureViews.js';

export interface ExamineBoundsDeps {
  /** The Setup (null: not readable now). */
  loadSetup(setupId: number): SetupPartsSource | null;
  /** The GfxObj's geometry arrays (null: not readable now). */
  geometryOf(gfxObjId: number): { readonly positions: ArrayLike<number>; readonly indices: ArrayLike<number> } | null;
  /** The degrade system (`DegradeLod`): a GfxObj's chain, whose level 0 the old figure's box counted beside the part's own GfxObj (see `figureBoundsAc`). */
  readonly degrade: FigureDegrade | null;
}

/** `UIHost.figureBoundsOf`: the AC-axes box [minX, minY, minZ, maxX, maxY, maxZ] of `figure` at `frames`, headed `headingDeg`, seeded at the origin; false when the figure has no Setup or no geometry. */
export type FigureBoundsSource = (figure: CreatureFigure, frames: ArrayLike<FigureFrame | null | undefined> | null | undefined, headingDeg: number, out: Out, opts?: FigureBoundsOptions) => boolean;

export function createFigureBoundsSource(deps: ExamineBoundsDeps): FigureBoundsSource {
  const boxes = new LruMap<number, Float64Array>(1024);
  const scratch = new Float64Array(6);
  /** Set when a GfxObj the box needs was not readable (as distinct from empty) during the current call. */
  let incomplete = false;
  const partChanges = new Map<number, number>();
  const gfxBox = (gfxObjId: number, out: Out): boolean => {
    let b = boxes.get(gfxObjId);
    if (!b) {
      const g = deps.geometryOf(gfxObjId);
      if (!g) { incomplete = true; return false; }
      if (!gfxObjLocalBox(g, scratch)) return false;
      b = Float64Array.from(scratch);
      boxes.set(gfxObjId, b);
    }
    for (let i = 0; i < 6; i++) out[i] = b[i];
    return true;
  };
  return (figure, frames, headingDeg, out, opts) => {
    const setup = figure.setupId ? deps.loadSetup(figure.setupId) : null;
    if (!setup) return false;
    partChanges.clear();
    for (const c of figure.desc?.animPartChanges ?? []) partChanges.set(c.partIndex, c.partId);
    incomplete = false;
    const any = figureBoundsAc(setup, partChanges, frames, figure.objScale ?? 1, headingDeg, gfxBox, deps.degrade, out, opts);
    return any && !incomplete;
  };
}
