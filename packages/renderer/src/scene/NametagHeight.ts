/**
 * An object's drawn height for the nametag rule (`nametagObjectHeight`: the tag goes over whichever is higher, the drawn object or its physics height), three-free (C1b-3f-2).
 *
 * It was `Box3.setFromObject` over the object's live three mesh, taken once per guid and kept: the FIRST non-empty box, whatever pose, placement and parts the mesh had that
 * moment. This is the same number from the figure itself: `figureBoundsAc` over the Setup, the ObjDesc's part changes, the object's live part frames (or, with none, its
 * placement) and the GfxObj vertex boxes, counting only the parts the world mesh built (`drawnOnly`: the dormant placeholder parts add nothing), the top above the object's
 * origin, floor 0.3, and 0 while nothing is readable yet. First-sight caching is kept (parity with the three client, fdf0e334).
 *
 * Retail has no such number: the retail client draws no floating names, and the nearest heights it computes are the Setup's `height` x scale (`CPartArray::GetHeight @ 005180b0`,
 * physics only: reach and move-to distances), the selection sphere (`CPartArray::GetSelectionSphere @ 00518b80`) and the examine portrait's part box
 * (`CPartArray::GetBoundingBox @ 00518ef0`). The drawn height is UtilityBelt's plugin rule, so first-sight is the parity choice.
 *
 * Held items count, as the live mesh's children did: each copy on the object's record (`ObjectRecord.held`, C1b-1) adds its item's parts at the pose `heldItemMatrixInto` gives
 * (the one the copy is drawn at and `HeldCopyPoses` composes), with the same first-sight keeping. A copy never holds a copy (a dart on an atlatl is a sibling of it on the holder's list, as retail's CHILDLIST has it), so nothing nests; an item's
 * own ObjDesc part changes are not known to the copy record (its `HeldCopyInfo` is the Setup and the ObjScale).
 */
import type { FigureDegrade, FigureFrame, FigureHeld } from '@ac/world-geom/figureBounds.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';
import type { SetupPartsSource } from '@ac/world-geom/setupParts.js';
import { PLACEMENT_RESTING } from '@ac/world-geom/SetupModelGroup.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { heldCopyInfo } from '../models/HeldRecords.js';
import { elidePartsOn } from '../dreamweave/perf/perfSwitch.js';
import type { FigureBoundsSource } from '../ui/ExamineFigureBounds.js';
import type { CreatureFigure } from '../dreamweave/acgl2/creatureViews.js';

/** The least drawn height a tag keeps (the old rule's floor). */
export const NAMETAG_MIN_DRAWN_HEIGHT = 0.3;

type Frames = ArrayLike<FigureFrame | null | undefined> | null | undefined;

/**
 * The degrade system as the nametag height reads it: `neverDrawn` answers false when part elision is off (`elidePartsOn`: the world mesh then builds the placeholder parts, so they
 * count, as `drawnOnly` follows what the mesh built). `chainFor` is the system's own.
 */
export function nametagDegrade(base: FigureDegrade, elideOn: () => boolean = elidePartsOn): FigureDegrade {
  return { chainFor: (id) => base.chainFor(id), neverDrawn: (id) => elideOn() && base.neverDrawn?.(id) === true };
}

/**
 * The items held on `holder`'s parts, from its record's `held` list: each copy's Setup and ObjScale (`heldCopyInfo`), the placement it was built with and the location it hangs at.
 * A copy filed without its info, or whose Setup is not readable now, is left out (the old mesh had no such child either; the height is kept at first sight, as it was). Undefined for none.
 */
export function heldFiguresOf(holder: ObjectRecord | null | undefined, loadSetup: (setupId: number) => SetupPartsSource | null): FigureHeld[] | undefined {
  if (!holder || holder.held.length === 0) return undefined;
  let out: FigureHeld[] | undefined;
  for (const copy of holder.held) {
    const info = heldCopyInfo(copy);
    const setup = info ? loadSetup(info.setupId) : null;
    if (!info || !setup) continue;
    (out ??= []).push({ setup, objScale: info.objScale, placement: Number.isNaN(copy.heldPlacement) ? PLACEMENT_RESTING : copy.heldPlacement, loc: copy.heldLoc });
  }
  return out;
}
type Desc = NonNullable<CreatureFigure['desc']>;

export class NametagHeights {
  private readonly kept = new Map<number, number>();
  private readonly out = new Float64Array(6);
  private readonly figure: { setupId: number; objScale: number; desc: Desc | null } = { setupId: 0, objScale: 1, desc: null };
  private readonly opts: { drawnOnly: boolean; placement: number; held: ReadonlyArray<FigureHeld> | undefined } = { drawnOnly: true, placement: 0, held: undefined };

  constructor(private readonly bounds: FigureBoundsSource) {}

  /**
   * The drawn height of the figure now (no keeping): `max(0.3, top of its drawn parts above its origin)`, or 0 when no part is drawn or a GfxObj the box needs is not
   * readable yet (the caller measures again next time). `frames` are the parts' live frames (null: the parts stand at `placement`); `held` is read inside the measure (see `heldFiguresOf`).
   */
  measure(setupId: number, objScale: number, desc: Desc | null, frames: Frames, placement: number, held?: () => ReadonlyArray<FigureHeld> | undefined): number {
    const missEpoch = datMissEpoch(); // before `held()`: a held item's Setup that missed leaves it out of the list
    const f = this.figure;
    f.setupId = setupId; f.objScale = objScale; f.desc = desc;
    this.opts.placement = placement;
    this.opts.held = held?.();
    // A streamed file that missed while the box was read (a degrade chain, a GfxObj, a held item's Setup): `DegradeLod.chainFor` answers null for it, so the part's level 0 and its
    // never-drawn test were judged on nothing. The box is not final: 0, and the caller measures again (the same idiom as buildWieldedItemMesh).
    const any = this.bounds(f, frames, 0, this.out, this.opts);
    if (!any || !noDatMissSince(missEpoch)) return 0;
    return Math.max(NAMETAG_MIN_DRAWN_HEIGHT, this.out[5]);
  }

  /** The kept height of `guid`: measured on the first call that finds something drawn, then never again. `frames` and `held` are read only when a measure is needed. */
  heightOf(guid: number, setupId: number, objScale: number, desc: Desc | null, frames: () => Frames, placement: number, held?: () => ReadonlyArray<FigureHeld> | undefined): number {
    let h = this.kept.get(guid);
    if (h === undefined) {
      h = this.measure(setupId, objScale, desc, frames(), placement, held);
      if (h > 0) this.kept.set(guid, h); // nothing drawn yet (parts still loading): no height to keep
    }
    return h;
  }
}
