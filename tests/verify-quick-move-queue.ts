/** Ctrl+click quick move (3/3): the FIFO queue for container moves, with a fake clock and a recording wire. */
import { describe, it, expect, beforeEach } from 'vitest';
import { QuickMoveQueue, type QuickMoveJob } from '../packages/renderer/src/dreamweave/input/quickMoveQueue.js';

describe('QuickMoveQueue', () => {
  let sent: QuickMoveJob[];
  let timers: Array<{ at: number; fn: () => void; live: boolean }>;
  let now: number;
  let q: QuickMoveQueue;
  const advance = (ms: number): void => {
    now += ms;
    for (const t of timers) if (t.live && t.at <= now) { t.live = false; t.fn(); }
  };
  beforeEach(() => {
    sent = []; timers = []; now = 0;
    q = new QuickMoveQueue({
      send: (j) => { sent.push(j); },
      schedule: (fn, ms) => { const t = { at: now + ms, fn, live: true }; timers.push(t); return () => { t.live = false; }; },
    });
  });

  it('sends the first move immediately', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    expect(sent).toEqual([{ kind: 'take', guid: 1 }]);
  });
  it('queues a second move while one is in flight', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    expect(sent.map((j) => j.guid)).toEqual([1]);
    expect(q.pending.map((j) => j.guid)).toEqual([2]);
  });
  it('sends the next move when the in-flight item settles, in order', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'store', guid: 2 });
    q.enqueue({ kind: 'take', guid: 3 });
    q.settled(1);
    expect(sent).toEqual([{ kind: 'take', guid: 1 }, { kind: 'store', guid: 2 }]);
    q.settled(2);
    expect(sent.map((j) => j.guid)).toEqual([1, 2, 3]);
  });
  it('an answer for another guid does not advance the queue', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.settled(99);
    expect(sent.map((j) => j.guid)).toEqual([1]);
  });
  it('sends the next move when the in-flight one fails', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.failed(1);
    expect(sent.map((j) => j.guid)).toEqual([1, 2]);
  });
  it('the 5 s timeout advances a stalled queue, and not before', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    advance(4999);
    expect(sent.map((j) => j.guid)).toEqual([1]);
    advance(1);
    expect(sent.map((j) => j.guid)).toEqual([1, 2]);
  });
  it('a settle cancels the old timeout: it does not cut the next move short', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.enqueue({ kind: 'take', guid: 3 });
    advance(3000);
    q.settled(1);
    advance(4000); // 7 s since the first send, 4 s since the second
    expect(sent.map((j) => j.guid)).toEqual([1, 2]);
    advance(1000);
    expect(sent.map((j) => j.guid)).toEqual([1, 2, 3]);
  });
  it('skips a guid already in flight or already queued', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.enqueue({ kind: 'take', guid: 2 });
    expect(sent.map((j) => j.guid)).toEqual([1]);
    expect(q.pending.map((j) => j.guid)).toEqual([2]);
  });
  it('a guid can be moved again after it settled', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.settled(1);
    q.enqueue({ kind: 'take', guid: 1 });
    expect(sent.length).toBe(2);
  });
  it('clear drops the queue and the in-flight move, and its timeout', () => {
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    q.clear();
    q.settled(1);
    advance(10000);
    expect(sent.map((j) => j.guid)).toEqual([1]);
    q.enqueue({ kind: 'take', guid: 3 });
    expect(sent.map((j) => j.guid)).toEqual([1, 3]);
  });
  it('an answer that arrives inside send does not reorder or lose a move', () => {
    const order: number[] = [];
    const q2 = new QuickMoveQueue({
      send: (j) => { order.push(j.guid); if (j.guid === 1) q2.settled(1); },
      schedule: () => () => {},
    });
    q2.enqueue({ kind: 'take', guid: 1 });
    q2.enqueue({ kind: 'take', guid: 2 });
    expect(order).toEqual([1, 2]);
  });
});
