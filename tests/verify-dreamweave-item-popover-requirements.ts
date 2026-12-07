/**
 * Item hover popover requirement marks (dreamweave/ui/itemPopover/requirements.ts). Every kind is pinned at the boundary (exactly the
 * requirement = met, one below = unmet), and every no-mark case asserts the key is ABSENT. The expected outcomes come from ACE's own checks
 * (Player_Inventory.cs CheckWieldRequirement, WorldObject_Use.cs CheckUseRequirements, Portal.cs), not from the implementation.
 */
import { describe, it, expect } from 'vitest';
import {
  requirementStatuses, type ViewerSnapshot, type ViewerSkill,
} from '../packages/renderer/src/dreamweave/ui/itemPopover/requirements.js';

const sk = (current: number, base = current, advancementClass = 2): ViewerSkill => ({ current, base, advancementClass });

function viewer(over: Partial<ViewerSnapshot> = {}): ViewerSnapshot {
  return {
    skills: new Map<number, ViewerSkill>([
      [14, sk(200)],            // Arcane Lore
      [45, sk(100)],            // Light Weapons
      [44, sk(150)],            // Heavy Weapons
      [46, sk(120)],            // Finesse Weapons
      [47, sk(180, 160, 3)],    // Missile Weapons, specialized
      [34, sk(300, 250, 3)],    // War Magic, specialized
      [43, sk(90, 80, 2)],      // Void Magic, trained
      [54, sk(10, 10, 1)],      // Summoning, untrained
    ]),
    attributes: new Map([[1, { current: 150, base: 120 }], [6, { current: 100, base: 100 }]]),
    vitals: new Map([[1, { max: 300, base: 250 }], [5, { max: 400, base: 380 }]]),
    level: 100,
    ...over,
  };
}

const ints = (o: Record<number, number>) => ({ propertiesInt: new Map(Object.entries(o).map(([k, v]) => [Number(k), v])) });

describe('wield requirements', () => {
  const block = (type: number, skill: number, diff: number, n = 1) => {
    const ids = [[158, 159, 160], [270, 271, 272], [273, 274, 275], [276, 277, 278]][n - 1];
    return ints({ [ids[0]]: type, [ids[1]]: skill, [ids[2]]: diff });
  };
  const wield = (type: number, skill: number, diff: number, v = viewer()) => requirementStatuses(block(type, skill, diff), v)['wield:1'];

  it('type 1 compares CURRENT skill (>=)', () => {
    expect(wield(1, 34, 300)).toBe('met');
    expect(wield(1, 34, 301)).toBe('unmet');
  });
  it('type 2 compares BASE skill', () => {
    expect(wield(2, 34, 250)).toBe('met');
    expect(wield(2, 34, 251)).toBe('unmet');
  });
  it('type 3 / 4 compare current / base attribute', () => {
    expect(wield(3, 1, 150)).toBe('met');
    expect(wield(3, 1, 151)).toBe('unmet');
    expect(wield(4, 1, 120)).toBe('met');
    expect(wield(4, 1, 121)).toBe('unmet');
  });
  it('type 5 / 6 compare vital max / base', () => {
    expect(wield(5, 1, 300)).toBe('met');
    expect(wield(5, 1, 301)).toBe('unmet');
    expect(wield(6, 1, 250)).toBe('met');
    expect(wield(6, 1, 251)).toBe('unmet');
  });
  it('type 7 compares level', () => {
    expect(wield(7, 0, 100)).toBe('met');
    expect(wield(7, 0, 101)).toBe('unmet');
  });
  it('type 8 compares advancement class (Trained 2, Specialized 3)', () => {
    expect(wield(8, 43, 2)).toBe('met');
    expect(wield(8, 43, 3)).toBe('unmet');
    expect(wield(8, 34, 3)).toBe('met');
    expect(wield(8, 54, 2)).toBe('unmet');
  });
  it('all four blocks map to wield:1..4', () => {
    const data = ints({ 158: 7, 159: 0, 160: 100, 270: 7, 271: 0, 272: 101, 273: 7, 274: 0, 275: 99, 276: 8, 277: 43, 278: 3 });
    expect(requirementStatuses(data, viewer())).toEqual({ 'wield:1': 'met', 'wield:2': 'unmet', 'wield:3': 'met', 'wield:4': 'unmet' });
  });
  it('a block missing one of its three ids gets no mark', () => {
    expect(requirementStatuses(ints({ 158: 7, 160: 100 }), viewer())).toEqual({});
    expect(requirementStatuses(ints({ 158: 7, 159: 0 }), viewer())).toEqual({});
  });
  it('types 9, 10, 11 and unknown types get no mark', () => {
    for (const t of [9, 10, 11, 13, 0]) expect(wield(t, 1, 1)).toBeUndefined();
  });
  it('type 12 (heritage) is marked only when the snapshot carries heritage', () => {
    expect(wield(12, 0, 3)).toBeUndefined();
    expect(wield(12, 0, 3, viewer({ heritageGroup: 3 }))).toBe('met');
    expect(wield(12, 0, 3, viewer({ heritageGroup: 1 }))).toBe('unmet');
  });
  it('a skill, attribute or vital missing from the snapshot gets no mark', () => {
    expect(wield(1, 20, 1)).toBeUndefined();
    expect(wield(3, 5, 1)).toBeUndefined();
    expect(wield(5, 3, 1)).toBeUndefined();
    expect(wield(6, 2, 1)).toBeUndefined();
  });
  it('retired missile ids fold to Missile Weapons (47)', () => {
    for (const id of [2, 3, 8, 12]) {
      expect(wield(1, id, 180)).toBe('met');
      expect(wield(1, id, 181)).toBe('unmet');
      expect(wield(2, id, 160)).toBe('met');
      expect(wield(8, id, 3)).toBe('met');
    }
  });
  it('retired melee ids fold to the highest of Light / Heavy / Finesse by current', () => {
    for (const id of [1, 4, 5, 9, 10, 11, 13]) {
      expect(wield(1, id, 150)).toBe('met');    // Heavy 150 is highest
      expect(wield(1, id, 151)).toBe('unmet');
    }
  });
  it('melee fold ties go to Light, then Heavy over Light only when strictly higher', () => {
    const tie = viewer({ skills: new Map([[45, sk(100, 100, 3)], [44, sk(100, 100, 1)], [46, sk(100, 100, 1)]]) });
    expect(wield(8, 1, 3, tie)).toBe('met'); // Light (specialized) wins the three-way tie
    const finesse = viewer({ skills: new Map([[45, sk(100, 100, 1)], [44, sk(100, 100, 1)], [46, sk(101, 101, 3)]]) });
    expect(wield(8, 1, 3, finesse)).toBe('met');
  });
  it('a retired melee id with an incomplete melee set gets no mark', () => {
    const v = viewer({ skills: new Map([[45, sk(100)]]) });
    expect(wield(1, 1, 1, v)).toBeUndefined();
  });
  it('wieldWaived drops every wield unmet and keeps met', () => {
    const data = ints({ 158: 7, 159: 0, 160: 101, 270: 7, 271: 0, 272: 100 });
    expect(requirementStatuses(data, viewer())).toEqual({ 'wield:1': 'unmet', 'wield:2': 'met' });
    expect(requirementStatuses(data, viewer({ wieldWaived: true }))).toEqual({ 'wield:2': 'met' });
    expect(requirementStatuses(data, viewer({ wieldWaived: false }))).toEqual({ 'wield:1': 'unmet', 'wield:2': 'met' });
  });
  it('wield type 2 through the melee fold: the fold is chosen by CURRENT, the compare uses that skill BASE', () => {
    const v = viewer({ skills: new Map([[45, sk(100, 100)], [44, sk(150, 140)], [46, sk(120, 400)]]) });
    expect(wield(2, 1, 140, v)).toBe('met');    // Heavy chosen (current 150), base 140
    expect(wield(2, 1, 141, v)).toBe('unmet');  // not Finesse base 400
  });
  it('vital max with vitae: certainly unmet below, no mark above, normal at vitae 1', () => {
    expect(wield(5, 1, 301, viewer({ vitae: 0.95 }))).toBe('unmet');
    expect(wield(5, 1, 300, viewer({ vitae: 0.95 }))).toBeUndefined();
    expect(wield(5, 1, 300, viewer({ vitae: 1 }))).toBe('met');
  });
});

describe('use requirements', () => {
  it('use:level (369)', () => {
    expect(requirementStatuses(ints({ 369: 100 }), viewer())['use:level']).toBe('met');
    expect(requirementStatuses(ints({ 369: 101 }), viewer())['use:level']).toBe('unmet');
  });
  it('use:skill (366/367): trained AND current >= level', () => {
    const at = (skill: number, lvl: number) => requirementStatuses(ints({ 366: skill, 367: lvl }), viewer())['use:skill'];
    expect(at(43, 90)).toBe('met');
    expect(at(43, 91)).toBe('unmet');
    expect(at(54, 1)).toBe('unmet'); // untrained
    expect(requirementStatuses(ints({ 366: 43 }), viewer())['use:skill']).toBe('met'); // no level: trained is enough
    expect(requirementStatuses(ints({ 366: 54 }), viewer())['use:skill']).toBe('unmet');
    expect(requirementStatuses(ints({ 366: 20, 367: 1 }), viewer())['use:skill']).toBeUndefined(); // skill absent
  });
  it('use:skill folds retired ids (366): retired Dagger -> Heavy (current 150)', () => {
    const v = viewer({ skills: new Map([[45, sk(100)], [44, sk(150)], [46, sk(120)]]) });
    expect(requirementStatuses(ints({ 366: 4, 367: 150 }), v)['use:skill']).toBe('met');
    expect(requirementStatuses(ints({ 366: 4, 367: 151 }), v)['use:skill']).toBe('unmet');
  });
  it('use:spec folds retired ids (368): retired Sword -> the specialized highest melee skill', () => {
    const v = viewer({ skills: new Map([[45, sk(100, 100, 2)], [44, sk(150, 150, 3)], [46, sk(120, 120, 2)]]) });
    expect(requirementStatuses(ints({ 368: 11, 367: 150 }), v)['use:spec']).toBe('met');
    expect(requirementStatuses(ints({ 368: 11, 367: 151 }), v)['use:spec']).toBe('unmet');
    const trainedOnly = viewer({ skills: new Map([[45, sk(100, 100, 3)], [44, sk(150, 150, 2)], [46, sk(120, 120, 3)]]) });
    expect(requirementStatuses(ints({ 368: 11 }), trainedOnly)['use:spec']).toBe('unmet'); // Heavy chosen, only trained
  });
  it('use:spec (368/367): specialized AND current >= level', () => {
    const at = (skill: number, lvl: number) => requirementStatuses(ints({ 368: skill, 367: lvl }), viewer())['use:spec'];
    expect(at(34, 300)).toBe('met');
    expect(at(34, 301)).toBe('unmet');
    expect(at(43, 1)).toBe('unmet'); // trained only
  });
});

describe('activation requirements', () => {
  it('activate:arcaneLore (109) compares current Arcane Lore', () => {
    expect(requirementStatuses(ints({ 109: 200 }), viewer())['activate:arcaneLore']).toBe('met');
    expect(requirementStatuses(ints({ 109: 201 }), viewer())['activate:arcaneLore']).toBe('unmet');
    expect(requirementStatuses(ints({ 109: 1 }), viewer({ skills: new Map() }))['activate:arcaneLore']).toBeUndefined();
  });
  it('activate:rank (110) never gets a mark (ACE does not enforce it)', () => {
    expect(requirementStatuses(ints({ 110: 5 }), viewer())).toEqual({});
  });
  it('activate:heritage (188) needs the snapshot heritage', () => {
    expect(requirementStatuses(ints({ 188: 2 }), viewer())['activate:heritage']).toBeUndefined();
    expect(requirementStatuses(ints({ 188: 2 }), viewer({ heritageGroup: 2 }))['activate:heritage']).toBe('met');
    expect(requirementStatuses(ints({ 188: 2 }), viewer({ heritageGroup: 3 }))['activate:heritage']).toBe('unmet');
    expect(requirementStatuses(ints({ 188: 0 }), viewer({ heritageGroup: 3 }))['activate:heritage']).toBeUndefined();
  });
  it('activate:skill (176 skill, 115 level) compares current, folding retired ids', () => {
    const at = (skill: number, lvl: number) => requirementStatuses(ints({ 176: skill, 115: lvl }), viewer())['activate:skill'];
    expect(at(34, 300)).toBe('met');
    expect(at(34, 301)).toBe('unmet');
    expect(at(2, 180)).toBe('met');   // retired bow -> Missile Weapons
    expect(at(2, 181)).toBe('unmet');
    expect(requirementStatuses(ints({ 115: 5 }), viewer())['activate:skill']).toBeUndefined(); // no skill id
  });
  it('activate:attribute (257 id, 258 level) compares current attribute', () => {
    expect(requirementStatuses(ints({ 257: 1, 258: 150 }), viewer())['activate:attribute']).toBe('met');
    expect(requirementStatuses(ints({ 257: 1, 258: 151 }), viewer())['activate:attribute']).toBe('unmet');
    expect(requirementStatuses(ints({ 257: 3, 258: 1 }), viewer())['activate:attribute']).toBeUndefined();
  });
  it('activate:vital (259 id, 260 level) compares vital max, honouring vitae', () => {
    expect(requirementStatuses(ints({ 259: 5, 260: 400 }), viewer())['activate:vital']).toBe('met');
    expect(requirementStatuses(ints({ 259: 5, 260: 401 }), viewer())['activate:vital']).toBe('unmet');
    expect(requirementStatuses(ints({ 259: 5, 260: 400 }), viewer({ vitae: 0.9 }))['activate:vital']).toBeUndefined();
    expect(requirementStatuses(ints({ 259: 5, 260: 401 }), viewer({ vitae: 0.9 }))['activate:vital']).toBe('unmet');
    expect(requirementStatuses(ints({ 259: 2, 260: 1 }), viewer())['activate:vital']).toBeUndefined();
  });
});

describe('level restriction (86 min, 87 max)', () => {
  const at = (data: Record<number, number>, level = 100) => requirementStatuses(ints(data), viewer({ level }))['level:restriction'];
  it('min boundary', () => {
    expect(at({ 86: 100 })).toBe('met');
    expect(at({ 86: 101 })).toBe('unmet');
  });
  it('max: within is met, above is no mark (server-setting dependent), exactly at is met', () => {
    expect(at({ 87: 100 })).toBe('met');
    expect(at({ 87: 99 })).toBeUndefined();
  });
  it('both bounds', () => {
    expect(at({ 86: 50, 87: 150 })).toBe('met');
    expect(at({ 86: 120, 87: 150 })).toBe('unmet');
    expect(at({ 86: 10, 87: 50 })).toBeUndefined();
  });
  it('absent or zero bounds give no row', () => {
    expect(at({})).toBeUndefined();
    expect(at({ 86: 0, 87: 0 })).toBeUndefined();
  });
});

describe('empty data', () => {
  it('no property map at all gives an empty result', () => {
    expect(requirementStatuses({}, viewer())).toEqual({});
  });
});
