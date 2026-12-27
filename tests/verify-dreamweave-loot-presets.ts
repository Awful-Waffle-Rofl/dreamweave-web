/**
 * DreamWeave auto-play Loot: the Quest Items, Starter and Light presets (docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md,
 * "Presets"), and the listing fields that let a corpse be judged without examining it: an open container's items come
 * with their class id, value, burden and icon underlay where the server's object description carries them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_MODULES_OFF, parseUtlFile, utlToLoot, type LootRule } from '../packages/shared/src/routines/index.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { lootRuleFor, needsExamination } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { lootListingFields, lootListingItem } from '../packages/renderer/src/agent/lootListing.ts';
import { lootAssistSettings } from '../packages/renderer/src/agent/macro/assist.ts';
import { DEFAULT_LOOT_PRESET, LOOT_PRESETS } from '../packages/renderer/src/dreamweave/autoplay/lootPresets.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const RARE = 0x06005b0c;
const HEALER = 0x10000;
const LOCKPICK = 0x20000;

interface Sample {
  name: string; type: string; wcid: number; value: number; burden: number; underlay?: number; flags?: number;
  /** How many the matching rule already counts as carried. */
  held?: number;
  /** The label of the rule that takes it in each preset; null: left on the corpse. */
  starter: string | null; light: string | null; quest: string | null;
}

const IDS = 'DreamWeave currency and tokens';
const all = (label: string | null) => ({ starter: label, light: label, quest: label });
/** What Starter and Light keep and Quest Items does not. */
const both = (label: string | null) => ({ starter: label, light: label, quest: null });
const starterOnly = (label: string) => ({ starter: label, light: null, quest: null });
const questOnly = (label: string) => ({ starter: null, light: null, quest: label });
const dreamWeave = (wcid: number, taken = true): Sample => ({ name: `Thing ${wcid}`, type: 'Misc', wcid, value: 10, burden: 10, ...(taken ? questOnly('DreamWeave quest items') : all(null)) });
const token = (wcid: number, taken = true): Sample => ({ name: `Thing ${wcid}`, type: 'Misc', wcid, value: 10, burden: 10, ...all(taken ? IDS : null) });

const SAMPLES: Sample[] = [
  { name: 'Some Rare', type: 'Gem', wcid: 30000, value: 1, burden: 1, underlay: RARE, ...all('Rares') },
  { name: 'Framed Gem', type: 'Gem', wcid: 30001, value: 1, burden: 1, underlay: 0x06001234, ...both(null) },
  { name: 'Pyreal', type: 'Money', wcid: 273, value: 250, burden: 0, ...both('Pyreals and trade notes') },
  { name: 'Trade Note (100)', type: 'Promissory Note', wcid: 2621, value: 100, burden: 5, ...both('Pyreals and trade notes'), quest: 'Trade notes' },
  // Each class-id range at both ends, and one id outside each end.
  token(1000499, false), token(1000500), token(1000999), token(1001000, false),
  token(1001599, false), token(1001600), token(1001601, false),
  token(1001999, false), token(1002000), token(1002499), token(1002500, false),
  token(1002530, false), token(1002531), token(1002532, false),
  token(1004099, false), token(1004100), token(1004101), token(1004102, false),
  token(1006999, false), token(1007000), token(1007004), token(1007005, false),
  token(1007399, false), token(1007400), token(1007402), token(1007403, false),
  { name: 'Aged Legendary Key', type: 'Key', wcid: 48746, value: 100, burden: 20, ...all('Keys') },
  { name: 'Excellent Lockpick', type: 'Key', wcid: 515, value: 200, burden: 20, flags: LOCKPICK, ...both(null) },
  // A lockpick is left however much it is worth: no later rule takes it.
  { name: 'Gilded Lockpick', type: 'Key', wcid: 516, value: 50000, burden: 20, flags: LOCKPICK, ...both(null) },
  { name: 'Iron Scarab', type: 'Spell Components', wcid: 689, value: 100, burden: 5, ...both('Spell components') },
  { name: 'Prismatic Taper', type: 'Spell Components', wcid: 20631, value: 25, burden: 1, ...both('Spell components') },
  { name: 'Lead Pea', type: 'Spell Components', wcid: 8327, value: 500, burden: 5, ...both('Spell components') },
  { name: 'Powdered Amber', type: 'Spell Components', wcid: 750, value: 5, burden: 5, ...both(null) },
  { name: 'Chorizite Pea', type: 'Misc', wcid: 30002, value: 5, burden: 5, ...both(null) },
  { name: 'Healing Kit', type: 'Misc', wcid: 628, value: 100, burden: 50, flags: HEALER, held: 4, ...both('Healing kits') },
  { name: 'Peerless Healing Kit', type: 'Misc', wcid: 632, value: 5000, burden: 50, flags: HEALER, held: 5, ...both(null) },
  { name: 'Medicated Health Kit', type: 'Misc', wcid: 30003, value: 100, burden: 50, flags: HEALER, ...both('Healing kits') },
  { name: 'Renegade Herbal Kit', type: 'Misc', wcid: 30004, value: 100, burden: 50, flags: HEALER, ...both('Healing kits') },
  // The server flags these two as healers as well.
  { name: 'Medicated Stamina Kit', type: 'Misc', wcid: 30005, value: 100, burden: 50, flags: HEALER, ...both(null) },
  { name: 'Medicated Mana Kit', type: 'Misc', wcid: 30006, value: 100, burden: 50, flags: HEALER, ...both(null) },
  { name: 'Silver Ring', type: 'Jewelry', wcid: 300, value: 2500, burden: 50, ...starterOnly('Worth 2,500 and light') },
  { name: 'Silver Band', type: 'Jewelry', wcid: 300, value: 2499, burden: 50, ...both(null) },
  { name: 'Silver Torc', type: 'Jewelry', wcid: 300, value: 2500, burden: 51, ...both(null) },
  { name: 'Gold Cuirass', type: 'Armor', wcid: 301, value: 10000, burden: 300, ...starterOnly('Worth 10,000') },
  { name: 'Gold Breastplate', type: 'Armor', wcid: 301, value: 9999, burden: 300, ...both(null) },
  { name: 'Gold Hauberk', type: 'Armor', wcid: 301, value: 10000, burden: 301, ...both(null) },
  { name: 'Drudge Charm', type: 'Misc', wcid: 3669, value: 20, burden: 10, ...both(null) },
  // DreamWeave's quest drops, by class id only: each kind of range at both ends, and one id outside.
  dreamWeave(1000047, false), dreamWeave(1000048), dreamWeave(1000049, false),
  dreamWeave(1003232, false), dreamWeave(1003233), dreamWeave(1003240), dreamWeave(1003241, false), dreamWeave(1003242),
  dreamWeave(1006152, false), dreamWeave(1006153), dreamWeave(1006160), dreamWeave(1006161, false),
  dreamWeave(1009287), dreamWeave(1009288, false),
  // Trophies. The two letters are the owner's own example.
  { name: 'Lucky Gold Letter', type: 'Misc', wcid: 45875, value: 0, burden: 10, ...questOnly('Lucky Gold Letter') },
  { name: 'Scarlet Red Letter', type: 'Misc', wcid: 45876, value: 0, burden: 10, ...questOnly('Scarlet Red Letter') },
  { name: 'Shattered Legendary Key', type: 'Misc', wcid: 48908, value: 0, burden: 20, ...questOnly('Shattered Legendary Key') },
  { name: 'Pyreal Mote', type: 'Misc', wcid: 30010, value: 1, burden: 1, ...questOnly('Pyreal motes, slivers, nuggets and bars') },
  { name: 'Barbed Fletching Tool', type: 'Misc', wcid: 30011, value: 1, burden: 10, ...all(null) },
  { name: 'Female Tusker Tusk', type: 'Misc', wcid: 30012, value: 1, burden: 100, held: 9, ...questOnly('Female Tusker Tusk') },
  { name: 'Female Tusker Tusk', type: 'Misc', wcid: 30012, value: 1, burden: 100, held: 10, ...all(null) },
  { name: "Robber Baron Head", type: 'Misc', wcid: 30486, value: 0, burden: 10, ...questOnly('Robber Baron Head') },
  { name: "Barbaric Mukkir Nest-lord's Head", type: 'Misc', wcid: 32925, value: 0, burden: 150, ...questOnly("Barbaric Mukkir Nest-lord's Head") },
  { name: 'Coconut', type: 'Cooking Base', wcid: 22728, value: 7, burden: 30, ...questOnly('Coconut') },
  { name: 'Dark Tusker Paw', type: 'Misc', wcid: 30013, value: 1, burden: 500, ...all(null) },
  { name: 'Olthoi Slayer Carapace', type: 'Misc', wcid: 30014, value: 1, burden: 100, ...questOnly('Olthoi egg orchard trophies') },
  { name: 'Olthoi Carapace', type: 'Misc', wcid: 30015, value: 1, burden: 2400, ...all(null) },
  { name: 'Northern Tumerok Insignia', type: 'Misc', wcid: 30016, value: 1, burden: 150, ...questOnly('Insignia') },
  { name: 'Gold Tumerok Insignia', type: 'Misc', wcid: 30017, value: 1, burden: 150, ...all(null) },
  // One of each boss head: holding one kind does not leave another.
  { name: "Tchk'Tain the Tender's Severed Head", type: 'Misc', wcid: 30018, value: 1, burden: 200, held: 1, ...all(null) },
  { name: "Tch'Keryk the Emissary's Severed Head", type: 'Misc', wcid: 30019, value: 1, burden: 200, held: 0, ...questOnly("Tch'Keryk the Emissary's Severed Head") },
  // The type keeps a rule's word off other things.
  { name: "Rynthid Berserker's Mask", type: 'Armor', wcid: 30020, value: 1, burden: 200, ...questOnly('Rynthid masks') },
  { name: 'Rynthid Something', type: 'Misc', wcid: 30021, value: 1, burden: 200, ...all(null) },
];

/** The label of the rule that takes a sample, as the loot pass decides it: a full Keep-up-to rule and Ignore leave it. */
function taken(rules: LootRule[], s: Sample): string | null {
  const rule = lootRuleFor(rules, {
    name: s.name, type: s.type, wcid: s.wcid, value: s.value, burden: s.burden, descFlags: s.flags ?? 0, iconUnderlayDid: s.underlay ?? 0,
  });
  if (!rule || rule.action === 'ignore') return null;
  if (rule.action === 'keep-up-to' && (s.held ?? 0) >= rule.count!) return null;
  return rule.label!;
}

describe('the loot presets', () => {
  const { quest, starter, light } = LOOT_PRESETS;

  it('are Quest Items (the default, listed first), Starter, and Light, which is Starter without the two value rules', () => {
    expect(Object.keys(LOOT_PRESETS)).toEqual(['quest', 'starter', 'light']);
    expect([quest.label, starter.label, light.label, DEFAULT_LOOT_PRESET]).toEqual(['Quest Items', 'Starter', 'Light', 'quest']);
    expect(starter.rules.slice(0, light.rules.length)).toEqual(light.rules);
    expect(starter.rules.slice(light.rules.length).map((r) => r.label)).toEqual(['Worth 2,500 and light', 'Worth 10,000']);
    expect([...new Set(light.rules.map((r) => r.label))]).toEqual(['Rares', 'Pyreals and trade notes', IDS, 'Lockpicks (left)', 'Keys', 'Spell components', 'Healing kits']);
    for (const r of starter.rules) expect(r.match.unsupported).toBeUndefined();
    expect(light.rules.some((r) => r.match.valueAtLeast !== undefined || r.match.burdenAtMost !== undefined)).toBe(false);
  });

  it('Quest Items keeps nothing for its worth, and every pattern in it reads', () => {
    for (const r of quest.rules) {
      expect(r.match.unsupported, r.label).toBeUndefined();
      expect(r.match.valueAtLeast ?? r.match.burdenAtMost, r.label).toBeUndefined();
      if (r.match.name) expect(() => new RegExp(r.match.name!, 'i'), r.label).not.toThrow();
      // An empty match would take everything.
      expect(Object.keys(r.match).length, r.label).toBeGreaterThan(0);
    }
  });

  it('gives no DreamWeave quest item away by name', () => {
    const labels = new Set(quest.rules.filter((r) => r.match.props?.some((t) => t.kind === 'wcid')).map((r) => r.label));
    expect([...labels]).toEqual([IDS, 'DreamWeave quest items']);
  });

  it('takes each sample by the expected rule', () => {
    const got = SAMPLES.map((s) => ({ name: s.name, quest: taken(quest.rules, s), starter: taken(starter.rules, s), light: taken(light.rules, s) }));
    expect(got).toEqual(SAMPLES.map((s) => ({ name: s.name, quest: s.quest, starter: s.starter, light: s.light })));
  });

  it('judges every sample from its listing: none needs an examination', () => {
    for (const s of SAMPLES) for (const { rules } of [quest, starter]) {
      expect({ name: s.name, ask: needsExamination(rules, { name: s.name, type: s.type, wcid: s.wcid, value: s.value, burden: s.burden, descFlags: s.flags ?? 0, iconUnderlayDid: s.underlay ?? 0 }) })
        .toEqual({ name: s.name, ask: false });
    }
  });
});

describe('what a listing does not give is still examined', () => {
  const rule = (match: LootRule['match']): LootRule[] => [{ action: 'keep', match }];
  const item = { name: 'Thing', type: 'Misc' };

  it('value and burden: asked for only when the listing lacks them, and only when the other tests could pass', () => {
    for (const rules of [rule({ valueAtLeast: 100 }), rule({ valueAtMost: 100 })]) {
      expect(needsExamination(rules, item)).toBe(true);
      expect(needsExamination(rules, { ...item, value: 100 })).toBe(false);
    }
    expect(needsExamination(rule({ burdenAtMost: 50 }), item)).toBe(true);
    expect(needsExamination(rule({ burdenAtMost: 50 }), { ...item, burden: 50 })).toBe(false);
    // The value the listing gives already fails the rule: nothing about the missing burden can change that.
    const two = rule({ valueAtLeast: 100, burdenAtMost: 50 });
    expect(needsExamination(two, { ...item, value: 99 })).toBe(false);
    expect(needsExamination(two, { ...item, value: 100 })).toBe(true);
  });

  it('an icon underlay test (the imported rare rule) reads the listing; 0 is "no underlay"', () => {
    const rares = utlToLoot(parseUtlFile('UTL\r\n1\r\n1\r\nRare\r\n\r\n0;1;12\r\n18\r\n23308\r\n218103850\r\n').rules).value;
    expect(needsExamination(rares, item)).toBe(true);
    expect(needsExamination(rares, { ...item, iconUnderlayDid: 0 })).toBe(false);
    expect(needsExamination(rares, { ...item, iconUnderlayDid: RARE })).toBe(false);
    expect(lootRuleFor(rares, { ...item, iconUnderlayDid: RARE })).not.toBeNull();
    expect(lootRuleFor(rares, { ...item, iconUnderlayDid: 0 })).toBeNull();
    expect(lootRuleFor(rares, item)).toBeNull();
    expect(lootRuleFor(rares, { ...item, props: { did: { 52: RARE } } })).not.toBeNull();
  });

  it('a test only an examination can answer still asks, and an unusable rule never does', () => {
    const full = { ...item, value: 1, burden: 1, iconUnderlayDid: 0 };
    expect(needsExamination(rule({ spellCountAtLeast: 1 }), full)).toBe(true);
    expect(needsExamination(rule({ props: [{ kind: 'int', key: 28, op: 'ge', value: 1 }] }), full)).toBe(true);
    expect(needsExamination(rule({ valueAtLeast: 1, unsupported: 'x' }), item)).toBe(false);
  });
});

describe('what the listing takes from an item\'s object description', () => {
  it('class id, value, burden and underlay; a value or burden of 0 was not sent, so it is not claimed', () => {
    expect(lootListingFields({ weenieClassId: 273, value: 250, burden: 3, iconUnderlayId: RARE })).toEqual({ wcid: 273, value: 250, burden: 3, iconUnderlayDid: RARE });
    // With a description, no underlay means the item has none: the server sends every underlay it has.
    expect(lootListingFields({ weenieClassId: 1, value: 0, burden: 0, iconUnderlayId: 0 })).toEqual({ wcid: 1, iconUnderlayDid: 0 });
    expect(lootListingFields(null)).toEqual({});
  });

  it('one open container item: its own name, effects, stack and type, and its record\'s fields and flags', () => {
    const item = { guid: 0x80000001 | 0, name: 'Healing Kit', uiEffects: 1, stackSize: 3, itemType: 0x80 };
    expect(lootListingItem(item, { weenieClassId: 628, value: 100, burden: 50, iconUnderlayId: RARE, objectDescFlags: HEALER })).toEqual({
      guid: 0x80000001, name: 'Healing Kit', wcid: 628, value: 100, burden: 50, iconUnderlayDid: RARE, uiEffects: 1, stack: 3, itemType: 0x80, objectDescFlags: HEALER,
    });
    // No record yet: nothing is claimed, and unset fields of the item are left out.
    expect(lootListingItem({ guid: 0x80000002, name: 'Thing', uiEffects: 0, stackSize: 0, itemType: 0 }, null)).toEqual({ guid: 0x80000002, name: 'Thing' });
  });
});

describe('the loot pass with the Starter preset', () => {
  const CORPSE = 0x80006001;
  const GUID = 0x80006100;
  afterEach(() => vi.useRealTimers());

  type Listed = { name: string; itemType: number; wcid: number; value?: number; burden?: number; iconUnderlayDid?: number; objectDescFlags?: number };

  async function loot(rules: LootRule[], listed: Listed[], carried: Array<Record<string, unknown>> = []) {
    vi.useFakeTimers();
    const host = new FakeHost();
    const api = new AgentApi(host);
    for (const c of carried) host.inv.push(c as never);
    const items = listed.map((it, i) => ({ guid: GUID + i, ...it }));
    for (const it of items) {
      host.appraisals.set(it.guid, it.name);
      host.appraisalDatas.set(it.guid, { int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    }
    host.pickUp = (g: number) => {
      host.sent.push(`pickup ${g.toString(16)}`);
      host.inv.push({ guid: g, name: items.find((i) => i.guid === g)!.name, where: 'main pack' } as never);
      if (host.container) host.container.items = host.container.items.filter((x) => x.guid !== g);
      return true;
    };
    api.routine.start({
      name: 'p', modules: { ...ALL_MODULES_OFF, looting: true }, initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: rules, buffSets: [], routes: [],
    });
    for (const [k, v] of Object.entries(lootAssistSettings(true))) api.routine.setSetting(k, v);
    host.add({ guid: CORPSE, name: 'Corpse of Drudge', objectDescFlags: 0x2000, x: 80, y: 21 });
    host.container = { guid: CORPSE, items };
    host.target = CORPSE;
    expect(api.routine.lootThis().ok).toBe(true);
    for (let i = 0; i < 200; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    api.routine.stop();
    const took = items.filter((it) => host.sent.includes(`pickup ${it.guid.toString(16)}`)).map((it) => it.name);
    return { examined: new Set(host.appraiseCalls.map((c) => c.guid).filter((g) => g >= GUID)).size, took, left: host.container!.items.length };
  }

  const ORDINARY: Listed[] = ['Drudge Charm', 'Rusty Dagger', 'Cloth Cap', 'Old Rag', 'Cracked Bowl', 'Torch', 'Bread', 'Bent Spoon']
    .map((name, i) => ({ name, itemType: 0x80, wcid: 3000 + i, value: 20, burden: 10, iconUnderlayDid: 0 }));

  it('eight ordinary items with value, burden and underlay in the listing: no examination at all', async () => {
    expect(await loot(LOOT_PRESETS.starter.rules, ORDINARY)).toEqual({ examined: 0, took: [], left: 8 });
  });

  it('the same eight with none of the three: all eight are examined', async () => {
    const bare = ORDINARY.map(({ value: _v, burden: _b, iconUnderlayDid: _u, ...it }) => it);
    expect(await loot(LOOT_PRESETS.starter.rules, bare)).toEqual({ examined: 8, took: [], left: 8 });
  });

  it('a listed value takes an item with no examination', async () => {
    const ring = { name: 'Silver Ring', itemType: 0x8, wcid: 300, value: 2500, burden: 50, iconUnderlayDid: 0 };
    expect(await loot(LOOT_PRESETS.starter.rules, [ring])).toEqual({ examined: 0, took: ['Silver Ring'], left: 0 });
  });

  it('an examination that says no value does not erase the listed one', async () => {
    const rules: LootRule[] = [{ action: 'keep', match: { spellCountAtLeast: 3 } }, { action: 'keep', match: { valueAtLeast: 2500, burdenAtMost: 50 } }];
    const ring = { name: 'Silver Ring', itemType: 0x8, wcid: 300, value: 2500, burden: 50 };
    expect(await loot(rules, [ring])).toEqual({ examined: 1, took: ['Silver Ring'], left: 0 });
  });

  it('healing kits are kept up to 5, counting the ones carried', async () => {
    const kit = { name: 'Healing Kit', itemType: 0x80, wcid: 628, value: 100, burden: 50, iconUnderlayDid: 0, objectDescFlags: HEALER };
    const carried = (n: number) => Array.from({ length: n }, (_, i) => ({ guid: 0x80007000 + i, name: 'Plentiful Healing Kit', where: 'main pack', objectDescFlags: HEALER, wcid: 629 }));
    expect((await loot(LOOT_PRESETS.starter.rules, [kit], carried(4))).took).toEqual(['Healing Kit']);
    expect((await loot(LOOT_PRESETS.starter.rules, [kit], carried(5))).took).toEqual([]);
  });

  it('Quest Items: ten of one tusk or pincer do not leave another kind; an eleventh of the same is left', async () => {
    const thing = (name: string, wcid: number): Listed => ({ name, itemType: 0x80, wcid, value: 1, burden: 100, iconUnderlayDid: 0 });
    const carried = ['Male Tusker Tusk', 'Soldier Pincer'].flatMap((name, k) => Array.from({ length: 10 }, (_, i) => ({ guid: 0x80007000 + k * 100 + i, name, where: 'main pack', itemType: 0x80 })));
    const corpse = [thing('Male Tusker Tusk', 22427), thing('Female Tusker Tusk', 22423), thing('Snow Tusker Leader Tusk', 51351), thing('Soldier Pincer', 10847), thing('Worker Pincer', 27591)];
    expect((await loot(LOOT_PRESETS.quest.rules, corpse, carried)).took).toEqual(['Female Tusker Tusk', 'Snow Tusker Leader Tusk', 'Worker Pincer']);
  });

  it('stamina and mana kits, healers to the server too, are neither counted nor taken', async () => {
    const kit = { name: 'Healing Kit', itemType: 0x80, wcid: 628, value: 100, burden: 50, iconUnderlayDid: 0, objectDescFlags: HEALER };
    const mana = Array.from({ length: 5 }, (_, i) => ({ guid: 0x80007000 + i, name: 'Greater Mana Kit', where: 'main pack', objectDescFlags: HEALER, wcid: 30007 }));
    expect((await loot(LOOT_PRESETS.starter.rules, [kit], mana)).took).toEqual(['Healing Kit']);
    expect((await loot(LOOT_PRESETS.starter.rules, [{ ...kit, name: 'Greater Mana Kit', wcid: 30007 }])).took).toEqual([]);
  });
});
