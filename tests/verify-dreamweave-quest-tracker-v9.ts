/**
 * DreamWeave quest tracker wire v9: kind 9 RandomOffer, the store's held offer, and v9 behaving as v8 elsewhere. The three golden
 * samples are those of the ACE contract (Docs/WebClient/quest-tracker-v9.md); every other quest here is made up.
 */
import { describe, expect, it } from 'vitest';
import {
  QUEST_TRACKER_UPDATE, QUEST_TRACKER_WIRE_VERSION, buildSubscribe, parseQuestTrackerUpdate, type QuestTrackerRandomOffer,
} from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestTrackerFeed } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { createMemoryCatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { offerBytes } from './_harness/randomOffer.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN = {
  quest: '0900000009000100c086fd6a570001500000000b0053616d706c6551756573740c0053616d706c652051756573743c000000010101020d0033302c3030302c3030302058501e004f6e65206f6620323a20426c61636b20526f62652c2052656420526f6265',
  pending: '0900000009000100c086fd6a2600063200f4010a0053616d706c6548756e740b0053616d706c652048756e743200000003000000',
  updated: '0900000009000100c086fd6a26000e3200f4010a0053616d706c6548756e740b0053616d706c652048756e743200000003020000',
};

const parsed = (b: Uint8Array): QuestTrackerRandomOffer => {
  const r = parseQuestTrackerUpdate(b);
  if (!r.ok || r.msg.kind !== 'randomOffer') throw new Error(r.ok ? r.msg.kind : `${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};
const reason = (b: Uint8Array): string => { const r = parseQuestTrackerUpdate(b); return r.ok ? 'ok' : r.error.reason; };
const noReward = { random: false, varies: false, partial: false };

describe('quest tracker wire v9: kind 9', () => {
  it('asks for version 10', () => {
    expect(QUEST_TRACKER_WIRE_VERSION).toBe(11);
    expect(Array.from(buildSubscribe(QUEST_TRACKER_WIRE_VERSION))).toEqual([11, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('reads the golden Exclusive offer', () => {
    const m = parsed(fromHex(GOLDEN.quest));
    expect(m.version).toBe(9);
    expect(m.serverNowUnix).toBe(1795000000);
    expect(m.offer).toEqual({
      exclusive: true, group: false, killTask: false, update: false, recommended: 80, recommendedMax: 0, questId: 'SampleQuest', title: 'Sample Quest',
      levelMin: 60, levelMax: 0, kind: 'once',
      reward: { status: 'derived', random: true, varies: false, partial: false, lines: ['30,000,000 XP', 'One of 2: Black Robe, Red Robe'] },
    });
  });

  it('reads the golden pending group kill task and its update', () => {
    const base = {
      exclusive: false, group: true, killTask: true, update: false, recommended: 50, recommendedMax: 500, questId: 'SampleHunt', title: 'Sample Hunt',
      levelMin: 50, levelMax: 0, kind: 'repeatable', reward: { status: 'pending', ...noReward, lines: [] },
    };
    expect(parsed(fromHex(GOLDEN.pending)).offer).toEqual(base);
    expect(parsed(fromHex(GOLDEN.updated)).offer).toEqual({ ...base, update: true, reward: { status: 'unknown', ...noReward, lines: [] } });
  });

  it('matches the test builder, and skips bytes appended to the block', () => {
    const plain = parsed(offerBytes());
    expect(parsed(offerBytes({ extra: [1, 2, 3, 4, 5] }))).toEqual(plain);
  });

  it('refuses kind 9 below header version 9, a count other than 1, and a block past the buffer', () => {
    expect(reason(offerBytes({ version: 8 }))).toBe('kind');
    expect(reason(offerBytes({ version: 3 }))).toBe('kind');
    expect(reason(offerBytes({ count: 2 }))).toBe('count');
    expect(reason(offerBytes().slice(0, -1))).toBe('truncated');
    expect(reason(offerBytes({ version: 12 }))).toBe('version');
  });
});

function session() {
  const store = new QuestTrackerStore(() => 0);
  const feed = new QuestTrackerFeed({ store, send: () => {}, log: () => {}, catalogCache: createMemoryCatalogCache(), schedule: () => () => {} });
  feed.subscribeOnce();
  const receive = (payload: Uint8Array): void => { feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload } }); };
  return { store, feed, receive };
}
const disabled = Uint8Array.from([9, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0]);

describe('quest tracker wire v9: the held offer', () => {
  it('is taken once and moves no revision', () => {
    const { store, receive } = session();
    receive(offerBytes());
    expect(store.wireVersion).toBe(9);
    expect(store.revision).toBe(0);
    expect(store.takeOffer()?.questId).toBe('SampleQuest');
    expect(store.takeOffer()).toBeNull();
  });
  it('keeps a not-yet-taken offer as new when its update arrives, with the finished rewards', () => {
    const { store, receive } = session();
    receive(fromHex(GOLDEN.pending));
    receive(fromHex(GOLDEN.updated));
    expect(store.takeOffer()).toMatchObject({ update: false, reward: { status: 'unknown' } });
  });
  it('lets no update of another quest replace a newer offer', () => {
    const { store, receive } = session();
    receive(offerBytes({ questId: 'Newer' }));
    receive(fromHex(GOLDEN.updated));
    expect(store.takeOffer()).toMatchObject({ questId: 'Newer', update: false });
  });
  it('is dropped by Disabled, a reset and a disconnect', () => {
    for (const drop of [
      (s: ReturnType<typeof session>) => s.receive(disabled),
      (s: ReturnType<typeof session>) => s.feed.reset(),
      (s: ReturnType<typeof session>) => { s.feed.onConnectionEvent({ type: 'disconnected' }); },
    ]) {
      const s = session();
      s.receive(offerBytes());
      drop(s);
      expect(s.store.takeOffer()).toBeNull();
    }
  });
  it('a v9 session has the v8 features', () => {
    const { store, feed, receive } = session();
    receive(offerBytes());
    expect(feed.supportsRandomFiltered).toBe(true);
    expect(feed.untrackFinished('SampleQuest')).toBe(true);
    expect(store.wireVersion).toBe(9);
  });
});
