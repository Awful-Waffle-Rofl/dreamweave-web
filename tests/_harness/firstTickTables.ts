/**
 * Shared by the auto-play first-tick table tests (tests/verify-macro-gear-lines-lazy.ts, verify-macro-item-spell-ids-lazy.ts,
 * verify-macro-recharge-lazy.ts): a small spell table made of real rows, a Map that counts its iterations (each by-name index
 * build is one pass over `table.spells`), a loader for the real table and the capture switch that printed the pinned values.
 */
import { existsSync } from 'node:fs';
import { DAT_PATHS, openDat } from './dat.ts';

export type Row = { name: string; desc: string; category: number; school: number; bitfield: number; power: number; duration?: number; baseMana?: number };
export type Table = { spells: Map<number, Row> };
export const SCHOOLS: Record<number, string> = { 1: 'War', 2: 'Life', 3: 'Item', 4: 'Creature', 5: 'Void' };

/** A spell table whose Map counts its iterations: every index build is one `for (const [id, sp] of table.spells)` pass. */
export class CountingMap<K, V> extends Map<K, V> {
  passes = 0;
  [Symbol.iterator](): MapIterator<[K, V]> { this.passes++; return super[Symbol.iterator](); }
}
export const counted = (t: Table): Table & { spells: CountingMap<number, Row> } => ({ spells: new CountingMap(t.spells) });
export const passes = (t: Table): number => (t.spells as CountingMap<number, Row>).passes;

/**
 * Real end-of-retail rows (ids, names, descriptions, categories, bitfields, power, duration as the DAT has them), in the
 * DAT's id order, so the first-wins rules of the two indexes meet real duplicates: "Poison" (4110, a drain with no duration,
 * then the 30 s enchantment 4726), "Timaru's Shelter" and "Enervation" (same name, other category), "Flame Bolt I" (27 then 4930).
 */
export const SMALL: Table = {
  spells: new Map<number, Row>([
    [2, { name: 'Strength Self I', desc: "Increases the caster's Strength by 10 points.", category: 1, school: 4, bitfield: 16396, power: 1, duration: 1800, baseMana: 15 }],
    [6, { name: 'Heal Self I', desc: "Restores 10-25 points of the caster's Health.", category: 67, school: 2, bitfield: 12, power: 1, baseMana: 15 }],
    [24, { name: 'Armor Self I', desc: "Increases the caster's natural armor by 20 points.", category: 115, school: 2, bitfield: 16398, power: 1, duration: 1800, baseMana: 15 }],
    [25, { name: 'Imperil Other I', desc: "Decreases the target's natural armor by 20 points.", category: 116, school: 2, bitfield: 19, power: 25, duration: 60, baseMana: 10 }],
    [27, { name: 'Flame Bolt I', desc: 'Shoots a bolt of flame at the target.  The bolt does 16-31 points of fire damage to the first thing it hits.', category: 121, school: 1, bitfield: 3, power: 1, baseMana: 5 }],
    [37, { name: 'Blade Bane I', desc: "Increases a shield or piece of armor's resistance to slashing damage by 10%. Target yourself to cast this spell on all of your equipped armor.", category: 174, school: 3, bitfield: 4, power: 1, duration: 1800, baseMana: 10 }],
    [51, { name: 'Impenetrability I', desc: "Improves a shield or piece of armor's armor value by 20 points. Target yourself to cast this spell on all of your equipped armor.", category: 160, school: 3, bitfield: 4, power: 1, duration: 1800, baseMana: 10 }],
    [1157, { name: 'Heal Self II', desc: "Restores 15-35 points of the caster's Health.", category: 67, school: 2, bitfield: 12, power: 50, baseMana: 30 }],
    [1177, { name: 'Revitalize Self I', desc: "Restores 15-35 points of the caster's Stamina.", category: 81, school: 2, bitfield: 14, power: 1, baseMana: 15 }],
    [1290, { name: 'Mana to Health Self I', desc: "Drains one-half of the caster's Mana and gives 90% of that to his/her Health (maximum of 50).", category: 91, school: 2, bitfield: 14, power: 1, baseMana: 10 }],
    [1328, { name: 'Strength Self II', desc: "Increases the caster's Strength by 15 points.", category: 1, school: 4, bitfield: 16396, power: 50, duration: 1800, baseMana: 30 }],
    [1482, { name: 'Impenetrability II', desc: "Improves a shield or piece of armor's armor value by 50 points. Target yourself to cast this spell on all of your equipped armor.", category: 160, school: 3, bitfield: 4, power: 50, duration: 1800, baseMana: 20 }],
    [1493, { name: 'Acid Bane I', desc: "Increases a shield or piece of armor's resistance to acid damage by 10%. Target yourself to cast this spell on all of your equipped armor.", category: 162, school: 3, bitfield: 4, power: 1, duration: 1800, baseMana: 10 }],
    [1664, { name: 'Stamina to Health Self I', desc: "Drains one-half of the caster's Stamina and gives 90% of that to his/her Health (maximum of 50).", category: 89, school: 2, bitfield: 14, power: 1, baseMana: 10 }],
    [1676, { name: 'Stamina to Mana Self I', desc: "Drains one-half of the caster's Stamina and gives 90% of that to his/her Mana (maximum of 50).", category: 89, school: 2, bitfield: 14, power: 1, baseMana: 10 }],
    [2176, { name: 'Enervation', desc: 'Decreases the rate at which the target regains Stamina by 60%.', category: 96, school: 2, bitfield: 147, power: 325, duration: 240, baseMana: 70 }],
    [2428, { name: "Timaru's Shelter", desc: "Increases the target's Magic Defense skill by 10 points. Additional protection can be layered over this.", category: 299, school: 4, bitfield: 134, power: 10, duration: 1800, baseMana: 70 }],
    [2429, { name: "Timaru's Shelter", desc: "Increases the target's natural armor by 30 points. Additional protection can be layered over this.", category: 295, school: 2, bitfield: 134, power: 280, duration: 1800, baseMana: 70 }],
    [3057, { name: 'Enervation', desc: 'Lowers the total stamina of a target by 20% for 2 minutes.', category: 411, school: 4, bitfield: 145, power: 300, duration: 120, baseMana: 10 }],
    [4110, { name: 'Poison', desc: "Drains 40-80 points of the target's Health.", category: 80, school: 2, bitfield: 147, power: 350, baseMana: 70 }],
    [4726, { name: 'Poison', desc: 'Lowers the total health of the target by 15%. This spell can stack up to three times.', category: 410, school: 4, bitfield: 144, power: 300, duration: 30, baseMana: 10 }],
    [4930, { name: 'Flame Bolt I', desc: 'Shoots a mini fireball', category: 121, school: 1, bitfield: 3, power: 900, baseMana: 5 }],
  ]),
};

export const SKILLS = [
  { id: 33, name: 'Life Magic', training: 'trained' as const, base: 100, buffed: 100 },
  { id: 34, name: 'War Magic', training: 'trained' as const, base: 100, buffed: 100 },
  { id: 31, name: 'Creature Enchantment', training: 'trained' as const, base: 100, buffed: 100 },
];

export const fnv = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; };
/** FIRSTTICK_CAPTURE=1 prints each pinned value (they were taken from origin/main a044a692 before the change). */
export const CAPTURE = !!process.env.FIRSTTICK_CAPTURE;
/** One table object for a whole test (the real-table getter makes a fresh Map each call; a macro asks for the table every call). */
export const once = (getTable: () => Table): (() => Table) => { const t = getTable(); return () => t; };
export const haveDat = existsSync(DAT_PATHS.portal);
/** The real end-of-retail spell table (call inside beforeAll, never at describe level). */
export async function loadRealTable(): Promise<Table> {
  const { SpellTable } = await import('../../packages/dat-parser/src/file-types/SpellTable.js');
  const { DatReader } = await import('../../packages/dat-parser/src/DatReader.js');
  return new SpellTable(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x0e00000e)!)) as unknown as Table;
}
