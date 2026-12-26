/**
 * DreamWeave quest tracker: a finished main quest leaves the Quests & Pins window by itself (finishedQuestLeave.ts).
 * Five minutes after the client first sees the tracked quest complete, on the server's clock, and ten seconds into the
 * session's own view of it, it sends op 2 with the quest's id once (sessions of version 8 and up only). Driven through the real store and feed; quests are made up.
 */
import { describe, expect, it } from 'vitest';
import { OP_UNTRACK, type QuestWireVersion, type TrackerQuest, type TrackerStep } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestTrackerFeed, REQUEST_LIMIT, REQUEST_WINDOW_MS, buildRequestMessage } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { FINISHED_QUEST_LEAVE_SEC, createFinishedQuestLeave } from '../packages/renderer/src/dreamweave/quests/finishedQuestLeave.js';

/** The server's clock at local time 0: hours away from the PC's, so a PC-clock reading cannot pass. */
const SERVER_AT_0 = 500_000;

const quest = (over: Partial<TrackerQuest> = {}): TrackerQuest => ({
  hasQuest: true, exclusive: false, complete: true, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1, currentStep: null,
  availableAtUnix: 0, questId: 'made-up-a', title: 'Made Up A', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
  reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] }, ...over,
});
const fullCounterStep: TrackerStep = { state: 'done', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: { have: 10, need: 10 }, npcWcid: null, text: 'Count to ten' };

class MemStorage {
  readonly map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}

/** One page: a clock, a store, a feed and the hook as main.ts wires it. `serverLead` is server time minus the PC's. */
function page(over: { storage?: MemStorage; enabled?: boolean; version?: number } = {}) {
  const p = {
    nowMs: 0,
    /** How far the PC's clock is ahead of where this page started, against the server's. */
    pcAheadSec: 0,
    scope: 'acct:First',
    /** The wire version of the session's updates (the parser does not read 8 yet, so they are applied to the store directly). */
    version: (over.version ?? 8) as QuestWireVersion,
    sent: [] as Uint8Array[],
    storage: over.storage ?? new MemStorage(),
  };
  const store = new QuestTrackerStore(() => p.nowMs);
  const feed = new QuestTrackerFeed({ store, send: (b) => { p.sent.push(b); }, log: () => {}, nowMs: () => p.nowMs });
  const leave = createFinishedQuestLeave({
    enabled: () => over.enabled ?? true,
    store,
    untrackFinished: (id) => feed.untrackFinished(id),
    storage: () => p.storage,
    scope: () => p.scope,
  });
  feed.subscribeOnce();
  p.sent.length = 0;
  return Object.assign(p, {
    store, feed, leave,
    /** A Tracker update arriving now. */
    tracker(q: Partial<TrackerQuest> = {}, steps: TrackerStep[] = []): void {
      store.apply({ version: p.version as 6, kind: 'tracker', serverNowUnix: SERVER_AT_0 + p.nowMs / 1000 - p.pcAheadSec, quest: quest(q), steps, pin: null, subSteps: null });
      leave.frame(p.nowMs);
    },
    /** Time passes to `sec` seconds and one frame runs. */
    at(sec: number): void { p.nowMs = sec * 1000; leave.frame(p.nowMs); },
    /** The automatic requests sent: op 2 carrying a quest's id. */
    untracks(): number {
      const want = ['made-up-a', 'made-up-b'].map((id) => String(buildRequestMessage(OP_UNTRACK, 0, id)));
      return p.sent.filter((b) => want.includes(String(b))).length;
    },
  });
}

describe('a finished main quest leaves', () => {
  it('is five minutes', () => { expect(FINISHED_QUEST_LEAVE_SEC).toBe(300); });

  it('sends the Untrack request at 300 s and not before, exactly once', () => {
    const p = page();
    p.tracker();
    p.at(299.9);
    expect(p.untracks()).toBe(0);
    p.at(300);
    expect(p.untracks()).toBe(1);
    expect(p.sent).toHaveLength(1);
    p.at(301); p.at(900);
    p.tracker(); // the server has not answered yet
    expect(p.untracks()).toBe(1);
  });

  it('starts the clock when the quest goes from not complete to complete', () => {
    const p = page();
    p.tracker({ complete: false });
    p.at(1000);
    p.tracker();
    p.at(1299);
    expect(p.untracks()).toBe(0);
    p.at(1300);
    expect(p.untracks()).toBe(1);
  });

  it('never leaves for a full counter or a done step: only the complete flag counts', () => {
    const p = page();
    p.tracker({ complete: false }, [fullCounterStep]);
    p.at(10_000);
    expect(p.untracks()).toBe(0);
    expect(p.storage.map.size).toBe(0);
  });

  it('a quest complete but on a cooldown still leaves', () => {
    const p = page();
    p.tracker({ cooldown: true, availableAtUnix: SERVER_AT_0 + 72_000 });
    p.at(300);
    expect(p.untracks()).toBe(1);
  });

  it('a series that moves on inside the five minutes is not untracked', () => {
    const p = page();
    p.tracker();
    p.at(10);
    p.tracker({ questId: 'made-up-b', complete: false });
    p.at(10_000);
    expect(p.untracks()).toBe(0);
  });

  it('another finished quest gets its own five minutes', () => {
    const p = page();
    p.tracker();
    p.at(200);
    p.tracker({ questId: 'made-up-b' });
    p.at(499);
    expect(p.untracks()).toBe(0);
    p.at(500);
    expect(p.untracks()).toBe(1);
  });

  it('tracking it again stops the clock once complete reads false', () => {
    const p = page();
    p.tracker();
    p.at(300);
    p.tracker({ hasQuest: false, complete: false, questId: '' }); // the server answers the Untrack
    p.at(400);
    p.tracker(); // Track pressed: the old run still reads complete for a moment
    expect(p.untracks()).toBe(1);
    p.at(401);
    p.tracker({ complete: false });
    p.at(10_000);
    expect(p.untracks()).toBe(1);
  });

  it('a tracked-again quest that stays complete leaves again after a fresh five minutes', () => {
    const p = page();
    p.tracker();
    p.at(300);
    p.tracker({ hasQuest: false, complete: false, questId: '' });
    p.at(400);
    p.tracker();
    p.at(699);
    expect(p.untracks()).toBe(1);
    p.at(700);
    expect(p.untracks()).toBe(2);
  });

  it('untracking by hand and tracking again starts over', () => {
    const p = page();
    p.tracker();
    p.at(250);
    p.tracker({ hasQuest: false, complete: false, questId: '' });
    p.tracker();
    p.at(300);
    expect(p.untracks()).toBe(0);
  });

  it('tries again when the request limiter refuses', () => {
    const p = page();
    p.tracker();
    p.nowMs = 300_000;
    for (let i = 0; i < REQUEST_LIMIT; i++) expect(p.feed.random()).toBe(true);
    p.leave.frame(p.nowMs);
    expect(p.untracks()).toBe(0);
    p.at(300 + REQUEST_WINDOW_MS / 1000);
    expect(p.untracks()).toBe(1);
    p.at(400);
    expect(p.untracks()).toBe(1);
  });
});

describe('version 8 and the id', () => {
  it('the automatic request carries the id; the button sends none', () => {
    const p = page();
    p.tracker();
    p.at(300);
    expect(p.sent.map(String)).toEqual([String(buildRequestMessage(OP_UNTRACK, 0, 'made-up-a'))]);
    p.sent.length = 0;
    expect(p.feed.untrack()).toBe(true);
    expect(p.sent.map(String)).toEqual([String(buildRequestMessage(OP_UNTRACK, 0, ''))]);
  });

  it('untrackFinished sends nothing unsubscribed, without an id or below version 8', () => {
    const p = page({ version: 7 });
    p.tracker();
    expect(p.feed.untrackFinished('made-up-a')).toBe(false);
    p.version = 8 as QuestWireVersion;
    p.tracker();
    expect(p.feed.untrackFinished('')).toBe(false);
    expect(p.sent).toHaveLength(0);
    expect(p.feed.untrackFinished('made-up-a')).toBe(true);
    p.feed.reset();
    p.tracker();
    p.sent.length = 0;
    expect(p.feed.untrackFinished('made-up-a')).toBe(false);
    expect(p.sent).toHaveLength(0);
  });

  it('on version 7 and below nothing is sent, stored or cleared', () => {
    const p = page({ version: 7 });
    p.tracker();
    p.at(10_000);
    expect(p.sent).toHaveLength(0);
    expect(p.storage.map.size).toBe(0);
    p.storage.map.set('dw-finished-quest-leave:acct:First', 'kept');
    p.tracker({ complete: false });
    expect([...p.storage.map.values()]).toEqual(['kept']);
  });
});

describe('ten seconds of this session before asking', () => {
  /** A second page over a record that is long past its five minutes. */
  function oldRecord() {
    const storage = new MemStorage();
    page({ storage }).tracker();
    const next = page({ storage });
    next.nowMs = 3_600_000;
    next.tracker();
    return next;
  }

  it('nothing at 9 s, the request at 10 s', () => {
    const p = oldRecord();
    p.at(3609);
    expect(p.untracks()).toBe(0);
    p.at(3610);
    expect(p.untracks()).toBe(1);
  });

  it('a first update that reads complete and is corrected a second later sends nothing', () => {
    const p = oldRecord();
    p.at(3601);
    p.tracker({ complete: false });
    p.at(10_000);
    expect(p.sent).toHaveLength(0);
  });

  it('a lost session breaks the ten seconds', () => {
    const p = oldRecord();
    p.at(3605);
    p.feed.reset();
    p.at(3606);
    p.feed.subscribeOnce();
    p.sent.length = 0;
    p.at(3608);
    p.tracker();
    p.at(3617);
    expect(p.untracks()).toBe(0);
    p.at(3618);
    expect(p.untracks()).toBe(1);
  });

  it('a server that keeps the quest is asked once', () => {
    const p = page();
    p.tracker();
    p.at(300);
    p.tracker(); p.at(400); p.tracker(); p.at(10_000);
    expect(p.untracks()).toBe(1);
  });
});

describe('before the first update, while disabled, and outside the edition', () => {
  it('sends nothing and keeps the record before the first tracker update of a session', () => {
    const storage = new MemStorage();
    page({ storage }).tracker();
    const next = page({ storage });
    next.at(10_000);
    expect(next.untracks()).toBe(0);
    expect(storage.map.size).toBe(1);
  });

  it('sends nothing while the server has the feature disabled, and keeps the record', () => {
    const p = page();
    p.tracker();
    p.store.apply({ version: p.version as 6, kind: 'disabled', serverNowUnix: SERVER_AT_0 });
    p.at(10_000);
    expect(p.untracks()).toBe(0);
    expect(p.storage.map.size).toBe(1);
  });

  it('does nothing at all outside the DreamWeave edition', () => {
    const p = page({ enabled: false });
    p.tracker();
    p.at(10_000);
    expect(p.untracks()).toBe(0);
    expect(p.storage.map.size).toBe(0);
  });
});

describe('the stored record', () => {
  it('a quest finished more than five minutes ago leaves at the next login', () => {
    const storage = new MemStorage();
    page({ storage }).tracker();
    const next = page({ storage });
    next.nowMs = 3_600_000;
    next.tracker();
    next.at(3609);
    expect(next.untracks()).toBe(0);
    next.at(3610);
    expect(next.untracks()).toBe(1);
  });

  it('a quest that completed while the player was offline gets five minutes from the login that shows it', () => {
    const storage = new MemStorage();
    page({ storage }).tracker({ complete: false });
    const next = page({ storage });
    next.nowMs = 3_600_000;
    next.tracker();
    next.at(3899);
    expect(next.untracks()).toBe(0);
    next.at(3900);
    expect(next.untracks()).toBe(1);
  });

  it('keeps the server clock, so changing the PC clock between logins changes nothing', () => {
    const storage = new MemStorage();
    page({ storage }).tracker();
    expect(JSON.parse([...storage.map.values()][0])).toEqual({ questId: 'made-up-a', seenAtUnix: SERVER_AT_0 });
    const next = page({ storage });
    next.pcAheadSec = 7200; // 100 s later on the server, two hours and 100 s later by the PC
    next.nowMs = 7_300_000;
    next.tracker();
    next.at(7499);
    expect(next.untracks()).toBe(0);
    next.at(7500);
    expect(next.untracks()).toBe(1);
  });

  it('is per character inside one page', () => {
    const p = page();
    p.tracker();
    // logout, then another character of the same account with the same quest finished
    p.leave.reset(); p.feed.reset();
    p.scope = 'acct:Second';
    p.feed.subscribeOnce();
    p.nowMs = 3_600_000;
    p.tracker();
    expect(p.untracks()).toBe(0);
    // and back: the first one's clock is still there
    p.leave.reset(); p.feed.reset();
    p.scope = 'acct:First';
    p.feed.subscribeOnce();
    p.sent.length = 0;
    p.tracker();
    p.at(3610);
    expect(p.untracks()).toBe(1);
  });

  it('sends again on the next session when the quest is still tracked', () => {
    const p = page();
    p.tracker();
    p.at(300);
    expect(p.untracks()).toBe(1);
    p.leave.reset(); p.feed.reset(); p.feed.subscribeOnce();
    p.tracker();
    p.at(309);
    expect(p.untracks()).toBe(1);
    p.at(310);
    expect(p.untracks()).toBe(2);
  });

  it('a stored time in the future counts as now', () => {
    const p = page();
    p.tracker();
    const key = [...p.storage.map.keys()][0];
    p.storage.map.set(key, JSON.stringify({ questId: 'made-up-a', seenAtUnix: SERVER_AT_0 + 999_999 }));
    p.leave.reset();
    p.at(10);
    p.at(309);
    expect(p.untracks()).toBe(0);
    p.at(310);
    expect(p.untracks()).toBe(1);
  });

  it.each(['not json', 'null', '7', '{"questId":"made-up-a"}', '{"questId":"made-up-a","seenAtUnix":"1"}'])('an unreadable record (%s) starts the clock afresh', (raw) => {
    const p = page();
    p.tracker();
    const key = [...p.storage.map.keys()][0];
    p.storage.map.set(key, raw);
    p.leave.reset();
    p.at(1000);
    expect(p.untracks()).toBe(0);
    p.at(1300);
    expect(p.untracks()).toBe(1);
  });

  it('storage that throws never breaks a frame, and the five minutes still run for the session', () => {
    const storage = new MemStorage();
    const boom = (): never => { throw new Error('blocked'); };
    storage.getItem = boom; storage.setItem = boom; storage.removeItem = boom;
    const p = page({ storage });
    p.tracker();
    p.at(300);
    expect(p.untracks()).toBe(1);
    p.tracker({ complete: false });
  });
});
