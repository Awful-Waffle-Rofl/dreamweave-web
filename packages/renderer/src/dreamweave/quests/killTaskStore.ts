/**
 * DreamWeave Kill Tasks: the client-side store of the v8 kind 8 rows (see questTracker.ts). Pure: the clock is injected.
 *
 * A whole list replaces everything once its last part is in; a change adds or replaces rows by id and drops Gone rows. A change
 * that arrives before this session's list is ignored. `rows` is REPLACED on every change, never edited: KillTasksModel watches
 * its identity.
 */
import type { KillTaskRow, QuestTrackerKillTasks } from './questTracker.js';

const NONE: readonly string[] = [];
/** A stored row never keeps the Asked mark: it speaks of one change. */
const unmarked = (row: KillTaskRow): KillTaskRow => {
  if (!row.asked) return row;
  const kept = { ...row };
  delete kept.asked;
  return kept;
};

export class KillTaskStore {
  private rowMap: ReadonlyMap<string, KillTaskRow> = new Map();
  private supportedFlag = false;
  private epoch = 0;
  private versionCount = 0;
  private askedIds: string[] = [];
  private skewSec = 0;
  private pending: { parts: number; next: number; serverNowUnix: number; rows: KillTaskRow[] } | null = null;
  private readonly listeners = new Set<() => void>();

  /** @param nowMs the local clock in ms (injected). */
  constructor(private readonly nowMs: () => number) {}

  /** A whole list has arrived this session. */
  get supported(): boolean { return this.supportedFlag; }
  get rows(): ReadonlyMap<string, KillTaskRow> { return this.rowMap; }
  /** Bumped on every whole list. */
  get listEpoch(): number { return this.epoch; }
  /** Bumped on every change. */
  get version(): number { return this.versionCount; }

  /** The server's clock now, in unix seconds, from the last header. */
  serverNowUnix(): number { return this.nowMs() / 1000 + this.skewSec; }

  /** The tasks changes have marked as asked for since the last call. */
  takeAsked(): readonly string[] {
    return this.askedIds.length === 0 ? NONE : this.askedIds.splice(0);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  apply(msg: QuestTrackerKillTasks): void {
    this.skewSec = msg.serverNowUnix - this.nowMs() / 1000;
    if (msg.parts === 0) {
      if (!this.supportedFlag || msg.rows.length === 0) return;
      const next = new Map(this.rowMap);
      let changed = false;
      for (const row of msg.rows) {
        if (row.state === 'gone') changed = next.delete(row.id) || changed;
        else {
          if (row.asked) this.askedIds.push(row.id);
          next.set(row.id, unmarked(row));
          changed = true;
        }
      }
      if (!changed) return;
      this.rowMap = next;
    } else {
      if (msg.part === 0) this.pending = { parts: msg.parts, next: 0, serverNowUnix: msg.serverNowUnix, rows: [] };
      const p = this.pending;
      // The server stamps every part of one list with one time: a different one is a part of another list.
      if (!p || p.parts !== msg.parts || p.next !== msg.part || p.serverNowUnix !== msg.serverNowUnix) { this.pending = null; return; }
      p.rows.push(...msg.rows);
      if (++p.next < p.parts) return;
      this.pending = null;
      this.rowMap = new Map(p.rows.filter((r) => r.state !== 'gone').map((r) => [r.id, unmarked(r)]));
      this.supportedFlag = true;
      this.epoch++;
    }
    this.changed();
  }

  /** The session ended, or the feature was turned off. */
  clear(): void {
    this.pending = null;
    this.askedIds = [];
    this.skewSec = 0;
    if (!this.supportedFlag) return;
    this.rowMap = new Map();
    this.supportedFlag = false;
    this.changed();
  }

  private changed(): void {
    this.versionCount++;
    for (const fn of [...this.listeners]) {
      try { fn(); } catch (e) { console.warn('kill tasks: a listener threw', e); } // one bad listener must not starve the rest
    }
  }
}
