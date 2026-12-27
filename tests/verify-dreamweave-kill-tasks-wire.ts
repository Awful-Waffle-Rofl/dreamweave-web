/**
 * DreamWeave quest tracker wire v8: kind 8, the kill task rows.
 * Golden bytes come from tests/fixtures/dreamweave-kill-tasks-v8-golden.hex (copied from the ACE v8 contract doc).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  QUEST_TRACKER_WIRE_VERSION, buildSubscribe, parseQuestTrackerUpdate, type QuestTrackerKillTasks, type QuestTrackerUpdate,
} from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { KT_NOW } from './_harness/killTasks.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const G: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures', 'dreamweave-kill-tasks-v8-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) G[m[1]] = fromHex(m[2]);
}

const ok = (b: Uint8Array): QuestTrackerUpdate => {
  const r = parseQuestTrackerUpdate(b);
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};
const kill = (b: Uint8Array): QuestTrackerKillTasks => {
  const m = ok(b);
  if (m.kind !== 'killTasks') throw new Error(`kind ${m.kind}`);
  return m;
};
const reason = (b: Uint8Array): string => {
  const r = parseQuestTrackerUpdate(b);
  return r.ok ? 'ok' : r.error.reason;
};

const enc = new TextEncoder();
const u16 = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff];
const u32 = (n: number): number[] => [...u16(n & 0xffff), ...u16(n >>> 16)];
const str = (s: string): number[] => [...u16(enc.encode(s).length), ...enc.encode(s)];
interface Built { times?: [number, number, number]; state?: number; flags?: number; id?: string; title?: string; npc?: string; text?: string; counters?: [number, number, string][]; counterCount?: number; extra?: number[] }
const rowBytes = (r: Built = {}): number[] => {
  const counters = r.counters ?? [];
  const body = [
    r.state ?? 2, r.flags ?? 0, ...(r.times ?? [1, 2, 3]).flatMap(u32), r.counterCount ?? counters.length, 0,
    ...str(r.id ?? 'SampleHunt'), ...str(r.title ?? 'Sample Hunt'), ...str(r.npc ?? ''), ...str(r.text ?? ''),
    ...counters.flatMap(([have, need, label]) => [...u16(have), ...u16(need), ...str(label)]),
    ...(r.extra ?? []),
  ];
  return [...u16(body.length), ...body];
};
const message = (rows: number[][], o: { version?: number; count?: number; part?: number; parts?: number } = {}): Uint8Array =>
  Uint8Array.from([...u32(o.version ?? 8), 8, 0, ...u16(o.count ?? rows.length), ...u32(KT_NOW), o.part ?? 0, o.parts ?? 1, ...rows.flat()]);

describe('quest tracker wire v8: kill tasks', () => {
  it('asks for version 10', () => {
    expect(QUEST_TRACKER_WIRE_VERSION).toBe(10);
    expect(Array.from(buildSubscribe(QUEST_TRACKER_WIRE_VERSION))).toEqual([10, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('parses the golden full list', () => {
    const m = kill(G.fullList);
    expect(m).toMatchObject({ version: 8, serverNowUnix: KT_NOW, part: 0, parts: 1 });
    expect(m.rows).toEqual([
      { id: 'SampleHunt', state: 'inProgress', anyCounter: false, directions: true, noGuide: false, touchedAtUnix: KT_NOW - 60, turnedInAtUnix: 0, availableAtUnix: 0,
        title: 'Sample Hunt', npc: 'Hunter Sample', text: '', counters: [{ have: 34, need: 50, label: 'Sample Olthoi' }] },
      { id: 'SampleChoice', state: 'inProgress', anyCounter: true, directions: true, noGuide: false, touchedAtUnix: KT_NOW - 120, turnedInAtUnix: 0, availableAtUnix: 0,
        title: 'Sample Choice', npc: 'Hunter Choice', text: '', counters: [{ have: 12, need: 50, label: 'Red Gromnie' }, { have: 0, need: 50, label: 'Blue Gromnie' }] },
      { id: 'SampleTrophy', state: 'ready', anyCounter: false, directions: false, noGuide: false, touchedAtUnix: KT_NOW - 300, turnedInAtUnix: 0, availableAtUnix: 0,
        title: 'Sample Trophy', npc: '', text: 'Give the trophies to the collector.', counters: [{ have: 20, need: 20, label: '' }] },
    ]);
  });

  it('parses the golden change: a turn-in, a Gone row and a counter no guide knows', () => {
    const m = kill(G.change);
    expect(m.parts).toBe(0);
    expect(m.rows.map((r) => [r.id, r.state])).toEqual([['SampleHunt', 'turnedIn'], ['SampleChoice', 'gone'], ['#samplekillcount', 'inProgress']]);
    expect(m.rows[0]).toMatchObject({ directions: true, touchedAtUnix: KT_NOW - 90, turnedInAtUnix: KT_NOW - 5, availableAtUnix: KT_NOW + 71995 });
    expect(m.rows[2]).toMatchObject({ noGuide: true, directions: false, touchedAtUnix: KT_NOW, title: 'Sample Drudge', counters: [{ have: 3, need: 25, label: 'Sample Drudge' }] });
  });

  it('parses the empty list and a list in two messages', () => {
    expect(kill(G.empty)).toMatchObject({ rows: [], part: 0, parts: 1 });
    expect(kill(G.part1)).toMatchObject({ part: 0, parts: 2 });
    expect(kill(G.part2)).toMatchObject({ part: 1, parts: 2 });
    expect([...kill(G.part1).rows, ...kill(G.part2).rows].map((r) => r.id)).toEqual(['SampleHunt', 'SampleChoice']);
  });

  it('every truncation of the full list is a typed error, never a throw', () => {
    for (let n = 0; n < G.fullList.length; n++) {
      const r = parseQuestTrackerUpdate(G.fullList.slice(0, n));
      expect(r.ok, `cut at ${n}`).toBe(false);
    }
  });

  it('every single-byte corruption of the goldens returns a result', () => {
    for (const g of [G.fullList, G.change]) {
      for (let at = 0; at < g.length; at++) {
        for (const v of [0, 0x80, 0xff]) {
          const b = Uint8Array.from(g);
          b[at] = v;
          expect(() => parseQuestTrackerUpdate(b)).not.toThrow();
        }
      }
    }
  });

  it('reads an unknown state as gone', () => {
    expect(kill(message([rowBytes({ state: 7 })])).rows[0].state).toBe('gone');
    expect(kill(message([rowBytes({ state: 255 })])).rows[0].state).toBe('gone');
    expect(kill(message([rowBytes({ state: 6 })])).rows[0].state).toBe('readyAgain');
  });

  it('skips bytes a later version appends to a row', () => {
    const m = kill(message([rowBytes({ id: 'First', counters: [[1, 2, 'x']], extra: [9, 9, 9] }), rowBytes({ id: 'Second' })]));
    expect(m.rows.map((r) => r.id)).toEqual(['First', 'Second']);
    expect(m.rows[0].counters).toEqual([{ have: 1, need: 2, label: 'x' }]);
  });

  it('refuses counts and strings above the caps', () => {
    const nine = Array.from({ length: 9 }, (): [number, number, string] => [1, 2, '']);
    expect(reason(message([rowBytes({ counters: nine.slice(0, 8) })]))).toBe('ok');
    expect(reason(message([rowBytes({ counters: nine })]))).toBe('count');
    expect(reason(message(Array.from({ length: 256 }, () => rowBytes())))).toBe('ok');
    expect(reason(message(Array.from({ length: 257 }, () => rowBytes())))).toBe('count');
    for (const [field, max] of [['id', 48], ['title', 64], ['npc', 64], ['text', 160]] as const) {
      expect(reason(message([rowBytes({ [field]: 'a'.repeat(max) })])), field).toBe('ok');
      expect(reason(message([rowBytes({ [field]: 'a'.repeat(max + 1) })])), field).toBe('entry');
    }
    expect(reason(message([rowBytes({ counters: [[1, 2, 'a'.repeat(48)]] })]))).toBe('ok');
    expect(reason(message([rowBytes({ counters: [[1, 2, 'a'.repeat(49)]] })]))).toBe('entry');
  });

  it('refuses a part outside its list and kind 8 below version 8', () => {
    expect(reason(message([], { part: 1, parts: 2 }))).toBe('ok');
    expect(reason(message([], { part: 2, parts: 2 }))).toBe('entry');
    expect(reason(message([], { version: 6 }))).toBe('kind');
    expect(reason(message([], { version: 7 }))).toBe('kind');
    expect(reason(message([], { version: 11 }))).toBe('version');
  });

  it('a row never reads past its own length', () => {
    // The counter count claims one more counter than the row holds; the next row must not supply it.
    expect(reason(message([rowBytes({ counterCount: 1 }), rowBytes()]))).toBe('entry');
  });

  it.each([7, 8])('parses a tracker message with header version %i as a v6 one', (version) => {
    const v6 = fromHex(/^trackerNoSubs: ([0-9a-f]+)$/m.exec(readFileSync(resolve(__dirname, 'fixtures', 'dreamweave-quest-tracker-v6-golden.hex'), 'utf8'))![1]);
    const later = Uint8Array.from(v6);
    later[0] = version;
    expect(ok(later)).toEqual({ ...ok(v6), version });
  });
});

describe('quest tracker wire v8: a row asked for', () => {
  const ASKED_HEX = '0800000008000100c086fd6a00004d00010a00000000000000000000000001000a0053616d706c6548756e740b0053616d706c652048756e740d0048756e7465722053616d706c650000000032000d0053616d706c65204f6c74686f69';
  /** A change with one row: a Track or a Random has picked a task not taken yet. Flags 10: Directions and Asked. */
  const asked = message([rowBytes({ state: 1, flags: 10, times: [0, 0, 0], id: 'SampleHunt', title: 'Sample Hunt', npc: 'Hunter Sample', counters: [[0, 50, 'Sample Olthoi']] })], { parts: 0 });

  it('reads bit3 as the mark, and leaves it off every other row', () => {
    expect(kill(asked).rows).toEqual([{ id: 'SampleHunt', state: 'notTaken', anyCounter: false, directions: true, noGuide: false, asked: true,
      touchedAtUnix: 0, turnedInAtUnix: 0, availableAtUnix: 0, title: 'Sample Hunt', npc: 'Hunter Sample', text: '', counters: [{ have: 0, need: 50, label: 'Sample Olthoi' }] }]);
    for (const row of kill(G.fullList).rows) expect(row).not.toHaveProperty('asked');
  });

  it('is these bytes', () => {
    expect(Buffer.from(asked).toString('hex')).toBe(ASKED_HEX);
  });
});
