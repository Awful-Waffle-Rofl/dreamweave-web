/**
 * The buff assist's wand (macro/assist.ts BUFF_ASSIST; docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md,
 * "Buffing"): a due buff brings out a caster the character can use, listed on the Items tab or not, the weapon and offhand
 * come back when the round ends or is interrupted, and magic mode is never asked for with no caster in hand.
 *
 * The spell table is a small synthetic one (names invented, descriptions in the tables' own phrasing), so it runs without
 * DAT files. The host's wield does what ACE and the client do: one weapon or caster in hand, and a caster takes the shield
 * off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { buffAssistSettings } from '../packages/renderer/src/agent/macro/assist.ts';
import { pickBuffWand, type BuffWandItem } from '../packages/renderer/src/agent/macro/buffRound.ts';
import { VtMacro } from '../packages/renderer/src/agent/macro/vtMacro.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const SWORD = 0x50000c11, WAND = 0x50000c12, SHIELD = 0x50000c13, WAND2 = 0x50000c14, COAT = 0x50000c15, BLADE = 0x50000c18, HELM = 0x50000c19, DRUDGE = 0x80005011;
const EM_MELEE = 0x00100000, EM_SHIELD = 0x00200000, EM_HELD = 0x01000000, EM_CHEST = 0x00000200, EM_HEAD = 0x00000001;

const ITEMS: Record<number, { name: string; itemType: number; slot: string; mask: number }> = {
  [SWORD]: { name: 'Practice Sword', itemType: 0x1, slot: 'MeleeWeapon', mask: EM_MELEE },
  [WAND]: { name: 'Training Wand', itemType: 0x8000, slot: 'Held', mask: EM_HELD },
  [SHIELD]: { name: 'Practice Shield', itemType: 0x2, slot: 'Shield', mask: EM_SHIELD },
  [WAND2]: { name: 'Spare Wand', itemType: 0x8000, slot: 'Held', mask: EM_HELD },
  [COAT]: { name: 'Leather Coat', itemType: 0x2, slot: 'ChestArmor', mask: EM_CHEST },
  [HELM]: { name: 'Leather Cap', itemType: 0x2, slot: 'HeadArmor', mask: EM_HEAD },
  [BLADE]: { name: 'Second Sword', itemType: 0x1, slot: 'MeleeWeapon', mask: EM_MELEE },
};

const STRENGTH = 1, BLOOD = 2, HERMETIC = 3, IMPEN = 4, HEAL = 5, DRINKER = 6;
const CREATURE = 4, ITEM = 3, LIFE = 2;
type Row = { name: string; desc: string; category: number; school: number; bitfield: number; power: number; duration: number };
const row = (name: string, category: number, school: number, desc: string): Row => ({ name, desc, category, school, bitfield: 0xc, power: 1, duration: 1800 });
const TABLE = new Map<number, Row>([
  [STRENGTH, row('Might Self 1', 1, CREATURE, "Increases the caster's Strength by 10 points.")],
  [BLOOD, row('Aura of Thirst Self 1', 154, ITEM, "Increases a weapon's damage value by 2 points.")],
  [HERMETIC, row('Aura of Focus Self 1', 195, ITEM, "Increases a magic casting implement's mana conversion bonus by 5%.")],
  [IMPEN, row('Hardening 1', 160, ITEM, "Improves a shield or piece of armor's armor value by 20 points.")],
  [DRINKER, { ...row('Blood Thirst 1', 154, ITEM, "Increases a weapon's damage value by 2 points."), bitfield: 0x4 }],
  [HEAL, { ...row('Mend Self 1', 67, LIFE, "Restores 10-20 points of the caster's Health."), duration: 0 }],
]);

const RECORD = () => ({ int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [] as string[] });

describe('pickBuffWand', () => {
  const wand = (guid: number, over: Partial<BuffWandItem> = {}): BuffWandItem => ({ guid, name: `wand ${guid}`, where: 'main pack', itemType: 0x8000, appraised: true, ...over });
  const none = new Set<number>();

  it('a caster in hand comes first, whatever is preferred', () => {
    const items = [wand(1), wand(2, { where: 'equipped' })];
    expect(pickBuffWand(items, { preferred: 1, refused: none })).toEqual({ wand: items[1] });
  });

  it('then the preferred one, ahead of an earlier carried caster', () => {
    const items = [wand(1), wand(2)];
    expect(pickBuffWand(items, { preferred: 2, refused: none })).toEqual({ wand: items[1] });
  });

  it('then any other carried caster with no unmet requirement, by inventory order', () => {
    const items = [{ guid: 9, name: 'sword', where: 'equipped', itemType: 0x1 }, wand(1), wand(2)];
    expect(pickBuffWand(items, { preferred: null, refused: none })).toEqual({ wand: items[1] });
    expect(pickBuffWand(items, { preferred: 77, refused: none })).toEqual({ wand: items[1] });
  });

  it('a refused caster is never returned: in hand, preferred or carried', () => {
    const items = [wand(1, { where: 'equipped' }), wand(2), wand(3)];
    expect(pickBuffWand(items, { preferred: 2, refused: new Set([1, 2]) })).toEqual({ wand: items[2] });
  });

  it('only refused casters gives null', () => {
    expect(pickBuffWand([wand(1), wand(2)], { preferred: 1, refused: new Set([1, 2]) })).toBeNull();
  });

  it('a caster whose wield requirements are not met is never picked', () => {
    const unmet = { wieldReqs: [{ text: 'War Magic 300', met: false }] };
    const items = [wand(1, unmet), wand(2, { wieldReqs: [{ text: 'War Magic 1', met: true }] })];
    expect(pickBuffWand(items, { preferred: 1, refused: none })).toEqual({ wand: items[1] });
    expect(pickBuffWand([items[0]], { preferred: 1, refused: none })).toBeNull();
  });

  it('an unexamined caster is examined first', () => {
    const items = [wand(1, { appraised: false }), wand(2, { appraised: false })];
    expect(pickBuffWand(items, { preferred: null, refused: none })).toEqual({ examine: [1, 2] });
  });

  it('a caster with no answer to its examination is a last resort: an examined one first, else it', () => {
    const items = [wand(1, { appraised: false }), wand(2)];
    expect(pickBuffWand(items, { preferred: null, refused: none, unanswered: new Set([1]) })).toEqual({ wand: items[1] });
    expect(pickBuffWand([items[0]], { preferred: null, refused: none, unanswered: new Set([1]) })).toEqual({ wand: items[0] });
  });
});

interface Setup {
  /** Carried items. */
  has?: number[];
  /** What is worn at the start. */
  worn?: number[];
  /** The Items tab, by guid. */
  listed?: number[];
  spells?: number[];
  /** Casters not examined yet. */
  unexamined?: number[];
  settings?: Record<string, string | number | boolean>;
}

describe('the buff assist\'s wand', () => {
  let host: FakeHost;
  let api: AgentApi;
  let worn: Set<number>;
  let has: number[];
  const refused = new Set<number>();

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    refused.clear();
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const tick = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const sync = () => {
    host.inv = has.map((guid) => {
      const { slot, mask, ...rest } = ITEMS[guid];
      return worn.has(guid) ? { guid, ...rest, where: 'equipped', slot, mask } : { guid, ...rest, where: 'main pack', fits: slot, validLocations: mask };
    }) as never;
  };

  const setup = (o: Setup = {}) => {
    has = o.has ?? [SWORD, WAND];
    worn = new Set(o.worn ?? [SWORD]);
    sync();
    const spells = o.spells ?? [STRENGTH, BLOOD, HERMETIC];
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: TABLE });
    host.spells = () => spells.map((id) => { const s = TABLE.get(id)!; return { id, name: s.name, school: s.school === CREATURE ? 'Creature' : s.school === LIFE ? 'Life' : 'Item', level: 1, category: s.category, power: s.power, duration: s.duration, self: (s.bitfield & 0x8) !== 0, buff: s.duration > 0, ...((s.bitfield & 0x8) !== 0 ? {} : { targetType: 0x101 }) }; });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [
      { id: 31, name: 'Creature Enchantment', training: 'trained', base: 150, buffed: 150 },
      { id: 32, name: 'Item Enchantment', training: 'trained', base: 150, buffed: 150 },
      { id: 33, name: 'Life Magic', training: 'trained', base: 150, buffed: 150 },
    ];
    for (const g of has) {
      if (!(ITEMS[g].itemType & 0x8000) || o.unexamined?.includes(g)) continue;
      host.appraised.push(g);
      host.appraisalDatas.set(g, RECORD());
    }
    host.wield = (g) => {
      host.sent.push(`wield ${g.toString(16)}`);
      // The client takes the weapon off before the server answers, a refusal included.
      for (const x of [...worn]) if (ITEMS[x].mask & (EM_MELEE | EM_HELD)) worn.delete(x);
      if (refused.has(g)) { sync(); api.pushChat('You are not skilled enough to use that.', 0); return true; }
      if (ITEMS[g].itemType & 0x8000) for (const x of [...worn]) if (ITEMS[x].mask & EM_SHIELD) worn.delete(x);
      worn.add(g);
      sync();
      return true;
    };
    host.wieldAt = (g, mask) => { host.sent.push(`wieldAt ${g.toString(16)} ${mask.toString(16)}`); worn.add(g); sync(); return true; };
    host.placeItem = (g) => { host.sent.push(`unwield ${g.toString(16)}`); worn.delete(g); sync(); return true; };
    // ACE refuses magic mode without a caster wielded.
    host.setCombatMode = (m: string) => {
      host.sent.push(`mode ${m}`);
      if (m === 'magic' && ![...worn].some((g) => ITEMS[g].itemType & 0x8000)) return;
      host.me.combatMode = m as never;
    };
    host.me.combatMode = 'melee';
    host.cast = (sid, t) => {
      host.sent.push(`cast ${sid}`);
      const s = TABLE.get(sid)!;
      if (sid === IMPEN) {
        for (const g of worn) if (ITEMS[g].itemType & 0x6) api.pushChat(`You cast ${s.name} on ${ITEMS[g].name}`, 7);
        return true;
      }
      if (sid === DRINKER) { api.pushChat(`You cast ${s.name} on ${ITEMS[t as number].name}`, 7); return true; }
      api.pushChat(`You cast ${s.name} on yourself`, 7);
      host.buffs = [...host.buffs.filter((b) => b.spellId !== sid), { spellId: sid, name: s.name, remaining: s.duration }];
      return true;
    };
    const data = emptyVtankData();
    data.monsters[0].on = ['A'];
    data.items = (o.listed ?? [SWORD]).map((g) => ({ name: ITEMS[g].name, id: g }));
    const profile: RoutineProfile = {
      name: 'VT', modules: { ...ALL_MODULES_OFF, buffs: true, vitals: true, combat: true, inventory: true },
      initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
      settings: { ...(o.settings ?? buffAssistSettings(true)), AttackDistance: 30 }, vtank: data,
    };
    const vm = new VtMacro(api, () => host.t);
    // Two metres off: a swing is credited only to a monster within reach.
    const drudge = () => host.add({ guid: DRUDGE, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 22 });
    /** One decision, run to its end. */
    const doStep = async () => {
      const near = host.objs.has(DRUDGE);
      const step = vm.decide(profile as never, profile.settings!, { combat: true, buffing: true, idle: !near });
      if (!step) { await tick(100); return null; }
      let done = false;
      const p = step.run().then((r) => { done = true; return r; });
      for (let i = 0; i < 200 && !done; i++) await tick(100);
      expect(done, `${step.label} never ended`).toBe(true);
      await p;
      return step;
    };
    /** Decide until there is nothing left to do (or `n` decisions). */
    const drive = async (n = 30) => { const labels: string[] = []; for (let i = 0; i < n; i++) { const s = await doStep(); if (!s) break; labels.push(s.label); } return labels; };
    return { vm, profile, drudge, doStep, drive };
  };

  const wields = () => host.sent.filter((x) => x.startsWith('wield'));
  const casts = () => host.sent.filter((x) => x.startsWith('cast ')).map((x) => Number(x.slice(5))).sort((a, b) => a - b);
  const w = (g: number) => `wield ${g.toString(16)}`;

  it('a wand not on the Items tab is wielded for a due buff', async () => {
    const t = setup();
    await t.drive();
    expect(wields()[0]).toBe(w(WAND));
    expect(casts()).toEqual([STRENGTH, BLOOD]);
  });

  it('the round over, the sword then the shield are put back, with no monster in sight', async () => {
    const t = setup({ has: [SWORD, SHIELD, WAND], worn: [SWORD, SHIELD] });
    await t.drive();
    expect(casts()).toEqual([STRENGTH, BLOOD]);
    expect(wields()).toEqual([w(WAND), w(SWORD), `wieldAt ${SHIELD.toString(16)} ${EM_SHIELD.toString(16)}`]);
    expect([...worn].sort()).toEqual([SWORD, SHIELD].sort());
    expect(t.vm.displacedGear()).toBeNull();
  });

  it('a shield the wand takes off does not keep armor buffs due (no wand and weapon loop)', async () => {
    const t = setup({ has: [SWORD, SHIELD, WAND, COAT], worn: [SWORD, SHIELD, COAT], spells: [IMPEN] });
    await t.drive(40);
    await tick(3000);
    await t.drive(10);
    expect(casts()).toEqual([IMPEN]);
    expect(wields()).toEqual([w(WAND), w(SWORD), `wieldAt ${SHIELD.toString(16)} ${EM_SHIELD.toString(16)}`]);
  });

  it('attacked mid-round with nothing under 5 minutes: the next step wields the sword, not a cast', async () => {
    const t = setup();
    // Up with 500 s left: due with nothing near, and still waiting for a fight (under 300 s would not, verify-dreamweave-buff-round.ts).
    host.buffs = [STRENGTH, BLOOD, HERMETIC].map((spellId) => ({ spellId, name: TABLE.get(spellId)!.name, remaining: 500 }));
    for (let i = 0; i < 6 && !casts().length; i++) await t.doStep();
    expect(casts()).toHaveLength(1);
    t.drudge();
    // In view for a frame before its swing is read, as a live monster is.
    await tick(100);
    api.pushChat('Drudge Skulker hits you for 3 points of bludgeoning damage!', 0x15);
    host.sent.length = 0;
    const next = await t.doStep();
    expect(next?.label).toMatch(/Practice Sword/);
    expect(host.sent).toEqual([w(SWORD)]);
    // Nor afterwards, while it is on you: the fight.
    for (let i = 0; i < 2; i++) await t.doStep();
    expect(casts()).toEqual([]);
    expect(wields()).toEqual([w(SWORD)]);
    expect(host.sent.some((x) => x.startsWith(`attack ${DRUDGE.toString(16)}`))).toBe(true);
  });

  it('a refused wand is not asked for twice; the next caster is', async () => {
    const t = setup({ has: [SWORD, WAND, WAND2] });
    refused.add(WAND);
    await t.drive();
    expect(casts()).toEqual([STRENGTH, BLOOD]);
    expect(wields()).toEqual([w(WAND), w(WAND2), w(SWORD)]);
    // Past AgentApi's own 60 s hold on a refused wield: still not asked for.
    host.buffs = [];
    await tick(70_000);
    await t.drive();
    expect(wields()).toEqual([w(WAND), w(WAND2), w(SWORD), w(WAND2), w(SWORD)]);
  });

  it('the only wand refused: the weapon it took off is put back, and nothing asks for magic mode again', async () => {
    const t = setup();
    refused.add(WAND);
    await t.drive();
    expect(wields()).toEqual([w(WAND), w(SWORD)]);
    expect(host.sent).not.toContain('mode magic');
    expect(t.vm.buffAssist().problem).toBe('no-wand');
  });

  it('no caster: no step asks for magic mode, buffAssist().problem is no-wand, and the fight step still comes', async () => {
    const t = setup({ has: [SWORD] });
    t.drudge();
    const labels = await t.drive(4);
    expect(host.sent).not.toContain('mode magic');
    expect(t.vm.buffAssist().problem).toBe('no-wand');
    expect(labels.some((l) => l.startsWith('combat: '))).toBe(true);
    expect(host.sent.some((x) => x.startsWith(`attack ${DRUDGE.toString(16)}`))).toBe(true);
  });

  it('a heal due with only an unlisted wand carried: magic mode is not asked for and the fight goes on', async () => {
    const t = setup({ spells: [HEAL] });
    host.me.health.current = 10;
    t.drudge();
    await t.drive(4);
    expect(host.sent).not.toContain('mode magic');
    expect(wields()).toEqual([]);
    expect(host.sent.some((x) => x.startsWith(`attack ${DRUDGE.toString(16)}`))).toBe(true);
  });

  it('a shield alone before the round: the caster comes off and the shield goes back', async () => {
    const t = setup({ has: [SHIELD, WAND], worn: [SHIELD], listed: [] });
    await t.drive();
    expect(host.sent.filter((x) => /^(wield|unwield)/.test(x))).toEqual([w(WAND), `unwield ${WAND.toString(16)}`, `wieldAt ${SHIELD.toString(16)} ${EM_SHIELD.toString(16)}`]);
    expect([...worn]).toEqual([SHIELD]);
    expect(t.vm.displacedGear()).toBeNull();
  });

  it('a put-back the server does not answer waits 5 seconds before it is asked again, holding up nothing', async () => {
    const t = setup();
    for (let i = 0; i < 6 && casts().length < 2; i++) await t.doStep();
    const wield = host.wield;
    host.wield = (g) => { host.sent.push(`wield ${g.toString(16)}`); return true; };
    await t.doStep();
    expect(wields()).toEqual([w(WAND), w(SWORD)]);
    // No step at all meanwhile, so whatever comes below the put-back in the rule list gets its turn.
    expect(await t.doStep()).toBeNull();
    expect(wields()).toEqual([w(WAND), w(SWORD)]);
    expect(t.vm.displacedGear()?.weapon).toBe(SWORD);
    await tick(5000);
    host.wield = wield;
    await t.drive();
    expect(wields()).toEqual([w(WAND), w(SWORD), w(SWORD)]);
    expect(t.vm.displacedGear()).toBeNull();
  });

  it('the wand never adds caster auras: the due list with it in hand equals the one with the sword in hand', async () => {
    // Nothing on the Items tab: only the hand says which weapon the auras go by.
    const t = setup({ listed: [] });
    await t.drive();
    expect(casts()).toEqual([STRENGTH, BLOOD]);
  });

  it('an empty Items tab (a Nav-only run): what was in hand before the round is what is buffed and what is put back', async () => {
    const t = setup({ listed: [] });
    await t.drive();
    expect(casts()).toEqual([STRENGTH, BLOOD]);
    expect(wields()).toEqual([w(WAND), w(SWORD)]);
  });

  it('a wand wielded into an empty hand is the weapon once the round is over: it gets its own auras', async () => {
    const t = setup({ worn: [], listed: [] });
    await t.drive();
    await t.drive();
    expect(casts()).toContain(HERMETIC);
    expect(wields()).toEqual([w(WAND)]);
  });

  it('and in the next run, when the last one was stopped mid-round', async () => {
    const t = setup({ worn: [], listed: [] });
    for (let i = 0; i < 6 && !casts().length; i++) await t.doStep();
    expect(casts()).not.toContain(HERMETIC);
    t.vm.newBuffRun();
    await t.drive();
    expect(casts()).toContain(HERMETIC);
  });

  /** The wand out and one buff cast: the sword is owed. */
  const owing = async (o: Setup = {}) => {
    const t = setup({ has: [SWORD, BLADE, WAND, WAND2], ...o });
    for (let i = 0; i < 6 && !casts().length; i++) await t.doStep();
    expect(t.vm.displacedGear()).toMatchObject({ weapon: SWORD });
    host.sent.length = 0;
    return t;
  };
  /** By hand, with nothing asking in between: what is in hand. */
  const byHand = (g: number) => { for (const x of [...worn]) if (ITEMS[x].mask & (EM_MELEE | EM_HELD)) worn.delete(x); worn.add(g); sync(); };

  it('a war wand taken in hand after a stop is not undone by the next run', async () => {
    const t = await owing();
    byHand(SWORD);
    byHand(WAND2);
    t.vm.newBuffRun();
    host.buffs = [STRENGTH, BLOOD, HERMETIC].map((spellId) => ({ spellId, name: TABLE.get(spellId)!.name, remaining: 3000 }));
    await t.drive();
    expect(wields()).toEqual([]);
    expect([...worn]).toEqual([WAND2]);
    expect(t.vm.displacedGear()).toBeNull();
  });

  it('a weapon chosen by hand mid-round is not undone', async () => {
    const t = await owing();
    byHand(BLADE);
    expect(t.vm.displacedGear()).toBeNull();
    await t.drive();
    expect(wields()).not.toContain(w(SWORD));
  });

  it('armor put on after the round gets its bane', async () => {
    const t = setup({ spells: [IMPEN], has: [SWORD, WAND, COAT, HELM], worn: [SWORD, COAT] });
    await t.drive();
    await t.drive();
    expect(casts()).toEqual([IMPEN]);
    worn.add(HELM);
    sync();
    await t.drive();
    expect(casts()).toEqual([IMPEN, IMPEN]);
  });

  it('another weapon taken in hand after the round gets its spell', async () => {
    // Nothing on the Items tab: the spell goes on what is in hand.
    const t = setup({ spells: [DRINKER], has: [SWORD, BLADE, WAND], listed: [] });
    await t.drive();
    await t.drive();
    expect(casts()).toEqual([DRINKER]);
    byHand(BLADE);
    await t.drive();
    expect(casts()).toEqual([DRINKER, DRINKER]);
  });

  it('a sold or dropped weapon ends the record', async () => {
    const t = await owing();
    has = has.filter((g) => g !== SWORD);
    sync();
    expect(t.vm.displacedGear()).toBeNull();
  });

  it('a busy client does not refuse the wand', async () => {
    const t = setup();
    const send = host.wield;
    let busy = 2;
    host.wield = (g) => { if (busy-- > 0) { host.sent.push(`wield ${g.toString(16)}`); api.pushChat("You're too busy!", 0); return true; } return send(g); };
    await t.drive(3);
    await t.drive();
    expect(casts()).toContain(STRENGTH);
  });

  it('a refused wand is tried again in a new run', async () => {
    refused.add(WAND);
    const t = setup();
    await t.drive();
    expect(casts()).toEqual([]);
    refused.clear();
    // Past the client's own hold on a wield the server turned down, which is not the run's memory of it.
    host.t += 10 * 60_000;
    expect(await t.drive()).toEqual([]);
    t.vm.newBuffRun();
    await t.drive();
    expect(casts()).toContain(STRENGTH);
  });

  it('nothing in hand before the round: the wand stays, displacedGear() is null', async () => {
    const t = setup({ worn: [], listed: [] });
    await t.drive();
    expect(casts()).toEqual([STRENGTH]);
    expect(wields()).toEqual([w(WAND)]);
    expect(t.vm.displacedGear()).toBeNull();
  });

  it('displacedGear() still names the sword after the engine is stopped mid-round and after a new start, until the sword is in hand', async () => {
    const t = setup();
    expect(api.routine.buffAssist()).toBeNull();
    api.routine.start(t.profile);
    for (let i = 0; i < 100 && !casts().length; i++) await tick(100);
    expect(casts().length).toBeGreaterThan(0);
    expect(api.routine.buffAssist()?.phase).toBe('casting');
    api.routine.stop();
    const left = { weapon: SWORD, offhand: null, caster: WAND };
    expect(api.routine.displacedGear()).toEqual(left);
    api.routine.start(t.profile);
    expect(api.routine.displacedGear()).toEqual(left);
    await tick(20_000);
    expect(worn.has(SWORD)).toBe(true);
    expect(api.routine.displacedGear()).toBeNull();
  });

  it('an unexamined wand is examined first, and wielded after 5 seconds without an answer', async () => {
    const t = setup({ unexamined: [WAND] });
    expect(await t.doStep()).toBeNull();
    expect(host.appraiseCalls).toContainEqual({ guid: WAND, quiet: true });
    await tick(2000);
    expect(await t.doStep()).toBeNull();
    expect(t.vm.buffAssist().problem).toBeNull();
    await tick(3000);
    await t.doStep();
    expect(wields()).toEqual([w(WAND)]);
  });

  it('a drop to peace that keeps failing wields a carried wand to clear it, and the sword is still owed', async () => {
    const t = setup();
    host.setCombatMode = (m: string) => { host.sent.push(`mode ${m}`); };
    const step = t.vm.peaceStep(t.profile as never, { ...t.profile.settings!, DropToPeaceModeRetryCount: 1 });
    const p = step!.run();
    await tick(5000);
    expect((await p).message).toContain('Training Wand');
    expect(wields()).toEqual([w(WAND)]);
    expect(t.vm.displacedGear()).toEqual({ weapon: SWORD, offhand: null, caster: WAND });
  });

  it('the setting absent: toMagic wields listed casters only', async () => {
    const off = { EnableBuffing: true };
    const t = setup({ settings: off });
    await t.drive(3);
    expect(wields()).toEqual([]);
    expect(host.sent).toContain('mode magic');
    expect(api.routine.displacedGear()).toBeNull();
    const listed = setup({ settings: off, listed: [SWORD, WAND] });
    host.sent.length = 0;
    await listed.doStep();
    expect(wields()).toEqual([w(WAND)]);
    expect(listed.vm.displacedGear()).toBeNull();
  });
});
