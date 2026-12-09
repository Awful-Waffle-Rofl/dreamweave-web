/**
 * Auto-play first-tick hitch: the host inventory()'s slot-name list is read from a table built once.
 *
 * `slotNames(mask)` in main.ts's host `inventory()` was `Object.entries(EquipMask).filter(...).map(...).join('+')`, rebuilt for
 * every inventory row on every call (about 8.6 us a call offline; 10-17 ms in the first auto-play tick at 4x CPU throttle, 6-9 ms
 * more on every later decide). It now lives in agent/slotNames.ts over a table built once. The output may not change for ANY mask:
 *   - against a verbatim copy of the old expression, over every EquipMask member, every single bit, every pair of bits, 20000
 *     pseudo-random masks and odd inputs (negative, past 32 bits, fractional, NaN, strings, null, undefined, a BigInt that throws);
 *   - against golden values taken from the old code at origin/main a044a692 (a copy compared with itself can only fail if the copy
 *     is wrong, so the sweep's outputs are also pinned as hashes);
 *   - the table is not rebuilt per call (Object.entries is not called while naming masks).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EquipMask } from '@ac/shared';
import { slotNames } from '../packages/renderer/src/agent/slotNames.ts';

/** The old expression, verbatim (main.ts host inventory() at origin/main a044a692). */
const oldSlotNames = (mask: number): string => Object.entries(EquipMask).filter(([, v]) => typeof v === 'number' && v && (v & (v - 1)) === 0 && (mask & v)).map(([k]) => k).join('+');

const fnv = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; };
/** A pseudo-random stream (a linear congruential generator): the same masks on every run. */
const lcg = (seed: number): (() => number) => { let s = seed >>> 0; return () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0); };
const outcome = (f: (m: number) => string, m: unknown): string => { try { return f(m as number); } catch (e) { return `THROWS ${(e as Error).constructor.name}`; } };

const MEMBERS = Object.entries(EquipMask).filter(([, v]) => typeof v === 'number') as Array<[string, number]>;
const ODD: unknown[] = [0, -1, 0x80000000, 2 ** 32, 2 ** 32 + 4, 2 ** 33 + 0x200000, 4.7, NaN, Infinity, -Infinity, '4', '0x20', null, undefined, true, 10n];

afterEach(() => { vi.restoreAllMocks(); });

describe('slotNames', () => {
  it('names the slots of known masks, in enum order', () => {
    expect(slotNames(0)).toBe('');
    expect(slotNames(EquipMask.HeadWear)).toBe('HeadWear');
    expect(slotNames(EquipMask.Shield)).toBe('Shield');
    expect(slotNames(EquipMask.HeadWear | EquipMask.ChestWear)).toBe('HeadWear+ChestWear');
    expect(slotNames(EquipMask.Cloak | EquipMask.HeadWear | EquipMask.NeckWear)).toBe('HeadWear+NeckWear+Cloak'); // enum order, not argument order
    expect(slotNames(EquipMask.Clothing)).toBe('HeadWear+ChestWear+AbdomenWear+UpperArmWear+LowerArmWear+HandWear+UpperLegWear+LowerLegWear+FootWear');
    expect(slotNames(0x80000000)).toBe(''); // the Clothing composite's high bit is no single-bit member
    expect(slotNames(EquipMask.None)).toBe('');
  });

  it('is the old expression for every member, single bit, pair of bits, pseudo-random mask and odd input', () => {
    const masks: unknown[] = [...MEMBERS.map(([, v]) => v)];
    for (let i = 0; i < 32; i++) masks.push(1 << i);
    for (let i = 0; i < 32; i++) for (let j = i; j < 32; j++) masks.push((1 << i) | (1 << j));
    const r = lcg(12345);
    for (let i = 0; i < 20000; i++) masks.push(r());
    masks.push(...ODD);
    const wrong = masks.filter((m) => outcome(slotNames, m) !== outcome(oldSlotNames, m));
    expect(wrong).toEqual([]);
  });

  it('gives the outputs the old code gave (hashes pinned from origin/main a044a692)', () => {
    const members: Record<string, string> = {};
    for (const [k, v] of MEMBERS) members[k] = slotNames(v);
    expect({ count: MEMBERS.length, hash: fnv(JSON.stringify(members)) }).toEqual({ count: 35, hash: 1830677383 });
    const singles: string[] = [];
    for (let i = 0; i < 32; i++) singles.push(slotNames(1 << i));
    expect(fnv(JSON.stringify(singles))).toBe(955428762);
    const pairs: string[] = [];
    for (let i = 0; i < 32; i++) for (let j = i; j < 32; j++) pairs.push(slotNames((1 << i) | (1 << j)));
    expect({ count: pairs.length, hash: fnv(JSON.stringify(pairs)) }).toEqual({ count: 528, hash: 2269129478 });
    const r = lcg(12345);
    const many: string[] = [];
    for (let i = 0; i < 20000; i++) many.push(slotNames(r()));
    expect(fnv(JSON.stringify(many))).toBe(221282961);
    expect(fnv(JSON.stringify(ODD.map((m) => outcome(slotNames, m))))).toBe(3643149248);
  });

  it('does not rebuild its table per call', () => {
    const entries = vi.spyOn(Object, 'entries');
    for (let i = 0; i < 1000; i++) slotNames(0x3f000 | (i & 0xff));
    expect(entries).not.toHaveBeenCalled();
  });
});
