import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/** A part frame as the animation player gives it (AC axes). Structural: `@ac/dat-parser` `Frame` satisfies it. */
export interface PartFrameLike {
  readonly origin: { readonly x: number; readonly y: number; readonly z: number };
  readonly orientation: { readonly x: number; readonly y: number; readonly z: number; readonly w: number };
}

/**
 * C5b: write an object's part frames into its record (`ObjectRecord.setPartFrame`): each Setup part's frame LOCAL to the object root, in the renderer's Y-up axes, from the
 * pose the animation step just made (`frames`, indexed by Setup part index), a part with no animation frame at its rest placement (`rest`). The conversion is the one
 * `applyPartTransforms` does to a part node (position `(x, z, y)`, orientation `(-x, -z, -y, w)`) and `acFrameMatrixInto` does to the matrix acgl2 draws, so the
 * record's part and the drawn part are the same frame. `stamp` (the animation step's counter) lands in `partFrameStamp`. Allocates nothing once the record holds the slots.
 */
export function writePartFrames(rec: ObjectRecord, frames: ArrayLike<PartFrameLike | null | undefined> | null, rest: ArrayLike<PartFrameLike | null | undefined> | null, stamp: number): void {
  const nf = frames ? frames.length : 0, nr = rest ? rest.length : 0;
  const n = nf > nr ? nf : nr;
  rec.ensurePartFrames(n);
  for (let i = 0; i < n; i++) {
    const f = (i < nf ? frames![i] : undefined) ?? (i < nr ? rest![i] : undefined);
    if (!f) continue;
    const o = f.origin, q = f.orientation;
    rec.setPartFrame(i, o.x, o.z, o.y, -q.x, -q.z, -q.y, q.w);
  }
  rec.partFrameStamp = stamp;
}
