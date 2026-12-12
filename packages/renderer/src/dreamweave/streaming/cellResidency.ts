/**
 * DreamWeave fork: EnvCell residency for the consumers that read a cell once and keep the answer (local dat streaming,
 * docs/dat-streaming.md section 6.10 "a synchronous read that misses ... and has no path back").
 *
 * On a streamed set (the player's own file read on demand, or a hosted set) the cell terrain and LandblockInfo are
 * resident, but an EnvCell (a dungeon or building interior cell) can still be in flight: `getFileData` answers null for
 * a file that EXISTS and fires its load. A consumer that records that null as "no such cell" (the autoplay planning
 * worker's `need` answer, the agent's cell graph) gets a wrong answer that outlives the arrival. This module is the
 * "not yet" half: it waits for the files, and only a file the dat really lacks (the store's exact `exists`, which
 * `request` reports as false) is absent.
 *
 * Whole dats never miss: callers build none of these (no store), so the whole-dat path is the code it always was.
 */
import type { DatName } from '@ac/dat-parser/streaming/DatSetFormat.js';
import { FetchPriority } from '../../dat/streaming/DatStore.js';
import { datMissEpoch, noDatMissSince, onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';

/** What the helpers need of a streamed store (`StreamingDats.store`): `request` resolves true once resident, false when the dat lacks the file. */
export interface CellRequester {
  request(dat: DatName, id: number, priority?: FetchPriority): Promise<boolean>;
}

/** The first EnvCell of a landblock: cells are numbered from 0x0100, and one request for any of them loads the landblock's whole bundle. */
export const FIRST_ENV_CELL = 0x0100;

/** Whether `id` is an EnvCell id (a dungeon or building interior cell), not terrain (0xFFFF) or LandblockInfo (0xFFFE). */
export function isEnvCellId(id: number): boolean {
  const low = id & 0xffff;
  return low >= FIRST_ENV_CELL && low < 0xfffe;
}

/**
 * Make these cells resident (Critical: a consumer is waiting on the answer). Resolves when every EnvCell id is resident or
 * known to be absent from the dat; ids that are not EnvCells are skipped. Never rejects: a store that failed leaves the
 * files unread, and the caller's own read then reports what it always did (the boot already told the player to reload).
 * Requests of one landblock share one bundle load inside the store.
 */
export async function ensureEnvCells(store: CellRequester, ids: Iterable<number>): Promise<void> {
  const waits: Promise<unknown>[] = [];
  for (const id of ids) {
    if (!isEnvCellId(id)) continue;
    waits.push(store.request('cell', id >>> 0, FetchPriority.Critical).catch(() => false));
  }
  if (waits.length > 0) await Promise.all(waits);
}

/** The landblock's EnvCells, resident (one request loads the bundle). Never rejects. */
export function ensureLandblockCells(store: CellRequester, landblock: number): Promise<void> {
  return ensureEnvCells(store, [(((landblock & 0xffff0000) >>> 0) | FIRST_ENV_CELL) >>> 0]);
}

/** `ensureLandblockCells` for a caller that cannot wait: starts the load so the next read finds the cells. */
export function kickLandblockCells(store: CellRequester, landblock: number): void {
  void ensureLandblockCells(store, landblock);
}

/**
 * A landblock's cell graph for the agent's synchronous host calls. `cache` keeps a graph only when it is complete (the
 * graph says so: a streamed file still in flight leaves it incomplete); an incomplete one is returned, not kept, and the
 * missing cells are requested (`onIncomplete`) so the next call builds the whole graph.
 */
export function graphFor<G extends { complete?: boolean }>(
  cache: Map<number, G>, landblock: number, build: (landblock: number) => G, onIncomplete?: (landblock: number) => void,
): G {
  const lb = (landblock & 0xffff0000) >>> 0;
  let g = cache.get(lb);
  if (!g) {
    g = build(lb);
    if (g.complete !== false) cache.set(lb, g);
    else onIncomplete?.(lb);
  }
  return g;
}

/**
 * The same graph for a caller that may wait (an async planner): when the first build is incomplete and a store exists, the
 * landblock's cells are awaited and the graph is built once more. Without a store (whole dats) the first build is the answer.
 */
export async function graphForReady<G extends { complete?: boolean }>(
  cache: Map<number, G>, landblock: number, build: (landblock: number) => G, store: CellRequester | null,
): Promise<G> {
  const lb = (landblock & 0xffff0000) >>> 0;
  const first = graphFor(cache, lb, build);
  if (first.complete !== false || !store) return first;
  await ensureLandblockCells(store, lb);
  return graphFor(cache, lb, build);
}

/**
 * Run a synchronous read whose answer the caller keeps until some key changes (a per-cell-change lookup). When the read
 * missed a streamed file (the miss epoch moved while it ran), `retry` runs once after the next arrival, so the caller can
 * forget what it kept and read again. A whole-dat read never moves the epoch, so this is the plain read.
 */
export function readRetryingOnArrival<T>(read: () => T, retry: () => void): T {
  const since = datMissEpoch();
  const result = read();
  if (!noDatMissSince(since)) {
    const off = onDatMissResolved(() => { off(); retry(); });
  }
  return result;
}
