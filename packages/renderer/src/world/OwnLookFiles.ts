/**
 * C1b-3e-3 (review of #686): the follow-up when the own look's streamed files were not resident (RELEASE.streaming-regression-gate), three-free.
 *
 * acgl2 loads the figure's files itself (a partly dressed figure redresses on its own backoff); what the HOST drew from the look while the files were missing - the combat overlay's
 * body height, the paperdoll, an open self-examination - asks again once they land. `watch()` is called when a look is worn: if the closure of its roots is resident nothing is
 * asked; otherwise it fetches them at the host's priority and, when they land, calls `landed` - unless a newer look, another Setup or the end of the session replaced this one meanwhile.
 * A failed fetch is retried (the old `rebuildOnArrival` tried up to `MAX_STREAMED_REBUILDS` = 4 times); after `maxTries` the figure stays as drawn.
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
  readonly maxTries?: number;
}

export function createOwnLookFilesWatcher(deps: OwnLookFilesDeps): () => void {
  const maxTries = deps.maxTries ?? 3;
  const attempt = (now: OwnLookNow, tries: number): void => {
    void deps.ensure(now.roots).then(() => {
      const cur = deps.current();
      if (cur === null || cur.look !== now.look || cur.setupId !== now.setupId) return; // replaced in the meantime: not asked again
      deps.landed();
    }, () => {
      const cur = deps.current();
      if (cur === null || cur.look !== now.look || cur.setupId !== now.setupId) return;
      if (tries + 1 < maxTries) attempt(now, tries + 1);
    });
  };
  return () => {
    const now = deps.current();
    if (now === null || deps.resident(now.roots)) return;
    attempt(now, 0);
  };
}
