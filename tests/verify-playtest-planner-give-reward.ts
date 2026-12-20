/**
 * tools/playtest planner, strict mode: an NPC's give-reward counts as held after the hand-in, when it can be nothing else. A `give:<npc>` item is only usable
 * when the pack already holds it (`acquire` rule 4), and nothing recorded that a hand-in to that NPC puts it there, so a later step that needs the reward
 * (the guide's own `return`) came out as a gap although the run had just earned it. The playbook does NOT say which hand-in earns which item (a give source is
 * `{ source }`, a writer is `{ wcid, trigger, itemWcid }`), so:
 *
 *  - an NPC with exactly ONE give-only item (SOLO below): any hand-in to it (a `handIn` step, or a Give-trigger stamp writer) earns that item; the credit is
 *    ASSUMED, so the consumer step starts with `assert item <reward> >=1` and the step that earned it is not cut short on the strength of it alone;
 *  - an NPC with SEVERAL (GIVER below, the HauntedMansion Greelving shape): no hand-in earns any of them, and the gap names the missing mapping;
 *  - a give source that names its hand-in (`{ kind: 'give', source, for }`, MAPPED below): the item is earned by a hand-in of exactly that item to that NPC, and by
 *    no other; a source without `for` keeps the SOLO rule only when it is the NPC's one and only give-only item (a plain item beside a mapped one earns nothing);
 *  - without a hand-in, after a hand-in to somebody else, after only a talk or a Refuse writer, it is still a gap;
 *  - a wrapped step stops planning the rest of an allOf only on CERTAIN satisfaction: its own done condition is an anyOf, or holds from items seen to arrive.
 * Pure: no browser, no shard; the fixture is a made-up playbook.
 */
import { describe, expect, it } from 'vitest';
import type { Condition, Guide, GuideStep, ItemSource, Playbook, Writer } from '../tools/playtest/playbook.ts';
import { describeAction, planGuide, type Plan, type PlannedStep } from '../tools/playtest/planner.ts';

const GIVER = 900; // gives REWARD, REWARD_B, REWARD_C: three give-only items
const OTHER = 901;
const SOLO = 910; // gives SOLO_REWARD only
const KEY = 801; // handed in
const REWARD = 802;
const REWARD_B = 803;
const REWARD_C = 804;
const ALSO_PLACED = 805; // given by GIVER AND lying in the world: not give-only
const SOLO_REWARD = 806;
const CARRIER = 807; // a ground item that carries the stamp Q
const CHEST_A = 811;
const CHEST_B = 812;
const CHEST_C = 813;

const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: `step ${id}`, done, ...extra });
const guideOf = (id: string, steps: GuideStep[]): Guide => ({ id, title: id, tier: 'A', requires: [], landblockSets: {}, steps, complete: { allSteps: true } });
const give = (wcid: number, itemWcid: number, trigger = 'Give'): Writer => ({ wcid, trigger, itemWcid, itemName: null });
const placed: ItemSource = { kind: 'placed', landblock: '0x0101' } as ItemSource;
const givenBy = (npc: number): ItemSource => ({ kind: 'give', source: npc });
const lines = (s: PlannedStep): string[] => s.actions.map(describeAction);
const stepOf = (p: Plan, id: string): PlannedStep => p.steps.find((s) => s.id === id)!;
const walksTo = (s: PlannedStep, wcid: number): boolean => lines(s).some((l) => l.includes(String(wcid)));

function pbOf(guides: Guide[], writers: Record<string, Writer[]> = {}, carriers: Playbook['carriers'] = {}): Playbook {
  const weenies: Playbook['weenies'] = { [String(GIVER)]: { type: 10, name: 'Giver' }, [String(OTHER)]: { type: 10, name: 'Other' }, [String(SOLO)]: { type: 10, name: 'Solo' } };
  for (const w of [KEY, ALSO_PLACED, REWARD, REWARD_B, REWARD_C, SOLO_REWARD, CARRIER, CHEST_A, CHEST_B, CHEST_C]) weenies[String(w)] = { type: 1, name: `Thing ${w}` };
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: Object.fromEntries(guides.map((g) => [g.id, g])), dropped: [], writers, weenies, carriers,
    items: {
      [String(KEY)]: [placed], [String(CARRIER)]: [placed], [String(CHEST_A)]: [placed], [String(CHEST_B)]: [placed], [String(CHEST_C)]: [placed],
      [String(ALSO_PLACED)]: [placed, givenBy(GIVER)],
      [String(REWARD)]: [givenBy(GIVER)], [String(REWARD_B)]: [givenBy(GIVER)], [String(REWARD_C)]: [givenBy(GIVER)],
      [String(SOLO_REWARD)]: [givenBy(SOLO)],
    },
  };
}
const planG = (pb: Playbook, id = 'G'): Plan => planGuide(pb, id, { strict: true, weaponWcid: 331 });
const turnin = (npc: number): GuideStep => step('turnin', { handIn: KEY, npc }, { npc });
const assertOf = (wcid: number): string => `shard assert item ${wcid} >=1`;

describe('an NPC with exactly one give-only item: a hand-in earns it', () => {
  it('after a hand-in step: the consumer step is real, starts with an assert of the reward, and the plan is wired (the hasItem step latches)', () => {
    const p = planG(pbOf([guideOf('G', [turnin(SOLO), step('use', { hasItem: SOLO_REWARD })])]));
    expect(stepOf(p, 'turnin').mode).toBe('real');
    const use = stepOf(p, 'use');
    expect(use.mode).toBe('real');
    expect(lines(use)).toEqual([assertOf(SOLO_REWARD)]);
    expect(use.note).toContain('latched-by:turnin');
    expect(p.mode).toBe('wired');
    expect(p.notes.filter((n) => n.includes('strict gap'))).toEqual([]);
  });

  it('after a Give-trigger stamp writer that takes the item: the same', () => {
    const g = guideOf('G', [step('turnin', { stamp: 'Q' }, { npc: SOLO }), step('use', { hasItem: SOLO_REWARD })]);
    const p = planG(pbOf([g], { q: [give(SOLO, KEY)] }));
    expect(stepOf(p, 'turnin').mode).toBe('real');
    expect(stepOf(p, 'turnin').actions.some((a) => a.kind === 'agent' && a.op === 'give')).toBe(true);
    expect(lines(stepOf(p, 'use'))).toEqual([assertOf(SOLO_REWARD)]);
  });

  it('the assert is the consumer step\'s FIRST action, before its hand-in (a later step that hands the reward on)', () => {
    const g = guideOf('G', [turnin(SOLO), step('pass', { handIn: SOLO_REWARD, npc: OTHER }, { npc: OTHER })]);
    const pass = stepOf(planG(pbOf([g])), 'pass');
    expect(pass.mode).toBe('real');
    expect(pass.actions[0]).toEqual({ kind: 'shard', verb: `assert item ${SOLO_REWARD} >=1` });
    expect(pass.actions.some((a) => a.kind === 'agent' && a.op === 'give')).toBe(true);
  });

  it('control, no hand-in: still the give-rule gap that names the giver', () => {
    const p = planG(pbOf([guideOf('G', [step('use', { hasItem: SOLO_REWARD })])]));
    expect(stepOf(p, 'use').mode).toBe('gap');
    expect(stepOf(p, 'use').note).toContain(`only given by npc ${SOLO}`);
    expect(p.mode).toBe('partial-gap');
  });

  it('control: a hand-in to a different NPC, only a talk, a Refuse writer, or a hand-in AFTER the step: still a gap', () => {
    const modeOfUse = (steps: GuideStep[], writers: Record<string, Writer[]> = {}): string => stepOf(planG(pbOf([guideOf('G', steps)], writers)), 'use').mode;
    expect(modeOfUse([turnin(OTHER), step('use', { hasItem: SOLO_REWARD })])).toBe('gap');
    expect(modeOfUse([step('talk', { talk: SOLO }, { npc: SOLO }), step('use', { hasItem: SOLO_REWARD })])).toBe('gap');
    expect(modeOfUse([step('turnin', { stamp: 'Q' }, { npc: SOLO }), step('use', { hasItem: SOLO_REWARD })], { q: [give(SOLO, KEY, 'Refuse')] })).toBe('gap');
    expect(modeOfUse([step('use', { hasItem: SOLO_REWARD }), turnin(SOLO)])).toBe('gap');
  });

  it('non-strict plans are unchanged: no reward is recorded', () => {
    const p = planGuide(pbOf([guideOf('G', [turnin(SOLO), step('use', { hasItem: SOLO_REWARD })])]), 'G', { pickups: true });
    expect(stepOf(p, 'use').mode).toBe('shortcut');
  });
});

describe('an NPC that gives several items: no hand-in earns any of them (F1, F5)', () => {
  const afterTurnin = (needs: number): Plan => planG(pbOf([guideOf('G', [turnin(GIVER), step('use', { hasItem: needs })])]));

  it('each of its rewards stays a gap after a hand-in, and the gap names the missing mapping', () => {
    for (const reward of [REWARD, REWARD_B, REWARD_C]) {
      const use = stepOf(afterTurnin(reward), 'use');
      expect(use.mode, `reward ${reward}`).toBe('gap');
      expect(use.note).toContain(`only given by npc ${GIVER}`);
      expect(use.note).toContain('gives 3 such items');
      expect(use.note).toContain('no hand-in-to-reward mapping');
    }
    expect(afterTurnin(REWARD).mode).toBe('partial-gap');
  });

  it('the same after a Give-stamp writer exchange, and a give-only count ignores an item that also has a walkable route', () => {
    const g = guideOf('G', [step('turnin', { stamp: 'Q' }, { npc: GIVER }), step('use', { hasItem: REWARD_B })]);
    expect(stepOf(planG(pbOf([g], { q: [give(GIVER, KEY)] })), 'use').mode).toBe('gap');
    // GIVER gives four items, one of them (ALSO_PLACED) also lies in the world: the note counts the three that are give-only.
    expect(stepOf(afterTurnin(REWARD), 'use').note).toContain('gives 3 such items');
  });

  it('an item the NPC gives but that also has a walkable route is still acquired that way', () => {
    const use = stepOf(afterTurnin(ALSO_PLACED), 'use');
    expect(use.mode).toBe('real');
    expect(use.actions.some((a) => a.kind === 'agent' && a.op === 'pickUp')).toBe(true);
  });
});

describe('competing writers for one stamp: a Give writer with a reward against a ground carrier (F4)', () => {
  const guide = guideOf('G', [step('q', { stamp: 'Q' }, { npc: SOLO }), step('use', { hasItem: SOLO_REWARD })]);

  it('the Give writer is the route (a placed writer beats a carrier), and the later step relies on its reward', () => {
    const p = planG(pbOf([guide], { q: [give(SOLO, KEY)] }, { q: [CARRIER] }));
    const q = stepOf(p, 'q');
    expect(q.mode).toBe('real');
    expect(q.actions.some((a) => a.kind === 'agent' && a.op === 'give' && a.target.wcid === SOLO)).toBe(true);
    expect(q.actions.some((a) => a.kind === 'agent' && a.op === 'pickUp' && a.target.wcid === CARRIER)).toBe(false);
    expect(lines(stepOf(p, 'use'))).toEqual([assertOf(SOLO_REWARD)]);
  });

  it('control: with only the ground carrier the stamp is a pickup and the reward is never earned, so the later step is a gap', () => {
    const p = planG(pbOf([guide], {}, { q: [CARRIER] }));
    const q = stepOf(p, 'q');
    expect(q.actions.some((a) => a.kind === 'agent' && a.op === 'pickUp' && a.target.wcid === CARRIER)).toBe(true);
    expect(q.actions.some((a) => a.kind === 'agent' && a.op === 'give')).toBe(false);
    expect(stepOf(p, 'use').mode).toBe('gap');
  });
});

/** A wrapper step over an inner guide whose `belongings` step is an allOf of three Give stamps, each taking a different chest item, all to `npc`. */
function wrapped(done: Condition, npc: number): Playbook {
  const inner = guideOf('I', [step('talk', { talk: npc }, { npc }), step('belongings', { allOf: [{ stamp: 'QA' }, { stamp: 'QB' }, { stamp: 'QC' }] }, { npc, optional: true })]);
  const outer = guideOf('G', [step('item', done, { npc, guide: { id: 'I', through: 'belongings' } }), step('return', { stamp: 'R' }, { npc: OTHER })]);
  return pbOf([outer, inner], { qa: [give(npc, CHEST_A)], qb: [give(npc, CHEST_B)], qc: [give(npc, CHEST_C)], r: [give(OTHER, SOLO_REWARD, 'Refuse')] });
}
const belongingsOf = (p: Plan): PlannedStep => stepOf(p, 'item').sub!.find((s) => s.id === 'item/belongings')!;
const allThree = (s: PlannedStep): boolean => [CHEST_A, CHEST_B, CHEST_C].every((c) => walksTo(s, c));

describe('a wrapped step stops an allOf early only on certain satisfaction (F2)', () => {
  it('the done condition is an anyOf: one exchange earns SOLO_REWARD, the other two belongings are not planned, and the later return is real', () => {
    const p = planG(wrapped({ anyOf: [{ hasItem: SOLO_REWARD }, { hasItem: 888 }] }, SOLO));
    const b = belongingsOf(p);
    expect(walksTo(b, CHEST_A)).toBe(true);
    expect(walksTo(b, CHEST_B) || walksTo(b, CHEST_C)).toBe(false);
    expect(b.note).toContain('2 later parts of this allOf not planned');
    expect(stepOf(p, 'item').mode).toBe('real');
    expect(stepOf(p, 'return')).toMatchObject({ mode: 'real' });
  });

  it('probe C: done is allOf[hasItem R1, hasItem R2] and the inner step is two exchanges with an NPC that gives both: BOTH exchanges are planned (or a gap), never one', () => {
    const inner = guideOf('I', [step('both', { allOf: [{ stamp: 'QA' }, { stamp: 'QB' }] }, { npc: GIVER })]);
    const outer = guideOf('G', [step('item', { allOf: [{ hasItem: REWARD }, { hasItem: REWARD_B }] }, { npc: GIVER, guide: { id: 'I', through: 'both' } })]);
    const p = planG(pbOf([outer, inner], { qa: [give(GIVER, CHEST_A)], qb: [give(GIVER, CHEST_B)] }));
    const item = stepOf(p, 'item');
    const both = item.sub!.find((s) => s.id === 'item/both')!;
    expect(item.mode === 'gap' || (walksTo(both, CHEST_A) && walksTo(both, CHEST_B))).toBe(true);
    expect(both.note ?? '').not.toContain('not planned');
    expect(walksTo(both, CHEST_A) && walksTo(both, CHEST_B)).toBe(true);
  });

  it('the done condition is an allOf of the ASSUMED reward alone: not certain, so every belonging is planned', () => {
    const p = planG(wrapped({ allOf: [{ hasItem: SOLO_REWARD }] }, SOLO));
    expect(allThree(belongingsOf(p))).toBe(true);
    expect(belongingsOf(p).note ?? '').not.toContain('not planned');
  });

  it('control: a done condition that is not a pack check keeps every belonging, and so does one the pack already satisfies before the step', () => {
    expect(allThree(belongingsOf(planG(wrapped({ stamp: 'QC' }, SOLO))))).toBe(true);
    const pb = wrapped({ anyOf: [{ hasItem: 777 }, { hasItem: SOLO_REWARD }] }, SOLO);
    pb.guides.G.requires = [{ hasItem: 777 }];
    expect(allThree(belongingsOf(planG(pb)))).toBe(true);
  });

  it('HauntedMansion shape (an NPC giving three rewards, anyOf done): no reward is credited, so all three exchanges are planned and the later return is a gap that names the mapping', () => {
    const pb = wrapped({ anyOf: [{ hasItem: REWARD }, { hasItem: REWARD_B }, { hasItem: REWARD_C }] }, GIVER);
    pb.writers.r = [give(OTHER, REWARD, 'Refuse')];
    const p = planG(pb);
    expect(allThree(belongingsOf(p))).toBe(true);
    expect(stepOf(p, 'return').mode).toBe('gap');
    expect(stepOf(p, 'return').note).toContain('no hand-in-to-reward mapping');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------- the hand-in-to-reward mapping

const KEY2 = 821; // a second item handed to GIVER
const forItem = (npc: number, handed: number): ItemSource => ({ kind: 'give', source: npc, for: handed });

/** GIVER pays REWARD for KEY, REWARD_B for KEY2 (and for KEY3 too: REWARD_B is earned by either), and REWARD_C by a hand-in nobody mapped (a plain give source). */
const KEY3 = 822;
function pbMapped(guides: Guide[], writers: Record<string, Writer[]> = {}): Playbook {
  const pb = pbOf(guides, writers);
  for (const k of [KEY2, KEY3]) { pb.weenies[String(k)] = { type: 1, name: `Thing ${k}` }; pb.items![String(k)] = [placed]; }
  pb.items![String(REWARD)] = [forItem(GIVER, KEY)];
  pb.items![String(REWARD_B)] = [forItem(GIVER, KEY2), forItem(GIVER, KEY3)];
  pb.items![String(REWARD_C)] = [givenBy(GIVER)];
  return pb;
}
const handIn = (id: string, item: number, npc: number): GuideStep => step(id, { handIn: item, npc }, { npc });
const modeOf = (pb: Playbook, id: string): string => stepOf(planG(pb), id).mode;

describe('a give source that names its hand-in: the item is earned by exactly that hand-in', () => {
  it('after a hand-in of the mapped item: the reward is real behind an assert; the other mapped reward is a gap that names the hand-in it needs', () => {
    const pb = pbMapped([guideOf('G', [handIn('t', KEY, GIVER), step('a', { hasItem: REWARD }), step('b', { hasItem: REWARD_B })])]);
    const p = planG(pb);
    expect(stepOf(p, 'a').mode).toBe('real');
    expect(lines(stepOf(p, 'a'))).toEqual([assertOf(REWARD)]);
    expect(stepOf(p, 'b').mode).toBe('gap');
    expect(stepOf(p, 'b').note).toContain(`only given by npc ${GIVER} for a hand-in of item ${KEY2} or item ${KEY3}`);
  });

  it('the assert before a mapped reward is marked, so a miss can say the NPC\'s branch may be level/skill gated; an unmapped reward\'s assert is not', () => {
    const mapped = stepOf(planG(pbMapped([guideOf('G', [handIn('t', KEY, GIVER), step('a', { hasItem: REWARD })])])), 'a');
    expect(mapped.actions[0]).toEqual({ kind: 'shard', verb: assertOf(REWARD).replace('shard ', ''), mappedReward: true });
    const plain = stepOf(planG(pbMapped([guideOf('G', [handIn('t', KEY, SOLO), step('a', { hasItem: SOLO_REWARD })])])), 'a');
    expect(plain.actions[0]).toEqual({ kind: 'shard', verb: assertOf(SOLO_REWARD).replace('shard ', '') });
  });

  it('the hand-in picks the reward: KEY2 earns REWARD_B and not REWARD; KEY3 earns REWARD_B too', () => {
    const mk = (handed: number, needs: number): Playbook => pbMapped([guideOf('G', [handIn('t', handed, GIVER), step('use', { hasItem: needs })])]);
    expect(modeOf(mk(KEY2, REWARD_B), 'use')).toBe('real');
    expect(modeOf(mk(KEY2, REWARD), 'use')).toBe('gap');
    expect(modeOf(mk(KEY3, REWARD_B), 'use')).toBe('real');
    expect(modeOf(mk(KEY, REWARD_B), 'use')).toBe('gap');
  });

  it('two hand-ins earn two rewards, each only after its own hand-in', () => {
    const pb = pbMapped([guideOf('G', [handIn('t1', KEY, GIVER), step('a', { hasItem: REWARD }), handIn('t2', KEY2, GIVER), step('b', { hasItem: REWARD_B })])]);
    expect(modeOf(pb, 'a')).toBe('real');
    expect(modeOf(pb, 'b')).toBe('real');
    const early = pbMapped([guideOf('G', [handIn('t1', KEY, GIVER), step('b', { hasItem: REWARD_B }), handIn('t2', KEY2, GIVER)])]);
    expect(modeOf(early, 'b')).toBe('gap');
  });

  it('a Give-trigger stamp writer that takes the mapped item earns the reward too', () => {
    const g = guideOf('G', [step('turnin', { stamp: 'Q' }, { npc: GIVER }), step('use', { hasItem: REWARD_B })]);
    expect(modeOf(pbMapped([g], { q: [give(GIVER, KEY2)] }), 'use')).toBe('real');
    expect(modeOf(pbMapped([g], { q: [give(GIVER, KEY)] }), 'use')).toBe('gap');
    expect(modeOf(pbMapped([g], { q: [give(GIVER, KEY2, 'Refuse')] }), 'use')).toBe('gap');
  });

  it('control: the same item handed to ANOTHER npc, or no hand-in, or a talk, earns nothing', () => {
    const use = step('use', { hasItem: REWARD });
    expect(modeOf(pbMapped([guideOf('G', [handIn('t', KEY, OTHER), use])]), 'use')).toBe('gap');
    expect(modeOf(pbMapped([guideOf('G', [use])]), 'use')).toBe('gap');
    expect(modeOf(pbMapped([guideOf('G', [step('talk', { talk: GIVER }, { npc: GIVER }), use])]), 'use')).toBe('gap');
  });

  it('the plain source keeps the single-reward fallback only for an NPC whose ONLY give-only item it is', () => {
    const solo = pbMapped([guideOf('G', [handIn('t', KEY2, SOLO), step('c', { hasItem: SOLO_REWARD })])]);
    expect(modeOf(solo, 'c')).toBe('real');
    // the same NPC with a plain item (REWARD_C) beside mapped ones (REWARD, REWARD_B): an unrelated hand-in (KEY2, which earns REWARD_B) does NOT earn the plain one
    const mixed = pbMapped([guideOf('G', [handIn('t', KEY2, GIVER), step('c', { hasItem: REWARD_C })])]);
    expect(modeOf(mixed, 'c')).toBe('gap');
    expect(stepOf(planG(mixed), 'c').note).toContain('gives 3 such items');
    expect(stepOf(planG(mixed), 'c').note).toContain('no hand-in-to-reward mapping for this one');
    // ...while the mapped item that hand-in does earn is still credited
    expect(modeOf(pbMapped([guideOf('G', [handIn('t', KEY2, GIVER), step('b', { hasItem: REWARD_B })])]), 'b')).toBe('real');
    // two plain items: neither is credited (the several-items rule), though the mapped one still is
    const two = pbMapped([guideOf('G', [handIn('t', KEY, GIVER), step('a', { hasItem: REWARD }), step('c', { hasItem: REWARD_C })])]);
    two.items![String(REWARD_B)] = [givenBy(GIVER)];
    expect(modeOf(two, 'a')).toBe('real');
    expect(modeOf(two, 'c')).toBe('gap');
  });

  it('an item with a mapped AND a plain source is not a lone plain item: no fallback credit from an unrelated hand-in', () => {
    const pb = pbMapped([guideOf('G', [handIn('t', KEY2, SOLO), step('c', { hasItem: SOLO_REWARD })])]);
    pb.items![String(SOLO_REWARD)] = [givenBy(SOLO), forItem(SOLO, KEY)];
    expect(modeOf(pb, 'c')).toBe('gap');
    const right = pbMapped([guideOf('G', [handIn('t', KEY, SOLO), step('c', { hasItem: SOLO_REWARD })])]);
    right.items![String(SOLO_REWARD)] = [givenBy(SOLO), forItem(SOLO, KEY)];
    expect(modeOf(right, 'c')).toBe('real');
  });

  it('a mapped credit counts like the fallback one: an anyOf done condition is met by it, so the second exchange is not planned', () => {
    const inner = guideOf('I', [step('talk', { talk: GIVER }, { npc: GIVER }), step('both', { allOf: [{ stamp: 'QA' }, { stamp: 'QB' }] }, { npc: GIVER, optional: true })]);
    const outer = guideOf('G', [step('item', { anyOf: [{ hasItem: REWARD }, { hasItem: 888 }] }, { npc: GIVER, guide: { id: 'I', through: 'both' } })]);
    const pb = pbMapped([outer, inner], { qa: [give(GIVER, KEY)], qb: [give(GIVER, KEY2)] });
    const both = stepOf(planG(pb), 'item').sub!.find((s) => s.id === 'item/both')!;
    expect(walksTo(both, KEY)).toBe(true);
    expect(walksTo(both, KEY2)).toBe(false);
  });
});
