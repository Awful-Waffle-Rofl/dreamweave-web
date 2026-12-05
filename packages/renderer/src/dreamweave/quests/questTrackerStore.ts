/**
 * Client-side store for the quest tracker feed (see questTracker.ts). Pure: the clock is injected.
 *
 * Tracker replaces the tracker state (the server always sends the full state), Log replaces the held log page,
 * Disabled clears everything. An error keeps the previous state (the caller simply does not apply it).
 * Listeners are told after every change that altered what the store holds; they are called synchronously.
 */

import type { LogEntry, QuestTrackerLog, QuestTrackerTracker, QuestTrackerUpdate, TrackerPin, TrackerQuest, TrackerStep } from './questTracker.js';

export interface TrackerState {
  quest: TrackerQuest;
  steps: TrackerStep[];
  pin: TrackerPin | null;
  serverNowUnix: number;
  /** serverNowUnix - local time at receive, in seconds; add to the local clock to estimate the server clock. */
  skewSec: number;
}
export interface LogState { page: number; pages: number; entries: LogEntry[]; serverNowUnix: number; skewSec: number }

export type QuestTrackerListener = () => void;

export class QuestTrackerStore {
  private trackerState: TrackerState | null = null;
  private logState: LogState | null = null;
  private disabledFlag = false;
  private revisionCount = 0;
  private readonly listeners = new Set<QuestTrackerListener>();

  /** @param nowMs the local clock in ms (injected; used when a message is applied). */
  constructor(private readonly nowMs: () => number) {}

  /** The latest Tracker state, or null before the first one and after Disabled. */
  get tracker(): TrackerState | null { return this.trackerState; }
  /** The latest Log page, or null before one arrived and after Disabled. */
  get log(): LogState | null { return this.logState; }
  /** True after a Disabled update, until the next Tracker. */
  get disabled(): boolean { return this.disabledFlag; }
  /** Bumped on every change, so a poller can compare cheaply. */
  get revision(): number { return this.revisionCount; }

  /** Registers a change listener; returns the function that removes it. */
  subscribe(fn: QuestTrackerListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  apply(msg: QuestTrackerUpdate): void {
    const skewSec = msg.serverNowUnix - this.nowMs() / 1000;
    switch (msg.kind) {
      case 'disabled':
        this.trackerState = null;
        this.logState = null;
        this.disabledFlag = true;
        break;
      case 'tracker':
        this.trackerState = trackerOf(msg, skewSec);
        this.disabledFlag = false;
        break;
      case 'log':
        this.logState = logOf(msg, skewSec);
        break;
    }
    this.changed();
  }

  /** The session ended: forget everything (also clears the disabled flag). */
  clear(): void {
    if (!this.trackerState && !this.logState && !this.disabledFlag) return;
    this.trackerState = null;
    this.logState = null;
    this.disabledFlag = false;
    this.changed();
  }

  private changed(): void {
    this.revisionCount++;
    for (const fn of [...this.listeners]) {
      try { fn(); } catch { /* one bad listener must not starve the rest */ }
    }
  }
}

const trackerOf = (m: QuestTrackerTracker, skewSec: number): TrackerState => ({ quest: m.quest, steps: m.steps, pin: m.pin, serverNowUnix: m.serverNowUnix, skewSec });
const logOf = (m: QuestTrackerLog, skewSec: number): LogState => ({ page: m.page, pages: m.pages, entries: m.entries, serverNowUnix: m.serverNowUnix, skewSec });
