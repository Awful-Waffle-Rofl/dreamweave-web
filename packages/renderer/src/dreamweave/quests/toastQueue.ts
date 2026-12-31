/**
 * DreamWeave Quests pop-ups ("Quest started" and a reached stamp milestone): one on screen at a time, in the order they
 * came. Each gets its full QP_TOAST_MS, counted from the first time it is shown; a newer one of the same kind takes the
 * held one's place and starts again.
 */
import { QP_TOAST_MS } from './questsPinsModel.js';
import type { QuestStarted } from './questTracker.js';
import type { StampNotice } from './stampRewards.js';

export type QpToast = { kind: 'started'; started: QuestStarted } | { kind: 'stamps'; notice: StampNotice };

export class ToastQueue {
  private held: Array<{ toast: QpToast; untilMs: number | null }> = [];

  push(t: QpToast): void {
    const entry = { toast: t, untilMs: null };
    const i = this.held.findIndex((h) => h.toast.kind === t.kind);
    if (i < 0) this.held.push(entry);
    else this.held[i] = entry;
  }

  /** The pop-up to show now, or null. */
  current(nowMs: number): QpToast | null {
    for (let head = this.held[0]; head; head = this.held[0]) {
      head.untilMs ??= nowMs + QP_TOAST_MS;
      if (nowMs < head.untilMs) return head.toast;
      this.held.shift();
    }
    return null;
  }

  drop(kind: QpToast['kind']): void { this.held = this.held.filter((h) => h.toast.kind !== kind); }
  clear(): void { this.held = []; }
}
