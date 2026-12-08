/**
 * DreamWeave fork, auto-play Phase 0 (design: the auto-play worker scope doc, section 4): `performance.measure` spans and
 * per-frame sums for the auto-play work that runs on the main thread, so a live run can say how much of a frame it costs
 * before any of it is moved to a worker.
 *
 * Off (the DreamWeave default; `?diag=1` turns it on, the same switch as the frame phase timer, dreamweave/diagnostics.ts)
 * every wrapper hands back the function it was given: no wrapper, no clock read, no allocation per call. On, each call is
 * timed, recorded as one `performance.measure` named for its span, and added to that span's sum for the current frame; the
 * frame recorder (tools/lib/perf-frame-recorder.ts) and the hitch probe read and reset the sums with `takeFrame()`.
 *
 * Planner worker spans (dreamweave/autoplay/planner/plannerClient.ts, main-thread cost of the worker's traffic): `ap:handoff` is main's
 * handling of a received `graph` message (its checks and the cache seed; the structured-clone deserialize happens before the message
 * handler runs, so it is NOT inside the span: read it from the long task around it), and `ap:need` is each slice of a `need` answer
 * (the dat reads and the post).
 *
 * Spans nest and are not exclusive: `ap:graph` runs inside `ap:route` and inside the tour's first slice, so the span sums
 * must not be added to each other except where a report says so.
 */

/** Default cap on stored measures per span name: bounds the page's user-timing buffer on a long `?diag=1` session. */
export const AP_MEASURE_CAP = 50000;

/** The spans, in the order `takeFrame()` returns their sums. */
export const AP_SPAN_NAMES = ['ap:graph', 'ap:tour', 'ap:route', 'ap:ribbon-step', 'ap:lof', 'ap:probe', 'ap:handoff', 'ap:need'] as const;
export type ApSpanName = typeof AP_SPAN_NAMES[number];

export interface ApSpansOptions {
  /** Whether spans are recorded: `diagnosticsOn()` in main.ts. */
  enabled: boolean;
  /** The clock, ms (default performance.now). */
  now?: () => number;
  /** Records one measure (default performance.measure with the start and end as marks of the page clock). */
  measure?: (name: ApSpanName, start: number, end: number) => void;
  /** Most `performance.measure` entries kept per span name; later calls still add to the frame sums but make no entry (default AP_MEASURE_CAP). */
  measureCap?: number;
  /** Removes the stored measures of one span name from the page's timeline (default performance.clearMeasures). */
  clear?: (name: ApSpanName) => void;
  /** Gives the frame back between a sliced span's slices (default: a macrotask, setTimeout 0, as dungeonTour's own default). */
  yieldFrame?: () => Promise<void>;
}

export interface ApSpans {
  readonly enabled: boolean;
  readonly names: readonly ApSpanName[];
  /** `fn` timed under `name`; `fn` itself when off. A throw still closes the span and is rethrown. */
  wrap<A extends unknown[], R>(name: ApSpanName, fn: (...args: A) => R): (...args: A) => R;
  /** `obj[key]` replaced by a timed, bound copy of itself; nothing when off. */
  wrapMethod<T extends object>(obj: T, key: keyof T & string, name: ApSpanName): void;
  /**
   * A planner that builds its answer in slices and takes the function that gives the frame back between them (the dungeon
   * tour: `fn(isStale, yieldFrame)`): each slice is its own span, from the call (or the resume after a yield) to the next yield
   * (or the answer). `fn` itself when off.
   */
  sliced<R>(name: ApSpanName, fn: (isStale?: () => boolean, yieldFrame?: () => Promise<void>) => Promise<R> | null): (isStale?: () => boolean) => Promise<R> | null;
  /** Measures not stored because a span name hit the cap, by name (0 for a name under it). Their time is still in the frame sums. */
  dropped(): Record<string, number>;
  /** Starts a fresh run: the stored measures are cleared from the timeline, and the sums, stored and dropped counts are zeroed (the probe calls it at turn-on). */
  reset(): void;
  /** The sums since the last call, in AP_SPAN_NAMES order (ms), and the sums reset. All zeros when off. */
  takeFrame(): number[];
}

export function createApSpans(opts: ApSpansOptions): ApSpans {
  const enabled = opts.enabled;
  const now = opts.now ?? (() => performance.now());
  const measure = opts.measure ?? ((name, start, end) => { try { performance.measure(name, { start, end }); } catch { /* a missing or full timeline never breaks the game */ } });
  const clear = opts.clear ?? ((name) => { try { performance.clearMeasures(name); } catch { /* none to clear */ } });
  const yieldDefault = opts.yieldFrame ?? (() => new Promise<void>((r) => setTimeout(r, 0)));
  const cap = opts.measureCap ?? AP_MEASURE_CAP;
  const sums = new Float64Array(AP_SPAN_NAMES.length);
  const stored = new Float64Array(AP_SPAN_NAMES.length);
  const lost = new Float64Array(AP_SPAN_NAMES.length);
  const slot = (name: ApSpanName): number => AP_SPAN_NAMES.indexOf(name);
  const record = (name: ApSpanName, i: number, start: number, end: number): void => {
    sums[i] += end - start;
    if (stored[i] < cap) { stored[i]++; measure(name, start, end); } else lost[i]++;
  };

  function wrap<A extends unknown[], R>(name: ApSpanName, fn: (...args: A) => R): (...args: A) => R {
    if (!enabled) return fn;
    const i = slot(name);
    return (...args: A): R => {
      const t0 = now();
      try { return fn(...args); } finally { record(name, i, t0, now()); }
    };
  }

  return {
    enabled,
    names: AP_SPAN_NAMES,
    wrap,
    wrapMethod(obj, key, name) {
      if (!enabled) return;
      const f = obj[key] as unknown as (...a: unknown[]) => unknown;
      (obj as Record<string, unknown>)[key] = wrap(name, f.bind(obj));
    },
    sliced(name, fn) {
      if (!enabled) return fn;
      const i = slot(name);
      return (isStale) => {
        let open = now();
        const close = (): void => { if (open >= 0) { record(name, i, open, now()); open = -1; } };
        const yieldFrame = (): Promise<void> => { close(); return yieldDefault().then(() => { open = now(); }); };
        let p: Promise<unknown> | null;
        try { p = fn(isStale, yieldFrame); } catch (e) { close(); throw e; }
        if (p === null) { close(); return null; }
        return p.finally(close) as ReturnType<typeof fn>;
      };
    },
    reset() { for (const n of AP_SPAN_NAMES) clear(n); sums.fill(0); stored.fill(0); lost.fill(0); },
    dropped() { return Object.fromEntries(AP_SPAN_NAMES.map((n, i) => [n, lost[i]])); },
    takeFrame() {
      const out = Array.from(sums);
      sums.fill(0);
      return out;
    },
  };
}
