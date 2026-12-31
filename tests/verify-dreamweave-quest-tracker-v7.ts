/**
 * DreamWeave quest tracker wire v7: request op 11 RandomFiltered (a Random under the list's reward filter, picked by the server).
 * Server messages on a v7 session are the v6 ones with 7 in the header, so the v5 and v6 goldens are relabelled here.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  QUEST_TRACKER_REQUEST, QUEST_TRACKER_UPDATE, QUEST_TRACKER_WIRE_VERSION, buildRandomFilteredRequest, buildSubscribe, parseQuestTrackerUpdate,
  type LogEntry, type QuestTrackerUpdate,
} from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { createMemoryCatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { REQUEST_LIMIT, QuestTrackerFeed, filteredRandomDeps } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { QUEST_LOG_ROOT_ID, QuestLogPanel, type ListSource } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import { DEFAULT_LIST_PREFS } from '../packages/renderer/src/dreamweave/quests/questListModel.js';
import { RewardBit, bitMask } from '../packages/renderer/src/dreamweave/quests/questListModel.js';
import { buildLogView } from '../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import { loadDomWindow } from './_harness/dom.js';
import { RANDOM_QUEST_TEXT } from '../packages/renderer/src/dreamweave/quests/randomQuestButton.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const readGolden = (file: string): Record<string, Uint8Array> => {
  const out: Record<string, Uint8Array> = {};
  for (const line of readFileSync(resolve(__dirname, 'fixtures', file), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (m) out[m[1]] = fromHex(m[2]);
  }
  return out;
};
const V5 = readGolden('dreamweave-quest-tracker-v5-golden.hex');
const V6 = readGolden('dreamweave-quest-tracker-v6-golden.hex');

const relabel = (b: Uint8Array, version: number): Uint8Array => { const c = Uint8Array.from(b); c[0] = version; return c; };
const ok = (b: Uint8Array): QuestTrackerUpdate => {
  const r = parseQuestTrackerUpdate(b);
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};
const ascii = (s: string): number[] => [...new TextEncoder().encode(s)];
/** u32 version 1, u8 op 11, u8 0, u16 page 0, u16 idLen, id, u32 mask. */
const op11 = (id: number[], mask: number[]): number[] => [1, 0, 0, 0, 11, 0, 0, 0, id.length, 0, ...id, ...mask];
const opcode = (): number[] => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, QUEST_TRACKER_REQUEST, true); return [...b]; };

describe('quest tracker wire v7: the request', () => {
  it('subscribes with the current version, 9', () => {
    expect(QUEST_TRACKER_WIRE_VERSION).toBe(11);
    expect(Array.from(buildSubscribe(QUEST_TRACKER_WIRE_VERSION))).toEqual([11, 0, 0, 0, 0, 0, 0, 0]);
  });
  it('carries the search text and the mask', () => {
    expect(Array.from(buildRandomFilteredRequest('ring', 0x00008001))).toEqual(op11(ascii('ring'), [0x01, 0x80, 0, 0]));
  });
  it('allows an empty search', () => {
    expect(Array.from(buildRandomFilteredRequest('', 5))).toEqual(op11([], [5, 0, 0, 0]));
  });
  it('writes a mask with bit 31 set as unsigned', () => {
    expect(Array.from(buildRandomFilteredRequest('', (1 << 31) | 1))).toEqual(op11([], [1, 0, 0, 0x80]));
  });
  it('cuts the search before a character that straddles byte 48', () => {
    const search = `${'a'.repeat(47)}\u00e9tail`; // the two-byte character sits at bytes 47 and 48
    expect(Array.from(buildRandomFilteredRequest(search, 1))).toEqual(op11(ascii('a'.repeat(47)), [1, 0, 0, 0]));
  });
});

describe('quest tracker wire v7: server messages read as v6', () => {
  it('a tracker update with sub-steps', () => {
    const six = ok(V6.trackerWithSubs);
    const seven = ok(relabel(V6.trackerWithSubs, 7));
    expect(seven.version).toBe(7);
    expect(seven).toEqual({ ...six, version: 7 });
    expect(seven.kind === 'tracker' && seven.subSteps?.steps.length).toBe(4);
  });
  it('a catalog chunk entry, season and prerequisites included', () => {
    const six = ok(relabel(V5.catalogChunk, 6));
    const seven = ok(relabel(V5.catalogChunk, 7));
    expect(seven).toEqual({ ...six, version: 7 });
    if (seven.kind !== 'catalogChunk') throw new Error(seven.kind);
    expect(seven.entries[1].requiresGuides).toEqual(['TrainingAcademy']);
    expect(seven.entries[1].season?.window).toBeDefined();
  });
  it('a v7 catalog download is cached under the v5 entry layout', async () => {
    const cache = createMemoryCatalogCache();
    const store = new QuestTrackerStore(() => 1_000_000);
    const feed = new QuestTrackerFeed({ store, send: () => {}, log: () => {}, nowMs: () => 1_000_000, catalogCache: cache, schedule: () => () => {} });
    const deliver = (payload: Uint8Array): void => { feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload } }); };
    feed.subscribeOnce();
    deliver(relabel(V5.catalogState, 7));
    void feed.requestList();
    deliver(relabel(V5.catalogChunk, 7));
    await vi.waitFor(async () => { if ((await cache.load()) === null) throw new Error('not yet'); }, { timeout: 5000, interval: 5 });
    expect((await cache.load())?.wire).toBe(5);
  });
});

const NOW = 2_000_000_000;
const RING = bitMask(RewardBit.Ring);
function entry(questId: string): LogEntry {
  return {
    primary: false, started: false, complete: false, cooldown: false, exclusive: false, eligible: true, tier: 1,
    levelMin: 0, levelMax: 0, availableAtUnix: 0, questId, title: `Quest ${questId}`, kind: 'once', maxSolvesReached: false, categories: RING,
  };
}

/** A real feed and panel, wired as main.ts wires them, on a session whose last header was `wire`. */
async function rig(wire: number, rewardMask = RING) {
  const win = await loadDomWindow();
  const doc: Document = win.document;
  const sent: Uint8Array[] = [];
  const log = { tracked: [] as string[], reveals: 0, said: [] as string[] };
  const store = new QuestTrackerStore(() => 1_000_000);
  const feed = new QuestTrackerFeed({ store, send: (b) => { sent.push(b); }, log: () => {}, nowMs: () => 1_000_000, catalogCache: createMemoryCatalogCache(), schedule: () => () => {} });
  feed.subscribeOnce();
  feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload: relabel(V6.trackerNoSubs, wire) } });
  expect(store.wireVersion).toBe(wire);
  sent.length = 0;
  const panel = new QuestLogPanel(doc, doc.body, {
    requestPage: () => true, track: (id) => { log.tracked.push(id); }, random: () => { feed.random(); log.reveals++; },
    ...filteredRandomDeps(feed, () => { log.reveals++; }),
    say: (t) => log.said.push(t), rng: () => 0, requestList: () => true, playerLevel: () => 50,
    loadPosition: () => null, savePosition: () => {}, isDisabled: () => false,
    loadPrefs: () => ({ ...DEFAULT_LIST_PREFS, rewardMask }),
  });
  const src = (): ListSource => ({ entries: [entry('a'), entry('b')], serverNowUnix: NOW });
  panel.open();
  panel.update(0, 1, () => buildLogView(null, 0), false, src);
  const root = (): HTMLElement => doc.getElementById(QUEST_LOG_ROOT_ID)!;
  const search = (text: string): void => {
    const box = root().querySelector('.dwql-search') as HTMLInputElement;
    box.value = text;
    box.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as Event);
  };
  const random = (): void => { ([...root().querySelectorAll('button')].find((b) => b.title === RANDOM_QUEST_TEXT) as HTMLElement).click(); };
  return { feed, sent, log, search, random };
}

describe('quest tracker wire v7: the list Random button', () => {
  it('sends op 11 with the trimmed search and the mask on a v7 session, and does not pick here', async () => {
    const t = await rig(7);
    t.search('  Quest b  ');
    t.random();
    expect(t.sent.map((m) => Array.from(m))).toEqual([[...opcode(), ...op11(ascii('Quest b'), [0, 0x80, 0, 0])]]);
    expect(t.log).toEqual({ tracked: [], reveals: 1, said: [] });
  });
  it('a v8 session still has the filtered Random', async () => {
    const t = await rig(8);
    expect(t.feed.supportsRandomFiltered).toBe(true);
    t.random();
    expect(t.sent.map((m) => m[8])).toEqual([11]);
  });
  it('picks locally on a v6 session and sends nothing', async () => {
    const t = await rig(6);
    expect(t.feed.randomFiltered('', RING)).toBe(false);
    t.random();
    expect(t.log.tracked).toEqual(['a']);
    expect(t.sent).toEqual([]);
  });
  it('neither sends nor picks when the limiter refuses on a v7 session', async () => {
    const t = await rig(7);
    for (let i = 0; i < REQUEST_LIMIT; i++) expect(t.feed.log(0)).toBe(true);
    t.sent.length = 0;
    t.random();
    expect(t.sent).toEqual([]);
    expect(t.log).toEqual({ tracked: [], reveals: 0, said: [] });
  });
  it('is unsupported and sends nothing after a reset', async () => {
    const t = await rig(7);
    t.feed.reset();
    expect(t.feed.supportsRandomFiltered).toBe(false);
    expect(t.feed.randomFiltered('', RING)).toBe(false);
    expect(t.sent).toEqual([]);
  });
  it('with no reward filter still sends op 3', async () => {
    const t = await rig(7, 0);
    t.random();
    expect(t.sent.map((m) => m[8])).toEqual([3]);
    expect(t.log.tracked).toEqual([]);
  });
});
