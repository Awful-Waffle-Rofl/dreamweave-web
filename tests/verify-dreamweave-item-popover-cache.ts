/**
 * Item popover appraisal cache and request rules: an LRU of 200 raw replies, fresh for 10 s (a stale one is still
 * served), at most one request in flight per guid, at most four requests a second overall.
 */
import { describe, expect, it } from 'vitest';
import {
  APPRAISAL_CACHE_CAPACITY, APPRAISAL_FRESH_MS, APPRAISAL_INFLIGHT_TIMEOUT_MS, APPRAISAL_REQUESTS_PER_SECOND,
  createAppraisalCache, createAppraisalRequester,
} from '../packages/renderer/src/dreamweave/ui/itemPopover/appraisalCache.js';

describe('appraisal cache', () => {
  it('constants_matchTheDesign', () => {
    expect(APPRAISAL_CACHE_CAPACITY).toBe(200);
    expect(APPRAISAL_FRESH_MS).toBe(10_000);
    expect(APPRAISAL_REQUESTS_PER_SECOND).toBe(4);
  });

  it('get_missingGuid_isUndefined', () => {
    expect(createAppraisalCache<string>({ now: () => 0 }).get(1)).toBeUndefined();
  });

  it('get_freshUntilTenSecondsThenStaleButStillServed', () => {
    let t = 1000;
    const c = createAppraisalCache<string>({ now: () => t });
    c.put(5, 'a');
    t += 10_000;
    expect(c.get(5)).toEqual({ data: 'a', fresh: true });
    t += 1;
    expect(c.get(5)).toEqual({ data: 'a', fresh: false });
  });

  it('put_overwriteRestartsTheFreshness', () => {
    let t = 0;
    const c = createAppraisalCache<string>({ now: () => t });
    c.put(5, 'a');
    t = 20_000;
    expect(c.get(5)!.fresh).toBe(false);
    c.put(5, 'b');
    expect(c.get(5)).toEqual({ data: 'b', fresh: true });
    expect(c.size()).toBe(1);
  });

  it('put_evictsTheLeastRecentlyUsedBeyondCapacity', () => {
    const c = createAppraisalCache<number>({ now: () => 0, capacity: 3 });
    c.put(1, 1); c.put(2, 2); c.put(3, 3);
    c.get(1); // 1 is now the most recent, so 2 is the oldest
    c.put(4, 4);
    expect(c.get(2)).toBeUndefined();
    expect(c.get(1)).toBeDefined();
    expect(c.get(3)).toBeDefined();
    expect(c.get(4)).toBeDefined();
    expect(c.size()).toBe(3);
  });

  it('put_defaultCapacityIs200', () => {
    const c = createAppraisalCache<number>({ now: () => 0 });
    for (let i = 1; i <= 205; i++) c.put(i, i);
    expect(c.size()).toBe(200);
    expect(c.get(5)).toBeUndefined();
    expect(c.get(6)).toBeDefined();
  });

  it('guidKeysAreUnsigned', () => {
    const c = createAppraisalCache<string>({ now: () => 0 });
    c.put(0x80000001 | 0, 'x'); // a signed 32-bit view of the same guid
    expect(c.get(0x80000001)).toBeDefined();
  });

  it('clear_dropsEverything', () => {
    const c = createAppraisalCache<string>({ now: () => 0 });
    c.put(1, 'a');
    c.clear();
    expect(c.get(1)).toBeUndefined();
    expect(c.size()).toBe(0);
  });
});

describe('appraisal requester', () => {
  const make = (over: { perSecond?: number } = {}) => {
    let t = 0;
    const sent: number[] = [];
    const r = createAppraisalRequester({ now: () => t, send: (g) => { sent.push(g); }, ...over });
    return { r, sent, at: (ms: number) => { t = ms; } };
  };

  it('request_sendsOnceAndDedupesWhileInFlight', () => {
    const { r, sent } = make();
    expect(r.request(7)).toEqual({ sent: true });
    expect(r.request(7)).toEqual({ sent: false, reason: 'inflight' });
    expect(sent).toEqual([7]);
  });

  it('settled_allowsTheNextRequestForThatGuid', () => {
    const { r, sent } = make();
    r.request(7);
    r.settled(7);
    expect(r.request(7)).toEqual({ sent: true });
    expect(sent).toEqual([7, 7]);
  });

  it('request_aMissingReplyStopsBlockingAfterTheTimeout', () => {
    const { r, sent, at } = make();
    r.request(7);
    at(APPRAISAL_INFLIGHT_TIMEOUT_MS - 1);
    expect(r.request(7)).toMatchObject({ sent: false, reason: 'inflight' });
    at(APPRAISAL_INFLIGHT_TIMEOUT_MS);
    expect(r.request(7)).toEqual({ sent: true });
    expect(sent).toEqual([7, 7]);
  });

  it('request_dropsEveryTimedOutMark_notOnlyTheGuidAskedAgain', () => {
    const { r, at } = make();
    r.request(1); r.request(2);
    at(1500);
    r.request(3);
    expect(r.pending()).toBe(3);
    at(APPRAISAL_INFLIGHT_TIMEOUT_MS + 100); // 1 and 2 timed out, 3 has not
    r.request(4);
    expect(r.pending()).toBe(2); // 3 and 4
    r.settled(3); r.settled(4);
    expect(r.pending()).toBe(0);
  });

  it('request_capsAtFourPerSecondAcrossGuidsAndSaysWhenToRetry', () => {
    const { r, sent, at } = make();
    at(100);
    for (const g of [1, 2, 3, 4]) expect(r.request(g)).toEqual({ sent: true });
    at(400);
    const v = r.request(5);
    expect(v).toEqual({ sent: false, reason: 'rate', retryInMs: 700 }); // the first of the four leaves the window at 1100
    expect(sent).toEqual([1, 2, 3, 4]);
    at(1100);
    expect(r.request(5)).toEqual({ sent: true });
    expect(sent).toEqual([1, 2, 3, 4, 5]);
  });

  it('request_aRateRefusalDoesNotMarkTheGuidInFlight', () => {
    const { r, at } = make({ perSecond: 1 });
    r.request(1);
    expect(r.request(2)).toMatchObject({ sent: false, reason: 'rate' });
    at(1000);
    expect(r.request(2)).toEqual({ sent: true });
  });

  it('clear_forgetsInFlightAndTheRateWindow', () => {
    const { r } = make({ perSecond: 1 });
    r.request(1);
    r.clear();
    expect(r.request(1)).toEqual({ sent: true });
  });
});
