/** Ctrl+click quick move (3/3): the FIFO queue for container moves, with a fake clock and a recording wire. */
import { describe, it, expect, beforeEach } from 'vitest';
import { QuickMoveQueue, type QuickMoveJob } from '../packages/renderer/src/dreamweave/input/quickMoveQueue.js';

describe('QuickMoveQueue', () => {
  let sent: QuickMoveJob[];
  let timers: Array<{ at: number; fn: () => void; live: boolean }>;
  let now: number;
  let sendResult: (j: QuickMoveJob) => boolean;
  let q: QuickMoveQueue;
  /** Move the fake clock forward, firing due timers in time order (timers set while firing count too). */
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = Math.max(now, due.at);
      due.live = false;
      due.fn();
    }
    now = end;
  };
  const guids = (): number[] => sent.map((j) => j.guid);
  const make = (): QuickMoveQueue => new QuickMoveQueue({
    send: (j) => { sent.push(j); return sendResult(j); },
    schedule: (fn, ms) => { const t = { at: now + ms, fn, live: true }; timers.push(t); return () => { t.live = false; }; },
    now: () => now,
  });
  beforeEach(() => {
    sent = []; timers = []; now = 0; sendResult = () => true;
    q = make();
  });

  it('sends the first move immediately', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    expect(sent).toEqual([{ kind: 'take', guid: 1 }]);
  });
  it('queues a second move while one is in flight', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    expect(guids()).toEqual([1]);
    expect(q.pending.map((j) => j.guid)).toEqual([2]);
  });
  it('settle: the next move is not sent inside settled(), only after the 250 ms gap', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'store', guid: 2 });
    q.settled(1);
    expect(guids()).toEqual([1]);
    advance(249);
    expect(guids()).toEqual([1]);
    advance(1);
    expect(sent).toEqual([{ kind: 'take', guid: 1 }, { kind: 'store', guid: 2 }]);
  });
  it('sends a longer queue in order, one per answer', () => {
    for (const g of [1, 2, 3]) q.enqueue({ kind: 'take', guid: g });
    q.settled(1); advance(250);
    expect(guids()).toEqual([1, 2]);
    q.settled(2); advance(250);
    expect(guids()).toEqual([1, 2, 3]);
  });
  it('a click during the gap queues behind the waiting job, it does not jump the gap', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.settled(1);
    q.enqueue({ kind: 'take', guid: 2 });
    expect(guids()).toEqual([1]);
    advance(250);
    expect(guids()).toEqual([1, 2]);
  });
  it('an answer for another guid does not advance the queue', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.settled(99);
    advance(1000);
    expect(guids()).toEqual([1]);
  });
  it('a plain failure (not busy) drops the job and the next goes out after the gap, no retry', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.failed(1, 0x0027);
    expect(guids()).toEqual([1]);
    advance(250);
    expect(guids()).toEqual([1, 2]);
  });
  it('the 10 s timeout, measured from the send, advances a stalled queue after the gap, and not before', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    advance(9999);
    expect(guids()).toEqual([1]);
    advance(1);
    expect(guids()).toEqual([1]);
    advance(250);
    expect(guids()).toEqual([1, 2]);
  });
  it('the timeout is measured from the send, not from the click: a queued job gets its own 10 s', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.enqueue({ kind: 'take', guid: 3 });
    advance(4000);
    q.settled(1);
    advance(250);
    expect(guids()).toEqual([1, 2]);
    advance(9000); // 9 s since job 2 went out
    expect(guids()).toEqual([1, 2]);
    advance(1000);
    advance(250);
    expect(guids()).toEqual([1, 2, 3]);
  });
  it('skips a guid already in flight, retrying, or queued', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.enqueue({ kind: 'take', guid: 2 });
    expect(guids()).toEqual([1]);
    expect(q.pending.map((j) => j.guid)).toEqual([2]);
    q.failed(1, 0x001d); // 1 is now waiting for its retry
    q.enqueue({ kind: 'take', guid: 1 });
    expect(q.pending.map((j) => j.guid)).toEqual([1, 2]);
  });
  it('a guid can be moved again after it settled and the gap passed', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.settled(1);
    advance(250);
    q.enqueue({ kind: 'take', guid: 1 });
    expect(guids()).toEqual([1, 1]);
  });
  it('clear drops the queue, the in-flight move, the gap and the timeout', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.clear();
    q.settled(1);
    advance(20000);
    expect(guids()).toEqual([1]);
    q.enqueue({ kind: 'take', guid: 3 });
    expect(guids()).toEqual([1, 3]);
  });
  it('clear during the gap cancels the send that was waiting', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.settled(1);
    advance(100);
    q.clear();
    advance(1000);
    expect(guids()).toEqual([1]);
  });
  it('an answer that arrives inside send does not lose or reorder a move', () => {
    const order: number[] = [];
    let q2: QuickMoveQueue;
    q2 = new QuickMoveQueue({
      send: (j) => { order.push(j.guid); if (j.guid === 1) q2.settled(1); return true; },
      schedule: (fn, ms) => { const t = { at: now + ms, fn, live: true }; timers.push(t); return () => { t.live = false; }; },
      now: () => now,
    });
    q2.enqueue({ kind: 'take', guid: 1 });
    q2.enqueue({ kind: 'take', guid: 2 });
    expect(order).toEqual([1]);
    advance(250);
    expect(order).toEqual([1, 2]);
  });

  // ---- busy refusal: bounded retry
  it('busy: a refused job is re-sent after 1.2 s, and the jobs behind it wait', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.failed(1, 0x001d);
    advance(1199);
    expect(guids()).toEqual([1]);
    advance(1);
    expect(guids()).toEqual([1, 1]);
    q.settled(1);
    advance(250);
    expect(guids()).toEqual([1, 1, 2]);
  });
  it('busy is also recognised from a YoureTooBusy refusal noted just before a plain save failure', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.noteBusy();
    advance(50);
    q.failed(1, 0);
    advance(1200);
    expect(guids()).toEqual([1, 1]);
  });
  it('a busy note from long ago does not make a later plain failure retry', () => {
    q.noteBusy();
    advance(5000);
    q.enqueue({ kind: 'take', guid: 1 });
    q.failed(1, 0);
    advance(5000);
    expect(guids()).toEqual([1]);
  });
  it('N2: a busy note from before the in-flight job was sent does not make its failure busy', () => {
    q.noteBusy(); // e.g. a recall refused as busy
    advance(500);
    q.enqueue({ kind: 'take', guid: 1 });
    advance(500);
    q.failed(1, 0);
    advance(5000);
    expect(guids()).toEqual([1]);
  });
  it('a busy note is used once', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.noteBusy();
    q.failed(1, 0);
    advance(1200);
    expect(guids()).toEqual([1, 1]);
    q.failed(1, 0);
    advance(5000);
    expect(guids()).toEqual([1, 1]);
  });
  it('busy: at most 2 retries, then the job is dropped and the next goes out', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.failed(1, 0x001d); advance(1200);
    q.failed(1, 0x001d); advance(1200);
    expect(guids()).toEqual([1, 1, 1]);
    q.failed(1, 0x001d);
    advance(1200);
    expect(guids()).toEqual([1, 1, 1, 2]);
  });
  it('a retry that settles is not re-sent again', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.failed(1, 0x001d); advance(1200);
    q.settled(1);
    advance(5000);
    expect(guids()).toEqual([1, 1]);
  });

  // ---- send reports nothing on the wire
  it('send returning false advances after the gap, not after the timeout', () => {
    sendResult = (j) => j.guid !== 1;
    q.enqueue({ kind: 'store', guid: 1 });
    q.enqueue({ kind: 'store', guid: 2 });
    expect(guids()).toEqual([1]);
    advance(250);
    expect(guids()).toEqual([1, 2]);
  });
  it('send returning false leaves the queue usable and the guid free to click again', () => {
    sendResult = () => false;
    q.enqueue({ kind: 'take', guid: 1 });
    advance(250);
    sendResult = () => true;
    q.enqueue({ kind: 'take', guid: 1 });
    expect(guids()).toEqual([1, 1]);
  });
  it('a send that throws counts as a failure: the next job goes out after the gap', () => {
    const q3 = new QuickMoveQueue({
      send: (j) => { sent.push(j); if (j.guid === 1) throw new Error('boom'); return true; },
      schedule: (fn, ms) => { const t = { at: now + ms, fn, live: true }; timers.push(t); return () => { t.live = false; }; },
      now: () => now,
    });
    q3.enqueue({ kind: 'take', guid: 1 });
    q3.enqueue({ kind: 'take', guid: 2 });
    advance(250);
    expect(guids()).toEqual([1, 2]);
  });
});
