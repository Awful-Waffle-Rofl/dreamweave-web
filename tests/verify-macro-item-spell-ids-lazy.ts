/**
 * Auto-play first-tick hitch: VtMacro.items() builds its spell-id-by-name index when an examined item lists spells, not on every call.
 *
 * `items()` called spellIdsByName() eagerly (one pass over the whole spell table, about 13-16 ms at 4x CPU throttle in the first
 * `decide`) although the result is read only for an examined item with a `spells` list. Nothing the planners are handed may change:
 *   - the PlanItem rows over examined items with and without spell lists (odd case, padding, unknown names, a name that several
 *     rows share) are pinned below from origin/main a044a692, over a small synthetic table made of real rows (runs everywhere)
 *     and over the real table (DATs needed);
 *   - no spell list, no build; the first that needs the index builds once; a different table object rebuilds.
 * The build is counted through the spell table's Map iterator (one pass over `table.spells` per build).
 */
import { describe, expect, it, beforeAll } from 'vitest';
import type { PlanItem } from '@ac/shared';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { VtMacro } from '../packages/renderer/src/agent/macro/vtMacro.ts';
import { FakeHost } from './_harness/agentFake.ts';
import { CAPTURE, SKILLS, SMALL, counted, fnv, haveDat, loadRealTable, once, passes, type Table } from './_harness/firstTickTables.ts';


type Items = (names?: string[], examine?: string[]) => PlanItem[];

function itemsRig(getTable: () => Table | null): { host: FakeHost; macro: VtMacro; items: Items } {
  const host = new FakeHost();
  host.t = 5000;
  // `spells` left off for the item whose examination carries none (the host's type says it is always there; a real one may lack it)
  type Data = NonNullable<ReturnType<FakeHost['appraisalData']>>;
  const data = (spells?: string[]): Data => ({ int: { 5: 7 }, float: { 9: 1.5 }, string: {}, bool: {}, did: { 1: 3 }, ...(spells ? { spells } : {}) } as unknown as Data);
  host.inv = [
    { guid: 0x80000001, name: 'Wand of Testing', where: 'main pack', itemType: 0x8000 },
    { guid: 0x80000002, name: 'Sword', where: 'equipped', itemType: 0x1 },
    { guid: 0x80000003, name: 'Sack', where: 'main pack' },
    { guid: 0x80000004, name: 'Arrow', where: 'main pack', stack: 40, slot: 'MissileAmmo' },
    { guid: 0x80000005, name: 'Staff of Odd Names', where: 'equipped', itemType: 0x8000 },
    { guid: 0x80000006, name: 'Grenade', where: 'main pack', structure: 3 },
    { guid: 0x80000007, name: 'Strange Orb', where: 'main pack' },
    { guid: 0x80000008, name: 'Plain Ring', where: 'main pack' },
  ] as typeof host.inv;
  host.appraised.push(0x80000001, 0x80000002, 0x80000004, 0x80000005, 0x80000006, 0x80000007, 0x80000008);
  host.appraisalDatas.set(0x80000001, data(['flame bolt i', 'HEAL SELF I', 'Unknown Spell', 'Poison', 'Flame Bolt I']));
  host.appraisalDatas.set(0x80000002, data([]));
  host.appraisalDatas.set(0x80000004, data());
  host.appraisalDatas.set(0x80000005, data(['Strength Self II', "TIMARU'S SHELTER", 'Enervation', '  Heal Self I', 'Impenetrability II']));
  host.appraisalDatas.set(0x80000006, { ...data(['Strength Self I']), int: { 92: 9 } });
  host.appraisalDatas.set(0x80000007, data(['Nothing Real', 'Also Not A Spell']));
  host.appraisalDatas.set(0x80000008, data([]));
  (host as unknown as { spellTableData: () => Table | null }).spellTableData = getTable;
  (host as unknown as { skillList: () => unknown[] }).skillList = () => SKILLS;
  const api = new AgentApi(host);
  const macro = new VtMacro(api, () => host.t);
  return { host, macro, items: (names, examine) => (macro as unknown as { items: Items }).items(names, examine) };
}

interface ItemsGolden { hash: number; len: number; spellsOf: Record<string, number[]> }

function defineItems(getTable: () => Table, golden: ItemsGolden): void {
  it('items() gives the rows the eager id index gave (pinned from origin/main a044a692)', () => {
    const { items, host } = itemsRig(once(getTable));
    const a = items();
    const b = items(['sword', 'WAND OF TESTING', 'strange orb']);
    const c = items([], ['arrow', 'sack']);
    const d = items(['Staff of Odd Names']);
    const all = JSON.stringify([a, b, c, d, host.appraised]);
    const got = { hash: fnv(all), len: all.length, spellsOf: Object.fromEntries(a.filter((i) => i.spells).map((i) => [i.name, i.spells!])) };
    if (CAPTURE) console.info(`CAPTURE items ${JSON.stringify(got)}`);
    expect(got).toEqual(golden);
  });

  it('first-wins on a duplicated name, whatever the case: the id of the first row of that name', () => {
    const rows = itemsRig(once(getTable)).items().find((i) => i.name === 'Wand of Testing')!;
    // 'flame bolt i' and 'Flame Bolt I' are both the id 27 row (not 4930), 'HEAL SELF I' 6, 'Poison' the drain 4110 (this index has no duration rule)
    expect(rows.spells).toEqual([27, 6, 4110, 27]);
  });

  it('no examined item lists spells: the id index is not built; the first one that does builds it once', () => {
    const t = counted(getTable());
    const { items, host } = itemsRig(() => t);
    // leave only items whose examination lists no spell
    host.inv = host.inv.filter((i) => ['Sword', 'Sack', 'Arrow', 'Plain Ring'].includes(i.name));
    items(); items(['sword']); items([], ['sack']);
    expect(passes(t)).toBe(0);
    host.inv = [{ guid: 0x80000001, name: 'Wand of Testing', where: 'main pack', itemType: 0x8000 }] as typeof host.inv;
    items(); items(['wand of testing']); items();
    expect(passes(t)).toBe(1);
  });

  it('an item whose examined spells are all unknown still reads the index (and gets no spells)', () => {
    const t = counted(getTable());
    const { items, host } = itemsRig(() => t);
    host.inv = host.inv.filter((i) => i.name === 'Strange Orb');
    const rows = items();
    expect(passes(t)).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0].spells).toBeUndefined();
  });

  it('a different table object rebuilds; with no table the spells are simply left off', () => {
    const a = counted(getTable());
    let cur: Table | null = a;
    const { items } = itemsRig(() => cur);
    expect(items().find((i) => i.name === 'Wand of Testing')!.spells).toEqual([27, 6, 4110, 27]);
    expect(passes(a)).toBe(1);
    const edited: Table = { spells: new Map(getTable().spells) };
    edited.spells.set(27, { ...edited.spells.get(27)!, name: 'Renamed Bolt' });
    const b = counted(edited); // wrapped after the edit: the edit's own passes over the Map are not builds
    cur = b;
    // under table b "flame bolt i" is the row 4930 and "Renamed Bolt" is 27
    expect(items().find((i) => i.name === 'Wand of Testing')!.spells).toEqual([4930, 6, 4110, 4930]);
    expect(passes(a)).toBe(1);
    expect(passes(b)).toBe(1);
    cur = null;
    const none = items().find((i) => i.name === 'Wand of Testing')!;
    expect(none.spells).toBeUndefined();
  });
}

/** From origin/main a044a692: the same over the small synthetic table and the real one. */
const GOLDEN_ITEMS: ItemsGolden = { hash: 590537658, len: 1426, spellsOf: { 'Wand of Testing': [27, 6, 4110, 27], 'Staff of Odd Names': [1328, 2428, 2176, 1482], Grenade: [2] } };

describe('items() over the small synthetic spell table (no DATs: runs everywhere)', () => { defineItems(() => SMALL, GOLDEN_ITEMS); });

describe.skipIf(!haveDat)('items() over the real end-of-retail spell table (DATs needed: skipped without them)', () => {
  let real: Table;
  beforeAll(async () => { real = await loadRealTable(); });
  defineItems(() => ({ spells: new Map(real.spells) }), GOLDEN_ITEMS);
});
