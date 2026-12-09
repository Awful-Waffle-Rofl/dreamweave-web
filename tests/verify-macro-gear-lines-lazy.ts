/**
 * Auto-play first-tick hitch: VtMacro.noteGearLines builds its by-name index of spells (those with a duration) when a chat line
 * needs it, not on every first call.
 *
 * The index was one pass over the whole spell table (6266 spells, about 20-28 ms at 4x CPU throttle in the first `decide`), and
 * only a "You cast S on <worn item>" or "The spell S on <item> has expired." line reads it. Nothing the macro parses may change:
 *   - the item-timer records a seeded stream of chat lines leaves behind (the ledger's saved JSON after every batch of lines)
 *     are pinned below from origin/main a044a692, over a small synthetic table made of real rows (runs everywhere) and over
 *     the real table (DATs needed);
 *   - lines that reach no name lookup build nothing; the first that does builds once; a different table object rebuilds.
 * The build is counted through the spell table's Map iterator (one pass over `table.spells` per build).
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { VtMacro } from '../packages/renderer/src/agent/macro/vtMacro.ts';
import { ItemBuffLedger } from '../packages/renderer/src/agent/macro/itemBuffLedger.ts';
import { FakeHost } from './_harness/agentFake.ts';
import { CAPTURE, SKILLS, SMALL, counted, fnv, haveDat, loadRealTable, once, passes, type Table } from './_harness/firstTickTables.ts';


const WALL0 = 1_700_000_000_000;
const WORN = ['Leather Coat', 'Round Shield', 'Sword'];

/** A macro over a FakeHost wearing WORN, with an item-timer ledger kept in a plain object (its saved JSON is what is compared). */
type GearRow = { item: number; spellId: number; category: number; power: number };
function gearRig(getTable: () => Table | null): { host: FakeHost; api: AgentApi; macro: VtMacro; store: Map<string, string>; snap: () => string; rows: () => GearRow[]; note: () => void } {
  const host = new FakeHost();
  host.t = 5000;
  host.inv = [...WORN.map((name, i) => ({ guid: 0x80000100 + i, name, where: 'equipped' })), { guid: 0x80000200, name: 'Backpack Charm', where: 'main pack' }] as typeof host.inv;
  (host as unknown as { spellTableData: () => Table | null }).spellTableData = getTable;
  (host as unknown as { skillList: () => unknown[] }).skillList = () => SKILLS;
  const api = new AgentApi(host);
  const store = new Map<string, string>();
  const ledger = new ItemBuffLedger(() => WALL0 + host.t, () => ({ getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: (k) => { store.delete(k); } }));
  ledger.bind({ guid: host.me.guid, name: host.me.name });
  const macro = new VtMacro(api, () => host.t, ledger);
  return { host, api, macro, store, snap: () => JSON.stringify([...store.entries()]), rows: () => { const raw = [...store.values()][0]; return raw ? (JSON.parse(raw) as { rows: GearRow[] }).rows : []; }, note: () => (macro as unknown as { noteGearLines(): void }).noteGearLines() };
}

/** A repeatable pseudo-random stream (a linear congruential generator): the same lines on every run. */
const lcg = (seed: number): (() => number) => { let s = seed >>> 0; return () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0); };

const SPELL_NAMES = ['Strength Self I', 'Strength Self II', 'Armor Self I', 'Imperil Other I', 'Blade Bane I', 'Impenetrability I', 'Impenetrability II', 'Acid Bane I', "Timaru's Shelter", 'Poison', 'Enervation', 'Heal Self I', 'Flame Bolt I', 'Made Up Spell'];
const ITEM_NAMES = [...WORN, 'Backpack Charm', 'yourself', 'Nobody'];

/** Chat lines of every shape the gear handler reads (and many it must skip), odd case and padding included. */
function gearLines(n: number, seed: number): string[] {
  const r = lcg(seed);
  const pick = <T>(a: T[]): T => a[(r() >>> 8) % a.length];
  const caseOf = (s: string): string => { const k = (r() >>> 8) % 4; return k === 0 ? s.toUpperCase() : k === 1 ? s.toLowerCase() : s; };
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const S = caseOf(pick(SPELL_NAMES)), S2 = caseOf(pick(SPELL_NAMES)), I = caseOf(pick(ITEM_NAMES));
    const shape = (r() >>> 8) % 16;
    const line = [
      `You cast ${S} on ${I}.`, `You cast ${S} on ${I}, refreshing ${S2}.`, `You cast ${S} on ${I}, surpassing ${S2}.`, `You cast ${S} on ${I}, but it is surpassed by ${S2}.`,
      `You cast ${S} on ${I}, but it is surpassed by ${S2}`, `You quickcast ${S} on ${I}`, `You cast delayed extended ${S} on ${I}.`, `You CAST ${S} on ${I}.`,
      `The spell ${S} on ${I} has expired.`, `The spell ${S} on ${I} has expired`, `the spell ${S} on ${I} HAS EXPIRED.`, `You cast ${S} on yourself.`,
      `You cast ${S}  on ${I}.`, `The Drudge Skulker hits you for ${(r() >>> 8) % 20} points.`, `You say, "hello ${S}"`, `You cast ${S} at ${I}.`,
    ][shape];
    const lead = (r() >>> 8) % 5;
    out.push(lead === 0 ? `(Magic) ${line}` : lead === 1 ? `  ${line}  ` : lead === 2 ? `(Spells) ${line}` : line);
  }
  return out;
}

/** Feed `lines` to the macro in batches of 7 (a second apart, so each line is read a different time after it came); one saved-state snapshot per batch. */
function feedGear(rig: ReturnType<typeof gearRig>, lines: string[]): string[] {
  const snaps: string[] = [];
  for (let i = 0; i < lines.length; i += 7) {
    for (const l of lines.slice(i, i + 7)) { rig.host.t += 230; rig.api.push('chat', l, undefined, 4); if (i % 21 === 0) rig.api.push('portal', 'You have entered a portal'); }
    rig.host.t += 1000;
    rig.note();
    snaps.push(rig.snap());
  }
  return snaps;
}

/** The scripted lines that pin the "surpassed by" and "expired" rules by hand (read in the order given). */
const SCRIPT = [
  'You cast Impenetrability I on Leather Coat.',
  'You cast Impenetrability I on Round Shield, but it is surpassed by Impenetrability II',
  'You cast Blade Bane I on LEATHER COAT, refreshing Blade Bane I.',
  'The spell Impenetrability I on Leather Coat has expired.',
  '(Magic) You cast Armor Self I on Sword.',
  'You cast Heal Self I on Sword.',
  'You cast Poison on Sword.',
  "You cast Timaru's Shelter on Leather Coat, but it is surpassed by Poison.",
];

interface GearGolden { hash: number; snaps: number; rows: number; script: string }

function defineGear(getTable: () => Table, golden: GearGolden): void {
  it('the item timers a seeded stream of chat lines leaves behind are the ones the eager index made (pinned from origin/main a044a692)', () => {
    const rig = gearRig(once(getTable));
    const snaps = feedGear(rig, [...SCRIPT, ...gearLines(210, 20261208)]);
    const got = { hash: fnv(snaps.join('\n')), snaps: snaps.length, rows: rig.rows().length, script: '' };
    const s = gearRig(once(getTable));
    feedGear(s, SCRIPT);
    got.script = s.rows().map((x) => `${(x.item - 0x80000100).toString()}:${x.spellId}`).join(',');
    if (CAPTURE) console.info(`CAPTURE gear ${JSON.stringify(got)}`);
    expect(got).toEqual(golden);
  });

  it('lines that name no spell the handler reads build no index; the first line that does builds it once', () => {
    const t = counted(getTable());
    const rig = gearRig(() => t);
    feedGear(rig, ['You say, "hello"', 'The Drudge Skulker hits you for 3 points.', 'You cast Strength Self I at Sword.', 'You cast Strength Self I on yourself.', 'You cast Strength Self I on Backpack Charm.']);
    expect(passes(t)).toBe(0); // none of them reaches a name lookup: no match, "yourself", and an item that is not worn
    feedGear(rig, ['The spell Strength Self I on Sword has expired.']);
    expect(passes(t)).toBe(1);
    feedGear(rig, ['You cast Strength Self II on Sword.', 'The spell Strength Self II on Sword has expired.', 'You cast Heal Self I on Sword.']);
    expect(passes(t)).toBe(1); // one table, one build
  });

  it('a cast on a worn item builds the index; no table, no work', () => {
    const t = counted(getTable());
    const rig = gearRig(() => t);
    feedGear(rig, ['You cast Strength Self I on Sword.']);
    expect(passes(t)).toBe(1);
    const none = gearRig(() => null);
    feedGear(none, ['You cast Strength Self I on Sword.', 'The spell Strength Self I on Sword has expired.']);
    expect(none.store.size).toBe(0);
  });

  it('a different table object rebuilds (equal content is another table), and the rows come from the table in use', () => {
    const a = counted(getTable());
    let cur: Table = a;
    const rig = gearRig(() => cur);
    feedGear(rig, ['You cast Strength Self I on Sword.']);
    expect(passes(a)).toBe(1);
    const b = counted(getTable());
    cur = b;
    feedGear(rig, ['You cast Strength Self II on Sword.']);
    expect(passes(a)).toBe(1);
    expect(passes(b)).toBe(1);
    feedGear(rig, ['You cast Armor Self I on Sword.']);
    expect(passes(b)).toBe(1);
    // a table that renames a spell is read as that table says, not as the one before it
    const c = counted(getTable());
    const strength = [...c.spells].find(([, s]) => s.name === 'Strength Self I')!;
    c.spells.set(strength[0], { ...strength[1], name: 'Renamed Strength', duration: 99 });
    cur = c;
    const before = rig.rows().length;
    feedGear(rig, ['You cast Strength Self I on Round Shield.']);
    expect(rig.rows().length).toBe(before); // the name is not in table c: no new row
    feedGear(rig, ['You cast Renamed Strength on Round Shield.']);
    expect(rig.rows().length).toBe(before + 1);
  });
}

/** From origin/main a044a692: the same over the small synthetic table and the real one. */
const GOLDEN_GEAR: GearGolden = { hash: 1126392389, snaps: 32, rows: 19, script: '1:51,1:1482,0:37,2:24,2:4726,0:2428,0:4726' };

describe('gear lines over the small synthetic spell table (no DATs: runs everywhere)', () => { defineGear(() => SMALL, GOLDEN_GEAR); });

describe.skipIf(!haveDat)('gear lines over the real end-of-retail spell table (DATs needed: skipped without them)', () => {
  let real: Table;
  beforeAll(async () => { real = await loadRealTable(); });
  // a fresh Map per use: the counting tests wrap it, the others read it as it is
  defineGear(() => ({ spells: new Map(real.spells) }), GOLDEN_GEAR);
});
