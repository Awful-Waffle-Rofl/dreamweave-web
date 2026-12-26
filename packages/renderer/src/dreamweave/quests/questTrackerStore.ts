/**
 * Client-side store for the quest tracker feed (see questTracker.ts). Pure: the clock is injected.
 *
 * Tracker replaces the tracker state (the server always sends the full state), Log replaces the held log page,
 * Disabled clears everything. An error keeps the previous state (the caller simply does not apply it).
 * Listeners are told after every change that altered what the store holds; they are called synchronously.
 */

import type { LogEntry, QuestStarted, RandomOffer, QuestTrackerLog, QuestTrackerTracker, QuestTrackerUpdate, QuestWireVersion, StampsState, TrackerPin, TrackerQuest, TrackerStep, TrackerSubSteps } from './questTracker.js';

export interface TrackerState {
  quest: TrackerQuest;
  steps: TrackerStep[];
  pin: TrackerPin | null;
  /** v6: the inner steps of the current wrapped step; null or absent when there are none. */
  subSteps?: TrackerSubSteps | null;
  serverNowUnix: number;
  /** serverNowUnix - local time at receive, in seconds; add to the local clock to estimate the server clock. */
  skewSec: number;
}
export interface LogState { page: number; pages: number; entries: LogEntry[]; serverNowUnix: number; skewSec: number }

export interface StampsHeld extends StampsState { serverNowUnix: number; skewSec: number }

export type QuestTrackerListener = () => void;
/** Called once for each kind 3 QuestStarted the store applies. */
export type QuestStartedListener = (started: QuestStarted) => void;

export class QuestTrackerStore {
  private trackerState: TrackerState | null = null;
  private logState: LogState | null = null;
  private disabledFlag = false;
  private revisionCount = 0;
  private wireVersionHeld: QuestWireVersion | null = null;
  private stampsState: StampsHeld | null = null;
  private fullLogHeld: LogEntry[] | null = null;
  private listStalledHeld = false;
  private offerHeld: RandomOffer | null = null;
  private offerEpochCount = 0;
  private readonly startedListeners = new Set<QuestStartedListener>();
  private readonly listeners = new Set<QuestTrackerListener>();

  /** @param nowMs the local clock in ms (injected; used when a message is applied). */
  constructor(private readonly nowMs: () => number) {}

  /** The latest Tracker state, or null before the first one and after Disabled. */
  get tracker(): TrackerState | null { return this.trackerState; }
  /** The latest Log page, or null before one arrived and after Disabled. */
  get log(): LogState | null { return this.logState; }
  /** True after a Disabled update, until the next Tracker. */
  get disabled(): boolean { return this.disabledFlag; }
  /** The version field of the last header applied this session (1 on a v1-only server), or null before any. Send op 8 only when it is 2. */
  get wireVersion(): QuestWireVersion | null { return this.wireVersionHeld; }
  /** The latest Stamps (kind 4) state, or null before one arrived and after Disabled or clear. */
  get stamps(): StampsHeld | null { return this.stampsState; }
  /** The whole quest log as one list (from op 8, or assembled from every op 4 page), or null until a requestList completed. */
  get fullLog(): LogEntry[] | null { return this.fullLogHeld; }
  /** True while a paged requestList is waiting on the request limiter (or gave up after its retries): the UI can say "retrying". */
  get listStalled(): boolean { return this.listStalledHeld; }
  /**
   * v9: the latest Random offer not yet taken, once (null when there is none). The offer box polls this; an offer is an event, so it
   * moves no revision. Disabled and clear drop it.
   */
  takeOffer(): RandomOffer | null {
    const o = this.offerHeld;
    this.offerHeld = null;
    return o;
  }
  /** Bumped on every Disabled: an offer taken before it is void, even when a Tracker clears `disabled` before anyone looked. */
  get offerEpoch(): number { return this.offerEpochCount; }
  /** Bumped on every change, so a poller can compare cheaply. */
  get revision(): number { return this.revisionCount; }

  /** Registers a change listener; returns the function that removes it. */
  subscribe(fn: QuestTrackerListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Registers a QuestStarted listener; each kind 3 message reaches it exactly once. Returns the function that removes it. */
  onQuestStarted(fn: QuestStartedListener): () => void {
    this.startedListeners.add(fn);
    return () => { this.startedListeners.delete(fn); };
  }

  /** The feed sets this while a paged list walk is stalled on the limiter. */
  setListStalled(stalled: boolean): void {
    if (this.listStalledHeld === stalled) return;
    this.listStalledHeld = stalled;
    this.changed();
  }

  /** Records the version field of a header whose body the feed handles itself (the v3 catalog messages), without touching the held state. */
  noteWireVersion(v: QuestWireVersion): void { this.wireVersionHeld = v; }

  /** Holds the assembled full log (the feed calls this when a requestList completes). */
  setFullLog(entries: LogEntry[]): void {
    this.fullLogHeld = entries;
    this.changed();
  }

  apply(msg: QuestTrackerUpdate): void {
    const skewSec = msg.serverNowUnix - this.nowMs() / 1000;
    this.wireVersionHeld = msg.version;
    switch (msg.kind) {
      case 'started':
        // An event, not state: nothing the store holds changes, so the revision does not move.
        for (const fn of [...this.startedListeners]) {
          try { fn(msg.started); } catch (e) { console.warn('quest tracker: a QuestStarted listener threw', e); } // one bad listener must not starve the rest
        }
        return;
      case 'killTasks':
        return; // the feed hands these to the KillTaskStore; nothing this store holds changes
      case 'randomOffer': {
        const held = this.offerHeld;
        const o = msg.offer;
        if (o.update && held && held.questId !== o.questId) return; // a newer offer nobody has taken yet stands
        this.offerHeld = o.update && held ? { ...o, update: held.update } : o; // still new to the box, with the finished rewards
        return;
      }
      case 'stamps':
        this.stampsState = { ...msg.stamps, serverNowUnix: msg.serverNowUnix, skewSec };
        break;
      case 'disabled':
        this.trackerState = null;
        this.logState = null;
        this.stampsState = null;
        this.fullLogHeld = null;
        this.listStalledHeld = false;
        this.offerHeld = null;
        this.offerEpochCount++;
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
    const had = this.trackerState || this.logState || this.disabledFlag || this.stampsState || this.fullLogHeld || this.listStalledHeld;
    this.wireVersionHeld = null; // a new session negotiates again, even when nothing else was held
    this.offerHeld = null;
    if (!had) return;
    this.trackerState = null;
    this.logState = null;
    this.stampsState = null;
    this.fullLogHeld = null;
    this.listStalledHeld = false;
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

const trackerOf = (m: QuestTrackerTracker, skewSec: number): TrackerState => ({ quest: m.quest, steps: m.steps, pin: m.pin, subSteps: m.subSteps, serverNowUnix: m.serverNowUnix, skewSec });
const logOf = (m: QuestTrackerLog, skewSec: number): LogState => ({ page: m.page, pages: m.pages, entries: m.entries, serverNowUnix: m.serverNowUnix, skewSec });
