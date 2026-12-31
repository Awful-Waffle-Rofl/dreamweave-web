/**
 * DreamWeave quest tracker feed v2: wire parser, store and requestList.
 * Golden bytes come from tests/fixtures/dreamweave-quest-tracker-v2-golden.hex (copied from the ACE v2 contract doc).
 * Kind 4 Stamps has a server golden (stampsV2) and hand-built variants from the doc's layout table.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  QUEST_TRACKER_UPDATE, QUEST_TRACKER_WIRE_VERSION, buildRequest, buildSubscribe, parseQuestTrackerUpdate,
  type QuestStarted, type QuestTrackerLog, type QuestTrackerStamps, type QuestTrackerStarted, type QuestTrackerTracker, type QuestTrackerUpdate,
} from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { LIST_RETRY_LIMIT, QuestTrackerFeed, buildRequestMessage } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const readGolden = (file: string): Record<string, Uint8Array> => {
  const out: Record<string, Uint8Array> = {};
  for (const line of readFileSync(resolve(__dirname, 'fixtures', file), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (m) out[m[1]] = fromHex(m[2]);
  }
  return out;
};
const V1 = readGolden('dreamweave-quest-tracker-v1-golden.hex');
const V2 = readGolden('dreamweave-quest-tracker-v2-golden.hex');
const NOW = 1795000000;

const ok = (b: Uint8Array): QuestTrackerUpdate => {
  const r = parseQuestTrackerUpdate(b);
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};
const reason = (b: Uint8Array): string => {
  const r = parseQuestTrackerUpdate(b);
  return r.ok ? 'ok' : r.error.reason;
};
const u16 = (n: number): number[] => [n & 255, n >> 8];
const u32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const str = (s: string): number[] => { const e = Array.from(new TextEncoder().encode(s)); return [...u16(e.length), ...e]; };
const header = (kind: number, count: number, version = 2): number[] => [version, 0, 0, 0, kind, 0, ...u16(count), ...u32(NOW)];

describe('quest tracker v2: goldens', () => {
  it('stamps golden from the server doc (ACE #2559)', () => {
    const m = ok(V2.stampsV2) as QuestTrackerStamps;
    expect(m.kind).toBe('stamps');
    expect(m.stamps.ownCount).toBe(120);
    expect(m.stamps.accountTotal).toBe(300);
    expect(m.stamps.highWater).toBe(250);
    expect(m.stamps.enabled).toBe(true);
    expect(m.stamps.rows).toEqual([
      { threshold: 100, reached: true, gem: true, gemClaimed: true, crate: 0, crateClaimed: false, pack: false, packClaimed: false, label: 'Portal gem: Marketplace' },
      { threshold: 250, reached: true, gem: true, gemClaimed: false, crate: 0, crateClaimed: false, pack: false, packClaimed: false, label: 'Portal gem: Town Network' },
      { threshold: 400, reached: false, gem: false, gemClaimed: false, crate: 0, crateClaimed: false, pack: false, packClaimed: false, label: 'Mule capacity +100' },
    ]);
  });
  it('tracker with no reward lines: levels, kind and unknown reward', () => {
    const m = ok(V2.trackerV2NoRewards) as QuestTrackerTracker;
    expect(m.version).toBe(2);
    expect(m.quest.questId).toBe('TrainingAcademy');
    expect(m.quest.levelMin).toBe(1);
    expect(m.quest.levelMax).toBe(15);
    expect(m.quest.kind).toBe('once');
    expect(m.quest.reward).toEqual({ status: 'unknown', random: false, varies: false, partial: false, lines: [] });
    expect(m.steps.length).toBe(2);
  });
  it('tracker with two reward lines', () => {
    const m = ok(V2.trackerV2TwoRewards) as QuestTrackerTracker;
    expect(m.quest.levelMin).toBe(20);
    expect(m.quest.levelMax).toBe(0);
    expect(m.quest.kind).toBe('daily');
    expect(m.quest.reward).toEqual({ status: 'derived', random: true, varies: false, partial: false, lines: ['30,000,000 XP', 'One of 2: Black Robe, Red Robe'] });
    expect(m.quest.manualFinish).toBe(true); // the v1 fields before the tail are unchanged
  });
  it('log entry tail: kind and MaxSolvesReached', () => {
    const m = ok(V2.logV2) as QuestTrackerLog;
    expect(m.version).toBe(2);
    expect(m.entries.map((e) => [e.questId, e.kind, e.maxSolvesReached])).toEqual([['TrainingAcademy', 'once', true], ['Mite_Maze', 'daily', false]]);
    expect(m.entries[0].levelMax).toBe(15); // v1 fields intact
    const list = ok(V2.listReply) as QuestTrackerLog;
    expect([list.page, list.pages, list.entries.length]).toEqual([0, 1, 2]);
  });
  it('kind 3 QuestStarted (with its block length)', () => {
    const m = ok(V2.questStarted) as QuestTrackerStarted;
    expect(m.kind).toBe('started');
    expect(m.started).toEqual({ questId: 'Hive_Cleanup', title: 'Hive Cleanup', levelMin: 20, kind: 'repeatable' });
  });
  it('kind 3 skips bytes a later version appends inside its block, and a short block is an error', () => {
    const body = [...str('q'), ...str('T'), ...u16(7), 2];
    const withTail = Uint8Array.from([...header(3, 0), ...u16(body.length + 3), ...body, 9, 9, 9, 0xee]);
    expect((ok(withTail) as QuestTrackerStarted).started).toEqual({ questId: 'q', title: 'T', levelMin: 7, kind: 'daily' });
    expect(reason(Uint8Array.from([...header(3, 0), ...u16(body.length - 1), ...body]))).toBe('entry');
    expect(reason(Uint8Array.from([...header(3, 0), 0xff, 0xff, ...body]))).toBe('truncated');
  });
  it('op 8 request bytes', () => {
    const b = buildRequest(8);
    expect(Array.from(b)).toEqual(Array.from(V2.requestList));
    expect(Array.from(buildSubscribe(QUEST_TRACKER_WIRE_VERSION))).toEqual([11, 0, 0, 0, 0, 0, 0, 0]);
  });
  it('v1 goldens still parse as version 1 with defaults', () => {
    const t = ok(V1.trackerAcademy) as QuestTrackerTracker;
    expect(t.version).toBe(1);
    expect(t.quest.levelMin).toBe(0);
    expect(t.quest.kind).toBe('unknown');
    expect(t.quest.reward).toEqual({ status: 'unknown', random: false, varies: false, partial: false, lines: [] });
    const l = ok(V1.log) as QuestTrackerLog;
    expect(l.entries.every((e) => e.kind === 'unknown' && !e.maxSolvesReached)).toBe(true);
    expect(reason(Uint8Array.from(header(3, 0, 1)))).toBe('kind'); // a v1 session never gets kind 3 or 4
  });
  it('unknown bytes degrade, a truncated tail is an error', () => {
    const g = Uint8Array.from(V2.trackerV2NoRewards);
    const dv = new DataView(g.buffer);
    const qEnd = 14 + dv.getUint16(12, true);
    expect(Array.from(g.subarray(qEnd - 4, qEnd))).toEqual([1, 2, 0, 0]); // questKind Once, status Unknown, flags 0, lineCount 0 end the block
    g[qEnd - 4] = 9; // questKind
    g[qEnd - 3] = 9; // rewardStatus
    const m = ok(g) as QuestTrackerTracker;
    expect(m.quest.kind).toBe('unknown');
    expect(m.quest.reward.status).toBe('unknown');
    // A v2 header over a v1 body has no tail to read.
    const v1as2 = Uint8Array.from(V1.trackerAcademy);
    v1as2[0] = 2;
    expect(reason(v1as2)).toBe('entry');
  });
});

describe('quest tracker v2: kind 4 Stamps (hand-built from the doc layout)', () => {
  const row = (threshold: number, flags: number, label: string, tail: number[] = []): number[] => {
    const body = [...u32(threshold), flags, ...str(label), ...tail];
    return [...u16(body.length), ...body];
  };
  const stamps = (rows: number[][], flags = 1, version = 2): Uint8Array =>
    Uint8Array.from([...header(4, rows.length, version), ...u32(12), ...u32(340), ...u32(300), flags, ...rows.flat()]);

  it('reads totals, flag bits and rows, skipping row tails', () => {
    const m = ok(stamps([row(100, 0b001, 'First'), row(250, 0b011, 'Gem', [7, 7]), row(500, 0b111, 'Claimed')])) as QuestTrackerStamps;
    expect(m.kind).toBe('stamps');
    expect(m.stamps).toEqual({
      ownCount: 12, accountTotal: 340, highWater: 300, enabled: true,
      rows: [
        { threshold: 100, reached: true, gem: false, gemClaimed: false, crate: 0, crateClaimed: false, pack: false, packClaimed: false, label: 'First' },
        { threshold: 250, reached: true, gem: true, gemClaimed: false, crate: 0, crateClaimed: false, pack: false, packClaimed: false, label: 'Gem' },
        { threshold: 500, reached: true, gem: true, gemClaimed: true, crate: 0, crateClaimed: false, pack: false, packClaimed: false, label: 'Claimed' },
      ],
    });
  });
  it('reads the crate tier and the crate and Drift Pack bits', () => {
    const rowsOf = (flags: number) => (ok(stamps([row(750, flags, 'x')])) as QuestTrackerStamps).stamps.rows[0];
    expect(rowsOf(0x01 | 0x02 | 0x10 | 0x20 | 0x40)).toMatchObject({
      reached: true, gem: true, gemClaimed: false, crate: 2, crateClaimed: true, pack: true, packClaimed: false,
    });
    expect(rowsOf(0x08)).toMatchObject({ crate: 1, crateClaimed: false, pack: false, packClaimed: false });
    expect(rowsOf(0x18 | 0x80)).toMatchObject({ crate: 3, crateClaimed: false, pack: false, packClaimed: true });
  });
  it('disabled flag, empty ladder, count cap, truncation, version', () => {
    expect((ok(stamps([], 0)) as QuestTrackerStamps).stamps).toMatchObject({ enabled: false, rows: [] });
    expect(reason(Uint8Array.from([...header(4, 65), ...new Array(13).fill(0)]))).toBe('count');
    expect(reason(stamps([row(1, 0, 'x')]).subarray(0, 30))).toBe('truncated');
    expect(reason(stamps([row(1, 0, 'x')], 1, 1))).toBe('kind');
  });
});

describe('quest tracker v2: store', () => {
  const mk = () => new QuestTrackerStore(() => NOW * 1000);
  it('delivers each QuestStarted to listeners exactly once and does not move the revision', () => {
    const s = mk();
    const got: QuestStarted[] = [];
    const off = s.onQuestStarted((q) => got.push(q));
    s.onQuestStarted(() => { throw new Error('boom'); });
    const rev = s.revision;
    s.apply(ok(V2.questStarted));
    expect(got).toEqual([{ questId: 'Hive_Cleanup', title: 'Hive Cleanup', levelMin: 20, kind: 'repeatable' }]);
    expect(s.revision).toBe(rev);
    s.apply(ok(V2.logV2)); // other updates do not replay it
    expect(got.length).toBe(1);
    off();
    s.apply(ok(V2.questStarted));
    expect(got.length).toBe(1);
  });
  it('a throwing QuestStarted listener is logged, not swallowed, and does not starve the others', () => {
    const s = mk();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let got = 0;
      s.onQuestStarted(() => { throw new Error('boom'); });
      s.onQuestStarted(() => { got++; });
      s.apply(ok(V2.questStarted));
      expect(got).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });
  it('tracks wireVersion and stamps, and clears them with the session', () => {
    const s = mk();
    expect(s.wireVersion).toBeNull();
    s.apply(ok(V1.trackerAcademy));
    expect(s.wireVersion).toBe(1);
    s.apply(ok(V2.trackerV2NoRewards));
    expect(s.wireVersion).toBe(2);
    expect(s.stamps).toBeNull();
    s.apply(ok(Uint8Array.from([...header(4, 0), ...u32(1), ...u32(2), ...u32(3), 1])));
    expect(s.stamps).toMatchObject({ ownCount: 1, accountTotal: 2, highWater: 3, enabled: true, serverNowUnix: NOW });
    s.clear();
    expect(s.wireVersion).toBeNull();
    expect(s.stamps).toBeNull();
  });
});

describe('quest tracker v2: requestList', () => {
  const update = (payload: Uint8Array) => ({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload } });
  const setup = () => {
    const store = new QuestTrackerStore(() => NOW * 1000);
    const sent: Uint8Array[] = [];
    let t = 0;
    const feed = new QuestTrackerFeed({ store, send: (b) => sent.push(b), log: () => {}, nowMs: () => t });
    feed.subscribeOnce();
    sent.length = 0;
    return { store, sent, feed, tick: (ms: number) => { t += ms; } };
  };
  const body = (b: Uint8Array): number[] => Array.from(b.subarray(4)); // drop the opcode

  it('sends op 8 after a v2 header and takes the single reply as the full list', () => {
    const { feed, store, sent } = setup();
    feed.onConnectionEvent(update(V2.trackerV2NoRewards));
    expect(feed.requestList()).toBe(true);
    expect(sent.length).toBe(1);
    expect(body(sent[0])).toEqual(Array.from(V2.requestList));
    expect(Array.from(sent[0])).toEqual(Array.from(buildRequestMessage(8)));
    expect(store.fullLog).toBeNull();
    feed.onConnectionEvent(update(V2.listReply));
    expect(store.fullLog?.map((e) => e.questId)).toEqual(['TrainingAcademy', 'Mite_Maze']);
    expect(sent.length).toBe(1);
  });
  it('falls back to paged op 4 on a v1 header, walking every page into one list', () => {
    const { feed, store, sent } = setup();
    feed.onConnectionEvent(update(V1.trackerAcademy));
    expect(feed.requestList()).toBe(true);
    expect(body(sent[0])).toEqual(Array.from(buildRequest(4, 0)));
    // The v1 golden is page 2 of 5; build a 2-page walk from its entries instead.
    const entry = (ok(V1.log) as QuestTrackerLog).entries[0];
    const page = (n: number, pages: number): Uint8Array => {
      const e = Array.from(V1.log.subarray(16, 18 + new DataView(V1.log.buffer, V1.log.byteOffset).getUint16(16, true)));
      return Uint8Array.from([1, 0, 0, 0, 1, 0, ...u16(1), ...u32(NOW), ...u16(n), ...u16(pages), ...e]);
    };
    expect(ok(page(0, 2))).toMatchObject({ kind: 'log', page: 0, pages: 2 });
    feed.onConnectionEvent(update(page(0, 2)));
    expect(sent.length).toBe(2);
    expect(body(sent[1])).toEqual(Array.from(buildRequest(4, 1)));
    expect(store.fullLog).toBeNull();
    feed.onConnectionEvent(update(page(1, 2)));
    expect(sent.length).toBe(2); // no request past the last page
    expect(store.fullLog?.length).toBe(2);
    expect(store.fullLog?.[0].questId).toBe(entry.questId);
  });
  it('before any header (version unknown) it uses the paged path, never op 8', () => {
    const { feed, sent } = setup();
    feed.requestList();
    expect(sent[0][8]).toBe(4); // opcode (4 bytes), version (4), then the op byte: 4 is Log, 8 would be List
  });
  it('is false (and sends nothing) when unsubscribed, and a reset abandons a walk', () => {
    const store = new QuestTrackerStore(() => NOW * 1000);
    const sent: Uint8Array[] = [];
    const feed = new QuestTrackerFeed({ store, send: (b) => sent.push(b), log: () => {} });
    expect(feed.requestList()).toBe(false);
    expect(sent.length).toBe(0);
    const s = setup();
    s.feed.onConnectionEvent(update(V1.trackerAcademy));
    s.feed.requestList();
    s.feed.reset();
    s.feed.subscribeOnce();
    s.feed.onConnectionEvent(update(V1.log));
    expect(s.store.fullLog).toBeNull();
  });
  it('a page 0 of 2 Log is not the op 8 reply: fullLog waits for the real one', () => {
    const { feed, store } = setup();
    feed.onConnectionEvent(update(V2.trackerV2NoRewards));
    feed.requestList();
    feed.onConnectionEvent(update(V2.logV2)); // page 0 of 2: an op 4 page of a longer log
    expect(store.fullLog).toBeNull();
    feed.onConnectionEvent(update(V2.listReply));
    expect(store.fullLog?.length).toBe(2);
  });
  it('a Disabled update ends the outstanding op 8 list', () => {
    const { feed, store } = setup();
    feed.onConnectionEvent(update(V2.trackerV2NoRewards));
    feed.requestList();
    feed.onConnectionEvent(update(Uint8Array.from(header(2, 0))));
    feed.onConnectionEvent(update(V2.listReply));
    expect(store.fullLog).toBeNull();
  });
  it('the op 8 reply goes to fullLog only and leaves the paged log state alone', () => {
    const { feed, store } = setup();
    feed.onConnectionEvent(update(V2.trackerV2NoRewards));
    feed.onConnectionEvent(update(V2.logV2));
    const paged = store.log;
    expect(paged?.pages).toBe(2);
    feed.requestList();
    feed.onConnectionEvent(update(V2.listReply));
    expect(store.log).toBe(paged);
    expect(store.fullLog?.length).toBe(2);
  });
  describe('paged fallback under the request limiter', () => {
    const rig = () => {
      const store = new QuestTrackerStore(() => NOW * 1000);
      const sent: Uint8Array[] = [];
      let t = 10_000;
      const timers: { at: number; fn: () => void }[] = [];
      const feed = new QuestTrackerFeed({
        store, send: (b) => sent.push(b), log: () => {}, nowMs: () => t,
        schedule: (fn, ms) => { const e = { at: t + ms, fn }; timers.push(e); return () => { const i = timers.indexOf(e); if (i >= 0) timers.splice(i, 1); }; },
      });
      feed.subscribeOnce();
      sent.length = 0;
      const advance = (ms: number) => {
        t += ms;
        for (const e of timers.filter((x) => x.at <= t)) { timers.splice(timers.indexOf(e), 1); e.fn(); }
      };
      return { store, sent, feed, advance, timers, now: () => t };
    };
    const pageOf = (n: number, pages: number): Uint8Array => {
      const e = Array.from(V1.log.subarray(16, 18 + new DataView(V1.log.buffer, V1.log.byteOffset).getUint16(16, true)));
      return Uint8Array.from([1, 0, 0, 0, 1, 0, ...u16(1), ...u32(NOW), ...u16(n), ...u16(pages), ...e]);
    };
    it('waits for the window and continues instead of abandoning (7 of 8 slots used)', () => {
      const { feed, store, sent, advance, timers } = rig();
      for (let i = 0; i < 6; i++) feed.log(i); // 6 slots used
      expect(feed.requestList()).toBe(true); // the 7th
      sent.length = 0;
      feed.onConnectionEvent(update(pageOf(0, 3))); // page 1 is the 8th slot: goes out
      expect(sent.length).toBe(1);
      expect(store.listStalled).toBe(false);
      feed.onConnectionEvent(update(pageOf(1, 3))); // page 2 would be the 9th: refused
      expect(sent.length).toBe(1);
      expect(store.listStalled).toBe(true);
      expect(timers.length).toBe(1);
      advance(2100);
      expect(sent.length).toBe(2);
      expect(Array.from(sent[1].subarray(4))).toEqual(Array.from(buildRequest(4, 2)));
      expect(store.listStalled).toBe(false);
      feed.onConnectionEvent(update(pageOf(2, 3)));
      expect(store.fullLog?.length).toBe(3);
    });
    it('gives up after the retry limit but keeps reporting stalled, and a reset clears everything', () => {
      const { feed, store, advance, timers, now } = rig();
      feed.onConnectionEvent(update(V1.trackerAcademy));
      feed.requestList();
      for (let i = 0; i < 7; i++) feed.log(i); // fill the window (8 total)
      feed.onConnectionEvent(update(pageOf(0, 2)));
      expect(store.listStalled).toBe(true);
      // Keep the window full so every resume is refused again: refill it a moment before each timer fires.
      for (let i = 0; i < LIST_RETRY_LIMIT; i++) {
        expect(timers.length).toBe(1);
        advance(timers[0].at - now() - 1);
        for (let k = 0; k < 8; k++) feed.log(k);
        advance(1);
      }
      expect(timers.length).toBe(0);
      expect(store.listStalled).toBe(true); // gave up, still reported
      feed.reset();
      expect(store.listStalled).toBe(false);
    });
  });
});
