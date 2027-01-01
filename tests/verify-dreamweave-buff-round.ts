/**
 * When the buff assist buffs, and what it says of itself (docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md,
 * "Buffing"): one round per lull, what is due by 5 minutes whatever is going on and by 10 when nothing is in range and no
 * monster is on you, a wait for mana that never stands the run still, and the status a panel reads.
 *
 * The spell table is a small synthetic one (names invented, descriptions in the tables' own phrasing), so it runs without
 * DAT files; the clock is the fake host's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { buffAssistSettings, lootAssistSettings } from '../packages/renderer/src/agent/macro/assist.ts';
import { assistStatusLines } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import { VtMacro } from '../packages/renderer/src/agent/macro/vtMacro.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const SWORD = 0x50000c11, WAND = 0x50000c12, GEM = 0x50000c16, SCARAB = 0x50000c17, AXE = 0x50000c18, COAT = 0x50000c19, DRUDGE = 0x80005011;
const EM_MELEE = 0x00100000, EM_HELD = 0x01000000, EM_CHEST = 0x00000200;

const ITEMS: Record<number, { name: string; itemType: number; slot?: string; mask?: number }> = {
  [SWORD]: { name: 'Practice Sword', itemType: 0x1, slot: 'MeleeWeapon', mask: EM_MELEE },
  [WAND]: { name: 'Training Wand', itemType: 0x8000, slot: 'Held', mask: EM_HELD },
  [GEM]: { name: "Asheron's Benediction", itemType: 0x800 },
  [SCARAB]: { name: 'Gold Scarab', itemType: 0x1000 },
  [AXE]: { name: 'Hand Axe', itemType: 0x1, slot: 'MeleeWeapon', mask: EM_MELEE },
  [COAT]: { name: 'Leather Coat', itemType: 0x2, slot: 'ChestArmor', mask: EM_CHEST },
};

const STRENGTH = 1, BLOOD = 2, ACID = 3, QUICK = 4, MIGHT6 = 6, MIGHT7 = 7, GEM_SPELL = 10, HASTE_OTHER = 11, HEAL = 12, HEAL_STRONG = 13, BANE1 = 14, BANE6 = 15, STAM = 16;
const CREATURE = 4, ITEM = 3, LIFE = 2;
const SCHOOL: Record<number, string> = { [CREATURE]: 'Creature', [ITEM]: 'Item', [LIFE]: 'Life' };
type Row = { name: string; desc: string; category: number; school: number; bitfield: number; power: number; duration: number; baseMana: number; targetType?: number };
const row = (name: string, category: number, school: number, desc: string, power = 1, bitfield = 0xc): Row => ({ name, desc, category, school, bitfield, power, duration: 1800, baseMana: 20 });
const TABLE = new Map<number, Row>([
  [STRENGTH, row('Might Self 1', 1, CREATURE, "Increases the caster's Strength by 10 points.")],
  [MIGHT6, row('Might Self 6', 1, CREATURE, "Increases the caster's Strength by 60 points.", 250)],
  [MIGHT7, row('Might Self 7', 1, CREATURE, "Increases the caster's Strength by 70 points.", 300)],
  [QUICK, row('Haste Self 1', 5, CREATURE, "Increases the caster's Quickness by 10 points.")],
  [BLOOD, row('Aura of Thirst Self 1', 154, ITEM, "Increases a weapon's damage value by 2 points.")],
  [ACID, row('Etchward Self 1', 101, LIFE, "Reduces damage the caster takes from Acid by 10%")],
  [GEM_SPELL, row('Benediction', 900, CREATURE, "Increases the caster's Focus by 10 points.")],
  [HEAL, { ...row('Mend Self 1', 67, LIFE, "Restores 20-45 points of the caster's Health."), duration: 0 }],
  [HEAL_STRONG, { ...row('Mend Self 2', 67, LIFE, "Restores 40-75 points of the caster's Health.", 50), duration: 0 }],
  [STAM, { ...row('Stamina to Mana Self 1', 83, LIFE, "Drains one-half of the caster's Stamina and gives 90% of that to his/her Mana."), duration: 0, baseMana: 0 }],
  [HASTE_OTHER, row('Haste Other 1', 3, CREATURE, "Increases the target's Coordination by 10 points.", 1, 0x4)],
  [BANE1, { ...row('Etch Ward 1', 162, ITEM, "Increases a shield or piece of armor's resistance to acid damage by 10%", 1, 0x4), targetType: 0x2 }],
  [BANE6, { ...row('Etch Ward 6', 162, ITEM, "Increases a shield or piece of armor's resistance to acid damage by 60%", 250, 0x4), targetType: 0x2 }],
]);
/** Twelve more families, each at 10 to 15 mana, for a buff list about as long as a played character's. */
const MANY: Array<[string, string]> = [
  ['Brawn', "Increases the caster's Endurance by 10 points."],
  ['Will', "Increases the caster's Self by 10 points."],
  ['Club Ward', "Reduces damage the caster takes from Bludgeoning by 10%"],
  ['Frost Ward', "Reduces damage the caster takes from Cold by 10%"],
  ['Flame Ward', "Reduces damage the caster takes from Fire by 10%"],
  ['Spark Ward', "Reduces damage the caster takes from Lightning by 10%"],
  ['Point Ward', "Reduces damage the caster takes from Piercing by 10%"],
  ['Edge Ward', "Reduces damage the caster takes from Slashing by 10%"],
  ['Thick Hide', "Increases the caster's natural armor by 20 points."],
  ['Mending', "Increases the rate at which the caster regains Health by 10%."],
  ['Wind', "Increases the rate at which the caster regains Stamina by 15%."],
  ['Wellspring', "Increases the rate at which the caster regains Mana by 15%."],
];
const MANY_IDS = MANY.map(([name, desc], i) => {
  TABLE.set(100 + i, { ...row(`${name} Self 1`, 200 + i, i < 2 ? CREATURE : LIFE, desc), baseMana: 10 + (i % 6) });
  return 100 + i;
});
/** The four buffs of the timing rows, each with its own time left: the two edges of 5 and of 10 minutes. */
const FOUR = [STRENGTH, QUICK, BLOOD, ACID];
const EDGES: Record<number, number> = { [STRENGTH]: 299, [QUICK]: 301, [BLOOD]: 599, [ACID]: 601 };
/** The same with nothing under 5 minutes, and all four there: under 10, so due when idle, and still waiting for a fight. */
const CALM_EDGES: Record<number, number> = { ...EDGES, [STRENGTH]: 301 };
const CALM: Record<number, number> = { [STRENGTH]: 500, [QUICK]: 500, [BLOOD]: 500, [ACID]: 500 };

interface Setup {
  spells?: number[];
  /** Seconds left on the buffs up at the start, by spell. */
  left?: Record<number, number>;
  /** Buffed skill of the three buff schools, and those not trained. */
  skill?: number;
  untrained?: string[];
  has?: number[];
  combat?: boolean;
  range?: number;
  settings?: Record<string, string | number | boolean>;
  /** The skill while the wand is worn (a sword set that raises it), when it differs. */
  wandSkill?: number;
  /** A buff the wand itself carries while it is worn. */
  wandGrants?: number;
  /** Monster Range with the wand in hand (the engine makes it the spell range). */
  wandRange?: number;
  worn?: number[];
  /** Your maximum mana by what is in hand (a set bonus); the bar is full again after each wield. */
  maxMana?: { sword: number; wand: number };
}

describe('when the buff assist buffs', () => {
  let host: FakeHost;
  let api: AgentApi;
  let worn: Set<number>;
  let has: number[];
  /** What a cast costs: with less mana than this the server refuses it. */
  let cost: number;
  /** The server leaves magic mode after every cast. */
  let peaceAfterCast: boolean;
  /** Every cast fizzles, or those of these spells. */
  let fizzle: boolean;
  const fizzles = new Set<number>();

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    cost = 0;
    peaceAfterCast = false;
    fizzle = false;
    fizzles.clear();
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const tick = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const sync = () => {
    host.inv = has.map((guid) => {
      const { slot, mask, ...rest } = ITEMS[guid];
      if (worn.has(guid)) return { guid, ...rest, where: 'equipped', slot, mask };
      return { guid, ...rest, where: 'main pack', ...(mask ? { fits: slot, validLocations: mask } : {}) };
    }) as never;
  };

  const setup = (o: Setup = {}) => {
    has = o.has ?? [SWORD, WAND];
    worn = new Set(o.worn ?? [SWORD]);
    sync();
    const spells = o.spells ?? FOUR;
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: TABLE });
    host.spells = () => spells.map((id) => { const s = TABLE.get(id)!; const self = (s.bitfield & 0x8) !== 0; return { id, name: s.name, school: SCHOOL[s.school], level: 1, category: s.category, power: s.power, duration: s.duration, self, buff: true, ...(self ? {} : { targetType: s.targetType ?? 0x10 }) }; });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [[31, 'Creature Enchantment'], [32, 'Item Enchantment'], [33, 'Life Magic']]
      .map(([id, name]) => { const v = worn.has(WAND) && o.wandSkill !== undefined ? o.wandSkill : o.skill ?? 150; return { id, name, training: o.untrained?.includes(name as string) ? 'untrained' : 'trained', base: v, buffed: v }; });
    for (const [id, remaining] of Object.entries(o.left ?? {})) host.buffs.push({ spellId: Number(id), name: TABLE.get(Number(id))!.name, remaining });
    host.appraised.push(WAND);
    host.appraisalDatas.set(WAND, { int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.wield = (g) => {
      host.sent.push(`wield ${g.toString(16)}`);
      for (const x of [...worn]) if (ITEMS[x].mask! & (EM_MELEE | EM_HELD)) worn.delete(x);
      worn.add(g);
      sync();
      if (o.wandGrants !== undefined) {
        // The wand's own enchantment, its caster the wand: beside yours, never instead of it.
        host.buffs = host.buffs.filter((b) => b.caster !== WAND);
        if (g === WAND) host.buffs.push({ spellId: o.wandGrants, name: TABLE.get(o.wandGrants)!.name, remaining: -1, caster: WAND });
      }
      if (o.wandRange !== undefined) profile.settings!.AttackDistance = g === WAND ? o.wandRange : o.range ?? 30;
      if (o.maxMana) host.me.mana.current = host.me.mana.max = g === WAND ? o.maxMana.wand : o.maxMana.sword;
      // A melee weapon wielded out of magic mode takes its own stance.
      if (ITEMS[g].itemType === 0x1 && host.me.combatMode === 'magic') host.me.combatMode = 'melee';
      return true;
    };
    host.setCombatMode = (m: string) => {
      host.sent.push(`mode ${m}`);
      if (m === 'magic' && !worn.has(WAND)) return;
      host.me.combatMode = m as never;
    };
    host.me.combatMode = 'melee';
    host.cast = (sid) => {
      host.sent.push(`cast ${sid}`);
      const s = TABLE.get(sid)!;
      if (fizzle || fizzles.has(sid)) { api.pushChat('Your spell fizzled.', 0); return true; }
      if (host.me.mana.current < cost) { api.pushChat("You don't have enough Mana to cast this spell.", 0); return true; }
      api.pushChat(`You cast ${s.name} on yourself`, 7);
      host.buffs = [...host.buffs.filter((b) => b.spellId !== sid || b.caster !== undefined), { spellId: sid, name: s.name, remaining: s.duration }];
      if (peaceAfterCast) host.me.combatMode = 'peace';
      return true;
    };
    const data = emptyVtankData();
    data.monsters[0].on = ['A'];
    data.items = [{ name: ITEMS[SWORD].name, id: SWORD }];
    const combat = o.combat ?? true;
    const profile: RoutineProfile = {
      name: 'VT', modules: { ...ALL_MODULES_OFF, buffs: true, vitals: true, combat, inventory: true },
      initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
      settings: { ...(o.settings ?? buffAssistSettings(true)), AttackDistance: o.range ?? 30 }, vtank: data,
    };
    const vm = new VtMacro(api, () => host.t);
    /** One decision as the engine asks for it, run to its end; its label, or null with nothing to do. */
    const doStep = async (): Promise<string | null> => {
      const m = host.objs.get(DRUDGE);
      const inRange = combat && !!m && m.y - host.me.y <= (profile.settings!.AttackDistance as number);
      const step = vm.decide(profile as never, profile.settings!, { combat, buffing: true, idle: !inRange });
      if (!step) { await tick(100); return null; }
      let done = false;
      const p = step.run().then((r) => { done = true; return r; });
      for (let i = 0; i < 200 && !done; i++) await tick(100);
      expect(done, `${step.label} never ended`).toBe(true);
      await p;
      return step.label;
    };
    const drive = async (n = 30) => { const labels: string[] = []; for (let i = 0; i < n; i++) { const s = await doStep(); if (s === null) break; labels.push(s); } return labels; };
    /** A Drudge `at` metres off. */
    const drudge = (at = 2) => host.add({ guid: DRUDGE, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 20 + at });
    const gone = () => host.objs.delete(DRUDGE);
    /** A Drudge at arm's length that has just hit you. */
    const attacked = async () => {
      drudge(2);
      await tick(100);
      api.pushChat('Drudge Skulker hits you for 3 points of bludgeoning damage!', 0x15);
    };
    return { vm, profile, doStep, drive, drudge, gone, attacked };
  };

  const casts = () => host.sent.filter((x) => x.startsWith('cast ')).map((x) => Number(x.slice(5))).sort((a, b) => a - b);
  const wields = () => host.sent.filter((x) => x.startsWith('wield '));
  const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);
  const w = (g: number) => `wield ${g.toString(16)}`;
  const attacksSent = () => host.sent.filter((x) => x.startsWith(`attack ${DRUDGE.toString(16)}`)).length;

  describe('the table of when, with buffs at 299, 301, 599 and 601 s left', () => {
    it('a monster attacking you: nothing at 300 s or more is cast', async () => {
      const t = setup({ left: CALM_EDGES, range: 1 });
      await t.attacked();
      await t.drive(3);
      expect(casts()).toEqual([]);
      expect(wields()).toEqual([]);
    });

    it('a monster attacking you in a run with combat off: nothing at 300 s or more is cast', async () => {
      const t = setup({ left: CALM_EDGES, range: 1, combat: false });
      await t.attacked();
      await t.drive(3);
      expect(casts()).toEqual([]);
      expect(wields()).toEqual([]);
    });

    it('a monster in range and not on you: nothing at 300 s or more starts a round, and the attack comes', async () => {
      const t = setup({ left: { ...EDGES, [STRENGTH]: 301 } });
      t.drudge(15);
      await t.drive(2);
      expect(casts()).toEqual([]);
      expect(attacksSent()).toBeGreaterThan(0);
    });

    it('no monster within Monster Range: what is under 600 s is cast', async () => {
      for (const combat of [true, false]) {
        host.sent.length = 0;
        host.buffs = [];
        const t = setup({ left: EDGES, combat });
        t.drudge(45);
        await t.drive();
        expect(casts(), `combat ${combat}`).toEqual(sorted([STRENGTH, QUICK, BLOOD]));
      }
    });
  });

  it('a round begun by a buff at 299 s also casts the one at 599 s and not the one at 601 s, monster in range or not', async () => {
    for (const combat of [true, false]) {
      host.sent.length = 0;
      host.buffs = [];
      host.objs.delete(DRUDGE);
      host.me.combatMode = 'melee';
      const t = setup({ left: EDGES, combat });
      t.drudge(15);
      await t.drive(8);
      expect(casts(), `combat ${combat}`).toEqual(sorted([STRENGTH, QUICK, BLOOD]));
      expect(wields(), `combat ${combat}`).toEqual([w(WAND), w(SWORD)]);
    }
  });

  it('the range growing to the wand\'s mid-round does not cut the round short', async () => {
    // Nothing under 300 s: only the empty Monster Range starts this round, and the wand widens it at once.
    const t = setup({ left: { [STRENGTH]: 599, [QUICK]: 1000, [BLOOD]: 599, [ACID]: 1000 }, wandRange: 60 });
    t.drudge(45);
    await t.drive(8);
    expect(casts()).toEqual(sorted([STRENGTH, BLOOD]));
    expect(wields()).toEqual([w(WAND), w(SWORD)]);
  });

  it('held for 10 minutes of fighting with nothing under 5 minutes left: still no cast', async () => {
    const t = setup({ left: CALM, range: 1 });
    await t.attacked();
    api.routine.start(t.profile);
    for (let i = 0; i < 100; i++) {
      api.pushChat('Drudge Skulker hits you for 3 points of bludgeoning damage!', 0x15);
      await tick(6000);
    }
    expect(casts()).toEqual([]);
    expect(wields()).toEqual([]);
  });

  it('a routine without the assist still gives the hold up after 60 s', async () => {
    const t = setup({ settings: { EnableBuffing: true }, has: [SWORD, WAND] });
    t.profile.vtank!.items = [{ name: ITEMS[SWORD].name, id: SWORD }, { name: ITEMS[WAND].name, id: WAND }];
    await t.attacked();
    api.routine.start(t.profile);
    const fight = async (ms: number) => { for (let t2 = 0; t2 < ms; t2 += 6000) { api.pushChat('Drudge Skulker hits you for 3 points of bludgeoning damage!', 0x15); await tick(6000); } };
    await fight(48_000);
    expect(casts()).toEqual([]);
    await fight(48_000);
    expect(casts().length).toBeGreaterThan(0);
  });

  it('a monster outside Monster Range that is attacking holds the round, in a run with combat off too', async () => {
    for (const combat of [true, false]) {
      host.sent.length = 0;
      host.objs.delete(DRUDGE);
      const t = setup({ left: CALM, combat, range: 10 });
      t.drudge(20);
      await tick(100);
      api.pushChat('Drudge Skulker scorches you for 30 points with Flame Bolt II.', 0x15);
      expect([...api.attackersOfMe().keys()]).toEqual([DRUDGE]);
      await t.drive(3);
      expect(casts(), `combat ${combat}`).toEqual([]);
      expect(wields(), `combat ${combat}`).toEqual([]);
      await tick(11_000);
    }
  });

  /** A round of buffs with 5 to 10 minutes left begun, then broken off by a hit; the time of the last look at the attacker. */
  const interrupted = async (t: ReturnType<typeof setup>) => {
    for (let i = 0; i < 5 && !casts().length; i++) await t.doStep();
    expect(casts()).toHaveLength(1);
    await t.attacked();
    const seen = host.t;
    await t.doStep();
    t.gone();
    expect(wields()).toEqual([w(WAND), w(SWORD)]);
    host.sent.length = 0;
    return seen;
  };

  it('interrupted, then quiet for 4.9 s: no wand; at 5 s the round resumes with what is left', async () => {
    const t = setup({ left: CALM });
    const seen = await interrupted(t);
    await tick(seen + 4900 - host.t);
    await t.doStep();
    expect(host.sent).toEqual([]);
    await t.drive(12);
    expect(wields()).toEqual([w(WAND), w(SWORD)]);
    expect(casts()).toHaveLength(3);
  });

  it('a monster back within the 5 quiet seconds starts them again', async () => {
    // Combat off: no attack step, so each decision is where the clock puts it.
    const t = setup({ left: CALM, combat: false });
    const seen = await interrupted(t);
    await tick(seen + 3000 - host.t);
    await t.attacked();
    const again = host.t;
    await t.doStep();
    t.gone();
    await tick(again + 4900 - host.t);
    await t.doStep();
    expect(wields()).toEqual([]);
    await t.doStep();
    expect(wields()).toEqual([w(WAND)]);
  });

  it('five interrupted rounds, and the sixth still goes out after its 5 quiet seconds', async () => {
    const t = setup({ left: CALM });
    const labels: string[] = [];
    for (let round = 1; round <= 5; round++) {
      // The wand, then magic mode; the hit comes before the first cast.
      labels.push(String(await t.doStep()), String(await t.doStep()));
      await t.attacked();
      const seen = host.t;
      labels.push(String(await t.doStep()));
      t.gone();
      await tick(seen + 4900 - host.t);
      expect(await t.doStep(), `round ${round}`).toBeNull();
    }
    expect(casts()).toEqual([]);
    expect(wields()).toHaveLength(10);
    labels.push(...await t.drive(3));
    expect(casts().length).toBeGreaterThan(0);
    expect(labels.join('\n')).not.toMatch(/keeps refusing/);
    expect(host.sent.filter((x) => x === 'mode magic')).toHaveLength(6);
  });

  it('mode changes the server takes do not count toward the lockout: the buffs all go out', async () => {
    const t = setup();
    peaceAfterCast = true;
    const labels = await t.drive();
    expect(casts()).toEqual(sorted(FOUR));
    expect(host.sent.filter((x) => x === 'mode magic')).toHaveLength(4);
    expect(labels.join('\n')).not.toMatch(/keeps refusing/);
  });

  it('three mode changes the server refuses still leave spells out for a minute, and the weapon comes back', async () => {
    const t = setup();
    host.setCombatMode = (m: string) => { host.sent.push(`mode ${m}`); };
    await t.drive(12);
    expect(host.sent.filter((x) => x === 'mode magic')).toHaveLength(3);
    expect(casts()).toEqual([]);
    expect(wields()).toEqual([w(WAND), w(SWORD)]);
  });

  it('never a buff gem, food or potion with the assist on', async () => {
    const gem = () => {
      host.appraised.push(GEM);
      host.appraisalDatas.set(GEM, { int: {}, float: {}, string: {}, bool: {}, did: { 28: GEM_SPELL }, spells: [] });
    };
    // The control: the same pack, the assist off.
    const off = setup({ spells: [], has: [SWORD, WAND, GEM], settings: { EnableBuffing: true } });
    gem();
    expect(await off.doStep()).toMatch(/^buff item: /);
    host.sent.length = 0;
    const on = setup({ spells: [], has: [SWORD, WAND, GEM] });
    expect(await on.drive(3)).toEqual([]);
    expect(host.sent).toEqual([]);
  });

  it('components for level 6 only: level 6 is cast', async () => {
    const t = setup({ spells: [STRENGTH, MIGHT6, MIGHT7], skill: 400, has: [SWORD, WAND, SCARAB] });
    (host as unknown as { spellComponents: (id: number) => string[] }).spellComponents = (id) => (id === MIGHT6 ? ['Gold Scarab'] : ['Lead Scarab']);
    t.vm.componentsRequired = true;
    await t.drive();
    expect(casts()).toEqual([MIGHT6]);
    expect(t.vm.buffAssist().skippedForComponents).toBe(0);
  });

  it('components for no level: skippedForComponents is 1 and the other buffs are cast', async () => {
    const t = setup({ spells: [STRENGTH, MIGHT6, BLOOD] });
    (host as unknown as { spellComponents: (id: number) => string[] }).spellComponents = (id) => (id === BLOOD ? [] : ['Lead Scarab']);
    t.vm.componentsRequired = true;
    await t.drive();
    expect(casts()).toEqual([BLOOD]);
    expect(t.vm.buffAssist().skippedForComponents).toBe(1);
  });

  it('Creature, Life and Item untrained: problem is no-skill, no magic mode', async () => {
    const t = setup({ untrained: ['Creature Enchantment', 'Life Magic', 'Item Enchantment'] });
    expect(await t.drive(5)).toEqual([]);
    expect(host.sent).toEqual([]);
    expect(t.vm.buffAssist().problem).toBe('no-skill');
  });

  it('Life untrained only: no Life spell is planned', async () => {
    const t = setup({ untrained: ['Life Magic'] });
    await t.drive();
    expect(casts()).toEqual(sorted([STRENGTH, QUICK, BLOOD]));
    expect(t.vm.buffAssist().problem).toBeNull();
    expect(t.vm.buffAssist().up).toBe(3);
  });

  it('a buff known only for others is not in up, due or skipped, and gives no step twice', async () => {
    const t = setup({ spells: [STRENGTH, HASTE_OTHER] });
    (host as unknown as { spellComponents: (id: number) => string[] }).spellComponents = (id) => (id === HASTE_OTHER ? ['Lead Scarab'] : []);
    t.vm.componentsRequired = true;
    const labels = await t.drive();
    await tick(1000);
    labels.push(...await t.drive());
    expect(casts()).toEqual([STRENGTH]);
    expect(labels.filter((l) => l === 'buff: no self version known').length).toBeLessThanOrEqual(1);
    expect(t.vm.buffAssist()).toMatchObject({ up: 1, skippedForComponents: 0, phase: 'idle' });
  });

  it('buffAssist(): phase, up and nextInS: all up', async () => {
    const t = setup({ left: { [STRENGTH]: 41 * 60, [QUICK]: 3000, [BLOOD]: 3000, [ACID]: 3000 } });
    await t.drive(3);
    expect(t.vm.buffAssist()).toEqual({ phase: 'idle', heldFor: null, up: 4, nextInS: 41 * 60 - 600, toCast: 0, skippedForComponents: 0, problem: null });
  });

  it('buffAssist(): casting, with what is up so far', async () => {
    const t = setup();
    await t.drive(3);
    expect(casts()).toHaveLength(1);
    expect(t.vm.buffAssist()).toMatchObject({ phase: 'casting', up: 0, nextInS: null });
    await t.doStep();
    expect(t.vm.buffAssist()).toMatchObject({ phase: 'casting', up: 1, nextInS: 1200 });
  });

  it('buffAssist(): held, while a due round waits for a fight', async () => {
    const t = setup({ left: CALM_EDGES, range: 1 });
    await t.attacked();
    await t.doStep();
    expect(t.vm.buffAssist()).toMatchObject({ phase: 'held', heldFor: 'fight', up: 4, nextInS: 0 });
  });

  it('a round waiting for a corpse is phase idle, held for nothing', async () => {
    const t = setup({ left: EDGES });
    expect(t.vm.decide(t.profile as never, t.profile.settings!, { combat: true, buffing: false, idle: false })).toBeNull();
    expect(t.vm.buffAssist()).toMatchObject({ phase: 'idle', heldFor: null });
  });

  // Seen live: "Buffs: 3 up, next in 18 min" with 10 buffs still to cast, while corpses went first (2026-12-26).
  it('buffs due and waiting for a corpse read as still to cast, not as done', async () => {
    const t = setup();
    expect(t.vm.decide(t.profile as never, t.profile.settings!, { combat: true, buffing: false, idle: false })).toBeNull();
    expect(t.vm.buffAssist()).toMatchObject({ phase: 'idle', up: 0, toCast: FOUR.length });
    expect(assistStatusLines(t.vm.buffAssist(), null)).toEqual([`Buffs: 0 up, ${FOUR.length} to cast`]);
  });

  it('what lands comes off what is left to cast at once, and with none left the line names the next one', async () => {
    const t = setup();
    for (let i = 0; i < 6 && !casts().length; i++) await t.doStep();
    expect(casts()).toHaveLength(1);
    expect(t.vm.buffAssist().toCast).toBe(FOUR.length - 1);
    await t.drive(20);
    expect(t.vm.buffAssist()).toMatchObject({ phase: 'idle', up: FOUR.length, toCast: 0 });
    expect(assistStatusLines(t.vm.buffAssist(), null)[0]).toMatch(/^Buffs: 4 up, next in \d+ min$/);
  });

  it('the engine answers null while the setting is off', () => {
    const t = setup({ settings: { EnableBuffing: true } });
    api.routine.start(t.profile);
    expect(api.routine.buffAssist()).toBeNull();
  });

  describe('a buff that is due with the sword in hand and not with the wand', () => {
    const decisions = async (t: ReturnType<typeof setup>, n: number) => { for (let i = 0; i < n; i++) await t.doStep(); };
    const pair = [w(WAND), w(SWORD)];
    /** The sword set gives the skill for level 7; with the wand only level 6 can be cast. */
    const lower = { spells: [MIGHT6, MIGHT7], skill: 400, wandSkill: 270 };

    it('the wand carries the buff itself: yours is cast beside it and stays when the wand leaves', async () => {
      const t = setup({ spells: [STRENGTH], wandGrants: STRENGTH });
      await decisions(t, 30);
      expect(casts()).toEqual([STRENGTH]);
      expect(wields()).toEqual(pair);
      host.t += 40 * 60_000;
      await decisions(t, 5);
      expect(wields()).toEqual(pair);
      expect(t.vm.buffAssist().up).toBe(1);
      // Stripped: with the sword in hand nothing is on you, and nothing counts as up.
      host.buffs = [];
      await t.doStep();
      expect(t.vm.buffAssist().up).toBe(0);
    });

    it('the sword set gives a higher level: the lower one lands once, and is renewed when 600 s are left', async () => {
      const t = setup(lower);
      await decisions(t, 30);
      expect(casts()).toEqual([MIGHT6]);
      expect(wields()).toEqual(pair);
      host.t += 11 * 60_000;
      host.buffs[0].remaining = 1800 - 660;
      await decisions(t, 5);
      expect(wields()).toEqual(pair);
      expect(t.vm.buffAssist()).toMatchObject({ up: 1, phase: 'idle' });
      host.t += 541_000;
      host.buffs[0].remaining = 599;
      await decisions(t, 20);
      expect(casts()).toEqual([MIGHT6, MIGHT6]);
      expect(wields()).toEqual([...pair, ...pair]);
    });

    it('a covered buff that is stripped (a death, a dispel) brings the caster out again at once', async () => {
      const t = setup(lower);
      await decisions(t, 30);
      host.buffs = [];
      await decisions(t, 30);
      expect(casts()).toEqual([MIGHT6, MIGHT6]);
    });

    it('with a monster in range the lower level is renewed at 300 s, not before', async () => {
      const t = setup(lower);
      await decisions(t, 30);
      t.drudge(15);
      host.t += 1300_000;
      host.buffs[0].remaining = 500;
      await decisions(t, 5);
      expect(wields()).toEqual(pair);
      host.t += 201_000;
      host.buffs[0].remaining = 299;
      await decisions(t, 8);
      expect(casts()).toEqual([MIGHT6, MIGHT6]);
    });

    it('the wand can cast nothing of it: one pair in 10 minutes whatever the cause', async () => {
      const t = setup({ spells: [STRENGTH], skill: 400, wandSkill: 10 });
      await decisions(t, 30);
      expect(wields()).toEqual(pair);
      host.t += 9 * 60_000;
      await decisions(t, 30);
      expect(wields()).toEqual(pair);
      host.t += 61_000;
      await decisions(t, 30);
      expect(wields()).toEqual([...pair, ...pair]);
    });
  });

  describe('a wield that lands nothing', () => {
    const decisions = async (t: ReturnType<typeof setup>, n: number) => { for (let i = 0; i < n; i++) await t.doStep(); };
    const pair = [w(WAND), w(SWORD)];
    const left = (id: number, seconds: number) => { host.buffs.find((b) => b.spellId === id)!.remaining = seconds; };

    it('bars only the buffs it was for: another that falls due still brings the wand out', async () => {
      const t = setup({ spells: [STRENGTH, QUICK], left: { [QUICK]: 800 } });
      fizzles.add(STRENGTH);
      await decisions(t, 12);
      expect(wields()).toEqual(pair);
      host.t += 70_000;
      await decisions(t, 6);
      expect(wields()).toEqual(pair);
      expect(t.vm.buffAssist()).toMatchObject({ phase: 'held', heldFor: 'retry' });
      left(QUICK, 200);
      await decisions(t, 12);
      expect(casts()).toContain(QUICK);
    });

    it('two of them in 10 minutes: everything waits until 10 minutes after the first', async () => {
      const t = setup({ spells: [STRENGTH, QUICK, ACID], left: { [QUICK]: 800, [ACID]: 800 } });
      fizzle = true;
      const first = host.t;
      await decisions(t, 12);
      host.t += 120_000;
      left(QUICK, 200);
      await decisions(t, 16);
      expect(wields()).toEqual([...pair, ...pair]);
      host.t += 120_000;
      left(ACID, 200);
      await decisions(t, 16);
      expect(wields()).toEqual([...pair, ...pair]);
      expect(t.vm.buffAssist()).toMatchObject({ phase: 'held', heldFor: 'retry' });
      host.t = first + 10 * 60_000 + 5000;
      await decisions(t, 20);
      expect(wields()).toEqual([...pair, ...pair, ...pair]);
    });

    it('a new run clears the bar', async () => {
      const t = setup({ spells: [STRENGTH], skill: 400, wandSkill: 10 });
      await decisions(t, 12);
      expect(wields()).toEqual(pair);
      t.vm.newBuffRun();
      await decisions(t, 12);
      expect(wields()).toEqual([...pair, ...pair]);
    });

    it('a new run forgets what the wand covered', async () => {
      const t = setup({ spells: [MIGHT6, MIGHT7], skill: 400, wandSkill: 270 });
      await decisions(t, 30);
      expect(wields()).toEqual(pair);
      t.vm.newBuffRun();
      await decisions(t, 12);
      expect(wields()).toEqual([...pair, ...pair]);
    });

    it('a new run forgets the lengthened rests', async () => {
      const t = setup({ spells: [STRENGTH], has: [WAND], worn: [WAND] });
      host.me.combatMode = 'magic';
      fizzle = true;
      await decisions(t, 6);
      host.t += 61_000;
      await decisions(t, 6);
      expect(casts()).toHaveLength(6);
      t.vm.newBuffRun();
      await decisions(t, 6);
      expect(casts()).toHaveLength(9);
    });
  });

  // Owner, 2027-01-01: 10 minutes or less is recast out of a fight, 5 minutes or less whatever the character is doing.
  describe('a buff under 5 minutes left is recast whatever is going on', () => {
    const hit = () => api.pushChat('Drudge Skulker hits you for 3 points of bludgeoning damage!', 0x15);
    /** `n` decisions with the Drudge hitting you before each. */
    const underFire = async (t: ReturnType<typeof setup>, n: number) => { for (let i = 0; i < n; i++) { hit(); await t.doStep(); } };
    const until = async (t: ReturnType<typeof setup>, done: () => boolean) => { for (let i = 0; i < 20 && !done(); i++) await underFire(t, 1); expect(done()).toBe(true); };

    it('299 s left with a monster attacking: one round of all under 10 minutes, the weapon back, the attack again', async () => {
      const t = setup({ left: EDGES });
      await t.attacked();
      await underFire(t, 1);
      expect(t.vm.buffAssist()).toMatchObject({ phase: 'casting', heldFor: null });
      expect(line(t)).not.toMatch(/fight/);
      await underFire(t, 12);
      expect(casts()).toEqual(sorted([STRENGTH, QUICK, BLOOD]));
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      const attack = host.sent.findIndex((x) => x.startsWith('attack '));
      expect(attack).toBeGreaterThan(host.sent.indexOf(w(SWORD)));
    });

    it('301 s left with a monster attacking: nothing is cast, in Monster Range or out of it', async () => {
      for (const range of [30, 1]) {
        const t = setup({ left: CALM_EDGES, range });
        await t.attacked();
        await underFire(t, 5);
        expect(casts(), `range ${range}`).toEqual([]);
        expect(wields(), `range ${range}`).toEqual([]);
      }
    });

    it('attacked in the middle of a round with such buffs left: the round is not cut', async () => {
      const t = setup();
      for (let i = 0; i < 5 && !casts().length; i++) await t.doStep();
      await t.attacked();
      await underFire(t, 12);
      expect(casts()).toEqual(sorted(FOUR));
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
    });

    it('a round begun in a lull, one of its buffs reaching 5 minutes midway: not cut from then on', async () => {
      const t = setup({ left: CALM });
      for (let i = 0; i < 5 && !casts().length; i++) await t.doStep();
      for (const b of host.buffs) if (b.remaining < 600) b.remaining = 299;
      await t.doStep();
      await t.attacked();
      await underFire(t, 12);
      expect(casts()).toEqual(sorted(FOUR));
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
    });

    it('a level just learned waits for the lull while the lower one has 20 minutes, and not with under 5', async () => {
      const t = setup({ spells: [STRENGTH, MIGHT6], skill: 300, left: { [STRENGTH]: 1200 } });
      await t.attacked();
      await underFire(t, 4);
      expect(casts()).toEqual([]);
      expect(wields()).toEqual([]);
      expect(t.vm.buffAssist()).toMatchObject({ phase: 'held', heldFor: 'fight' });
      host.buffs[0]!.remaining = 299;
      await until(t, () => casts().length > 0);
      expect(casts()).toEqual([MIGHT6]);
    });

    it('the same for a buff on an item: a lower level on the armor is not read as missing', async () => {
      const t = setup({ spells: [BANE1], skill: 300, has: [SWORD, WAND, COAT], worn: [SWORD, COAT] });
      const send = host.cast!;
      host.cast = (sid, target) => {
        if (sid !== BANE1 && sid !== BANE6) return send(sid, target);
        host.sent.push(`cast ${sid}`);
        api.pushChat(`You cast ${TABLE.get(sid)!.name} on Leather Coat`, 7);
        return true;
      };
      await t.drive(8);
      expect(casts()).toEqual([BANE1]);
      // A new run: what the wand was seen to cover is forgotten, so only the armor says the family is up.
      t.vm.newBuffRun();
      const known = host.spells;
      host.spells = () => [...known(), { id: BANE6, name: 'Etch Ward 6', school: 'Item', level: 6, category: 162, power: 250, duration: 1800, self: false, buff: true, targetType: 0x2 }];
      host.sent.length = 0;
      await t.attacked();
      await underFire(t, 4);
      expect(casts()).toEqual([]);
      expect(wields()).toEqual([]);
      // 200 s left of the low one (the item timers go by the wall clock).
      vi.setSystemTime(Date.now() + 1_600_000);
      host.t += 1_600_000;
      await until(t, () => casts().length > 0);
      expect(casts()).toEqual([BANE6]);
    });

    it('no mana for it: the fight goes on and the wand stays away', async () => {
      cost = 20;
      host.me.mana.current = 5;
      const t = setup();
      await t.attacked();
      await underFire(t, 6);
      expect(wields()).toEqual([]);
      expect(attacksSent()).toBeGreaterThan(0);
      expect(line(t)).toBe('Buffs: waiting for mana');
    });

    it('mana gone before the first cast: that wield is not held against the buffs once the mana is back', async () => {
      const t = setup();
      await t.attacked();
      await underFire(t, 1); // the wand
      expect(wields()).toEqual([w(WAND)]);
      cost = 20;
      host.me.mana.current = 5;
      await underFire(t, 2);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      expect(casts()).toEqual([]);
      const left = host.t;
      host.me.mana.current = 100;
      while (host.t < left + 70_000) { await underFire(t, 1); host.t += 2000; }
      expect(casts().length).toBeGreaterThan(0);
    });

    it('mana that runs out every time the wand comes out: at most one pair a minute', async () => {
      cost = 20;
      const t = setup();
      const wield = host.wield;
      host.wield = (g) => { host.me.mana.current = g === WAND ? 5 : 100; return wield(g); };
      host.me.mana.current = 100;
      await t.attacked();
      const end = host.t + 10 * 60_000;
      while (host.t < end) { await underFire(t, 1); host.t += 2000; }
      expect(casts()).toEqual([]);
      // Taken up again each minute (the bar above is what bounds it), and no oftener.
      expect(wields().length).toBeGreaterThanOrEqual(12);
      expect(wields().length).toBeLessThanOrEqual(22);
    });

    it('a wand that can cast none of it: one pair, attacked or not, and the line does not blame the fight', async () => {
      const t = setup({ spells: [STRENGTH], skill: 400, wandSkill: 10 });
      await t.attacked();
      await underFire(t, 20);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      expect(t.vm.buffAssist()).toMatchObject({ phase: 'held', heldFor: 'retry' });
    });

    it('out of mana midway in a fight: the round is left at once, and not taken up again for a minute', async () => {
      const t = setup();
      await t.attacked();
      await until(t, () => casts().length > 0);
      cost = 20;
      host.me.mana.current = 5;
      await underFire(t, 2);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      expect(casts()).toHaveLength(1);
      const left = host.t;
      host.me.mana.current = 100;
      while (host.t < left + 50_000) { await underFire(t, 1); host.t += 2000; }
      expect(wields()).toHaveLength(2);
      host.t = left + 61_000;
      await underFire(t, 12);
      expect(casts()).toEqual(sorted(FOUR));
      expect(wields()).toHaveLength(4);
    });

    it('monsters for an hour on end, 30 minute buffs: none runs out, and the fight goes on between the rounds', async () => {
      const t = setup({ left: Object.fromEntries(FOUR.map((id) => [id, 1800])) });
      // A wield ends the server's attack, so the next order goes out anew.
      const wield = host.wield;
      host.wield = (g) => { host.pending = false; return wield(g); };
      await t.attacked();
      const end = host.t + 60 * 60_000;
      let at = host.t;
      let least = Infinity;
      let putBack = 0;
      while (host.t < end) {
        hit();
        if ((await t.doStep())?.startsWith('buff: round over: ')) putBack++;
        host.t += 5000;
        for (const b of host.buffs) b.remaining -= (host.t - at) / 1000;
        at = host.t;
        least = Math.min(least, ...host.buffs.map((b) => b.remaining));
      }
      expect(least).toBeGreaterThan(240);
      expect(casts().length).toBeGreaterThanOrEqual(2 * FOUR.length);
      // Two rounds, each ended by its own put-back step (the attack here would take the sword up by itself).
      expect(putBack).toBe(2);
      expect(wields()).toEqual([w(WAND), w(SWORD), w(WAND), w(SWORD)]);
      // Attacks before the first round, between the two and after the last.
      const between: string[][] = [[]];
      let out = false;
      for (const x of host.sent) {
        if (x === w(WAND)) out = true;
        else if (x === w(SWORD)) { out = false; between.push([]); } else if (!out) between.at(-1)!.push(x);
      }
      expect(between.map((b) => b.some((x) => x.startsWith('attack ')))).toEqual([true, true, true]);
    });

    it('a corpse waiting with nothing in range: it goes before the corpse', async () => {
      const t = setup({ left: EDGES });
      t.profile.modules.looting = true;
      t.profile.settings!.EnableLooting = true;
      (api.routine as unknown as { killsToLoot: () => Array<{ name: string; at: number }> }).killsToLoot = () => [{ name: 'Drudge Skulker', at: host.t }];
      api.routine.start(t.profile);
      await tick(20_000);
      expect(casts()).toEqual(sorted([STRENGTH, QUICK, BLOOD]));
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
    });

    it('nothing stays pressing once the round is over: 5 to 10 minutes left waits for the fight again', async () => {
      const t = setup({ left: { [STRENGTH]: 299, [QUICK]: 1800, [BLOOD]: 1800, [ACID]: 1800 }, range: 1 });
      await t.attacked();
      await until(t, () => wields().length === 2);
      for (const b of host.buffs) if (b.spellId === QUICK) b.remaining = 599;
      await underFire(t, 4);
      expect(casts()).toEqual([STRENGTH]);
      expect(wields()).toHaveLength(2);
      expect(t.vm.buffAssist()).toMatchObject({ phase: 'held', heldFor: 'fight' });
    });

    it('buffs off in the call: never, unless a waiting corpse is the only reason', async () => {
      const t = setup();
      await t.attacked();
      const look = (corpseWaits: boolean) => t.vm.decide(t.profile as never, t.profile.settings!, { combat: false, buffing: false, idle: false, corpseWaits });
      expect(look(false)).toBeNull();
      expect(wields()).toEqual([]);
      expect(look(true)?.label).toMatch(/^buff: .*wielding Training Wand/);
    });
  });

  describe('what else holds the buffs', () => {
    const mark = () => api.look({ radius: 60 }).nearby.find((o) => o.guid === DRUDGE);

    it('a monster that cast at you, for 10 s from its last cast and not the minute the mark stays', async () => {
      const t = setup({ left: CALM, range: 10 });
      t.drudge(20);
      await tick(100);
      api.pushChat('Drudge Skulker casts Flame Bolt II on you', 7);
      await tick(5000);
      expect(mark()?.castingAtYou).toBeDefined();
      expect(mark()?.attackingYou).toBeUndefined();
      await t.drive(3);
      expect(wields()).toEqual([]);
      await tick(6000);
      expect(mark()?.castingAtYou).toBeDefined();
      await t.doStep();
      expect(wields()).toEqual([w(WAND)]);
    });

    it('a monster coming at you', async () => {
      const t = setup({ left: CALM, range: 10 });
      t.drudge(20);
      host.objs.get(DRUDGE)!.seeks = { guid: host.me.guid, kind: 'stick' };
      await tick(500);
      expect(mark()?.comingAtYou).toBeDefined();
      expect(mark()?.comingAtYouStuck).toBeFalsy();
      await t.drive(3);
      expect(wields()).toEqual([]);
    });

    it('a Force Buff round with nothing under 5 minutes left waits for the attacker too', async () => {
      const t = setup({ left: CALM });
      await t.attacked();
      t.vm.forceBuff();
      await t.drive(3);
      expect(casts()).toEqual([]);
      expect(wields()).toEqual([]);
    });
  });

  describe('the buffs cast while you walk (buffDueStep)', () => {
    const due = (t: ReturnType<typeof setup>) => t.vm.buffDueStep(t.profile as never, t.profile.settings!);

    // Level 6 known with level 1 still up for 20 minutes: due here, and nothing that cannot wait.
    it('under attack, only what has under 5 minutes left', async () => {
      const t = setup({ spells: [STRENGTH, MIGHT6], skill: 300, left: { [STRENGTH]: 1200 } });
      expect(due(t)).not.toBeNull();
      await t.attacked();
      expect(due(t)).toBeNull();
      host.buffs[0]!.remaining = 299;
      expect(due(t)).not.toBeNull();
    });

    it('the bar over, the status no longer reads held', async () => {
      const t = setup({ spells: [STRENGTH], skill: 400, wandSkill: 10 });
      for (let i = 0; i < 12; i++) await t.doStep();
      expect(due(t)).toBeNull();
      expect(t.vm.buffAssist().phase).toBe('held');
      host.t += 10 * 60_000;
      expect(due(t)).not.toBeNull();
      expect(t.vm.buffAssist().phase).not.toBe('held');
    });

    it('no untrained school', () => {
      expect(due(setup({ spells: [ACID] }))).not.toBeNull();
      expect(due(setup({ spells: [ACID], untrained: ['Life Magic'] }))).toBeNull();
    });
  });

  /** The status line a player reads for the buffs now. */
  const line = (t: ReturnType<typeof setup>) => assistStatusLines(t.vm.buffAssist(), null)[0];

  describe('a round the engine cuts short bars nothing', () => {
    /** A decision with buffs off in the call: an overdue corpse, a server switch, Buff switched off. */
    const cut = async (t: ReturnType<typeof setup>) => {
      const step = t.vm.decide(t.profile as never, t.profile.settings!, { combat: true, buffing: false, idle: false });
      let done = !step;
      void step?.run().then(() => { done = true; });
      for (let i = 0; i < 100 && !done; i++) await tick(100);
    };

    it('buffs off in the call', async () => {
      const t = setup({ spells: [STRENGTH] });
      await t.doStep();
      await cut(t);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      await t.drive(8);
      expect(casts()).toEqual([STRENGTH]);
    });

    it('the assist switched off mid-round, and on again', async () => {
      const t = setup({ spells: [STRENGTH] });
      await t.doStep();
      t.profile.settings!.DreamWeaveBuffAssist = false;
      t.profile.settings!.EnableBuffing = false;
      await t.doStep();
      // The sword taken back meanwhile: the next round needs the wand out again.
      host.wield(SWORD);
      await tick(1000);
      Object.assign(t.profile.settings!, { DreamWeaveBuffAssist: true, EnableBuffing: true });
      await t.drive(8);
      expect(casts()).toEqual([STRENGTH]);
    });
  });

  it('the status line: a fight, idle, and buffs that are not landing', async () => {
    const t = setup({ left: CALM_EDGES, range: 1 });
    await t.attacked();
    await t.doStep();
    expect(line(t)).toBe('Buffs: waiting for the fight to end');
    t.gone();
    await tick(16_000);
    host.buffs = [];
    const idle = setup({ spells: [STRENGTH], left: { [STRENGTH]: 1800 } });
    await idle.doStep();
    expect(line(idle)).toBe('Buffs: 1 up, next in 20 min');
    host.buffs = [];
    const barred = setup({ spells: [STRENGTH], skill: 400, wandSkill: 10 });
    for (let i = 0; i < 12; i++) await barred.doStep();
    expect(barred.vm.buffAssist()).toMatchObject({ phase: 'held', heldFor: 'retry' });
    expect(line(barred)).toBe('Buffs: not landing, trying again later');
  });

  it('the assist switched off mid-round leaves no round under way', async () => {
    const t = setup();
    await t.doStep();
    expect(t.vm.buffRoundUnderWay()).toBe(true);
    t.profile.settings!.DreamWeaveBuffAssist = false;
    await t.doStep();
    expect(t.vm.buffRoundUnderWay()).toBe(false);
  });

  it('a buff that never lands rests 1, 5, then 15 minutes, and 1 again after it lands', async () => {
    const t = setup({ spells: [STRENGTH], has: [WAND], worn: [WAND] });
    host.me.combatMode = 'magic';
    fizzle = true;
    /** Casts sent by up to six decisions now. */
    const burst = async () => { const before = casts().length; for (let i = 0; i < 6; i++) await t.doStep(); return casts().length - before; };
    expect(await burst()).toBe(3);
    for (const rest of [60, 300, 900, 900]) {
      host.t += (rest - 10) * 1000;
      expect(await burst(), `before ${rest} s`).toBe(0);
      host.t += 11_000;
      expect(await burst(), `after ${rest} s`).toBe(3);
    }
    fizzle = false;
    host.t += 901_000;
    expect(await burst()).toBe(1);
    host.buffs = [];
    fizzle = true;
    host.t += 60_000;
    expect(await burst()).toBe(3);
    host.t += 61_000;
    expect(await burst()).toBe(3);
  });

  describe('a round waiting for mana', () => {
    /** A round under way, one buff on, whose next cast the server refuses for mana. */
    const dry = async (t: ReturnType<typeof setup>) => {
      for (let i = 0; i < 6 && !casts().length; i++) await t.doStep();
      expect(casts()).toHaveLength(1);
      cost = 20;
      host.me.mana.current = 5;
      return host.t;
    };
    const until = async (t: ReturnType<typeof setup>, at: number) => { while (host.t < at) await t.doStep(); };
    /** The mana is there when the wand is first brought out, and gone with it in hand. */
    const drainedOnWield = () => {
      cost = 20;
      host.me.mana.current = 30;
      const wield = host.wield;
      let drain = true;
      host.wield = (g) => { if (g === WAND && drain) { drain = false; host.me.mana.current = 5; } return wield(g); };
    };

    it('a monster come into range: after a few seconds the weapon goes back, the fight goes on, and the wand stays away', async () => {
      const t = setup();
      const from = await dry(t);
      t.drudge(15);
      await t.doStep();
      expect(wields()).toEqual([w(WAND)]);
      await until(t, from + 9000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      // The range is the weapon's again and the monster outside it: the wand does not come back out for the same wait.
      t.profile.settings!.AttackDistance = 3;
      await until(t, from + 40_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      expect(t.vm.buffAssist()).toMatchObject({ phase: 'held', heldFor: 'mana' });
      expect(line(t)).toBe('Buffs: waiting for mana');
    });

    /** Each spell costs its own baseMana; Stamina to Mana turns half the stamina into mana. Call after setup. */
    const priced = () => {
      host.cast = (sid) => {
        const s = TABLE.get(sid)!;
        host.sent.push(`cast ${sid}`);
        if (host.me.mana.current < s.baseMana) { api.pushChat("You don't have enough Mana to cast this spell.", 0); return true; }
        host.me.mana.current -= s.baseMana;
        api.pushChat(`You cast ${s.name} on yourself`, 7);
        if (sid === STAM) {
          const moved = Math.round(host.me.stamina.current / 2);
          host.me.stamina.current -= moved;
          host.me.mana.current = Math.min(host.me.mana.max, host.me.mana.current + Math.round(moved * 0.9));
        } else if (sid === HEAL) host.me.health.current = host.me.health.max;
        else host.buffs = [...host.buffs.filter((b) => b.spellId !== sid), { spellId: sid, name: s.name, remaining: s.duration }];
        return true;
      };
    };
    const up = () => sorted(host.buffs.map((b) => b.spellId!));
    const wandsOut = () => wields().filter((x) => x === w(WAND)).length;

    it('refused with less mana than it costs: the buff is not held to more than its cost', async () => {
      TABLE.get(QUICK)!.baseMana = 70;
      try {
        const t = setup({ spells: [STRENGTH, QUICK] });
        host.me.mana.max = 200;
        host.me.mana.current = 80;
        priced();
        const from = host.t;
        await until(t, from + 45_000);
        // Sent with 60 in the bar and the wand in hand, refused, then the round left.
        expect(casts()).toEqual([STRENGTH, QUICK]);
        expect(wields()).toEqual([w(WAND), w(SWORD)]);
        host.me.mana.current = 75;
        // Past the minute the buff rests after its ten waits with the wand out.
        await until(t, from + 150_000);
        expect(up()).toEqual([STRENGTH, QUICK]);
      } finally { TABLE.get(QUICK)!.baseMana = 20; }
    });

    it('mana short of every buff and a Stamina to Mana to refill it with: the caster comes out, refills and buffs', async () => {
      const t = setup({ spells: [...FOUR, STAM] });
      host.me.mana.max = 100;
      host.me.mana.current = 5;
      host.me.stamina.current = host.me.stamina.max = 200;
      priced();
      await t.drive(20);
      expect(casts()).toContain(STAM);
      expect(up()).toEqual(sorted(FOUR));
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
    });

    it('the same with too little stamina for the refill: the caster stays away', async () => {
      const t = setup({ spells: [...FOUR, STAM] });
      host.me.mana.max = 100;
      host.me.mana.current = 5;
      host.me.stamina.current = 1;
      priced();
      await t.drive(20);
      expect(wields()).toEqual([]);
      expect(line(t)).toBe('Buffs: waiting for mana');
    });

    it('a heal due first neither brings the caster out by itself nor hides the refill', async () => {
      const t = setup({ spells: [...FOUR, STAM, HEAL] });
      host.me.mana.max = 100;
      host.me.mana.current = 5;
      host.me.health.current = 5;
      host.me.stamina.current = 1;
      priced();
      await t.drive(20);
      expect(wields()).toEqual([]);
      host.me.stamina.current = host.me.stamina.max = 200;
      const from = host.t;
      await until(t, from + 120_000);
      expect(casts()).toContain(STAM);
      expect(up()).toEqual(sorted(FOUR));
    });

    it('the refill with a monster in range: it waits out the minute after a dry round, then refills and buffs, one wand a minute', async () => {
      const t = setup({ spells: [...FOUR, STAM] });
      host.me.mana.max = 100;
      host.me.mana.current = 25;
      host.me.stamina.current = 1;
      priced();
      t.drudge(15);
      const from = host.t;
      // One buff, then nothing to cast the next with and no stamina to refill from: left after the patience.
      await until(t, from + 12_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      const left = host.t;
      // Stamina to refill from, and mana for one buff: still no wand before the minute is over.
      host.me.stamina.current = host.me.stamina.max;
      host.me.mana.current = 30;
      await until(t, left + 45_000);
      expect(wandsOut()).toBe(1);
      await until(t, left + 100_000);
      expect(wandsOut()).toBe(2);
      expect(casts()).toContain(STAM);
      expect(up()).toEqual(sorted(FOUR));
    });

    it('the refill stops once a cast would give back less than it costs, and the buffs go on', async () => {
      TABLE.get(STAM)!.baseMana = 10;
      try {
        // 100 stamina at a cost of 10: casts giving 45, 23 and 12, and a fourth would give 5.
        const t = setup({ spells: [STRENGTH, QUICK, BLOOD, STAM] });
        host.me.mana.max = 400;
        host.me.mana.current = 20;
        host.me.stamina.current = host.me.stamina.max = 100;
        priced();
        await t.drive(20);
        expect(casts()).toEqual([STRENGTH, BLOOD, QUICK, STAM, STAM, STAM].sort((a, b) => a - b));
        expect(up()).toEqual(sorted([STRENGTH, QUICK, BLOOD]));
      } finally { TABLE.get(STAM)!.baseMana = 0; }
    });

    it('mana for the buff and stamina too low to be worth it: the buff lands and no Stamina to Mana is cast', async () => {
      TABLE.get(STAM)!.baseMana = 10;
      TABLE.get(STRENGTH)!.baseMana = 10;
      try {
        const t = setup({ spells: [STRENGTH, STAM] });
        host.me.mana.max = 100;
        host.me.mana.current = 11;
        host.me.stamina.current = 2;
        priced();
        await t.drive(8);
        expect(casts()).toEqual([STRENGTH]);
        expect(up()).toEqual([STRENGTH]);
      } finally { TABLE.get(STAM)!.baseMana = 0; TABLE.get(STRENGTH)!.baseMana = 20; }
    });

    it('a refill the mana does not pay for brings no wand, monsters in bouts; once regeneration pays it, it refills and buffs', async () => {
      TABLE.get(STAM)!.baseMana = 15;
      try {
        const t = setup({ spells: [...FOUR, STAM] });
        priced();
        // "Get Mana at" is 50%: one refill with the stamina full takes the mana past it.
        host.me.mana.max = 60;
        host.me.mana.current = 5;
        const wield = host.wield;
        const wands: number[] = [];
        host.wield = (g) => { host.pending = false; if (g === WAND) wands.push(host.me.mana.current); return wield(g); };
        api.routine.start(t.profile);
        const start = host.t;
        let regen = start;
        let bout = 0;
        /** 5 s of one monster hitting, then 8 s with none; stamina comes back at once, mana a point every 35 s (13 after 5 minutes). */
        const play = async (until: number) => {
          for (let half = Math.round((host.t - start) / 500); host.t < until; half++) {
            const phase = half % 26;
            if (phase === 0) host.add({ guid: DRUDGE + ++bout, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 22 });
            if (phase === 10) host.objs.delete(DRUDGE + bout);
            if (phase < 10 && phase % 2 === 1) api.pushChat('Drudge Skulker hits you for 3 points of bludgeoning damage!', 0x15);
            host.pending = false;
            await tick(500);
            host.me.stamina.current = host.me.stamina.max;
            while (host.t >= regen + 35_000) { regen += 35_000; host.me.mana.current = Math.min(60, host.me.mana.current + 1); }
          }
        };
        await play(start + 5 * 60_000);
        expect(host.me.mana.current).toBeLessThan(15);
        expect(wands).toEqual([]);
        await play(start + 9 * 60_000);
        expect(wands.length).toBeGreaterThan(0);
        expect(Math.min(...wands)).toBeGreaterThanOrEqual(15);
        expect(casts()).toContain(STAM);
        expect(up()).toEqual(sorted(FOUR));
      } finally { TABLE.get(STAM)!.baseMana = 0; }
    });

    it('a monster on you but out of Monster Range while the minute runs: no wand, though the mana covers a buff', async () => {
      const t = setup();
      const from = await dry(t);
      t.drudge(15);
      await until(t, from + 9000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      t.gone();
      const left = host.t;
      t.profile.settings!.AttackDistance = 3;
      t.drudge(5);
      host.me.mana.current = 30;
      for (let i = 0; host.t < left + 45_000; i++) {
        await tick(100);
        if (i % 10 === 0) api.pushChat('Drudge Skulker hits you for 3 points of bludgeoning damage!', 0x15);
        await t.doStep();
      }
      expect(wandsOut()).toBe(1);
    });

    it('a buff that costs more than your maximum mana is tried on a full bar', async () => {
      TABLE.get(QUICK)!.baseMana = 120;
      try {
        const t = setup({ spells: [QUICK] });
        host.me.mana.current = host.me.mana.max = 100;
        await t.drive(8);
        expect(up()).toEqual([QUICK]);
      } finally { TABLE.get(QUICK)!.baseMana = 20; }
    });

    it('and one the server refuses then is said once and rests, with no loop of wields', async () => {
      TABLE.get(QUICK)!.baseMana = 120;
      try {
        const t = setup({ spells: [QUICK] });
        host.me.mana.current = host.me.mana.max = 100;
        priced();
        const from = host.t;
        await until(t, from + 5 * 60_000);
        expect(casts()).toEqual([QUICK]);
        expect(wields()).toEqual([w(WAND), w(SWORD)]);
        expect(line(t)).toBe('Buffs: waiting for mana');
      } finally { TABLE.get(QUICK)!.baseMana = 20; }
    });

    it('the mana covers no due buff: the caster is not brought out, and once it does, it is', async () => {
      // Nothing tried yet and no monster anywhere: only the cost in the spell table says no.
      const t = setup({ spells: [STRENGTH] });
      cost = 20;
      host.me.mana.current = 5;
      await t.drive(4);
      expect(wields()).toEqual([]);
      expect(line(t)).toBe('Buffs: waiting for mana');
      host.me.mana.current = 20;
      await t.drive(8);
      expect(casts()).toEqual([STRENGTH]);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
    });

    // A live run (2027-01-01): 396 max mana, 90 left when every buff was stripped, mana back at 12 a minute, monsters dying and
    // respawning so that for a second or two none was attacking. The wand came out every 20 to 40 s, at 2 or 3 mana too.
    it('10 minutes of it, mana nearly empty and bouts of monsters: one wand a minute at most, and the buffs still come back', async () => {
      const spells = [...FOUR, ...MANY_IDS];
      const costs = spells.map((id) => TABLE.get(id)!.baseMana);
      const cheapest = Math.min(...costs);
      const t = setup({ spells });
      host.cast = (sid) => {
        const s = TABLE.get(sid)!;
        host.sent.push(`cast ${sid}`);
        if (host.me.mana.current < s.baseMana) { api.pushChat("You don't have enough Mana to cast this spell.", 0); return true; }
        host.me.mana.current -= s.baseMana;
        api.pushChat(`You cast ${s.name} on yourself`, 7);
        host.buffs = [...host.buffs.filter((b) => b.spellId !== sid), { spellId: sid, name: s.name, remaining: s.duration }];
        return true;
      };
      const wield = host.wield;
      const wands: Array<{ at: number; mana: number }> = [];
      host.wield = (g) => {
        host.pending = false;
        if (g === WAND) wands.push({ at: host.t, mana: host.me.mana.current });
        return wield(g);
      };
      host.me.mana.max = 396;
      host.me.mana.current = 90;
      // One monster that stands in range and never hits, and one after another that does.
      host.add({ guid: DRUDGE + 100, name: 'Drudge Lurker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 32 });
      api.routine.start(t.profile);
      const start = host.t;
      let regen = start;
      let dryAt = Infinity;
      let upAtDry = 0;
      let bout = 0;
      const attacks = new Array<number>(10).fill(0);
      let counted = 0;
      for (let second = 0; host.t < start + 10 * 60_000; second++) {
        // 9 s of one monster hitting, then 2 s with it dead and the next not there yet.
        const phase = second % 11;
        if (phase === 0) host.add({ guid: DRUDGE + ++bout, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 22 });
        if (phase === 9) host.objs.delete(DRUDGE + bout);
        if (phase > 0 && phase < 9) api.pushChat('Drudge Skulker hits you for 3 points of bludgeoning damage!', 0x15);
        // A swing ends on the server; the next order is the macro's.
        host.pending = false;
        await tick(500);
        while (host.t >= regen + 5000) { regen += 5000; host.me.mana.current = Math.min(396, host.me.mana.current + 1); }
        const minute = Math.min(9, Math.floor((host.t - start) / 60_000));
        const sent = host.sent.filter((x) => x.startsWith('attack ')).length;
        attacks[minute]! += sent - counted;
        counted = sent;
        if (dryAt === Infinity && host.me.mana.current < cheapest) { dryAt = host.t; upAtDry = host.buffs.length; }
      }
      expect(dryAt).toBeLessThan(start + 60_000);
      const after = wands.filter((x) => x.at > dryAt);
      expect(after.length, 'the wand does come out again').toBeGreaterThanOrEqual(3);
      const gaps = after.slice(1).map((x, i) => x.at - after[i]!.at);
      expect(Math.min(...gaps), JSON.stringify(after.map((x) => [Math.round((x.at - start) / 1000), x.mana]))).toBeGreaterThanOrEqual(60_000);
      expect(wands.filter((x) => x.mana < cheapest)).toEqual([]);
      expect(host.buffs.length).toBeGreaterThan(upAtDry + 3);
      expect(attacks.every((n) => n > 0), JSON.stringify(attacks)).toBe(true);
    });

    it('left after the patience, a monster still in range: a buff the mana covers waits out the minute, then goes', async () => {
      const t = setup();
      const from = await dry(t);
      t.drudge(15);
      await until(t, from + 9000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      const left = host.t;
      host.me.mana.current = 30;
      await until(t, left + 45_000);
      expect(wields()).toHaveLength(2);
      await until(t, left + 75_000);
      expect(wields().slice(2, 3)).toEqual([w(WAND)]);
    });

    it('nothing in range: the wait goes on, is given up after 30 s so the run moves on, and is taken up again once the mana covers a buff', async () => {
      const t = setup();
      const from = await dry(t);
      await until(t, from + 20_000);
      expect(wields()).toEqual([w(WAND)]);
      await until(t, from + 45_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      // Nothing to do meanwhile: the route's turn.
      host.sent.length = 0;
      expect(await t.doStep()).toBeNull();
      expect(t.vm.buffAssist().phase).toBe('held');
      await tick(60_000);
      await t.doStep();
      // Not for a buff the mana does not cover, however long it has been.
      expect(wields()).toEqual([]);
      host.me.mana.current = 30;
      await t.doStep();
      expect(wields()).toEqual([w(WAND)]);
    });

    it('mana back during the rest: what is not resting goes out at once, what waited too often after its minute', async () => {
      const t = setup();
      const from = await dry(t);
      await until(t, from + 45_000);
      host.sent.length = 0;
      host.me.mana.current = 30;
      await t.drive(8);
      expect(casts()).toContain(BLOOD);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      await tick(60_000);
      await t.drive(8);
      expect(casts()).toEqual(sorted([QUICK, BLOOD, ACID]));
    });

    it('nothing landed before the mana ran out: no wand while it covers no buff, and at once when it does', async () => {
      const t = setup();
      drainedOnWield();
      const from = host.t;
      await until(t, from + 45_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      await until(t, from + 9 * 60_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      host.me.mana.current = 30;
      await t.drive(8);
      expect(casts().length).toBeGreaterThanOrEqual(4);
      expect(wields()).toEqual([w(WAND), w(SWORD), w(WAND), w(SWORD)]);
    });

    it('mana back after the buffs went to rest, the round not yet left: the wand comes out again at once', async () => {
      const t = setup({ spells: [STRENGTH] });
      drainedOnWield();
      const from = host.t;
      await until(t, from + 60_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      host.me.mana.current = 30;
      await until(t, from + 135_000);
      expect(host.buffs.map((b) => b.spellId)).toEqual([STRENGTH]);
    });

    it('mana back after a monster in range stood between, with nothing due before a fight: the wand comes out again at once', async () => {
      const t = setup({ spells: [STRENGTH, QUICK], left: { [STRENGTH]: 500, [QUICK]: 500 } });
      drainedOnWield();
      const from = host.t;
      await until(t, from + 45_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      t.drudge(15);
      await t.doStep();
      t.gone();
      host.me.mana.current = 30;
      // Past the minute each buff rests after its ten waits.
      await until(t, from + 135_000);
      expect(host.buffs.filter((b) => b.remaining === 1800)).toHaveLength(2);
    });

    it('a server that charges more than baseMana: mana short of the real cost is not mana back, and the wand returns once it is', async () => {
      // 20 is the spell's baseMana; the server asks 50 (a bane's ManaMod per worn piece).
      cost = 50;
      host.me.mana.max = 200;
      host.me.mana.current = 30;
      const t = setup({ spells: [STRENGTH] });
      const from = host.t;
      // Three minutes short of the real cost: one pair, not one a minute.
      await until(t, from + 180_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      host.me.mana.current = 80;
      await until(t, from + 300_000);
      expect(host.buffs.map((b) => b.spellId)).toEqual([STRENGTH]);
    });

    it('refused with a full bar, no amount you have is mana back: one pair, not one a minute', async () => {
      cost = 50;
      host.me.mana.current = host.me.mana.max;
      const t = setup({ spells: [STRENGTH] });
      await until(t, host.t + 5 * 60_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
    });

    /** Mana `current` of `max`. */
    const bar = (current: number, max = host.me.mana.max) => { host.me.mana.max = max; host.me.mana.current = current; };

    it('refused with a full bar, then a higher maximum: cast in the next round', async () => {
      cost = 60;
      bar(50, 50);
      const t = setup({ spells: [STRENGTH] });
      const from = host.t;
      await until(t, from + 45_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      bar(120, 120);
      await until(t, from + 60_000);
      expect(host.buffs.map((b) => b.spellId)).toEqual([STRENGTH]);
    });

    it('refused with a full bar, the maximum unchanged: tried again after 10 minutes and not before', async () => {
      cost = 60;
      bar(50, 50);
      // The wand is the weapon: nothing but the hold keeps the cast back.
      const t = setup({ spells: [STRENGTH], has: [WAND], worn: [WAND] });
      host.me.combatMode = 'magic';
      const from = host.t;
      await until(t, from + 5000);
      expect(casts()).toHaveLength(1);
      await until(t, from + 9.5 * 60_000);
      expect(casts()).toHaveLength(1);
      expect(t.vm.buffAssist()).toMatchObject({ phase: 'held', heldFor: 'mana' });
      await until(t, from + 11 * 60_000);
      expect(casts().length).toBeGreaterThan(1);
    });

    it('a figure capped at the maximum: with a higher maximum, the figure the refusal gave', async () => {
      // Refused at 40 of 50: enough is 40 and the 20 of baseMana, more than the bar holds.
      cost = 65;
      bar(40, 50);
      const t = setup({ spells: [STRENGTH] });
      const from = host.t;
      await until(t, from + 45_000);
      bar(55, 120);
      await until(t, from + 4 * 60_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      bar(70);
      await until(t, from + 6 * 60_000);
      expect(host.buffs.map((b) => b.spellId)).toEqual([STRENGTH]);
    });

    it('a sword set with more maximum mana than the wand: putting it back releases no hold, one wield in 10 minutes', async () => {
      cost = 70;
      bar(100, 100);
      const t = setup({ spells: [STRENGTH], maxMana: { sword: 100, wand: 60 } });
      await until(t, host.t + 9.5 * 60_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
    });

    it('refused short of the maximum, the figure above it: cast once the bar is full', async () => {
      // 90 of 100 and the 20 of baseMana is 110: never held, so the figure is the maximum.
      cost = 95;
      bar(90, 100);
      const t = setup({ spells: [STRENGTH] });
      const from = host.t;
      await until(t, from + 45_000);
      bar(100);
      await until(t, from + 120_000);
      expect(host.buffs.map((b) => b.spellId)).toEqual([STRENGTH]);
    });

    it('a new run forgets the refusals: tried again at once', async () => {
      cost = 60;
      bar(50, 50);
      const t = setup({ spells: [STRENGTH], has: [WAND], worn: [WAND] });
      host.me.combatMode = 'magic';
      await until(t, host.t + 5000);
      expect(casts()).toHaveLength(1);
      t.vm.newBuffRun();
      await t.doStep();
      expect(casts()).toHaveLength(2);
    });

    it('a short dip while the wand is out does not uncount the wield that then lands nothing', async () => {
      const t = setup({ spells: [STRENGTH] });
      const from = host.t;
      cost = 20;
      host.me.mana.current = 5;
      for (let i = 0; i < 6 && !casts().length; i++) await t.doStep();
      // Refused once, seen as short once, then back: every cast after that fizzles.
      await t.doStep();
      host.me.mana.current = 100;
      fizzle = true;
      await until(t, from + 8 * 60_000);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
    });

    it('a cheaper buff that the mana does cover is cast instead of waiting', async () => {
      TABLE.get(QUICK)!.baseMana = 2;
      try {
        const t = setup({ spells: [STRENGTH, QUICK] });
        cost = 20;
        host.cast = ((send) => (sid: number, at: number | null) => { cost = TABLE.get(sid)!.baseMana; return send(sid, at); })(host.cast);
        host.me.mana.current = 5;
        await t.drive(4);
        expect(casts()).toEqual([STRENGTH, QUICK]);
        expect(host.buffs.map((b) => b.spellId)).toEqual([QUICK]);
      } finally { TABLE.get(QUICK)!.baseMana = 20; }
    });
  });

  it('a round under way goes on although a corpse is waiting; one waiting before it begins holds the idle buffs', async () => {
    const t = setup({ left: CALM });
    t.profile.modules.looting = true;
    t.profile.settings!.EnableLooting = true;
    const engine = api.routine as unknown as { killsToLoot: () => Array<{ name: string; at: number }> };
    let corpse = true;
    engine.killsToLoot = () => (corpse ? [{ name: 'Drudge Skulker', at: host.t }] : []);
    api.routine.start(t.profile);
    await tick(5000);
    expect(casts()).toEqual([]);
    expect(wields()).toEqual([]);
    corpse = false;
    for (let i = 0; i < 100 && !casts().length; i++) await tick(100);
    corpse = true;
    await tick(10_000);
    expect(casts()).toEqual(sorted(FOUR));
    expect(wields()).toEqual([w(WAND), w(SWORD)]);
  });

  // The live run of 2026-12-26 (case1-clean): health low, a heal in the client's book that the server's no longer held, and the
  // server answering each cast with a code no client shows. The heal went out twice a second and nothing else ever did.
  describe('a spell the server has forgotten', () => {
    /** The server's book lacks `ids`; the client's list has them until the server's answer takes them out. */
    const forget = (ids: number[]) => {
      let book = host.spells();
      host.spells = () => book;
      (host as unknown as { spellNotKnown: (id: number) => void }).spellNotKnown = (id) => { book = book.filter((s) => s.id !== id); };
      const answer = host.cast.bind(host);
      host.cast = (sid, target) => {
        if (!ids.includes(sid)) return answer(sid, target);
        host.sent.push(`cast ${sid}`);
        api.pushUseDone(0x3fc, 'MagicInvalidSpellType', 'Invalid spell type for this action.');
        return true;
      };
    };

    it('a heal: tried once, and the buffs go up', async () => {
      const t = setup({ spells: [...FOUR, HEAL] });
      forget([HEAL]);
      host.me.health.current = Math.round(host.me.health.max / 10);
      await t.drive(30);
      expect(casts()).toEqual(sorted([...FOUR, HEAL]));
      expect(wields().at(-1)).toBe(w(SWORD));
    });

    it('every buff: each tried once, and the weapon comes back', async () => {
      const t = setup();
      forget(FOUR);
      await t.drive(30);
      expect(casts()).toEqual(sorted(FOUR));
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
    });
  });

  describe('a heal refused again and again', () => {
    /** `moved` and `movedFizzle`: ACE's two endings of a cast broken by movement (Player_Magic DoCastSpell_Inner, FailCast). */
    type Answer = 'refused' | 'mana' | 'fizzle' | 'lands' | 'busy' | 'air' | 'moved' | 'movedFizzle';
    /** Health low, a wand in hand, magic mode; each heal answered in turn, the last answer from then on. */
    const hurt = (o: Setup, ...answers: Answer[]) => {
      const t = setup({ has: [WAND], worn: [WAND], ...o });
      host.me.combatMode = 'magic';
      host.me.health.current = Math.round(host.me.health.max / 10);
      const buff = host.cast.bind(host);
      let n = 0;
      host.cast = (sid, target) => {
        if (sid !== HEAL && sid !== HEAL_STRONG) return buff(sid, target);
        host.sent.push(`cast ${sid}`);
        const a = answers[Math.min(n++, answers.length - 1)];
        if (a === 'moved' || a === 'movedFizzle') api.pushChat('Your movement disrupted spell casting!', 7);
        if (a === 'refused') api.pushUseDone(0x40a, 'YouAreUnpreparedToCastASpell', 'You are unprepared to cast a spell');
        else if (a === 'mana') api.pushUseDone(0x401, 'YouDontHaveEnoughManaToCast', "You don't have enough Mana to cast this spell.");
        else if (a === 'busy') api.pushUseDone(0x1d, 'YoureTooBusy', "You're too busy!");
        else if (a === 'air') api.pushUseDone(0x4eb, 'YouCantDoThatWhileInTheAir', "You can't do that while in the air!");
        else if (a === 'movedFizzle') api.pushUseDone(0x402, 'YourSpellFizzled', 'Your spell fizzled.');
        else if (a !== 'moved') api.pushChat(a === 'fizzle' ? 'Your spell fizzled.' : `You cast ${TABLE.get(sid)!.name} on yourself`, 7);
        return true;
      };
      return t;
    };
    const order = () => host.sent.filter((x) => x.startsWith('cast ')).map((x) => Number(x.slice(5)));
    const steps = async (t: ReturnType<typeof setup>, n: number) => { for (let i = 0; i < n; i++) await t.doStep(); };

    it('after 3 refusals it rests 10 s, and the buffs go up meanwhile', async () => {
      const t = hurt({ spells: [STRENGTH, QUICK, ACID, HEAL] }, 'refused');
      await steps(t, 3);
      expect(order()).toEqual([HEAL, HEAL, HEAL]);
      const rested = host.t;
      await steps(t, 3);
      expect(sorted(order().slice(3))).toEqual([STRENGTH, ACID, QUICK]);
      while (host.t < rested + 9_000) await t.doStep();
      expect(order()).toHaveLength(6);
      while (host.t < rested + 10_500) await t.doStep();
      expect(order().slice(6)).toContain(HEAL);
    });

    it('another heal is cast while it rests', async () => {
      const t = hurt({ spells: [HEAL, HEAL_STRONG] }, 'refused', 'refused', 'refused', 'lands');
      await steps(t, 5);
      expect(order()).toEqual([HEAL_STRONG, HEAL_STRONG, HEAL_STRONG, HEAL, HEAL]);
    });

    it('a heal that lands clears the count', async () => {
      const t = hurt({ spells: [STRENGTH, HEAL] }, 'refused', 'refused', 'lands', 'refused', 'refused', 'lands');
      await steps(t, 8);
      expect(order()).toEqual(Array(8).fill(HEAL));
    });

    it('a fizzle is no refusal: tried again as before', async () => {
      const t = hurt({ spells: [STRENGTH, HEAL] }, 'fizzle');
      await steps(t, 8);
      expect(order()).toEqual(Array(8).fill(HEAL));
    });

    /** How many heals are tried in a row before the engine turns to a buff. */
    const healsFirst = async (t: ReturnType<typeof setup>, max = 40): Promise<number> => {
      for (let i = 0; i < max; i++) if (!(await t.doStep())?.startsWith('recharge: ')) return i;
      return max;
    };
    const times = (n: number, a: Answer): Answer[] => Array(n).fill(a);

    it('"You\'re too busy!" passes by itself: 10 in a row rest it, for 3 s', async () => {
      const t = hurt({ spells: [STRENGTH, QUICK, ACID, HEAL] }, 'busy');
      await steps(t, 10);
      expect(order()).toEqual(Array(10).fill(HEAL));
      const rested = host.t;
      while (host.t < rested + 2_500) await t.doStep();
      expect(order().slice(10)).not.toContain(HEAL);
      expect(order().length).toBeGreaterThan(10);
      while (host.t < rested + 3_500) await t.doStep();
      expect(order().slice(10)).toContain(HEAL);
    });

    it.each<[string, Answer]>([['in the air', 'air'], ['broken by movement, the line alone', 'moved'], ['broken by movement, with the fizzle code', 'movedFizzle']])(
      'passes by itself as well: %s', async (_name, a) => {
        expect(await healsFirst(hurt({ spells: [STRENGTH, HEAL] }, a))).toBe(10);
      });

    it('passes by itself as well: the client\'s own wait for the ground, with nothing sent', async () => {
      const t = hurt({ spells: [STRENGTH, HEAL] }, 'lands');
      (host as unknown as { bodyInAir: () => boolean }).bodyInAir = () => true;
      expect(await healsFirst(t)).toBe(10);
      expect(order()).toEqual([]);
    });

    it('a lack of mana lasts: 3 in a row', async () => {
      expect(await healsFirst(hurt({ spells: [STRENGTH, HEAL] }, 'mana'))).toBe(3);
    });

    // One refusal and two of the macro's own waits, which send nothing: 5 mana, and the heal costs 20.
    it.each<[string, Answer[], number]>([['alone', ['mana', 'lands'], 1], ['among other refusals', ['refused', 'refused', 'mana', 'lands'], 3]])(
      'a rest a lack of mana brought on (%s) ends once the mana covers the heal, and not before', async (_name, answers, sent) => {
        const t = hurt({ spells: [HEAL] }, ...answers);
        host.me.mana.current = 5;
        expect(await healsFirst(t)).toBe(3);
        expect(order()).toHaveLength(sent);
        host.me.mana.current = 19;
        expect(await t.doStep()).toBeNull();
        host.me.mana.current = 20;
        expect(await t.doStep()).toMatch(/^recharge: /);
        expect(order()).toHaveLength(sent + 1);
      });

    it.each<[string, Answer[]]>([['lasting ones', times(3, 'refused')], ['passing ones, after one for mana', ['mana', ...times(10, 'busy')]]])(
      'a rest other refusals brought on (%s) does not end with the mana', async (_name, answers) => {
        const t = hurt({ spells: [HEAL] }, ...answers, 'lands');
        host.me.mana.current = 5;
        await t.doStep();
        host.me.mana.current = 25;
        expect(await healsFirst(t)).toBe(answers.length - 1);
        host.me.mana.current = 30;
        expect(await t.doStep()).toBeNull();
        expect(order()).toHaveLength(answers.length);
      });

    it('each kind keeps its own count, and neither clears the other', async () => {
      expect(await healsFirst(hurt({ spells: [STRENGTH, HEAL] }, 'refused', 'busy', 'refused', 'moved', 'refused'))).toBe(5);
    });

    it('nor does a lasting one clear the passing count', async () => {
      expect(await healsFirst(hurt({ spells: [STRENGTH, HEAL] }, ...times(9, 'busy'), 'refused', 'busy'))).toBe(11);
    });

    it('a heal that lands clears both counts', async () => {
      const round: Answer[] = [...times(9, 'busy'), 'refused', 'refused', 'lands'];
      expect(await healsFirst(hurt({ spells: [STRENGTH, HEAL] }, ...round, ...round), 24)).toBe(24);
    });

    it('a new run tries it again at once', async () => {
      const t = hurt({ spells: [HEAL] }, 'refused');
      await steps(t, 5);
      expect(order()).toHaveLength(3);
      t.vm.newBuffRun();
      await t.doStep();
      expect(order()).toHaveLength(4);
    });

    it('with the loot assist alone the limit holds; with neither assist there is none', async () => {
      const loot = hurt({ spells: [HEAL], settings: lootAssistSettings(true) }, 'refused');
      await steps(loot, 6);
      expect(order()).toHaveLength(3);
      host.sent.length = 0;
      const plain = hurt({ spells: [HEAL], settings: {} }, 'refused');
      await steps(plain, 6);
      expect(order()).toHaveLength(6);
    });
  });

  describe('a step that waits on the game', () => {
    /** A cast that is never answered. */
    const silent = () => vi.spyOn(api, 'cast').mockReturnValue(new Promise(() => {}));
    /** The next decision's step, started and not waited for. */
    const start = async (t: ReturnType<typeof setup>) => {
      const step = t.vm.decide(t.profile as never, t.profile.settings!, { combat: true, buffing: true, idle: true })!;
      const out: { label: string; res?: { ok: boolean; message: string } } = { label: step.label };
      void step.run().then((r) => { out.res = r; });
      await tick(100);
      return out;
    };

    it('a cast never answered: the step ends within 10 s, and after its tries the weapon comes back', async () => {
      const t = setup();
      const cast = silent();
      await t.doStep(); // the wield
      await t.doStep(); // magic mode
      const step = await start(t);
      expect(step.label).toMatch(/^buff: /);
      // tick() moves the timers twice (run() does too): 9 s of them, then past the limit.
      await tick(4_500);
      expect(step.res).toBeUndefined();
      await tick(700);
      expect(step.res).toEqual({ ok: false, message: 'no answer in 10 s' });
      await t.drive(60);
      expect(cast.mock.calls.length).toBe(FOUR.length * 3);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
    });

    it('a monster attacking ends the wait at once, counts no try, and the buffs go up after the fight', async () => {
      const t = setup({ left: CALM });
      const cast = silent();
      await t.doStep(); // the wield
      await t.doStep(); // magic mode
      const step = await start(t);
      expect(cast).toHaveBeenCalledTimes(1);
      expect(step.res).toBeUndefined();
      await t.attacked();
      await tick(500);
      expect(step.res).toEqual({ ok: false, message: 'set aside: a fight comes first' });
      await t.drive(3);
      expect(casts()).toEqual([]);
      expect(wields().at(-1)).toBe(w(SWORD));
      cast.mockRestore();
      t.gone();
      await tick(10_000);
      await t.drive(20);
      expect(casts()).toEqual(sorted(FOUR));
    });

    it('with a buff under 5 minutes left, a monster attacking does not end the wait', async () => {
      const t = setup();
      const cast = silent();
      await t.doStep(); // the wield
      await t.doStep(); // magic mode
      const step = await start(t);
      await t.attacked();
      await tick(500);
      expect(step.res).toBeUndefined();
      expect(cast).toHaveBeenCalledTimes(1);
      await tick(5_000);
      expect(step.res).toEqual({ ok: false, message: 'no answer in 10 s' });
    });

    const RETRY_LINE = 'Buffs: not landing, trying again later';
    const look = (t: ReturnType<typeof setup>) => t.vm.decide(t.profile as never, t.profile.settings!, { combat: true, buffing: false, idle: false });

    it('a wield cut by an attacker that lands afterwards is still put back, and nothing wields meanwhile', async () => {
      const t = setup({ left: CALM });
      let busy = true;
      host.busy = () => busy;
      const equip = vi.spyOn(api, 'equip');
      const step = await start(t);
      expect(step.label).toMatch(/wielding Training Wand/);
      await t.attacked();
      await tick(500);
      expect(step.res?.message).toBe('set aside: a fight comes first');
      // While the wield is still waiting the fight goes on: no put-back of a sword already in hand, no second wield.
      for (let i = 0; i < 3; i++) {
        const next = t.vm.decide(t.profile as never, t.profile.settings!, { combat: true, buffing: true, idle: false });
        expect(next?.label).toMatch(/^combat/);
        await tick(200);
      }
      expect(equip).toHaveBeenCalledTimes(1);
      expect(wields()).toEqual([]);
      busy = false; // only now does the client send the wield
      await tick(1_000);
      expect(worn.has(WAND)).toBe(true);
      expect(await t.doStep()).toBe('buff: round over: wielding Practice Sword again');
      expect(worn.has(SWORD)).toBe(true);
      expect(wields()).toEqual([w(WAND), w(SWORD)]);
      expect(t.vm.displacedGear()).toBeNull();
    });

    it('a wield request that never ends does not stop another for good', async () => {
      const t = setup();
      const equip = vi.spyOn(api, 'equip').mockReturnValue(new Promise(() => {}));
      const step = await start(t);
      await tick(6_000);
      expect(step.res?.message).toBe('no answer in 10 s');
      await t.drive(3);
      expect(equip).toHaveBeenCalledTimes(1);
      await tick(60_000);
      await t.drive(1);
      expect(equip).toHaveBeenCalledTimes(2);
    });

    it('buffs due and all resting read as trying again later, not as still to cast', async () => {
      const t = setup({ spells: [STRENGTH] });
      const cast = silent();
      await t.drive(20);
      expect(cast).toHaveBeenCalledTimes(3);
      expect(t.vm.buffAssist()).toMatchObject({ phase: 'held', heldFor: 'retry', toCast: 0 });
      expect(assistStatusLines(t.vm.buffAssist(), null)).toEqual([RETRY_LINE]);
      expect(look(t)).toBeNull();
      expect(assistStatusLines(t.vm.buffAssist(), null)).toEqual([RETRY_LINE]);
    });

    it('with some resting and others castable, only the castable ones are still to cast', async () => {
      const t = setup({ spells: [STRENGTH, QUICK] });
      fizzles.add(STRENGTH);
      await t.drive(20);
      host.buffs = [];
      expect(look(t)).toBeNull();
      expect(t.vm.buffAssist()).toMatchObject({ phase: 'idle', toCast: 1 });
    });

    it('while magic is left out after refused mode changes, the line says trying again later', async () => {
      const t = setup();
      host.setCombatMode = () => {};
      await t.drive(12);
      expect(casts()).toEqual([]);
      expect(assistStatusLines(t.vm.buffAssist(), null)).toEqual([RETRY_LINE]);
    });

    it('a cast cut while it still waits for the client is not sent after all, nor is magic mode', async () => {
      const t = setup({ left: CALM });
      await t.doStep(); // the wield
      await t.doStep(); // magic mode
      let busy = true;
      host.busy = () => busy;
      const step = await start(t);
      expect(step.res).toBeUndefined();
      await t.attacked();
      await tick(500);
      expect(step.res?.message).toBe('set aside: a fight comes first');
      busy = false;
      await tick(1_000);
      expect(casts()).toEqual([]);
      host.me.combatMode = 'melee';
      host.sent.length = 0;
      await api.cast(STRENGTH, 'self', { abort: () => true });
      expect(host.sent).toEqual([]);
    });

    /** The server confirms the dequip after 5 s, and only then does the wand come: `equip` has given up by then (4 s). */
    const slowWand = (lands: boolean) => {
      const real = host.wield;
      host.wield = (g) => {
        if (g !== WAND) return real(g);
        if (lands) setTimeout(() => real(g), 5_000);
        return true;
      };
    };

    it('a wand that lands after equip gave up is still put away: the mace comes back', async () => {
      const t = setup({ left: CALM });
      slowWand(true);
      await t.doStep(); // the wield, unanswered
      expect(worn.has(SWORD)).toBe(true);
      await t.attacked();
      // No put-back of a mace that is in hand, and the fight does not wait.
      expect(t.vm.decide(t.profile as never, t.profile.settings!, { combat: true, buffing: true, idle: false })?.label).toMatch(/^combat/);
      expect(t.vm.displacedGear()).toBeNull();
      await tick(1_000);
      expect(worn.has(WAND)).toBe(true);
      expect(t.vm.displacedGear()).toMatchObject({ weapon: SWORD, caster: WAND });
      expect((t.vm as unknown as { round: { brought: number | null } }).round.brought).toBe(WAND);
      expect(await t.doStep()).toBe('buff: round over: wielding Practice Sword again');
      expect(worn.has(SWORD)).toBe(true);
    });

    it('two wands that land late do not count as wields without an answer', async () => {
      const t = setup({ left: CALM });
      slowWand(true);
      for (let i = 0; i < 2; i++) {
        await t.doStep();
        await t.attacked();
        await tick(1_000);
        expect(await t.doStep()).toBe('buff: round over: wielding Practice Sword again');
        t.gone();
        await tick(10_000);
      }
      expect(await t.doStep()).toMatch(/wielding Training Wand/);
      expect(t.vm.buffAssist().problem).toBeNull();
    });

    it('another weapon taken in hand while the wield is late ends the record at once', async () => {
      const t = setup({ has: [SWORD, WAND, AXE] });
      slowWand(false);
      await t.doStep();
      expect(look(t)).toBeNull();
      worn = new Set([AXE]);
      sync();
      expect(t.vm.displacedGear()).toBeNull();
      worn = new Set([WAND]);
      sync();
      expect(t.vm.displacedGear()).toBeNull();
    });

    it('a wand that never comes leaves the record for 30 s and no longer', async () => {
      const t = setup();
      slowWand(false);
      await t.doStep();
      await tick(31_000);
      expect(t.vm.displacedGear()).toBeNull();
      worn = new Set([WAND]);
      sync();
      expect(t.vm.displacedGear()).toBeNull();
    });

    it('told that casting takes components, with none carried: no caster comes out, and the status counts them', async () => {
      const t = setup();
      host.charges = true;
      (host as unknown as { spellComponents: (id: number) => string[] }).spellComponents = () => ['Lead Scarab'];
      await t.drive(5);
      expect(wields()).toEqual([]);
      expect(casts()).toEqual([]);
      expect(t.vm.buffAssist().skippedForComponents).toBe(FOUR.length);
    });

    it('not told so, with none carried: the buffs go up', async () => {
      const t = setup();
      (host as unknown as { spellComponents: (id: number) => string[] }).spellComponents = () => ['Lead Scarab'];
      await t.drive(20);
      expect(casts()).toEqual(sorted(FOUR));
      expect(t.vm.buffAssist().skippedForComponents).toBe(0);
    });
  });
});
