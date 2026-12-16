/**
 * C1b-3e-3 (review of #686): the follow-up when the own look's streamed files were not resident (RELEASE.streaming-regression-gate), three-free.
 *
 * acgl2 loads the figure's files itself (a partly dressed figure redresses on its own backoff); what the HOST drew from the look while the files were missing - the combat overlay's
 * body height, the paperdoll, an open self-examination - asks again once they land. `watch()` is called when a look is worn: if the closure of its roots is resident nothing is
 * asked; otherwise it fetches them at the host's priority and, when they land, calls `landed` - unless a newer look, another Setup or the end of the session replaced this one meanwhile.
 * A failed fetch leaves the figure as drawn and is NOT retried (parity with fdf0e334: `rebuildOnArrival` in StreamingDats.ts ends with a rejection handler whose comment reads: failed fetch, stays as built; its
 * `MAX_STREAMED_REBUILDS` = 4 bounded re-REBUILDS that missed more files, which acgl2 has no analogue of: it loads the figure's files itself).
 */
export interface OwnLookNow { readonly look: object; readonly setupId: number; readonly roots: readonly number[] }

export interface OwnLookFilesDeps {
  /** The own look and Setup the host holds now with their closure roots; null when there is no own object or no look (or no streaming). */
  current(): OwnLookNow | null;
  /** Every root is resident. */
  resident(roots: readonly number[]): boolean;
  /** Fetch the roots (resolves when the closure is closed; rejects on a failed fetch). */
  ensure(roots: readonly number[]): Promise<unknown>;
  /** The files landed for the look that is still current. */
  landed(): void;
}

export function createOwnLookFilesWatcher(deps: OwnLookFilesDeps): () => void {
  return () => {
    const now = deps.current();
    if (now === null || deps.resident(now.roots)) return;
    void deps.ensure(now.roots).then(() => {
      const cur = deps.current();
      if (cur === null || cur.look !== now.look || cur.setupId !== now.setupId) return; // replaced in the meantime: not asked again
      deps.landed();
    }, () => { /* a failed fetch: the figure stays as drawn */ });
  };
}
