/**
 * DreamWeave quest tracker wire v6: the sub-steps block of a wrapped guide step.
 * Golden bytes come from tests/fixtures/dreamweave-quest-tracker-v6-golden.hex (copied from the ACE v6 contract doc).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  QUEST_TRACKER_WIRE_VERSION, buildSubscribe, parseQuestTrackerUpdate, subStepPage, type QuestTrackerTracker, type QuestTrackerUpdate,
  QUEST_TRACKER_UPDATE,
} from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestTrackerFeed } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { createMemoryCatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const readGolden = (file: string): Record<string, Uint8Array> => {
  const out: Record<string, Uint8Array> = {};
  for (const line of readFileSync(resolve(__dirname, 'fixtures', file), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (m) out[m[1]] = fromHex(m[2]);
  }
  return out;
};
const V6 = readGolden('dreamweave-quest-tracker-v6-golden.hex');
const V5 = readGolden('dreamweave-quest-tracker-v5-golden.hex');

const ok = (b: Uint8Array): QuestTrackerUpdate => {
  const r = parseQuestTrackerUpdate(b);
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};
const tracker = (b: Uint8Array): QuestTrackerTracker => {
  const m = ok(b);
  if (m.kind !== 'tracker') throw new Error(`kind ${m.kind}`);
  return m;
};
/** Offset of the u16 subLen in the golden with sub-steps (the no-sub golden is that update minus the block, ending in a 0000). */
const SUBLEN_AT = V6.trackerNoSubs.length - 2;

describe('quest tracker wire v6', () => {
  it('speaks version 6 and builds the Subscribe body for it', () => {
    expect(QUEST_TRACKER_WIRE_VERSION).toBe(6);
    expect(Array.from(buildSubscribe(QUEST_TRACKER_WIRE_VERSION))).toEqual([6, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('parses the golden sub-steps block', () => {
    const t = tracker(V6.trackerWithSubs);
    expect(t.version).toBe(6);
    expect(t.quest.questId).toBe('HollyQuest');
    expect(t.steps).toHaveLength(1);
    expect(t.pin).toBeNull();
    const s = t.subSteps;
    expect(s).not.toBeNull();
    expect(s!.parentStep).toBe(0);
    expect(s!.currentSub).toBe(1);
    expect(s!.innerQuestId).toBe('InnerSample');
    expect(s!.innerTitle).toBe('Inner Sample');
    expect(s!.steps.map((x) => x.state)).toEqual(['done', 'current', 'todo', 'hidden']);
    expect(s!.steps[0].text).toBe('Fetch the key');
    expect(s!.steps[1].text).toBe('Defeat the guards');
    expect(s!.steps[1].counter).toEqual({ have: 1, need: 3 });
    expect(s!.steps[2].text).toBe('Open the door');
    // The Hidden sub-step reveals nothing, as a hidden step never does.
    expect(s!.steps[3]).toMatchObject({ state: 'hidden', text: '', counter: null, npcWcid: null, optional: true });
  });

  it('a v6 update with subLen 0 has no sub-steps', () => {
    const t = tracker(V6.trackerNoSubs);
    expect(t.version).toBe(6);
    expect(t.subSteps).toBeNull();
  });

  it('a v5 tracker golden gives subSteps null', () => {
    const t = tracker(V5.tracker);
    expect(t.version).toBe(5);
    expect(t.subSteps).toBeNull();
  });

  it('a corrupt sub-block keeps the quest, steps and pin and costs only the sub-steps', () => {
    const base = tracker(V6.trackerWithSubs);
    const cases: Array<[string, (b: Uint8Array, at: number) => void]> = [
      ['parentStep at the header step count', (b, at) => { b[at] = 1; }],
      ['subCount 0', (b, at) => { b[at + 2] = 0; }],
      ['subCount 33', (b, at) => { b[at + 2] = 33; }],
      ['currentSub out of range', (b, at) => { b[at + 1] = 9; }],
      ['inner id longer than the block', (b, at) => { b[at + 5] = 0xff; }],
      ['first sub-step length past the block', (b, at) => { b[at + 4 + 2 + 11 + 2 + 12 + 1] = 0xff; }],
    ];
    for (const [name, mut] of cases) {
      const b = Uint8Array.from(V6.trackerWithSubs);
      mut(b, SUBLEN_AT + 2);
      const t = tracker(b);
      expect(t.subSteps, name).toBeNull();
      expect(t.quest, name).toEqual(base.quest);
      expect(t.steps, name).toEqual(base.steps);
      expect(t.pin, name).toEqual(base.pin);
    }
  });

  it('a sub-block length past the buffer is truncated, as any block is', () => {
    const r = parseQuestTrackerUpdate(V6.trackerWithSubs.subarray(0, V6.trackerWithSubs.length - 5));
    expect(r.ok).toBe(false);
  });

  it('a v6 body that lacks the subLen field is rejected as truncated', () => {
    const r = parseQuestTrackerUpdate(V6.trackerNoSubs.subarray(0, V6.trackerNoSubs.length - 2));
    expect(r.ok).toBe(false);
  });

  it('addresses a sub-step by page: stepIndex | (subIndex + 1) << 8', () => {
    expect(subStepPage(2, 1)).toBe(0x0202);
    expect(subStepPage(0, 0)).toBe(0x0100);
    // The doc's MarkStep golden carries exactly that page.
    expect(V6.markStepSub[6] | (V6.markStepSub[7] << 8)).toBe(subStepPage(2, 1));
  });

  it('a v6 session lists through the catalog (op 9/10 path), never the paged log', () => {
    const sent: Uint8Array[] = [];
    const store = new QuestTrackerStore(() => 1_000_000);
    const feed = new QuestTrackerFeed({
      store, send: (b) => { sent.push(b); }, log: () => {}, nowMs: () => 1_000_000, catalogCache: createMemoryCatalogCache(),
      schedule: () => () => {},
    });
    feed.subscribeOnce();
    feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload: V6.trackerWithSubs } });
    expect(store.wireVersion).toBe(6);
    sent.length = 0;
    const open = vi.spyOn(feed.catalog, 'open').mockResolvedValue(undefined as never);
    expect(feed.requestList()).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    expect(sent.some((m) => m[8] === 4 || m[8] === 8)).toBe(false); // no OP_LOG / OP_LIST
  });
});
