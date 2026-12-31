/** DreamWeave Quests pop-ups: one at a time, each with its own full 12 s, a newer one of a kind replacing the held one. */
import { describe, expect, it } from 'vitest';
import { ToastQueue, type QpToast } from '../packages/renderer/src/dreamweave/quests/toastQueue.js';

const started = (id: string): QpToast => ({ kind: 'started', started: { questId: id, title: id, levelMin: 1, kind: 'once' } });
const stamps = (threshold: number): QpToast => ({ kind: 'stamps', notice: { threshold, rewards: [{ threshold, kind: 'crate', name: 'Low crate' }] } });
const name = (t: QpToast | null): string | number | null => (t === null ? null : t.kind === 'started' ? t.started.questId : t.notice.threshold);

describe('toast queue', () => {
  it('both due at once show one after the other, 0 to 12 s and 12 to 24 s', () => {
    const q = new ToastQueue();
    q.push(started('a'));
    q.push(stamps(750));
    expect([0, 11_999, 12_000, 23_999, 24_000].map((t) => name(q.current(t)))).toEqual(['a', 'a', 750, 750, null]);
  });
  it('the 12 s of a pop-up start when it is first shown, not when it was pushed', () => {
    const q = new ToastQueue();
    q.push(stamps(750));
    q.current(0);
    q.push(started('a')); // at 5 s
    expect([5_000, 11_999, 12_000, 23_999, 24_000].map((t) => name(q.current(t)))).toEqual([750, 750, 'a', 'a', null]);
  });
  it('a newer one of the same kind replaces the shown one and starts again', () => {
    const q = new ToastQueue();
    q.push(started('a'));
    q.current(0);
    q.push(started('b'));
    expect([5_000, 16_999, 17_000].map((t) => name(q.current(t)))).toEqual(['b', 'b', null]);
  });
  it('a newer one of the same kind replaces a queued one in its place', () => {
    const q = new ToastQueue();
    q.push(started('a'));
    q.push(stamps(750));
    q.push(stamps(1000));
    expect([0, 12_000, 24_000].map((t) => name(q.current(t)))).toEqual(['a', 1000, null]);
  });
  it('drop takes one kind away, shown or queued; clear takes everything', () => {
    const q = new ToastQueue();
    q.push(started('a'));
    q.push(stamps(750));
    q.drop('stamps');
    expect(name(q.current(0))).toBe('a');
    q.push(stamps(750));
    q.drop('started');
    expect(name(q.current(1_000))).toBe(750);
    q.push(started('b'));
    q.clear();
    expect(q.current(2_000)).toBeNull();
  });
});
