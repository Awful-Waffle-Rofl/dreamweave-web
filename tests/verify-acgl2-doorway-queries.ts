/**
 * The GPU half of the hidden-doorway rule (acgl2 draw/DoorwayQueries.ts) on a fake query GL: the issue / read cycle (a result is read only once QUERY_RESULT_AVAILABLE, never
 * stalled on), unknown = open, a stale answer = open, the read-cost probe (a dear browser builds no manager), another tool's query, the watchdog and a lost context.
 * A simulated clock only: a frame is one `beginFrame`.
 */
import { describe, expect, it } from 'vitest';
import { MAX_AGE_FRAMES, WATCHDOG_FRAMES, buildingGateKey } from '@ac/world-geom';
import { ANY, CONS, FakeQueryGL } from './_harness/fakeQueryGl.ts';
import { DoorwayQueries, IDLE_FREE_FRAMES, QUERY_RING, READ_COST_LIMIT_US, READ_PROBE_CALLS, chooseDoorwayQueries, doorwayQueryReadsCheap, probeQueryReadCost } from '../packages/acgl2/src/draw/DoorwayQueries.js';

const KEY = buildingGateKey(0x0102, 3, 1);
const POSE = [0, 0, 0, 0, 0, -1];

/** One frame the way the host and the world drive it: poll, probe note, hide test, then (after the opaque list) one query around the doorway's draws. */
function frame(dq: DoorwayQueries, key = KEY): boolean {
  dq.beginFrame(POSE);
  dq.note(key);
  const opened = dq.begin(key);
  if (opened) dq.end();
  return opened;
}

describe('doorway queries: the issue / read cycle', () => {
  it('a result is read only once it is available, a frame or more later, and two zeros in a row hide the doorway', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    expect(frame(dq)).toBe(true);
    expect(dq.hidden(KEY)).toBe(false);
    frame(dq); // the first query is still on the GPU: asked, not ready, not read
    expect(gl.availableReads).toBeGreaterThan(0);
    expect(gl.resultReads).toBe(0);
    expect(dq.book.stats.reads).toBe(0);
    gl.finish(0);
    frame(dq); // both finished with no samples: read now, a frame late
    expect(dq.book.stats.reads).toBe(2);
    expect(dq.book.stats.zeroResults).toBe(2);
    expect(gl.resultReads).toBe(2);
    expect(gl.resultReadsBeforeReady).toBe(0); // never stalled on a result
    expect(dq.hidden(KEY)).toBe(true);
    gl.finish(7); // the doorway comes back into view: a nonzero answer reopens it at once
    frame(dq);
    expect(dq.hidden(KEY)).toBe(false);
  });

  it('a hidden doorway keeps issuing its query every frame (that is how it is seen coming back)', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    frame(dq); gl.finish(0); frame(dq); gl.finish(0); frame(dq);
    expect(dq.hidden(KEY)).toBe(true);
    const before = dq.book.stats.issued;
    gl.finish(0);
    expect(frame(dq)).toBe(true);
    expect(dq.book.stats.issued).toBe(before + 1);
    expect(dq.hidden(KEY)).toBe(true);
  });

  it('unknown = open: a query that never finishes never hides the doorway, and the ring bounds what is in flight', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    const opened: boolean[] = [];
    for (let i = 0; i < QUERY_RING + 3; i++) opened.push(frame(dq));
    expect(opened.slice(0, QUERY_RING).every(Boolean)).toBe(true);
    expect(opened.slice(QUERY_RING).some(Boolean)).toBe(false);
    expect(dq.glStats.skippedBusy).toBe(3);
    expect(dq.hidden(KEY)).toBe(false);
    expect(gl.queries.length).toBe(QUERY_RING); // ring entries are reused, never grown
  });

  it('a finished query is reused for the next draw (no query object is created per frame)', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    for (let i = 0; i < 20; i++) { frame(dq); gl.finish(1); }
    expect(gl.queries.length).toBeLessThanOrEqual(QUERY_RING);
    expect(gl.queries.every((q) => !q.deleted)).toBe(true);
  });

  it('a stale answer is open: one read more than MAX_AGE_FRAMES after its draw is dropped', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    frame(dq); // issued at frame 1
    for (let i = 0; i < MAX_AGE_FRAMES + 1; i++) { dq.beginFrame(POSE); dq.note(KEY); } // the GPU is slow: no answer for 7 frames
    gl.finish(0);
    dq.beginFrame(POSE); dq.note(KEY);
    expect(dq.book.stats.reads).toBe(1);
    expect(dq.book.stats.droppedStale).toBe(1);
    expect(dq.book.stats.zeroResults).toBe(0);
    expect(dq.hidden(KEY)).toBe(false);
  });

  it('shared doorways: queries are per key, and an answer for one key says nothing of another', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    const other = buildingGateKey(0x0102, 3, 2);
    for (let i = 0; i < 3; i++) {
      dq.beginFrame(POSE); dq.note(KEY); dq.note(other);
      if (dq.begin(KEY)) dq.end();
      if (dq.begin(other)) dq.end();
      for (const q of gl.queries) if (q.ended && !q.ready) { q.ready = true; q.samples = gl.queries.indexOf(q) % 2 === 0 ? 0 : 3; }
    }
    dq.beginFrame(POSE);
    // queries alternate key, other (created in that order): even-numbered ones answered 0, odd ones answered 3
    expect(dq.hidden(KEY)).toBe(true);
    expect(dq.hidden(other)).toBe(false);
  });
});

describe('doorway queries: another tool\'s query, the watchdog, switches and a lost context', () => {
  it('another tool\'s occlusion query on either target: no query begins, none is counted, nothing is hidden', () => {
    for (const target of [ANY, CONS]) {
      const gl = new FakeQueryGL(); gl.foreign = target;
      const dq = new DoorwayQueries(gl);
      expect(frame(dq)).toBe(false);
      expect(gl.begins).toBe(0);
      expect(dq.glStats.skippedForeign).toBe(1);
      expect(dq.book.stats.issued).toBe(0);
    }
  });

  it('a begin that did not become current (a GL error, no throw) is never counted', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    gl.foreign = 12345; // not a target we check first, but beginQuery then fails to make ours current
    const orig = gl.getQuery.bind(gl);
    gl.getQuery = (t: number, p: number) => (gl.begins === 0 ? null : orig(t, p));
    expect(frame(dq)).toBe(false);
    expect(gl.begins).toBe(1);
    expect(dq.glStats.skippedForeign).toBe(1);
    expect(dq.book.stats.issued).toBe(0);
  });

  it('watchdog: queries that are never answered latch the rule off for the session (enough doorways asked, no answer ever read)', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    const keys = [0, 1, 2, 3, 4].map((i) => buildingGateKey(0x0102, i, 0)); // 5 doorways x QUERY_RING = 15 issued, over WATCHDOG_ISSUED
    for (let i = 0; i < WATCHDOG_FRAMES + 5 && dq.active; i++) {
      dq.beginFrame(POSE);
      for (const k of keys) { dq.note(k); if (dq.begin(k)) dq.end(); }
    }
    expect(dq.book.stats.issued).toBe(5 * QUERY_RING);
    expect(dq.book.stats.watchdog).toBe(true);
    expect(dq.active).toBe(false);
    expect(keys.some((k) => dq.hidden(k))).toBe(false);
    expect(frame(dq, keys[0])).toBe(false); // latched: nothing more is issued
  });

  it('a doorway that was answered and then goes silent (the GPU stalls) reopens after MAX_AGE_FRAMES, with no watchdog involved', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    frame(dq); gl.finish(0); frame(dq); gl.finish(0); frame(dq);
    dq.beginFrame(POSE); dq.note(KEY);
    expect(dq.hidden(KEY)).toBe(true);
    for (let i = 0; i < MAX_AGE_FRAMES + 1; i++) { dq.beginFrame(POSE); dq.note(KEY); } // the GPU answers nothing more
    expect(dq.hidden(KEY)).toBe(false);
    expect(dq.book.stats.watchdog).toBe(false);
  });

  it('switching the rule off drops every verdict at once and issues nothing; on again starts from unknown', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    frame(dq); gl.finish(0); frame(dq); gl.finish(0); frame(dq);
    expect(dq.hidden(KEY)).toBe(true);
    dq.setEnabled(false);
    expect(dq.hidden(KEY)).toBe(false);
    const issued = dq.book.stats.issued;
    expect(frame(dq)).toBe(false);
    expect(dq.book.stats.issued).toBe(issued);
    dq.setEnabled(true);
    frame(dq);
    expect(dq.hidden(KEY)).toBe(false);
  });

  it('DRY mode (the pixel twin\'s control arm) keeps issuing, reading and keeping verdicts but hides nothing', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    frame(dq); gl.finish(0); frame(dq); gl.finish(0); frame(dq);
    expect(dq.hidden(KEY)).toBe(true);
    dq.dry = true;
    expect(dq.hidden(KEY)).toBe(false);
    expect(dq.book.hiddenCount()).toBe(1); // the verdict is still there
    const issued = dq.book.stats.issued;
    gl.finish(0); frame(dq);
    expect(dq.book.stats.issued).toBe(issued + 1); // and the queries keep running
    dq.dry = false;
    expect(dq.hidden(KEY)).toBe(true); // the same state, applied
  });

  it('a lost context frees nothing it cannot own (no deleteQuery) and forgets every verdict; restored, it starts over', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    frame(dq); gl.finish(0); frame(dq); gl.finish(0); frame(dq);
    expect(dq.hidden(KEY)).toBe(true);
    dq.contextLost();
    expect(dq.hidden(KEY)).toBe(false);
    expect(gl.queries.some((q) => q.deleted)).toBe(false);
    dq.contextRestored();
    expect(frame(dq)).toBe(true);
    expect(dq.hidden(KEY)).toBe(false);
  });

  it('a doorway nobody probes any more frees its queries', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    frame(dq); gl.finish(0);
    for (let i = 0; i < IDLE_FREE_FRAMES + 70; i++) dq.beginFrame(POSE);
    expect(gl.queries.every((q) => q.deleted)).toBe(true);
  });
});

describe('doorway queries: drop, release and leaks', () => {
  it('drop() forgets a hidden verdict at once, and a zero issued before the drop cannot hide the doorway once it is judged again', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    frame(dq); gl.finish(0); frame(dq); gl.finish(0); frame(dq);
    expect(dq.hidden(KEY)).toBe(true);
    dq.drop(KEY);
    expect(dq.hidden(KEY)).toBe(false);
    dq.beginFrame(POSE); dq.note(KEY); // judged again (its query of the frame before the drop is still on the GPU)
    gl.finish(0);
    dq.beginFrame(POSE); dq.note(KEY);
    expect(dq.book.stats.droppedGap).toBeGreaterThan(0);
    expect(dq.hidden(KEY)).toBe(false);
  });

  it('a query whose endQuery throws is deleted, and a begin that took but could not be confirmed is ended on the GL', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    dq.beginFrame(POSE); dq.note(KEY);
    expect(dq.begin(KEY)).toBe(true);
    gl.endQuery = () => { throw new Error('lost'); };
    dq.end();
    expect(gl.queries[0].deleted).toBe(true);
    const gl2 = new FakeQueryGL();
    const dq2 = new DoorwayQueries(gl2);
    let n = 0;
    gl2.getQuery = () => { if (++n >= 3) throw new Error('lost'); return null; }; // the two foreign checks pass, the confirmation throws
    expect(frame(dq2)).toBe(false);
    expect(gl2.ends).toBe(1); // our begin did not stay open
  });

  it('a rule latched off by the watchdog, or switched off, frees the queries it still had in flight', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    const keys = [0, 1, 2, 3, 4].map((i) => buildingGateKey(0x0102, i, 0));
    for (let i = 0; i < WATCHDOG_FRAMES + 5 && dq.active; i++) { dq.beginFrame(POSE); for (const k of keys) { dq.note(k); if (dq.begin(k)) dq.end(); } }
    expect(dq.active).toBe(false);
    expect(gl.queries.length).toBeGreaterThanOrEqual(15); // 5 doorways x QUERY_RING were issued, none answered
    expect(gl.queries.every((q) => q.deleted)).toBe(true); // freed in the frame that latched, not kept for the session
    const gl2 = new FakeQueryGL();
    const dq2 = new DoorwayQueries(gl2);
    frame(dq2); frame(dq2);
    dq2.setEnabled(false);
    expect(gl2.queries.length).toBeGreaterThan(0);
    expect(gl2.queries.every((q) => q.deleted)).toBe(true);
  });
});

describe('doorway queries: where a read is dear (Firefox) no manager is built', () => {
  /** A GL whose every query read advances a shared clock by `usPerRead` microseconds. */
  class TimedGL extends FakeQueryGL {
    constructor(private readonly t: { ms: number }, private readonly usPerRead: number) { super(); }
    getQueryParameter(q: unknown, p: number): unknown { this.t.ms += this.usPerRead / 1000; return super.getQueryParameter(q, p); }
  }
  it('a clock too coarse to see the reads (a hardened Firefox rounds to 100 ms) is unknown, so no manager; a coarse clock still sees reads that cost 110 us each, and a fine clock sees cheap ones', () => {
    const t = { ms: 0 };
    const coarse = (): number => Math.floor(t.ms / 100) * 100;
    expect(probeQueryReadCost(new TimedGL(t, 110), coarse)).toBe(false); // 1280 reads = 141 ms: seen over the largest trial, dear
    t.ms = 0;
    expect(probeQueryReadCost(new TimedGL(t, 0.1), coarse)).toBe(false); // flat zero at every size: unknown, no manager
    const hundredUs = (): number => Math.floor(t.ms / 0.1) * 0.1; // Chromium without cross-origin isolation rounds performance.now() to 100 us
    t.ms = 0;
    expect(probeQueryReadCost(new TimedGL(t, 0.1), hundredUs)).toBe(true); // 0.1 us reads: seen only over the larger trials, and cheap (a quantised 100 us over 320+ reads is under 0.4 us a read)
    const fine = (): number => Math.floor(t.ms / 0.005) * 0.005; // 5 us granularity (Chromium without isolation is 100 us; with it 5 us)
    t.ms = 0;
    expect(probeQueryReadCost(new TimedGL(t, 0.1), fine)).toBe(true); // 20 reads are 2 us (invisible); 80 reads are seen and cheap
  });

  /** A clock that advances `msPerCall` on every read of it. */
  const clock = (msPerCall: number): (() => number) => { let t = 0; return () => (t += msPerCall); };

  it('the probe times the reads: a cheap clock is cheap, a clock whose reads cost 110 us each is dear', () => {
    const cheap = probeQueryReadCost(new FakeQueryGL(), clock(0.0001));
    expect(cheap).toBe(true);
    // two clock reads bracket READ_PROBE_CALLS reads: ms per bracket = 2 * 0.0001 -> well under the limit
    const perReadMs = (110 / 1000);
    const dear = probeQueryReadCost(new FakeQueryGL(), clock(perReadMs * READ_PROBE_CALLS));
    expect(dear).toBe(false);
    expect(READ_COST_LIMIT_US).toBeLessThan(110);
  });

  it('a dear context gets a manager with no GL: it issues nothing and hides nothing, however many frames', () => {
    const gl = new FakeQueryGL();
    const dq = chooseDoorwayQueries(gl, false, () => false);
    expect(dq.usesGl).toBe(false);
    for (let i = 0; i < 10; i++) expect(frame(dq)).toBe(false);
    expect(gl.begins).toBe(0);
    expect(dq.hidden(KEY)).toBe(false);
  });

  it('a cheap context gets the GL, and `forced` (?doorwayquery=1) overrides a dear probe', () => {
    const gl = new FakeQueryGL();
    expect(chooseDoorwayQueries(gl, false, () => true).usesGl).toBe(true);
    expect(chooseDoorwayQueries(gl, true, () => false).usesGl).toBe(true);
  });

  it('the probe runs once per context and its answer is remembered; a probe that could not run (another query open) is treated as cheap and not remembered', () => {
    const gl = new FakeQueryGL();
    const slow = clock(110 / 1000 * READ_PROBE_CALLS);
    expect(doorwayQueryReadsCheap(gl, slow)).toBe(false);
    expect(doorwayQueryReadsCheap(gl, clock(0.0001))).toBe(false); // remembered: the second clock is not consulted
    const busy = new FakeQueryGL(); busy.foreign = ANY;
    expect(probeQueryReadCost(busy)).toBeNull();
    expect(doorwayQueryReadsCheap(busy, slow)).toBe(true);
    busy.foreign = null;
    expect(doorwayQueryReadsCheap(busy, slow)).toBe(false); // asked again now that it can run
  });
});
