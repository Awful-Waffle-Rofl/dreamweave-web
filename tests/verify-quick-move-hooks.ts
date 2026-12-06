/** Ctrl+click quick move (3/3): what the server-message handlers tell the queue, executed on fakes. */
import { describe, it, expect } from 'vitest';
import { reportInventorySaveFailed, noteWeenieErrorForQuickMove, type QuickMoveHookSink } from '../packages/renderer/src/dreamweave/input/quickMoveHooks.js';
import { QuickMoveQueue } from '../packages/renderer/src/dreamweave/input/quickMoveQueue.js';

const fake = () => {
  const calls: string[] = [];
  const sink: QuickMoveHookSink = {
    quickMoveFailed: (g, e) => { calls.push(`failed:${g}:${e}`); },
    quickMoveBusy: () => { calls.push('busy'); },
    itemRequestAnswered: (g) => { calls.push(`answered:${g}`); },
  };
  return { calls, sink };
};

describe('quick-move handler hooks', () => {
  it('a save failure reaches the queue BEFORE the request is answered', () => {
    const { calls, sink } = fake();
    reportInventorySaveFailed(sink, 7, 0, 7);
    expect(calls).toEqual(['failed:7:0', 'answered:7']);
  });
  it('an unresolved failure object (0) answers nothing but still reaches the queue', () => {
    const { calls, sink } = fake();
    reportInventorySaveFailed(sink, 7, 0x27, 0);
    expect(calls).toEqual(['failed:7:39']);
  });
  it('only YoureTooBusy (0x1d) is noted as busy', () => {
    const { calls, sink } = fake();
    noteWeenieErrorForQuickMove(sink, 0x1d);
    noteWeenieErrorForQuickMove(sink, 0x27);
    expect(calls).toEqual(['busy']);
  });
  it('in the live order a busy refusal is retried: busy, failed, answered -> job, job again, next job', () => {
    let now = 0;
    const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
    const sent: number[] = [];
    const q = new QuickMoveQueue({
      send: (j) => { sent.push(j.guid); return true; },
      schedule: (fn, ms) => { const t = { at: now + ms, fn, live: true }; timers.push(t); return () => { t.live = false; }; },
      now: () => now,
    });
    const advance = (ms: number): void => {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        now = Math.max(now, due.at); due.live = false; due.fn();
      }
      now = end;
    };
    const sink: QuickMoveHookSink = {
      quickMoveFailed: (g, e) => q.failed(g, e),
      quickMoveBusy: () => q.noteBusy(),
      itemRequestAnswered: (g) => q.settled(g),
    };
    q.enqueue({ kind: 'take', guid: 1 });
    q.enqueue({ kind: 'take', guid: 2 });
    noteWeenieErrorForQuickMove(sink, 0x1d);
    reportInventorySaveFailed(sink, 1, 0, 1);
    advance(1200);
    expect(sent).toEqual([1, 1]);
    q.settled(1);
    advance(250);
    expect(sent).toEqual([1, 1, 2]);
  });
});
