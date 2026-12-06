/**
 * Raw appraisal replies for the item hover popover, and the rules for asking again.
 *
 * `createAppraisalCache`: an LRU of the last `capacity` replies keyed by guid. An entry is fresh for `freshMs`; a stale
 * entry is still returned (the popover shows it at once) and the caller decides to refresh.
 *
 * `createAppraisalRequester`: at most one request in flight per guid and at most `perSecond` requests overall. The
 * in-flight mark ends on the reply (`settled`) or, when no reply ever comes (the client's resolve gate drops a guid it
 * cannot find), after `inflightTimeoutMs`.
 */
export interface CacheEntry<T> { data: T; at: number }

export interface AppraisalCache<T> {
  /** The entry for `guid` (refreshing its LRU position), or undefined. `fresh` is false once older than `freshMs`. */
  get(guid: number): { data: T; fresh: boolean } | undefined;
  put(guid: number, data: T): void;
  clear(): void;
  size(): number;
}

export const APPRAISAL_CACHE_CAPACITY = 200;
export const APPRAISAL_FRESH_MS = 10_000;

export function createAppraisalCache<T>(deps: { now: () => number; capacity?: number; freshMs?: number }): AppraisalCache<T> {
  const capacity = deps.capacity ?? APPRAISAL_CACHE_CAPACITY;
  const freshMs = deps.freshMs ?? APPRAISAL_FRESH_MS;
  const map = new Map<number, CacheEntry<T>>();
  return {
    get(guid) {
      const key = guid >>> 0;
      const e = map.get(key);
      if (!e) return undefined;
      map.delete(key); map.set(key, e); // most recently used goes last
      return { data: e.data, fresh: deps.now() - e.at <= freshMs };
    },
    put(guid, data) {
      const key = guid >>> 0;
      map.delete(key);
      map.set(key, { data, at: deps.now() });
      while (map.size > capacity) map.delete(map.keys().next().value as number);
    },
    clear() { map.clear(); },
    size: () => map.size,
  };
}

export type RequestVerdict =
  | { sent: true }
  | { sent: false; reason: 'inflight' }
  | { sent: false; reason: 'rate'; retryInMs: number };

export interface AppraisalRequester {
  /** Sends through `deps.send` when the rules allow it. */
  request(guid: number): RequestVerdict;
  /** A reply (or a give-up) for `guid` arrived: the next request may go. */
  settled(guid: number): void;
  clear(): void;
  /** How many requests are marked in flight (diagnostics and tests). */
  pending(): number;
}

export const APPRAISAL_REQUESTS_PER_SECOND = 4;
export const APPRAISAL_INFLIGHT_TIMEOUT_MS = 3_000;

export function createAppraisalRequester(deps: {
  now: () => number;
  send: (guid: number) => void;
  perSecond?: number;
  inflightTimeoutMs?: number;
}): AppraisalRequester {
  const perSecond = deps.perSecond ?? APPRAISAL_REQUESTS_PER_SECOND;
  const timeout = deps.inflightTimeoutMs ?? APPRAISAL_INFLIGHT_TIMEOUT_MS;
  const inflight = new Map<number, number>(); // guid -> sent at
  let sentAt: number[] = [];
  return {
    request(guid) {
      const key = guid >>> 0;
      const t = deps.now();
      // A timed-out mark is dropped (its reply is not coming), for every guid, so the map stays as small as the live requests.
      for (const [g, at] of inflight) if (t - at >= timeout) inflight.delete(g);
      if (inflight.has(key)) return { sent: false, reason: 'inflight' };
      sentAt = sentAt.filter((s) => t - s < 1000);
      if (sentAt.length >= perSecond) return { sent: false, reason: 'rate', retryInMs: Math.max(1, 1000 - (t - sentAt[0])) };
      sentAt.push(t);
      inflight.set(key, t);
      deps.send(key);
      return { sent: true };
    },
    settled(guid) { inflight.delete(guid >>> 0); },
    pending() { return inflight.size; },
    clear() { inflight.clear(); sentAt = []; },
  };
}
