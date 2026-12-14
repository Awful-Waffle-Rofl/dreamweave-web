/**
 * The miss rule of local dat streaming, for acgl2's loaders (docs/dat-streaming.md section 3.1; the same rule three's caches follow).
 *
 * A streamed dat answers a read of a file that EXISTS but is not resident yet with null, counts a miss (`datMissEpoch`) and queues the read; the file arrives
 * later and the store calls `noteDatMissResolved` (listeners: `onDatMissResolved`). A file the dat does not hold also reads as null, but counts NO miss. So
 * "null with the epoch moved" means "not yet", and "null with the epoch still" means "never". acgl2 must treat the first as retryable and the second as final:
 *
 *   - a result built across a "not yet" read is never cached (a Map entry of null or -1 would hide the file for the rest of the session);
 *   - the thing that was waiting for it (a block, a texture binding) is retried when the arrival signal fires, and by the slow poll (`MISS_POLL_MS`) after `MISS_GIVE_UP_MS`
 *     without progress: it is never forgotten.
 *
 * A whole-file dat never misses, so the epoch never moves, nothing here is ever recorded and every path costs what it did before.
 */
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';

/** A thing still waiting for a streamed file that has made no progress for this long (a listed file that never arrives, for example a failed read) leaves the per-arrival
 *  retry, so a stuck thing cannot cost a rebuild per signal for the rest of the session. It is NOT forgotten: the slow poll (`MISS_POLL_MS`) keeps asking, so a file that arrives late still
 *  completes it. Progress is per kind of waiter: a block's is one of its missed files having arrived, a texture's is its own first miss. */
export const MISS_GIVE_UP_MS = 120_000;
/** How often the slow poll asks again for everything still waiting (the arrival signal can be lost: a hidden tab, a store that failed and recovered). */
export const MISS_POLL_MS = 10_000;

/** The clock the give-up deadline reads; a test replaces it with `setMissClock`. */
let clock: () => number = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
export function missNow(): number { return clock(); }
export function setMissClock(fn: (() => number) | null): void { clock = fn ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now())); }

/** Structural reads (a GfxObj, Setup, Surface, Environment, EnvCell, ...) that came back null because streaming has not delivered them yet. Monotonic. */
let structural = 0;
export function structuralMisses(): number { return structural; }

/**
 * The files the structural misses since `startMissRecord` named (id -> the dat it was read from): a block remembers which files it waits on, to tell progress (one of
 * them arrived) from a stuck wait, and to ask the dat whether one is resident now. The map exists only once a miss was recorded, so a load that misses nothing (every
 * whole-file dat) allocates nothing: `takeMissRecord` then answers the shared, frozen-by-convention `NO_MISSES`.
 */
export type MissRecord = ReadonlyMap<number, object>;
export const NO_MISSES: MissRecord = new Map<number, object>();
let recording = false;
let recorded: Map<number, object> | null = null;
export function startMissRecord(): void { recording = true; recorded = null; }
export function takeMissRecord(): MissRecord { const r = recorded ?? NO_MISSES; recording = false; recorded = null; return r; }

/** `src.getFileData(id)`, counting a null that is "not yet" (the epoch moved during the read) in `structuralMisses`. */
export function readStruct(src: { getFileData(id: number): ArrayBuffer | null }, id: number): ArrayBuffer | null {
  const e = datMissEpoch();
  const d = src.getFileData(id);
  if (d === null && !noDatMissSince(e)) { structural++; if (recording) (recorded ??= new Map()).set(id, src); }
  return d;
}

/** Whether `src` holds `id` resident right now (a peek: no miss counted, no read queued, no copy), or null when the source cannot say. */
export function residentNow(src: object, id: number): boolean | null {
  const f = (src as { isResident?: (fileId: number) => boolean | null }).isResident;
  return typeof f === 'function' ? f.call(src, id) : null;
}

/** True when a streamed file `id` is not here yet (a miss, not an absent file). Used before building something from files that may still be on their way. */
export function isPending(src: { getFileData(id: number): ArrayBuffer | null }, id: number): boolean {
  if (residentNow(src, id) === true) return false; // here: no read, so no copy of the file just to learn that
  const before = structural;
  try { readStruct(src, id); } catch { /* an unreadable file is not pending */ }
  return structural !== before;
}

export { datMissEpoch, noDatMissSince };
