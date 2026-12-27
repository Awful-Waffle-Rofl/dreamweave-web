/**
 * The verdicts and numbers of tools/autoplay-loot-buff-live.ts (tools/lib/autoplay-loot-buff-live-lib.ts). The fixture is a
 * real recording of `--case prove` (a weapon / wand swap with a cast, one without, and a corpse looted by hand, taking all),
 * trimmed to the samples where something changed; the page's chat is cut to the casts and the corpse's use lines.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  attackToWeaponS, castDue, corpses, HOVER_MARK, hoverFault, idleSwaps, judgeLoot, longestMagicNoCastMs, newLines, numbers, parseRecording, poolCharacter, starterWants, swapLoop,
  swapPairs, utlText, utlWants, verdict, wandUnderAttackMs, type ListedItem, type Recording, type Sample,
} from '../tools/lib/autoplay-loot-buff-live-lib.js';
import { parseLootFilter } from '../packages/renderer/src/dreamweave/autoplay/lootFilter.js';

const rec = parseRecording(readFileSync(new URL('./fixtures/autoplay-loot-buff-prove.jsonl', import.meta.url), 'utf8'));
const copy = (): Recording => structuredClone(rec);
const item = (over: Partial<ListedItem>): ListedItem => ({ guid: 1, name: 'Thing', wcid: 5, value: 10, burden: 10, itemType: 0x80, underlay: 0, stack: 1, ...over });

describe('the Loot icon\'s hover text', () => {
  const read = (...texts: string[]) => hoverFault(texts.map((x) => ({ k: 'm' as const, t: 1, what: `${HOVER_MARK}${x}` })), /pack is full/i);
  it('passes one that says why, and a recording that never read it; fails one that does not', () => {
    expect(read('Loot: on\nNot looting: pack is full')).toBeNull();
    expect(read()).toBeNull();
    expect(read('Loot: on')).toMatch(/never says why looting stopped: "Loot: on"/);
  });
});

describe('a real recording', () => {
  it('has the two swaps, one of them with no cast', () => {
    const pairs = swapPairs(rec);
    expect(pairs.map((p) => p.casts)).toEqual([1, 0]);
    expect(idleSwaps(pairs)).toHaveLength(1);
    expect(swapLoop(pairs)).toBe(false);
  });

  it('lists what was on the looted corpse and what left it', () => {
    const looted = corpses(rec).find((c) => c.openedAt !== null)!;
    expect(looted.listed.map((i) => i.name)).toEqual(['Lead Pea', 'Khanjar', 'Nekode', 'Longbow']);
    expect(looted.taken).toHaveLength(4);
    expect(looted.killedAt).toBeNull(); // it lay there before the run
  });

  it('judges a take-all by the Starter rules, and counts the kill nobody looted', () => {
    const n = numbers(rec);
    expect(n.wrongTaken.map((w) => w.item)).toEqual(['Khanjar', 'Nekode', 'Longbow']);
    expect(n.takenByRule).toEqual({ component: 1 });
    expect(n.missed).toEqual(['Corpse of Drudge Skulker']);
    expect([n.kills, n.opened, n.itemsGained]).toEqual([1, 1, 4]);
    expect(n.secondsOpenToClose).toEqual([6]);
  });

  it('counts an item still listed at the close as left when the rules want it', () => {
    const r = copy();
    r.gains = r.gains.filter((g) => g.name !== 'Lead Pea');
    expect(judgeLoot(corpses(r), 'starter').wrongLeft).toEqual([{ corpse: 'Corpse of Drudge Skulker', item: 'Lead Pea', rule: 'component' }]);
  });

  it('counts wand time only while a monster attacks', () => {
    expect(wandUnderAttackMs(rec.samples)).toBe(0);
    const r = copy();
    for (const s of r.samples) if (s.main?.kind === 'wand') s.mon = [{ guid: 9, name: 'Drudge', d: 2, attacking: true }];
    expect(wandUnderAttackMs(r.samples)).toBeGreaterThan(0);
  });

  it('calls two empty swaps inside ten minutes a loop, and excuses a round a monster broke off', () => {
    const r = copy();
    r.chat = [];
    expect(swapLoop(swapPairs(r))).toBe(true);
    for (const s of r.samples) if (s.main?.kind === 'wand') s.mon = [{ guid: 9, name: 'Drudge', d: 2, attacking: true }];
    expect(swapLoop(swapPairs(r))).toBe(false);
  });
});

describe('verdicts', () => {
  const as = (caseNo: number, variant: string, holds: Record<string, boolean> = {}): Recording => {
    const r = copy();
    r.header = { ...r.header, case: caseNo, variant, holds };
    return r;
  };

  it('is INVALID when the setup did not hold, whatever else happened', () => {
    const v = verdict(as(2, 'patrol', { 'spells known': false }));
    expect(v.verdict).toBe('INVALID');
    expect(v.why).toContain('setup did not hold: spells known');
  });

  it('fails case 1 when no buff went up and passes its weapon check', () => {
    const r = as(1, 'clean');
    for (const s of r.samples) s.buffs = [];
    const v = verdict(r);
    expect(v.why.join()).toMatch(/no buffs went up/);
    expect(v.why.join()).not.toMatch(/hand ends with/);
  });

  it('is INVALID for case 1 attacked with no attack', () => {
    expect(verdict(as(1, 'attacked')).why).toContain('no monster attacked in the middle of the round');
  });

  it('fails case 5 for a silent status and passes once it says so', () => {
    expect(verdict(as(5, 'no-wand')).why.join()).toMatch(/never says/);
    const r = as(5, 'no-wand');
    r.samples[0]!.status = ['No buffs: no wand you can use'];
    expect(verdict(r).why.join()).not.toMatch(/never says/);
  });
});

describe('the character guard', () => {
  it('lets the tool change the sim pool only', () => {
    expect(poolCharacter('+Simb Three')).toBe(true);
    for (const other of ['+Perf Tester', '+Simbolic', 'Simb Nine', 'Someone']) expect(poolCharacter(other)).toBe(false);
  });
});

describe('the rules', () => {
  it('reads the Starter preset', () => {
    expect(starterWants(item({ wcid: 273 }), 0)).toEqual({ rule: 'money' });
    expect(starterWants(item({ wcid: 1004101 }), 0)).toEqual({ rule: 'currency' });
    expect(starterWants(item({ underlay: 0x06005b0c }), 0)).toEqual({ rule: 'rare' });
    expect(starterWants(item({ name: 'Adept Healing Kit' }), 4)).toEqual({ rule: 'healing kit' });
    expect(starterWants(item({ name: 'Adept Healing Kit', value: 99999, burden: 1 }), 5)).toBeNull();
    expect(starterWants(item({ value: 2500, burden: 50 }), 0)).not.toBeNull();
    expect(starterWants(item({ value: 2500, burden: 51 }), 0)).toBeNull();
    expect(starterWants(item({ name: 'Scroll of Strength Self I' }), 0)).toBe('unknown');
  });

  it('leaves a lockpick, which the server types as a key, and keeps a key', () => {
    expect(starterWants(item({ name: 'Plain Lockpick', itemType: 0x4000 }), 0)).toBeNull();
    expect(starterWants(item({ name: 'Aged Key', itemType: 0x4000 }), 0)).toEqual({ rule: 'key' });
  });

  it('writes a .utl the panel loads whole: a class id range and a buffed weapon rule', () => {
    const load = parseLootFilter('live-check.utl', utlText());
    expect(load.ok).toBe(true);
    if (!load.ok) return;
    expect([load.filter.total, load.filter.unusable]).toEqual([2, 0]);
    expect(load.filter.rules[0]!.match.props).toEqual([
      expect.objectContaining({ kind: 'wcid', op: 'ge', value: 294 }), expect.objectContaining({ kind: 'wcid', op: 'le', value: 297 }),
    ]);
  });

  it('judges the case 7 filter', () => {
    expect([294, 297].map((wcid) => utlWants(item({ wcid, itemType: 0x8 })))).toEqual([{ rule: 'item id' }, { rule: 'item id' }]);
    expect([293, 298].map((wcid) => utlWants(item({ wcid })))).toEqual([null, null]);
    expect(utlWants(item({ itemType: 0x1 }))).toEqual({ rule: 'buffed weapon' });
    expect(utlWants(item({ name: 'Scroll of Rejuvenate Self II', itemType: 0x2000 }))).toBe('unknown');
    expect(utlWants(item({ name: 'Aura of Hermetic Link Self II', wcid: 2887, itemType: 0x2000 }))).toBe('unknown');
    expect(utlWants(item({ name: 'Flagon', itemType: 0x100 }))).toBe('unknown');
  });
});

describe('the judge on what the first combined run showed', () => {
  const s = (t: number, over: Partial<Sample>): Sample => ({ ...structuredClone(rec.samples[0]!), t, mon: [], status: ['Fighting with Mace'], casters: [], ...over });
  const wand = { guid: 7, name: 'Sceptre', kind: 'wand' as const };
  const mace = { guid: 8, name: 'Mace', kind: 'melee' as const };
  const foe = [{ guid: 9, name: 'Drudge', d: 2, attacking: true }];
  const make = (caseNo: number, samples: Sample[], unusable: number[] = []): Recording =>
    ({ header: { ...rec.header, case: caseNo, variant: 'x', holds: {}, unusable }, samples, gains: [], chat: [], marks: [], raw: [] });

  it('takes a later listing for an item that had not arrived', () => {
    const late = item({ guid: 5, name: 'Tiger Eye', wcid: 2418 });
    const r = make(2, [
      s(0, { cor: [{ guid: 3, name: 'Corpse of Drudge', d: 2, x: 0, y: 0 }] }),
      s(400, { open: { guid: 3, items: [item({ guid: 5, name: '???', wcid: 0 })] } }),
      s(800, { open: { guid: 3, items: [late] } }),
    ]);
    expect(corpses(r)[0]!.listed).toEqual([late]);
  });

  it('allows magic mode with a looted wand, and not with none or only an unwieldable one', () => {
    const fault = 'magic mode was entered with no usable wand';
    const run = (casters: number[], unusable: number[] = []) => verdict(make(5, [s(0, { casters }), s(400, { casters, mode: 'magic' })], unusable)).why;
    expect(run([7])).not.toContain(fault);
    expect(run([])).toContain(fault);
    expect(run([7], [7])).toContain(fault);
  });

  it('fails a cast that hangs for more than 15 s while one is due, and not while a cast goes out', () => {
    const samples = Array.from({ length: 41 }, (_, i) => s(i * 500, { mode: 'magic', status: ['Buffing'] }));
    const r = make(1, samples);
    expect(longestMagicNoCastMs(r, castDue(1))).toBe(20_000);
    expect(verdict(r).why.join()).toMatch(/cast hang: 20 s/);
    r.chat = [{ k: 'c', t: 10_000, text: '(magic) You say, "Malar Cazael"' }];
    expect(verdict(r).why.join()).not.toMatch(/cast hang/);
    expect(longestMagicNoCastMs(make(1, samples.map((x) => ({ ...x, status: ['Buffs: 12 up'] }))), castDue(1))).toBe(0);
  });

  it('times the weapon back from the attack on a wand in hand', () => {
    const samples = [s(0, { main: wand }), s(1000, { main: wand, mon: foe }), s(2000, { main: null, mon: foe }), s(3500, { main: mace, mon: foe })];
    expect(attackToWeaponS(samples)).toEqual([2.5]);
    expect(attackToWeaponS(samples.slice(0, 3))).toEqual([null]);
  });

  it('is INVALID, not FAIL, when the character died', () => {
    const v = verdict(make(5, [s(0, {}), s(400, { hp: [0, 321] })]));
    expect(v.verdict).toBe('INVALID');
    expect(v.why).toContain('the character died');
  });
});

describe('newLines: what a log that keeps its last lines has added', () => {
  it('each line once, across an overlap, a full turnover and no change', () => {
    expect(newLines([], ['a', 'b'])).toEqual(['a', 'b']);
    expect(newLines(['a', 'b'], ['a', 'b'])).toEqual([]);
    expect(newLines(['a', 'b', 'c'], ['b', 'c', 'd'])).toEqual(['d']);
    expect(newLines(['a', 'b'], ['x', 'y'])).toEqual(['x', 'y']);
  });
});

// Review 7f487cd73, finding 2: synthetic recordings the verdict passed although each holds a real fault.
describe('faults the verdict let through', () => {
  const mace = { guid: 8, name: 'Mace', kind: 'melee' as const };
  const shield = { guid: 6, name: 'Buckler', kind: 'shield' as const };
  const wand = { guid: 7, name: 'Wand', kind: 'wand' as const };
  const foe = [{ guid: 9, name: 'Drudge', d: 2, attacking: true }];
  const corpse = (guid: number) => ({ guid, name: 'Corpse of Drudge', d: 3, x: 0, y: 0 });
  const s = (t: number, over: Partial<Sample> = {}): Sample => ({
    k: 's', t, main: mace, off: shield, mode: 'melee', hp: [321, 321], st: [1, 1], mp: [1, 1], pos: [0, 0, 0], cell: '0x1', open: null, buffs: [],
    free: 100, burden: 10, status: ['Fighting with Mace'], mon: [], cor: [], casters: [7], ...over,
  });
  /** A sample every second from 0 to `end` seconds, each changed by `at`. */
  const run = (end: number, at: (sec: number) => Partial<Sample> = () => ({})): Sample[] => Array.from({ length: end + 1 }, (_, i) => s(i * 1000, at(i)));
  const make = (caseNo: number, variant: string, samples: Sample[], over: Partial<Recording> = {}): Recording => ({
    header: { k: 'h', case: caseNo, variant, holds: {}, reach: { kind: caseNo === 3 ? 'walk' : 'range', meters: caseNo === 3 ? 25 : 9.1 }, filter: 'starter' },
    samples, gains: [], chat: [], marks: [], raw: [], ...over,
  });
  const casts = (n: number): Recording['chat'] => Array.from({ length: n }, (_, i) => ({ k: 'c' as const, t: 500 + i, text: `(magic) You cast Buff ${i} Self I on yourself` }));
  const up = (sec: number): Partial<Sample> => (sec > 0 ? { buffs: [['Buff 0 Self I', 1800]] } : {});
  const sends = (n: number): Recording['raw'] => Array.from({ length: n }, (_, i) => ({ k: 'r' as const, t: 1000 + i * 600, text: `[AC] CastTargetedSpell: seq=${i} spellId=1161 target=0x50000001` }));
  const looted = (sec: number): Partial<Sample> => ({
    cor: sec >= 2 ? [corpse(3)] : [],
    ...(sec >= 4 && sec <= 6 ? { open: { guid: 3, items: [item({ guid: 11, name: 'Pyreal', wcid: 273 })] } } : {}),
  });
  const pyreal = { k: 'g' as const, t: 5000, guid: 11, wcid: 273, name: 'Pyreal', n: 5 };

  describe('a. a kill in reach whose corpse is never opened', () => {
    const killed = (sec: number): Partial<Sample> => ({ cor: sec >= 2 ? [corpse(3)] : [] });

    it('fails case 3', () => {
      const v = verdict(make(3, 'dungeon', run(30, killed)));
      expect(v.verdict).toBe('FAIL');
      expect(v.why.join()).toMatch(/1 corpse\(s\) in reach were never looted/);
    });

    it('fails when another corpse was opened and this one missed', () => {
      const v = verdict(make(3, 'dungeon', run(30, (sec) => ({ ...looted(sec), cor: sec >= 2 ? [corpse(3), corpse(4)] : [] })), { gains: [pyreal] }));
      expect(v.why.join()).toMatch(/1 corpse\(s\) in reach were never looted/);
    });

    it('excuses a kill in the last seconds, and the stretch where the pack is full', () => {
      expect(verdict(make(3, 'dungeon', run(12, killed))).numbers.missed).toEqual([]);
      expect(verdict(make(3, 'dungeon', run(40, (sec) => ({ ...killed(sec), free: sec < 35 ? 2 : 14 })))).numbers.missed).toEqual([]);
      expect(verdict(make(3, 'dungeon', run(40, (sec) => ({ ...killed(sec), burden: sec < 35 ? 120 : 50 })))).numbers.missed).toEqual([]);
    });
  });

  describe('b. case 1 with buffs short', () => {
    it('fails when fewer landed than the case gives', () => {
      const v = verdict(make(1, 'clean', run(30, up), { chat: casts(1) }));
      expect(v.verdict).toBe('FAIL');
      expect(v.why.join()).toMatch(/1 of 13 buffs landed/);
    });

    it('excuses an attack too late to finish only when the status says how many are left', () => {
      const late = (status: string) => (sec: number): Partial<Sample> => ({ ...up(sec), ...(sec >= 20 ? { mon: foe, status: [status] } : {}) });
      expect(verdict(make(1, 'clean', run(30, late('Buffs: 1 up, 12 to cast')), { chat: casts(1) })).verdict).toBe('PASS');
      expect(verdict(make(1, 'clean', run(30, late('Buffs: waiting for the fight to end')), { chat: casts(1) })).why.join()).toMatch(/does not say how many are left/);
    });
  });

  describe('c. page errors', () => {
    const good = (over: Partial<Recording>): Recording => make(1, 'clean', run(30, up), { chat: casts(13), ...over });

    it('keeps the raw lines of a recording', () => {
      const text = [good({}).header, s(0), { k: 'r', t: 5, text: 'pageerror TypeError: x' }].map((l) => JSON.stringify(l)).join('\n');
      expect(parseRecording(text).raw).toHaveLength(1);
    });

    it('fails on a page error, and only lists a console error', () => {
      expect(verdict(good({})).verdict).toBe('PASS');
      const v = verdict(good({ raw: [{ k: 'r', t: 2000, text: 'pageerror TypeError: x is undefined' }] }));
      expect(v.verdict).toBe('FAIL');
      expect(v.why.join()).toMatch(/1 page error\(s\)/);
      const c = verdict(good({ raw: [{ k: 'r', t: 2000, text: 'Failed to load resource' }, { k: 'r', t: 2001, text: 'engine said something' }] }));
      expect(c.verdict).toBe('PASS');
      expect(c.numbers.consoleErrors).toEqual(['Failed to load resource']);
    });
  });

  describe('d. the forgotten heal', () => {
    const heal = (n: number) => verdict(make(1, 'forgotten', run(30, up), { chat: casts(13), raw: sends(n) }));

    it('passes one send, fails two, and is INVALID with none', () => {
      expect(heal(1).verdict).toBe('PASS');
      expect(heal(3).verdict).toBe('FAIL');
      expect(heal(3).why.join()).toMatch(/3 casts of the forgotten heal/);
      expect(heal(0).verdict).toBe('INVALID');
    });
  });

  describe('e. attacked with the wand in hand', () => {
    it('fails a weapon that comes back after more than 10 s, although it is back at the end', () => {
      const v = verdict(make(1, 'clean', run(40, (sec) => ({ ...up(sec), ...(sec >= 5 && sec < 30 ? { main: wand, off: null, mon: foe } : {}) })), { chat: casts(13) }));
      expect(v.verdict).toBe('FAIL');
      expect(v.why.join()).toMatch(/weapon back after 25 s/);
    });

    it('fails a weapon that never comes back while the fight goes on', () => {
      const v = verdict(make(5, 'no-wand', run(30, (sec) => ({
        ...looted(sec), status: ['No buffs: no wand you can use'], ...(sec >= 8 ? { main: wand, mon: foe } : {}),
      })), { gains: [pyreal] }));
      expect(v.verdict).toBe('FAIL');
      expect(v.why.join()).toMatch(/no weapon back/);
    });

    it('leaves a caster whose own weapon is the wand', () => {
      const v = verdict(make(3, 'dungeon', run(30, (sec) => ({ ...looted(sec), main: wand, off: null, mon: sec > 20 ? foe : [] })), { gains: [pyreal] }));
      expect(v.why).toEqual([]);
    });
  });

  describe('f. an item gained while a corpse is open that no listing showed', () => {
    const gain = (name: string, wcid: number) => ({ k: 'g' as const, t: 5000, guid: 12, wcid, name, n: 1 });

    it('is reported, and fails when the filter would not want it', () => {
      const v = verdict(make(3, 'dungeon', run(30, looted), { gains: [pyreal, gain('Chair', 999)] }));
      expect(v.numbers.unmatched).toEqual(['Chair']);
      expect(v.verdict).toBe('FAIL');
      expect(v.why.join()).toMatch(/taken without being listed: Chair/);
    });

    it('is only reported when the filter wants it', () => {
      const v = verdict(make(3, 'dungeon', run(30, looted), { gains: [pyreal, gain('Lead Scarab', 691)] }));
      expect(v.numbers.unmatched).toEqual(['Lead Scarab']);
      expect(v.verdict).toBe('PASS');
    });
  });

  describe('case 4: one buff short of components whatever burns', () => {
    const three = ['Strength Self I', 'Invulnerability Self I', 'Armor Self I'];
    const round = (names: string[], rounds: Array<[number, number]> = [[3, 12]]) => verdict(make(4, 'short-components', run(30, (sec) => ({
      buffs: names.slice(0, Math.max(0, sec - 4)).map((n): [string, number] => [n, 1800]),
      status: ['Fighting with Mace', ...(sec > 6 ? ['1 buff skipped: not enough components'] : [])],
      ...(rounds.some(([a, b]) => sec >= a && sec < b) ? { main: wand, off: null } : {}),
    })), { chat: rounds.map(([a]) => ({ k: 'c' as const, t: a * 1000 + 500, text: '(magic) You cast Strength Self I on yourself' })) }));

    it('passes the two others cast in one swap', () => {
      expect(round(three.slice(0, 2)).why).toEqual([]);
    });

    it('is INVALID when the short one was cast after all, and fails a missing one', () => {
      expect(round(three).verdict).toBe('INVALID');
      expect(round(three).why.join()).toMatch(/nothing was short: Armor Self I was cast/);
      expect(round(three.slice(0, 1)).why.join()).toMatch(/Invulnerability Self I was not cast/);
    });

    it('fails a second swap', () => {
      expect(round(three.slice(0, 2), [[3, 12], [15, 20]]).why.join()).toMatch(/2 swaps/);
    });
  });
});
