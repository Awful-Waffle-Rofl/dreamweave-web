/**
 * The miss rule of local dat streaming, for acgl2's loaders (docs/dat-streaming.md section 3.1; the same rule three's caches follow).
 *
 * A streamed dat answers a read of a file that EXISTS but is not resident yet with null, counts a miss (`datMissEpoch`) and queues the read; the file arrives
 * later and the store calls `noteDatMissResolved` (listeners: `onDatMissResolved`). A file the dat does not hold also reads as null, but counts NO miss. So
 * "null with the epoch moved" means "not yet", and "null with the epoch still" means "never". acgl2 must treat the first as retryable and the second as final:
 *
 *   - a result built across a "not yet" read is never cached (a Map entry of null or -1 would hide the file for the rest of the session);
 *   - the thing that was waiting for it (a block, a texture binding) is retried when the arrival signal fires, until `MISS_GIVE_UP_MS` has passed.
 *
 * A whole-file dat never misses, so the epoch never moves, nothing here is ever recorded and every path costs what it did before.
 */
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';

/** A thing still waiting for a streamed file is given up on after this long (a listed file that never arrives, for example a failed read): it then keeps what it has. */
export const MISS_GIVE_UP_MS = 120_000;

/** The clock the give-up deadline reads; a test replaces it with `setMissClock`. */
let clock: () => number = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
export function missNow(): number { return clock(); }
export function setMissClock(fn: (() => number) | null): void { clock = fn ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now())); }

/** Structural reads (a GfxObj, Setup, Surface, Environment, EnvCell, ...) that came back null because streaming has not delivered them yet. Monotonic. */
let structural = 0;
export function structuralMisses(): number { return structural; }

/** `src.getFileData(id)`, counting a null that is "not yet" (the epoch moved during the read) in `structuralMisses`. */
export function readStruct(src: { getFileData(id: number): ArrayBuffer | null }, id: number): ArrayBuffer | null {
  const e = datMissEpoch();
  const d = src.getFileData(id);
  if (d === null && !noDatMissSince(e)) structural++;
  return d;
}

/** True when a streamed file `id` is not here yet (a miss, not an absent file). Used before building something from files that may still be on their way. */
export function isPending(src: { getFileData(id: number): ArrayBuffer | null }, id: number): boolean {
  const before = structural;
  try { readStruct(src, id); } catch { /* an unreadable file is not pending */ }
  return structural !== before;
}

export { datMissEpoch, noDatMissSince };
