/** DreamWeave Kill Tasks: the row store, and the feed that hands it the v8 messages. Made-up tasks only. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { QUEST_TRACKER_UPDATE } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestTrackerFeed } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { createMemoryCatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { KillTaskStore } from '../packages/renderer/src/dreamweave/quests/killTaskStore.js';
import { KT_NOW, ktRig, ktRow } from './_harness/killTasks.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const G: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures', 'dreamweave-kill-tasks-v8-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) G[m[1]] = fromHex(m[2]);
}

/** A feed with both stores, subscribed. The PC clock is `behindSec` behind the server's. */
function session(behindSec = 0) {
  const nowMs = () => (KT_NOW - behindSec) * 1000;
  const quests = new QuestTrackerStore(nowMs);
  const killTasks = new KillTaskStore(nowMs);
  const logs: string[] = [];
  const sent: Uint8Array[] = [];
  const feed = new QuestTrackerFeed({ store: quests, killTasks, send: (b) => sent.push(b), log: (t) => logs.push(t), catalogCache: createMemoryCatalogCache() });
  feed.subscribeOnce();
  const receive = (payload: Uint8Array) => feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload } });
  return { quests, killTasks, feed, logs, sent, receive };
}
/** A kind 2 (Disabled) header of version 8. */
const DISABLED = Uint8Array.from([8, 0, 0, 0, 2, 0, 0, 0, ...new Uint8Array(new Uint32Array([KT_NOW]).buffer)]);
const ids = (s: KillTaskStore) => [...s.rows.keys()];

describe('kill task store, through the feed', () => {
  it('subscribes at version 11 and holds nothing before a list', () => {
    const { killTasks, sent } = session();
    expect(Array.from(sent[0].subarray(4, 8))).toEqual([11, 0, 0, 0]);
    expect(killTasks.supported).toBe(false);
    expect(killTasks.rows.size).toBe(0);
  });

  it('takes a list in one message, then a change: replace, add, and Gone drops', () => {
    const { killTasks, receive, quests } = session();
    let told = 0;
    killTasks.subscribe(() => { told++; });
    receive(G.fullList);
    expect(killTasks.supported).toBe(true);
    expect(killTasks.listEpoch).toBe(1);
    expect(ids(killTasks)).toEqual(['SampleHunt', 'SampleChoice', 'SampleTrophy']);
    expect(quests.wireVersion).toBe(8);
    expect(quests.revision).toBe(0); // the tracker store holds nothing of it
    const before = { rows: killTasks.rows, version: killTasks.version };
    receive(G.change);
    expect(ids(killTasks)).toEqual(['SampleHunt', 'SampleTrophy', '#samplekillcount']);
    expect(killTasks.rows.get('SampleHunt')!.state).toBe('turnedIn');
    expect(killTasks.listEpoch).toBe(1);
    expect(killTasks.version).toBeGreaterThan(before.version);
    expect(killTasks.rows).not.toBe(before.rows); // the map is replaced, never edited: the model watches its identity
    expect(before.rows.size).toBe(3);
    expect(told).toBe(2);
  });

  it('shows a list in two messages only when it has the last one', () => {
    const { killTasks, receive } = session();
    receive(G.part1);
    expect(killTasks.supported).toBe(false);
    expect(killTasks.rows.size).toBe(0);
    receive(G.part2);
    expect(killTasks.supported).toBe(true);
    expect(ids(killTasks)).toEqual(['SampleHunt', 'SampleChoice']);
    expect(killTasks.listEpoch).toBe(1);
  });

  it('drops a half list on a second part 0, on a reset and on a skipped part', () => {
    const r = ktRig();
    r.part(0, 2, ktRow('Old'));
    r.part(0, 2, ktRow('A'));
    r.part(1, 2, ktRow('B'));
    expect(ids(r.store)).toEqual(['A', 'B']);
    r.part(0, 2, ktRow('C'));
    r.store.clear();
    r.part(1, 2, ktRow('D'));
    expect(r.store.supported).toBe(false);
    expect(r.store.rows.size).toBe(0);
    r.part(0, 3, ktRow('E'));
    r.part(2, 3, ktRow('F'));
    r.part(1, 3, ktRow('G'));
    expect(r.store.supported).toBe(false);
  });

  it('an empty list is a list, and a new list replaces the old one', () => {
    const { killTasks, receive } = session();
    receive(G.fullList);
    receive(G.empty);
    expect(killTasks.supported).toBe(true);
    expect(killTasks.rows.size).toBe(0);
    expect(killTasks.listEpoch).toBe(2);
  });

  it('ignores a change from before a reset', () => {
    const r = ktRig();
    r.list(ktRow('A'));
    r.store.clear();
    r.change(ktRow('B'));
    expect(r.store.supported).toBe(false);
    expect(r.store.rows.size).toBe(0);
    const s = session();
    s.receive(G.fullList);
    s.feed.reset();
    s.receive(G.change); // not subscribed
    s.feed.subscribeOnce();
    s.receive(G.change); // subscribed, but the new session has no list yet
    expect(s.killTasks.rows.size).toBe(0);
  });

  it('keeps the last list on a broken message and logs once', () => {
    const { killTasks, receive, logs } = session();
    receive(G.fullList);
    receive(G.change.slice(0, G.change.length - 3));
    receive(G.fullList.slice(0, 20));
    expect(ids(killTasks)).toEqual(['SampleHunt', 'SampleChoice', 'SampleTrophy']);
    expect(killTasks.supported).toBe(true);
    expect(logs).toHaveLength(1);
  });

  it('Disabled, a reset and a disconnect empty it', () => {
    for (const end of [(s: ReturnType<typeof session>) => s.receive(DISABLED), (s: ReturnType<typeof session>) => s.feed.reset(), (s: ReturnType<typeof session>) => s.feed.onConnectionEvent({ type: 'disconnected' })]) {
      const s = session();
      s.receive(G.fullList);
      const epoch = s.killTasks.listEpoch;
      end(s);
      expect(s.killTasks.supported).toBe(false);
      expect(s.killTasks.rows.size).toBe(0);
      expect(s.killTasks.listEpoch).toBe(epoch);
    }
  });

  it.each([6, 7])('is not supported on a v%i session', (version) => {
    const { killTasks, receive, quests } = session();
    const v6 = fromHex(/^trackerNoSubs: ([0-9a-f]+)$/m.exec(readFileSync(resolve(__dirname, 'fixtures', 'dreamweave-quest-tracker-v6-golden.hex'), 'utf8'))![1]);
    v6[0] = version;
    receive(v6);
    expect(quests.wireVersion).toBe(version);
    expect(killTasks.supported).toBe(false);
  });

  it('a feed without a kill task store still takes the messages', () => {
    const quests = new QuestTrackerStore(() => 0);
    const logs: string[] = [];
    const feed = new QuestTrackerFeed({ store: quests, send: () => {}, log: (t) => logs.push(t), catalogCache: createMemoryCatalogCache() });
    feed.subscribeOnce();
    feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload: G.fullList } });
    feed.reset();
    expect(logs).toEqual([]);
  });

  it('estimates the server clock from the last header, whatever the PC clock says', () => {
    const { killTasks, receive } = session(3 * 3600);
    receive(G.fullList);
    expect(killTasks.serverNowUnix()).toBe(KT_NOW);
  });
});
