/**
 * DreamWeave fork: which examination records the client keeps (dreamweave/appraisalStore.ts, main.ts agentAppraisals).
 * The pack is examined at the start of a run, so a plain oldest-first limit dropped the healing kits after 500 corpse
 * items (live run 2027-01-01: no kit used after minute 41, death at 76).
 */
import { describe, expect, it } from 'vitest';
import { APPRAISAL_LIMIT, carriedBy, makeRoomForAppraisal } from '../packages/renderer/src/dreamweave/appraisalStore.ts';

const KITS = Array.from({ length: 8 }, (_, i) => 0x80000001 + i);
const loot = (i: number) => 0x90000000 + i;

const store = (carried: Set<number>) => {
  const records = new Map<number, string>();
  let asks = 0;
  const isCarried = (g: number) => { asks++; return carried.has(g); };
  return {
    records,
    asks: () => asks,
    /** One examination answer, as main.ts takes it. */
    answer: (g: number) => { makeRoomForAppraisal(records, g, isCarried); records.set(g, `record ${g}`); },
  };
};

describe('the examination records kept (makeRoomForAppraisal)', () => {
  it('keeps carried records past the limit; the oldest record of something not carried goes first', () => {
    const s = store(new Set(KITS));
    for (const g of KITS) s.answer(g);
    for (let i = 0; i < 2000; i++) s.answer(loot(i));
    expect(APPRAISAL_LIMIT).toBe(500);
    expect(KITS.filter((g) => s.records.has(g))).toEqual(KITS);
    expect(s.records.size).toBe(500);
    // The newest 492 of the others, and no older one.
    expect([...s.records.keys()].filter((g) => !KITS.includes(g)).sort((a, b) => a - b)).toEqual(Array.from({ length: 492 }, (_, i) => loot(2000 - 492 + i)));
  });

  it('a later answer for the same item makes it the newest, and drops nothing', () => {
    const s = store(new Set());
    for (let i = 0; i < 500; i++) s.answer(loot(i));
    s.answer(loot(0));
    expect(s.records.size).toBe(500);
    s.answer(loot(500));
    expect(s.records.has(loot(0))).toBe(true);
    expect(s.records.has(loot(1))).toBe(false);
  });

  it('a carried item that is dropped or used up becomes an ordinary one', () => {
    const carried = new Set(KITS);
    const s = store(carried);
    for (const g of KITS) s.answer(g);
    for (let i = 0; i < 600; i++) s.answer(loot(i));
    carried.delete(KITS[0]);
    for (let i = 600; i < 1200; i++) s.answer(loot(i));
    expect(s.records.has(KITS[0])).toBe(false);
    expect(KITS.slice(1).filter((g) => s.records.has(g))).toEqual(KITS.slice(1));
    expect(s.records.size).toBe(500);
  });

  it('drops none of more than 500 carried records, and keeps only the last answer beside them', () => {
    const pack = Array.from({ length: 600 }, (_, i) => 0x80001000 + i);
    const carried = new Set(pack);
    const s = store(carried);
    for (const g of pack) s.answer(g);
    expect(s.records.size).toBe(600);
    for (let i = 0; i < 10; i++) s.answer(loot(i));
    expect(pack.filter((g) => s.records.has(g))).toHaveLength(600);
    expect(s.records.size).toBe(601);
    expect(s.records.has(loot(9))).toBe(true);
    // Most of the pack is given away: one answer brings the records back under the limit, each looked at once at most.
    for (const g of pack.slice(0, 500)) carried.delete(g);
    const before = s.asks();
    s.answer(loot(10));
    expect(s.records.size).toBe(500);
    expect(s.asks() - before).toBeLessThanOrEqual(601);
  });

  it('asks nothing while there is room, and about once per answer after', () => {
    const s = store(new Set(KITS));
    for (const g of KITS) s.answer(g);
    for (let i = 0; i < 492; i++) s.answer(loot(i));
    expect(s.asks()).toBe(0);
    for (let i = 492; i < 2000; i++) s.answer(loot(i));
    // One for each record dropped, and one for each kit each time it comes round (every 492 drops).
    expect(s.asks()).toBeGreaterThanOrEqual(1508);
    expect(s.asks()).toBeLessThanOrEqual(1508 + 8 * 4);
  });
});

describe('carriedBy', () => {
  it('the packs (any of them) and what is worn or wielded', () => {
    const carried = carriedBy({
      inventory: { getItem: (g) => (g === 0x80000001 ? {} : undefined) },
      equipment: { getAll: () => [{ id: 0x80000002 | 0 }] },
    });
    expect(carried(0x80000001)).toBe(true);
    expect(carried(0x80000002)).toBe(true);
    expect(carried(0x80000003)).toBe(false);
  });
});
