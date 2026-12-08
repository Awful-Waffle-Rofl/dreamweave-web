/**
 * DreamWeave quest tracker feed v1: wire parser, request encoders, feed and store.
 * Golden bytes come from tests/fixtures/dreamweave-quest-tracker-v1-golden.hex (copied from the ACE contract doc).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  QUEST_TRACKER_REQUEST, QUEST_TRACKER_SUBSCRIBE, QUEST_TRACKER_UPDATE, buildRequest, buildSubscribe, parseQuestTrackerUpdate,
  type QuestTrackerLog, type QuestTrackerTracker, type QuestTrackerUpdate,
} from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestTrackerFeed, buildRequestMessage, buildSubscribeMessage, wireQuestTrackerSession } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-quest-tracker-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) GOLDEN[m[1]] = fromHex(m[2]);
}
const NOW = 1795000000;
/** What a v1 message gets for the v2 fields, so later code never branches on the version. */
const V1_QUEST = { levelMin: 0, levelMax: 0, kind: 'unknown', reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] as string[] } };
const V1_ENTRY = { kind: 'unknown', maxSolvesReached: false };
/** The quest block's flags byte: 12-byte header, then the u16 block length. */
const HEADER_FLAGS_AT = 14;

const ok = (b: Uint8Array): QuestTrackerUpdate => {
  const r = parseQuestTrackerUpdate(b);
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};
const reason = (b: Uint8Array): string => {
  const r = parseQuestTrackerUpdate(b);
  return r.ok ? 'ok' : r.error.reason;
};
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const u16 = (n: number): number[] => [n & 255, n >> 8];
const u32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const str = (s: string): number[] => { const e = Array.from(new TextEncoder().encode(s)); return [...u16(e.length), ...e]; };
const header = (kind: number, count: number, now = NOW): number[] => [1, 0, 0, 0, kind, 0, ...u16(count), ...u32(now)];
const block = (body: number[]): number[] => [...u16(body.length), ...body];
const questBlock = (extraTail: number[] = []): number[] => block([1, 1, 0, 0, ...u32(0), ...str('q'), ...str('Title'), ...str(''), ...str(''), ...extraTail]);
const step = (state: number, flags: number, extra: number[], text: string, tail: number[] = []): number[] => block([state, flags, ...extra, ...str(text), ...tail]);

describe('quest tracker v1: constants and encoders', () => {
  it('opcodes', () => {
    expect(QUEST_TRACKER_SUBSCRIBE).toBe(0x4457000c);
    expect(QUEST_TRACKER_UPDATE).toBe(0x4457000d);
    expect(QUEST_TRACKER_REQUEST).toBe(0x4457000e);
  });
  it('subscribe body and message', () => {
    expect(Array.from(buildSubscribe())).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(buildSubscribeMessage())).toEqual([0x0c, 0, 0x57, 0x44, 1, 0, 0, 0, 0, 0, 0, 0]);
  });
  it('request bodies: Track, Untrack, Random, Log', () => {
    expect(Array.from(buildRequest(1, 0, 'Mite_Maze'))).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 9, 0, ...new TextEncoder().encode('Mite_Maze')]);
    expect(Array.from(buildRequest(2))).toEqual([1, 0, 0, 0, 2, 0, 0, 0, 0, 0]);
    expect(Array.from(buildRequest(3))).toEqual([1, 0, 0, 0, 3, 0, 0, 0, 0, 0]);
    expect(Array.from(buildRequest(4, 258))).toEqual([1, 0, 0, 0, 4, 0, 2, 1, 0, 0]);
  });
  it('request body: Done (op 5) is the doc golden, with an empty questId', () => {
    expect(Array.from(buildRequest(5))).toEqual(Array.from(GOLDEN.requestDone));
    expect(Array.from(buildRequest(5))).toEqual([1, 0, 0, 0, 5, 0, 0, 0, 0, 0]);
  });
  it('request body: MarkStep (op 6) and UnmarkStep (op 7) carry the step index in page and the quest id', () => {
    const id = Array.from(new TextEncoder().encode('Mite_Maze'));
    expect(Array.from(buildRequest(6, 2, 'Mite_Maze'))).toEqual([1, 0, 0, 0, 6, 0, 2, 0, 9, 0, ...id]);
    expect(Array.from(buildRequest(7, 300, 'Mite_Maze'))).toEqual([1, 0, 0, 0, 7, 0, 44, 1, 9, 0, ...id]);
  });
  it('request message carries the opcode', () => {
    expect(Array.from(buildRequestMessage(4, 1)).slice(0, 8)).toEqual([0x0e, 0, 0x57, 0x44, 1, 0, 0, 0]);
  });
  it('page is clamped to a u16', () => {
    expect(Array.from(buildRequest(4, 70000)).slice(6, 8)).toEqual([255, 255]);
    expect(Array.from(buildRequest(4, -3)).slice(6, 8)).toEqual([0, 0]);
    expect(Array.from(buildRequest(4, NaN)).slice(6, 8)).toEqual([0, 0]);
  });
  it('questId is cut to 48 bytes on a code point boundary', () => {
    const ascii = buildRequest(1, 0, 'x'.repeat(60));
    expect(ascii.length).toBe(10 + 48);
    expect(ascii[8]).toBe(48);
    // 47 ASCII bytes then a 3-byte character: 50 bytes, so the character is dropped whole.
    const cut = buildRequest(1, 0, 'x'.repeat(47) + '\u20ac');
    expect(cut[8]).toBe(47);
    expect(cut.length).toBe(10 + 47);
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(cut.subarray(10))).not.toThrow();
  });
});

describe('quest tracker v1: golden messages', () => {
  it('Tracker, TrainingAcademy with Counter step, Npc step and a Beam pin', () => {
    const m = ok(GOLDEN.trackerAcademy) as QuestTrackerTracker;
    expect(m.kind).toBe('tracker');
    expect(m.serverNowUnix).toBe(NOW);
    expect(m.quest).toEqual({
      hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: true, guideMissing: false, manualFinish: false,
      tier: 1, currentStep: 0, availableAtUnix: 0,
      questId: 'TrainingAcademy', title: 'Training Academy', wikiUrl: 'https://wiki.example/Training_Academy', attribution: 'Fandom', ...V1_QUEST,
    });
    expect(m.steps).toEqual([
      { state: 'current', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: { have: 3, need: 10 }, npcWcid: null, text: 'Kill 10 drudges' },
      { state: 'todo', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: 30991, text: 'Return to the Greeter' },
    ]);
    expect(m.pin).toEqual({
      mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0xa9b40022,
      x: 84.5, y: 102.25, z: 20, realmId: 0, label: 'Academy Greeter', place: '',
    });
  });
  it('Tracker, Mite_Maze with Optional/Manual, a Hidden step and an Unreachable pin', () => {
    const m = ok(GOLDEN.trackerMite) as QuestTrackerTracker;
    expect(m.quest.tier).toBe(2);
    expect(m.quest.hasQuest).toBe(true);
    expect(m.quest.currentStep).toBe(0);
    expect(m.steps).toEqual([
      { state: 'current', optional: true, manual: true, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Find the lever' },
      { state: 'hidden', optional: true, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: '' },
    ]);
    expect(m.pin).toEqual({
      mode: 'unreachable', gated: true, routeWaypoint: false, otherRealm: true, cellId: 0x01ab0105,
      x: 12, y: -3.5, z: 6, realmId: 1, label: 'Mite Maze', place: 'Mite Maze',
    });
  });
  it('Tracker with no quest: no steps, no pin, no current step', () => {
    const m = ok(GOLDEN.trackerNoQuest) as QuestTrackerTracker;
    expect(m.quest.hasQuest).toBe(false);
    expect(m.quest.currentStep).toBeNull();
    expect(m.quest.questId).toBe('');
    expect(m.steps).toEqual([]);
    expect(m.pin).toBeNull();
  });
  it('Log page 0 of 2 with two entries', () => {
    const m = ok(GOLDEN.log) as QuestTrackerLog;
    expect(m.kind).toBe('log');
    expect([m.page, m.pages]).toEqual([0, 2]);
    expect(m.entries).toEqual([
      { primary: true, started: true, complete: false, cooldown: false, exclusive: false, eligible: true, tier: 1, levelMin: 1, levelMax: 15, availableAtUnix: 0, questId: 'TrainingAcademy', title: 'Training Academy', ...V1_ENTRY },
      { primary: false, started: false, complete: true, cooldown: true, exclusive: false, eligible: false, tier: 2, levelMin: 40, levelMax: 60, availableAtUnix: 1795003600, questId: 'Mite_Maze', title: 'Mite Maze', ...V1_ENTRY },
    ]);
  });
  it('Tracker, ManualFinish (flags 0x41): bit6 read, Complete clear; after Done (0x05): Complete set, ManualFinish clear', () => {
    expect(GOLDEN.trackerManualFinish[HEADER_FLAGS_AT]).toBe(0x41);
    expect(GOLDEN.trackerManualFinishDone[HEADER_FLAGS_AT]).toBe(0x05);
    const before = ok(GOLDEN.trackerManualFinish) as QuestTrackerTracker;
    expect(before.quest).toMatchObject({ hasQuest: true, complete: false, manualFinish: true, tier: 2, currentStep: 0, questId: 'Walk_About', title: 'Walk About' });
    expect(before.steps).toEqual([{ state: 'current', optional: false, manual: true, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Walk the old road' }]);
    expect(before.pin).toBeNull();
    const after = ok(GOLDEN.trackerManualFinishDone) as QuestTrackerTracker;
    expect(after.quest).toMatchObject({ hasQuest: true, complete: true, manualFinish: false, currentStep: null });
    expect(after.steps).toEqual([{ state: 'done', optional: false, manual: true, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Walk the old road' }]);
  });
  it('an unknown flag bit (bit7) is ignored and bit6 alone does not set Complete', () => {
    const b = Uint8Array.from(GOLDEN.trackerManualFinish);
    b[HEADER_FLAGS_AT] = 0xc1;
    const m = ok(b) as QuestTrackerTracker;
    expect(m.quest).toMatchObject({ hasQuest: true, manualFinish: true, complete: false });
  });
  it('Disabled', () => {
    expect(ok(GOLDEN.disabled)).toEqual({ version: 1, kind: 'disabled', serverNowUnix: NOW });
  });
  // The six goldens below are the server's pins from WaffleACE #2530 (c681550b3). Expected values are the server test's builders.
  const HIVE_URL = 'https://wiki.example/Hive_Cleanup';
  const hiveQuest = (over: Record<string, unknown> = {}) => ({
    hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1, currentStep: 0, availableAtUnix: 0,
    questId: 'Hive_Cleanup', title: 'Hive Cleanup', wikiUrl: HIVE_URL, attribution: '', ...V1_QUEST, ...over,
  });
  it('IndoorMarker pin: mode, no flags, the indoor cell, the Foreman label, a Done step and the Npc step', () => {
    const m = ok(GOLDEN.trackerIndoorMarker) as QuestTrackerTracker;
    expect(m.serverNowUnix).toBe(NOW);
    expect(m.quest).toEqual(hiveQuest({ currentStep: 1 }));
    expect(m.steps).toEqual([
      { state: 'done', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Enter the hive' },
      { state: 'current', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: 29331, text: 'Speak to the Foreman' },
    ]);
    expect(m.pin).toEqual({ mode: 'indoor', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0x01ab0105, x: 12.5, y: -3.5, z: 6, realmId: 0, label: 'Foreman', place: '' });
  });
  it('Beam pin with Gated and RouteWaypoint: both flags, the portal label and the place', () => {
    const m = ok(GOLDEN.trackerRouteWaypointGated) as QuestTrackerTracker;
    expect(m.quest).toEqual(hiveQuest());
    expect(m.steps).toEqual([{ state: 'current', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Reach the hive' }]);
    expect(m.pin).toEqual({ mode: 'beam', gated: true, routeWaypoint: true, otherRealm: false, cellId: 0xa9b40022, x: 84.5, y: 102.25, z: 20, realmId: 0, label: 'Portal to Holtburg', place: 'Holtburg' });
  });
  it('Unreachable pin whose label is the reason, with no flags and no place', () => {
    const m = ok(GOLDEN.trackerUnreachableLabel) as QuestTrackerTracker;
    expect(m.quest.tier).toBe(2);
    expect(m.quest.questId).toBe('Mite_Maze');
    expect(m.steps).toEqual([{ state: 'current', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Find the lever' }]);
    expect(m.pin).toEqual({ mode: 'unreachable', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0x01ab0105, x: 12, y: -3.5, z: 6, realmId: 0, label: 'Use a portal gem or recall', place: '' });
  });
  it('Complete and on cooldown: the flags, the cooldown time, no current step, every step done, no pin', () => {
    const m = ok(GOLDEN.trackerCompleteCooldown) as QuestTrackerTracker;
    expect(m.quest).toEqual(hiveQuest({ exclusive: true, complete: true, cooldown: true, currentStep: null, availableAtUnix: 1795003600 }));
    expect(m.steps).toEqual([
      { state: 'done', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Enter the hive' },
      { state: 'done', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: 29331, text: 'Speak to the Foreman' },
    ]);
    expect(m.pin).toBeNull();
  });
  it('GuideMissing: no tier, the id, title and wiki URL kept, no steps, no pin', () => {
    const m = ok(GOLDEN.trackerGuideMissing) as QuestTrackerTracker;
    expect(m.quest).toEqual({
      hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: true, manualFinish: false, tier: 0, currentStep: null, availableAtUnix: 0,
      questId: 'Old_Quest', title: 'Old Quest', wikiUrl: 'https://wiki.example/Old_Quest', attribution: '', ...V1_QUEST,
    });
    expect(m.steps).toEqual([]);
    expect(m.pin).toBeNull();
  });
  it('Log page 3 of 5 (zero-based page 2): the page and total and both entries\' flags', () => {
    const m = ok(GOLDEN.logPage2Of5) as QuestTrackerLog;
    expect(m.kind).toBe('log');
    expect([m.page, m.pages]).toEqual([2, 5]);
    expect(m.entries).toEqual([
      { primary: false, started: false, complete: false, cooldown: false, exclusive: true, eligible: true, tier: 1, levelMin: 20, levelMax: 0, availableAtUnix: 0, questId: 'Hive_Cleanup', title: 'Hive Cleanup', ...V1_ENTRY },
      { primary: false, started: true, complete: true, cooldown: true, exclusive: false, eligible: false, tier: 3, levelMin: 0, levelMax: 0, availableAtUnix: 1795003600, questId: 'Old_Quest', title: 'Old Quest', ...V1_ENTRY },
    ]);
  });
  it('Disabled ignores bytes after the header', () => {
    expect(ok(cat(GOLDEN.disabled, Uint8Array.of(9, 9, 9))).kind).toBe('disabled');
  });
});

describe('quest tracker v1: malformed input never throws or reads out of bounds', () => {
  it('every truncation of every golden message is a typed error or a clean parse', () => {
    for (const [name, full] of Object.entries(GOLDEN)) {
      for (let n = 0; n < full.length; n++) {
        expect(() => parseQuestTrackerUpdate(full.subarray(0, n)), `${name}/${n}`).not.toThrow();
        const r = parseQuestTrackerUpdate(full.subarray(0, n));
        // Disabled is header only, so any cut at or past the header still parses; every other cut must fail.
        if (name === 'disabled' && n >= 12) expect(r.ok).toBe(true);
        else expect(r.ok, `${name}/${n}`).toBe(false);
      }
    }
  });
  it('an empty buffer and a non-array are too_short', () => {
    expect(reason(new Uint8Array(0))).toBe('too_short');
    expect(reason(new Uint8Array(11))).toBe('version');
    expect(reason(Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0))).toBe('too_short');
    expect(reason(null as unknown as Uint8Array)).toBe('too_short');
  });
  it('another version, an unknown kind and oversize counts are typed errors', () => {
    const v3 = Uint8Array.from(GOLDEN.disabled);
    v3[0] = 4; // v3 is parsed since the catalog wire; 4 is the first unknown version
    expect(reason(v3)).toBe('version');
    expect(reason(Uint8Array.from(header(5, 0)))).toBe('kind');
    expect(reason(Uint8Array.from(header(3, 0)))).toBe('kind'); // kinds 3 and 4 need a version 2 header
    expect(reason(Uint8Array.from([...header(0, 33), ...questBlock(), ...u16(0)]))).toBe('count');
    expect(reason(Uint8Array.from([...header(1, 257), 0, 0, 0, 0]))).toBe('count');
  });
  it('a length prefix that runs past the end is truncated', () => {
    expect(reason(Uint8Array.from([...header(0, 0), 0xff, 0xff, 1, 1]))).toBe('truncated'); // quest block
    expect(reason(Uint8Array.from([...header(0, 1), ...questBlock(), 0xff, 0xff, 0]))).toBe('truncated'); // step
    expect(reason(Uint8Array.from([...header(0, 0), ...questBlock(), 0xff, 0xff, 1]))).toBe('truncated'); // pin
    expect(reason(Uint8Array.from([...header(1, 1), 0, 0, 1, 0, 0xff, 0xff, 1]))).toBe('truncated'); // log entry
    expect(reason(Uint8Array.from([...header(0, 0), ...questBlock()]))).toBe('truncated'); // pin length missing
  });
  it('a string longer than its block is an entry error, not a read into the next block', () => {
    // The block says 18 bytes but the title string claims 200: the read must stop at the block end.
    const body = [1, 1, 0, 0, ...u32(0), ...str('q'), ...u16(200), 65, 65, 65, 65, 65, 65, 65];
    const msg = Uint8Array.from([...header(0, 0), ...block(body), ...new Array(300).fill(65), ...u16(0)]);
    expect(reason(msg)).toBe('entry');
  });
  it('blocks and entries below their minimum are entry errors', () => {
    expect(reason(Uint8Array.from([...header(0, 0), ...block([1, 1, 0, 0])]))).toBe('entry');
    expect(reason(Uint8Array.from([...header(0, 1), ...questBlock(), ...block([0, 0])]))).toBe('entry');
    expect(reason(Uint8Array.from([...header(1, 1), 0, 0, 1, 0, ...block([1, 1])]))).toBe('entry');
  });
  it('a counter or npc field that does not fit its entry is an entry error', () => {
    // Counter flag set, but the entry holds only the empty text length after the flags.
    expect(reason(Uint8Array.from([...header(0, 1), ...questBlock(), ...step(1, 1, [], ''), ...u16(0)]))).toBe('entry');
    expect(reason(Uint8Array.from([...header(0, 1), ...questBlock(), ...step(1, 8, [], ''), ...u16(0)]))).toBe('entry');
  });
  it('invalid UTF-8 is a utf8 error', () => {
    const body = [1, 1, 0, 0, ...u32(0), ...u16(2), 0xc3, 0x28, ...str(''), ...str(''), ...str('')];
    expect(reason(Uint8Array.from([...header(0, 0), ...block(body), ...u16(0)]))).toBe('utf8');
  });
  it('a bad pin block costs only the pin: unknown mode, too short, bad UTF-8 keep the quest and steps', () => {
    const f = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const steps = step(2, 0, [], 'kept');
    const cases: Record<string, number[]> = {
      mode9: block([9, 0, ...u32(1), ...f, ...u16(0), ...str(''), ...str('')]),
      mode4WithTail: block([4, 0, ...u32(1), ...f, ...u16(0), ...str('L'), ...str('P'), 5, 5, 5]),
      tooShort: block([1, 0, 0, 0]),
      badUtf8: block([1, 0, ...u32(1), ...f, ...u16(0), ...u16(2), 0xc3, 0x28, ...str('')]),
    };
    for (const [name, pin] of Object.entries(cases)) {
      const r = parseQuestTrackerUpdate(Uint8Array.from([...header(0, 1), ...questBlock(), ...steps, ...pin]));
      expect(r.ok, name).toBe(true);
      const m = (r as { ok: true; msg: QuestTrackerTracker }).msg;
      expect(m.pin, name).toBeNull();
      expect(m.quest.questId, name).toBe('q');
      expect(m.steps.map((x) => x.text), name).toEqual(['kept']);
    }
  });
  it('a pin block whose length runs past the end is still truncated', () => {
    expect(reason(Uint8Array.from([...header(0, 0), ...questBlock(), ...u16(500), 1, 0]))).toBe('truncated');
  });
  it('a byte-array subview with an offset parses the same as a copy', () => {
    const padded = cat(Uint8Array.of(7, 7, 7), GOLDEN.trackerAcademy);
    expect(ok(padded.subarray(3))).toEqual(ok(GOLDEN.trackerAcademy));
  });
});

describe('quest tracker v1: unknown tails and step flags', () => {
  const trackerWith = (qTail: number[], steps: number[], pinTail: number[], count: number): Uint8Array => {
    const pinBody = [1, 0, ...u32(0x01020304), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...u16(0), ...str('L'), ...str('P'), ...pinTail];
    return Uint8Array.from([...header(0, count), ...questBlock(qTail), ...steps, ...block(pinBody)]);
  };
  it('tolerates appended bytes in the quest block, a step, the pin block and an unknown trailing block', () => {
    const msg = Uint8Array.from([
      ...trackerWith([1, 2, 3, 4, 5], step(2, 0, [], 'done', [9, 9, 9]), [7, 7], 1),
      ...block([1, 2, 3]), // an unknown trailing block after the pin
    ]);
    const m = ok(msg) as QuestTrackerTracker;
    expect(m.quest.title).toBe('Title');
    expect(m.steps).toEqual([{ state: 'done', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'done' }]);
    expect(m.pin?.label).toBe('L');
    expect(m.pin?.place).toBe('P');
    expect(m.pin?.cellId).toBe(0x01020304);
  });
  it('tolerates appended bytes in a log entry', () => {
    const entry = block([0x21, 3, ...u16(5), ...u16(9), ...u32(0), ...str('id'), ...str('T'), 1, 2, 3]);
    const m = ok(Uint8Array.from([...header(1, 1), ...u16(0), ...u16(1), ...entry])) as QuestTrackerLog;
    expect(m.entries[0]).toMatchObject({ primary: true, eligible: true, tier: 3, levelMin: 5, levelMax: 9, questId: 'id', title: 'T' });
  });
  it('step flags: neither, Counter only, Npc only, both (counter fields come first)', () => {
    const steps = [
      ...step(0, 0, [], 'a'),
      ...step(1, 1, [...u16(2), ...u16(5)], 'b'),
      ...step(0, 8, u32(0xdeadbeef), 'c'),
      ...step(1, 9, [...u16(1), ...u16(4), ...u32(77)], 'd'),
    ];
    const m = ok(trackerWith([], steps, [], 4)) as QuestTrackerTracker;
    expect(m.steps.map((s) => [s.counter, s.npcWcid, s.text])).toEqual([
      [null, null, 'a'],
      [{ have: 2, need: 5 }, null, 'b'],
      [null, 0xdeadbeef, 'c'],
      [{ have: 1, need: 4 }, 77, 'd'],
    ]);
  });
  it('step state 3 is hidden, an undefined state is a hidden placeholder with nothing revealed, Optional and Manual survive', () => {
    const steps = [...step(3, 6, [], ''), ...step(200, 9, [...u16(1), ...u16(2), ...u32(55)], 'x'), ...step(3, 9, [...u16(1), ...u16(2), ...u32(55)], 'y')];
    const m = ok(trackerWith([], steps, [], 3)) as QuestTrackerTracker;
    expect(m.steps[0]).toMatchObject({ state: 'hidden', optional: true, manual: true });
    for (const i of [1, 2]) expect(m.steps[i]).toMatchObject({ state: 'hidden', counter: null, npcWcid: null, text: '' });
  });
  it('step flags bit4 Markable and bit5 Marked are parsed; neither is kept on a hidden step', () => {
    const steps = [
      ...step(1, 16, [], 'a'), ...step(2, 32, [], 'b'), ...step(1, 48, [], 'c'), ...step(1, 0, [], 'd'),
      ...step(3, 48, [], ''), // a hidden step with both bits set (the server never sends it): placeholder only
    ];
    const m = ok(trackerWith([], steps, [], 5)) as QuestTrackerTracker;
    expect(m.steps.map((x) => [x.markable, x.marked])).toEqual([[true, false], [false, true], [true, true], [false, false], [false, false]]);
  });
  it('step flag bit6 EarnsStamp (byte 64) is parsed alone and with Markable; not kept on a hidden step', () => {
    const steps = [...step(1, 64, [], 'a'), ...step(0, 80, [], 'b'), ...step(1, 0, [], 'c'), ...step(3, 64, [], '')];
    const m = ok(trackerWith([], steps, [], 4)) as QuestTrackerTracker;
    expect(m.steps.map((x) => [x.earnsStamp, x.markable])).toEqual([[true, false], [true, true], [false, false], [false, false]]);
  });
  it('step flag bit7 (128) alone is not EarnsStamp; 64|1|8 is, with the counter and npc still decoded', () => {
    const steps = [...step(1, 128, [], 'e'), ...step(1, 64 | 1 | 8, [...u16(2), ...u16(5), ...u32(77)], 'f')];
    const m = ok(trackerWith([], steps, [], 2)) as QuestTrackerTracker;
    expect(m.steps[0].earnsStamp).toBe(false);
    expect(m.steps[0].guided).toBe(false); // Guided needs the Optional bit too
    expect(m.steps[1]).toMatchObject({ earnsStamp: true, counter: { have: 2, need: 5 }, npcWcid: 77, text: 'f' });
  });
  it('step flag bit7 (128) with Optional (2) is Guided, with Markable and Marked read beside it; never on a hidden step', () => {
    const steps = [...step(1, 128 | 2 | 16, [], 'a'), ...step(0, 128 | 2 | 32, [], 'b'), ...step(1, 2 | 16, [], 'c'), ...step(3, 128 | 2, [], '')];
    const m = ok(trackerWith([], steps, [], 4)) as QuestTrackerTracker;
    expect(m.steps.map((x) => [x.guided, x.optional, x.markable, x.marked])).toEqual([[true, true, true, false], [true, true, false, true], [false, true, true, false], [false, true, false, false]]);
  });
  it('currentStep 0xFF is none, a tier above 3 reads as none, multi-byte text round-trips', () => {
    const body = [0x21, 9, 0xff, 0, ...u32(5), ...str('q'), ...str('T\u00e9\u20ac'), ...str(''), ...str('')];
    const m = ok(Uint8Array.from([...header(0, 0), ...block(body), ...u16(0)])) as QuestTrackerTracker;
    expect(m.quest.currentStep).toBeNull();
    expect(m.quest.tier).toBe(0);
    expect(m.quest.title).toBe('T\u00e9\u20ac');
    expect(m.quest.guideMissing).toBe(true);
    expect(m.quest.availableAtUnix).toBe(5);
  });
});

describe('quest tracker v1: store', () => {
  const store = (): { s: QuestTrackerStore; calls: () => number } => {
    const s = new QuestTrackerStore(() => (NOW - 100) * 1000);
    let n = 0;
    s.subscribe(() => { n++; });
    return { s, calls: () => n };
  };
  it('Tracker and Log are held side by side; the skew comes from the server clock', () => {
    const { s, calls } = store();
    s.apply(ok(GOLDEN.trackerAcademy));
    s.apply(ok(GOLDEN.log));
    expect(s.tracker?.quest.questId).toBe('TrainingAcademy');
    expect(s.tracker?.skewSec).toBe(100);
    expect(s.log?.entries.length).toBe(2);
    expect(s.disabled).toBe(false);
    expect(calls()).toBe(2);
    expect(s.revision).toBe(2);
  });
  it('a newer Tracker replaces the old one whole', () => {
    const { s } = store();
    s.apply(ok(GOLDEN.trackerAcademy));
    s.apply(ok(GOLDEN.trackerNoQuest));
    expect(s.tracker?.quest.hasQuest).toBe(false);
    expect(s.tracker?.steps).toEqual([]);
    expect(s.tracker?.pin).toBeNull();
  });
  it('Disabled clears the tracker and the log and raises the flag; the next Tracker lowers it', () => {
    const { s } = store();
    s.apply(ok(GOLDEN.trackerAcademy));
    s.apply(ok(GOLDEN.log));
    s.apply(ok(GOLDEN.disabled));
    expect(s.tracker).toBeNull();
    expect(s.log).toBeNull();
    expect(s.disabled).toBe(true);
    s.apply(ok(GOLDEN.trackerMite));
    expect(s.disabled).toBe(false);
    expect(s.tracker?.quest.questId).toBe('Mite_Maze');
  });
  it('clear() empties it, notifies once, and is silent when already empty', () => {
    const { s, calls } = store();
    s.clear();
    expect(calls()).toBe(0);
    s.apply(ok(GOLDEN.trackerAcademy));
    s.clear();
    expect(s.tracker).toBeNull();
    expect(calls()).toBe(2);
  });
  it('unsubscribe stops notifications and a throwing listener does not starve the others', () => {
    const s = new QuestTrackerStore(() => 0);
    let a = 0;
    let b = 0;
    s.subscribe(() => { throw new Error('boom'); });
    const off = s.subscribe(() => { a++; });
    s.subscribe(() => { b++; });
    s.apply(ok(GOLDEN.trackerAcademy));
    off();
    s.apply(ok(GOLDEN.trackerAcademy));
    expect([a, b]).toEqual([1, 2]);
  });
});

describe('quest tracker v1: feed', () => {
  const setup = (): { feed: QuestTrackerFeed; store: QuestTrackerStore; sent: Uint8Array[]; logs: string[]; throwOnSend: { v: boolean } } => {
    const store = new QuestTrackerStore(() => NOW * 1000);
    const sent: Uint8Array[] = [];
    const logs: string[] = [];
    const throwOnSend = { v: false };
    const feed = new QuestTrackerFeed({ store, send: (b) => { if (throwOnSend.v) throw new Error('no'); sent.push(b); }, log: (t) => logs.push(t) });
    return { feed, store, sent, logs, throwOnSend };
  };
  const update = (payload: Uint8Array) => ({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload } });

  it('subscribes once per session and again after a reset', () => {
    const { feed, sent } = setup();
    expect(feed.subscribeOnce()).toBe(true);
    expect(feed.subscribeOnce()).toBe(false);
    expect(sent.length).toBe(1);
    expect(Array.from(sent[0])).toEqual(Array.from(buildSubscribeMessage(3))); // v3: the highest version this client parses
    feed.reset();
    expect(feed.subscribeOnce()).toBe(true);
    expect(sent.length).toBe(2);
  });
  it('a failed send leaves it unsubscribed so the next attempt retries', () => {
    const { feed, sent, logs, throwOnSend } = setup();
    throwOnSend.v = true;
    expect(feed.subscribeOnce()).toBe(false);
    expect(feed.isSubscribed).toBe(false);
    expect(logs.length).toBe(1);
    throwOnSend.v = false;
    expect(feed.subscribeOnce()).toBe(true);
    expect(sent.length).toBe(1);
  });
  it('applies updates in order, once subscribed; unsolicited updates and other opcodes are ignored', () => {
    const { feed, store } = setup();
    expect(feed.onConnectionEvent(update(GOLDEN.trackerAcademy))).toBe(true);
    expect(store.tracker).toBeNull();
    feed.subscribeOnce();
    expect(feed.onConnectionEvent(update(GOLDEN.trackerAcademy))).toBe(true);
    expect(feed.onConnectionEvent(update(GOLDEN.trackerMite))).toBe(true);
    expect(store.tracker?.quest.questId).toBe('Mite_Maze');
    expect(feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: 0x44570004, payload: GOLDEN.trackerAcademy } })).toBe(false);
    expect(feed.onConnectionEvent({ type: 'message', data: { type: 'gameEvent', opcode: QUEST_TRACKER_UPDATE, payload: GOLDEN.trackerAcademy } })).toBe(false);
    expect(feed.onConnectionEvent({ type: 'connected' })).toBe(false);
    expect(store.tracker?.quest.questId).toBe('Mite_Maze');
  });
  it('Disabled through the feed clears the store', () => {
    const { feed, store } = setup();
    feed.subscribeOnce();
    feed.onConnectionEvent(update(GOLDEN.trackerAcademy));
    feed.onConnectionEvent(update(GOLDEN.log));
    feed.onConnectionEvent(update(GOLDEN.disabled));
    expect(store.tracker).toBeNull();
    expect(store.log).toBeNull();
    expect(store.disabled).toBe(true);
  });
  it('a bad update keeps the state and logs once per session', () => {
    const { feed, store, logs } = setup();
    feed.subscribeOnce();
    feed.onConnectionEvent(update(GOLDEN.trackerAcademy));
    feed.onConnectionEvent(update(GOLDEN.trackerAcademy.subarray(0, 30)));
    feed.onConnectionEvent(update(GOLDEN.trackerAcademy.subarray(0, 31)));
    expect(store.tracker?.quest.questId).toBe('TrainingAcademy');
    expect(logs.length).toBe(1);
    feed.reset();
    feed.subscribeOnce();
    feed.onConnectionEvent(update(new Uint8Array(3)));
    expect(logs.length).toBe(2);
  });
  it('a disconnect resets: the store empties and the next login subscribes again', () => {
    const { feed, store, sent } = setup();
    feed.subscribeOnce();
    feed.onConnectionEvent(update(GOLDEN.trackerAcademy));
    expect(feed.onConnectionEvent({ type: 'disconnected' })).toBe(false);
    expect(store.tracker).toBeNull();
    expect(feed.isSubscribed).toBe(false);
    expect(feed.subscribeOnce()).toBe(true);
    expect(sent.length).toBe(2);
  });
  it('a transient serverTimeout does not end the session', () => {
    const { feed, store } = setup();
    feed.subscribeOnce();
    feed.onConnectionEvent(update(GOLDEN.trackerAcademy));
    feed.onConnectionEvent({ type: 'serverTimeout' });
    expect(feed.isSubscribed).toBe(true);
    expect(store.tracker).not.toBeNull();
  });
  it('request helpers send nothing before the subscribe, then the right bytes', () => {
    const { feed, sent } = setup();
    expect(feed.track('Mite_Maze')).toBe(false);
    expect(feed.untrack()).toBe(false);
    expect(feed.random()).toBe(false);
    expect(feed.log(2)).toBe(false);
    expect(feed.done()).toBe(false);
    expect(sent.length).toBe(0);
    feed.subscribeOnce();
    expect(feed.track('Mite_Maze')).toBe(true);
    expect(feed.untrack()).toBe(true);
    expect(feed.random()).toBe(true);
    expect(feed.log(2)).toBe(true);
    expect(feed.done()).toBe(true);
    expect(sent.slice(1).map((b) => Array.from(b))).toEqual([
      Array.from(buildRequestMessage(1, 0, 'Mite_Maze')),
      Array.from(buildRequestMessage(2)),
      Array.from(buildRequestMessage(3)),
      Array.from(buildRequestMessage(4, 2)),
      Array.from(buildRequestMessage(5)),
    ]);
    expect(Array.from(sent[sent.length - 1].subarray(4))).toEqual(Array.from(GOLDEN.requestDone));
  });
  it('markStep / unmarkStep send nothing before the subscribe, then op 6 / 7 with the index and quest id', () => {
    const { feed, sent } = setup();
    expect(feed.markStep(1, 'Mite_Maze')).toBe(false);
    expect(feed.unmarkStep(1, 'Mite_Maze')).toBe(false);
    expect(sent.length).toBe(0);
    feed.subscribeOnce();
    expect(feed.markStep(1, 'Mite_Maze')).toBe(true);
    expect(feed.unmarkStep(3, 'Mite_Maze')).toBe(true);
    expect(sent.slice(1).map((b) => Array.from(b))).toEqual([
      Array.from(buildRequestMessage(6, 1, 'Mite_Maze')),
      Array.from(buildRequestMessage(7, 3, 'Mite_Maze')),
    ]);
    expect(Array.from(sent[1].subarray(4, 10))).toEqual([1, 0, 0, 0, 6, 0]);
  });
  it('request limiter: the 9th Request inside 2 s is refused and sends nothing; the window rolls', () => {
    let t = 10_000;
    const sent: Uint8Array[] = [];
    const feed = new QuestTrackerFeed({ store: new QuestTrackerStore(() => t), send: (b) => sent.push(b), log: () => {}, nowMs: () => t });
    feed.subscribeOnce();
    for (let i = 0; i < 8; i++) { t += 100; expect(feed.log(i)).toBe(true); }
    expect(sent.length).toBe(9);
    t += 100;
    expect(feed.log(9)).toBe(false);
    expect(feed.untrack()).toBe(false);
    expect(sent.length).toBe(9);
    t = 10_100 + 2000; // the first Request left the window
    expect(feed.log(1)).toBe(true);
    expect(feed.log(2)).toBe(false); // the second is still inside it
    t = 10_000 + 3000;
    expect(feed.log(2)).toBe(true);
    feed.reset();
    feed.subscribeOnce();
    for (let i = 0; i < 8; i++) expect(feed.random()).toBe(true); // a new session starts a fresh window
  });
  it('a refused (failed) send does not use up the limiter', () => {
    const t = 0;
    let fail = true;
    const feed = new QuestTrackerFeed({ store: new QuestTrackerStore(() => t), send: (b) => { if (fail && b.length > 12) throw new Error('x'); }, log: () => {}, nowMs: () => t });
    feed.subscribeOnce();
    for (let i = 0; i < 20; i++) expect(feed.random()).toBe(false);
    fail = false;
    expect(feed.random()).toBe(true);
  });
  it('a throwing send on a request returns false and logs', () => {
    const { feed, logs, throwOnSend } = setup();
    feed.subscribeOnce();
    throwOnSend.v = true;
    expect(feed.track('x')).toBe(false);
    expect(logs.length).toBe(1);
  });
});

describe('quest tracker v1: session wiring', () => {
  const rig = (on: boolean) => {
    const store = new QuestTrackerStore(() => NOW * 1000);
    const sent: Uint8Array[] = [];
    const feed = new QuestTrackerFeed({ store, send: (b) => sent.push(b), log: () => {} });
    const session = wireQuestTrackerSession(feed, () => on);
    return { store, sent, feed, session };
  };
  const update = (payload: Uint8Array) => ({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload } });
  it('DreamWeave on: login complete subscribes once, events apply, teardown and disconnect reset and re-arm', () => {
    const { store, sent, session } = rig(true);
    session.onLoginComplete();
    session.onLoginComplete();
    expect(sent.length).toBe(1);
    session.onEvent(update(GOLDEN.trackerAcademy));
    expect(store.tracker?.quest.questId).toBe('TrainingAcademy');
    session.onTeardown();
    expect(store.tracker).toBeNull();
    session.onLoginComplete();
    expect(sent.length).toBe(2);
    session.onEvent(update(GOLDEN.trackerAcademy));
    session.onEvent({ type: 'disconnected' });
    expect(store.tracker).toBeNull();
    session.onLoginComplete();
    expect(sent.length).toBe(3);
  });
  it('DreamWeave off (retail edition): nothing is ever sent and no update is applied', () => {
    const { store, sent, feed, session } = rig(false);
    session.onLoginComplete();
    session.onEvent(update(GOLDEN.trackerAcademy));
    session.onEvent({ type: 'disconnected' });
    session.onTeardown();
    expect(sent.length).toBe(0);
    expect(feed.isSubscribed).toBe(false);
    expect(store.tracker).toBeNull();
  });
});
