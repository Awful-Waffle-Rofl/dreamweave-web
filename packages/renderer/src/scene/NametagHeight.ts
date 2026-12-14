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
 * Not counted (they were, through the live mesh's children): an item held in a hand, a part-attached extra. A held item rising above the head no longer raises the tag.
 */
import type { FigureFrame } from '@ac/world-geom/figureBounds.js';
import type { FigureBoundsSource } from '../ui/ExamineFigureBounds.js';
import type { CreatureFigure } from '../dreamweave/acgl2/creatureViews.js';

/** The least drawn height a tag keeps (the old rule's floor). */
export const NAMETAG_MIN_DRAWN_HEIGHT = 0.3;

type Frames = ArrayLike<FigureFrame | null | undefined> | null | undefined;
type Desc = NonNullable<CreatureFigure['desc']>;

export class NametagHeights {
  private readonly kept = new Map<number, number>();
  private readonly out = new Float64Array(6);
  private readonly figure: { setupId: number; objScale: number; desc: Desc | null } = { setupId: 0, objScale: 1, desc: null };
  private readonly opts = { drawnOnly: true, placement: 0 };

  constructor(private readonly bounds: FigureBoundsSource) {}

  /**
   * The drawn height of the figure now (no keeping): `max(0.3, top of its drawn parts above its origin)`, or 0 when no part is drawn or a GfxObj the box needs is not
   * readable yet (the caller measures again next time). `frames` are the parts' live frames (null: the parts stand at `placement`).
   */
  measure(setupId: number, objScale: number, desc: Desc | null, frames: Frames, placement: number): number {
    const f = this.figure;
    f.setupId = setupId; f.objScale = objScale; f.desc = desc;
    this.opts.placement = placement;
    if (!this.bounds(f, frames, 0, this.out, this.opts)) return 0;
    return Math.max(NAMETAG_MIN_DRAWN_HEIGHT, this.out[5]);
  }

  /** The kept height of `guid`: measured on the first call that finds something drawn, then never again. `frames` is read only when a measure is needed. */
  heightOf(guid: number, setupId: number, objScale: number, desc: Desc | null, frames: () => Frames, placement: number): number {
    let h = this.kept.get(guid);
    if (h === undefined) {
      h = this.measure(setupId, objScale, desc, frames(), placement);
      if (h > 0) this.kept.set(guid, h); // nothing drawn yet (parts still loading): no height to keep
    }
    return h;
  }
}
