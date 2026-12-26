/**
 * DreamWeave quest tracker: a finished main quest leaves the Quests & Pins window by itself. Five minutes after the client
 * first sees the tracked quest complete, it sends the Untrack request once, exactly as the Untrack button does. Only the
 * server's `complete` flag counts (never a full counter or a held item), and the time is the server's clock as the client
 * estimates it. When the quest was first seen complete is kept per character, so the clock runs across logins; a quest that
 * completed while the player was away is first seen, and starts its five minutes, at the login.
 */
import type { TrackerState } from './questTrackerStore.js';
import { serverNowFor } from './questTrackerPanelModel.js';

export const FINISHED_QUEST_LEAVE_SEC = 300;

export interface FinishedQuestRecord { questId: string; seenAtUnix: number }

export interface FinishedQuestLeaveDeps {
  /** Sends the Untrack request; false when it did not go out (it is tried again). */
  untrack(): boolean;
  load(): FinishedQuestRecord | null;
  save(v: FinishedQuestRecord | null): void;
}

export class FinishedQuestLeave {
  /** The record held in memory; undefined until it has been read this session. */
  private held: FinishedQuestRecord | null | undefined;
  private sent = false;

  constructor(private readonly deps: FinishedQuestLeaveDeps) {}

  /** `quest` is null while there is no tracker state (none yet this session, or the feature is disabled): nothing is known, so the record stays. */
  update(quest: { hasQuest: boolean; questId: string; complete: boolean } | null, serverNowUnix: number): void {
    if (!quest) { this.sent = false; return; }
    if (!quest.hasQuest || !quest.complete) {
      this.sent = false;
      if (this.record()) this.keep(null);
      return;
    }
    let r = this.record();
    if (!r || r.questId !== quest.questId) {
      this.sent = false;
      r = this.keep({ questId: quest.questId, seenAtUnix: serverNowUnix });
    } else if (r.seenAtUnix > serverNowUnix) {
      r = this.keep({ questId: r.questId, seenAtUnix: serverNowUnix });
    }
    if (this.sent || serverNowUnix - r!.seenAtUnix < FINISHED_QUEST_LEAVE_SEC) return;
    this.sent = this.deps.untrack();
  }

  /** The world session ended: the next one (maybe another character) reads its own record. */
  reset(): void {
    this.held = undefined;
    this.sent = false;
  }

  private record(): FinishedQuestRecord | null {
    if (this.held === undefined) {
      try { this.held = this.deps.load(); } catch { this.held = null; }
    }
    return this.held;
  }

  private keep<T extends FinishedQuestRecord | null>(v: T): T {
    this.held = v;
    try { this.deps.save(v); } catch { /* storage disabled: the clock lasts the session */ }
    return v;
  }
}

/** A stored record, or null for anything that is not one. */
function parseRecord(raw: string | null): FinishedQuestRecord | null {
  if (!raw) return null;
  const v = JSON.parse(raw) as Partial<FinishedQuestRecord> | null;
  return typeof v?.questId === 'string' && Number.isFinite(v.seenAtUnix) ? { questId: v.questId, seenAtUnix: v.seenAtUnix as number } : null;
}

export interface FinishedQuestLeaveWiring {
  /** The edition gate: false sends and stores nothing. */
  enabled(): boolean;
  /** The quest tracker store: its tracker state is null before the first update and while the feature is disabled. */
  store: { readonly tracker: TrackerState | null };
  untrack(): boolean;
  storage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  /** The per-character scope the Quests & Pins window's saved choices live under. */
  scope(): string;
}

/** The hook main.ts calls: `frame` once per frame with the local clock in ms, `reset` when the world session ends. */
export function createFinishedQuestLeave(w: FinishedQuestLeaveWiring): { frame(localNowMs: number): void; reset(): void } {
  const key = (): string => `dw-finished-quest-leave:${w.scope()}`;
  const leave = new FinishedQuestLeave({
    untrack: () => w.untrack(),
    load: () => parseRecord(w.storage().getItem(key())), // a throw is the class's to catch
    save: (v) => { if (v) w.storage().setItem(key(), JSON.stringify(v)); else w.storage().removeItem(key()); },
  });
  return {
    frame: (localNowMs) => {
      if (!w.enabled()) return;
      const t = w.store.tracker;
      leave.update(t ? t.quest : null, t ? serverNowFor(t, localNowMs) : 0);
    },
    reset: () => leave.reset(),
  };
}
