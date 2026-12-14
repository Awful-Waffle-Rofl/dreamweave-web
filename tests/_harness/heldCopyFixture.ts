import { dropHeldRecord } from '../../packages/renderer/src/models/HeldRecords.ts';
import { fileHeldCopy } from '../../packages/renderer/src/models/WieldedItemVisual.ts';

/** The slice of a scene node the held-copy helpers touch (no three import: a fixture node is any object of this shape). */
interface NodeLike { name: string; userData: Record<string, unknown>; parent: NodeLike | null; add(o: never): unknown; remove(o: never): unknown }

/**
 * Hang a `wielded_<loc>` copy (stamped `userData.wieldedGuid`) on `part` and file its record the way the wield step does (`attachHeldChild` -> `fileHeldCopy`): on the
 * record of the root `part` hangs under, with the copy's parts. No tree walk finds copies since C1b-3d-1, so a fixture that hangs a copy by hand must call this.
 */
export function hangCopy(part: NodeLike, copy: NodeLike): void {
  part.add(copy as never);
  fileHeldCopy(part as never, copy as never, copy.userData.wieldedGuid as number, Number(/^wielded_(\d+)$/.exec(copy.name)?.[1] ?? -1));
}

/** Take a copy off its part and hand its record back, as the unwield does (`destroyDrawnTree` -> `dropHeldRecord`). */
export function takeCopyOff(copy: NodeLike): void {
  copy.parent?.remove(copy as never);
  dropHeldRecord(copy);
}
