/** DreamWeave Character Information Quest Stamps section: the pure model. */
import { describe, expect, it } from 'vitest';
import type { StampLadderRow, StampsState } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { aggregateRewards, buildStampsView, groupDigits } from '../packages/renderer/src/dreamweave/ui/charInfoStamps/stampsModel.js';

const row = (threshold: number, label: string, o: Partial<StampLadderRow> = {}): StampLadderRow =>
  ({ threshold, reached: false, gem: false, gemClaimed: false, label, ...o });
const state = (rows: StampLadderRow[], o: Partial<StampsState> = {}): StampsState =>
  ({ ownCount: 120, accountTotal: 300, highWater: 300, enabled: true, rows, ...o });

// Labels and gem flags copied from ACE Content/quest-stamps/milestones.json (52 rows, ACE #2560).
const LADDER: Array<[number, string, boolean]> = [
  [100, 'Portal gem: Marketplace, Market listings +5', true],
  [200, 'Mule capacity +100', false],
  [250, 'Portal gem: Town Network', true],
  [300, 'Market listings +5', false],
  [400, 'Buff duration +5%', false],
  [500, 'Portal gem: Drift, Pickup speed cap +0.10', true],
  [600, 'Market listings +5', false],
  [700, 'Mule capacity +100', false],
  [750, 'Portal gem: Mines', true],
  [800, 'Market listings +5', false],
  [900, 'Buff duration +5%', false],
  [1000, 'Portal gem: Plateau, Pickup speed cap +0.10', true],
  [1100, 'Market listings +5', false],
  [1200, 'Mule capacity +100', false],
  [1300, 'Market listings +5', false],
  [1400, 'Buff duration +5%', false],
  [1500, 'Pickup speed cap +0.10', false],
  [1600, 'Market listings +5', false],
  [1700, 'Mule capacity +100', false],
  [1800, 'Market listings +5', false],
  [1900, 'Buff duration +5%', false],
  [2000, 'Pickup speed cap +0.10', false],
  [2100, 'Market listings +5', false],
  [2200, 'Mule capacity +100', false],
  [2300, 'Market listings +5', false],
  [2400, 'Buff duration +5%', false],
  [2500, 'Pickup speed cap +0.10', false],
  [2600, 'Market listings +5', false],
  [2700, 'Mule capacity +100', false],
  [2800, 'Market listings +5', false],
  [2900, 'Buff duration +5%', false],
  [3000, 'Pickup speed cap +0.10', false],
  [3100, 'Market listings +5', false],
  [3200, 'Mule capacity +100', false],
  [3300, 'Market listings +5', false],
  [3400, 'Buff duration +5%', false],
  [3500, 'Pickup speed cap +0.10', false],
  [3600, 'Market listings +5', false],
  [3700, 'Mule capacity +100', false],
  [3800, 'Market listings +5', false],
  [3900, 'Buff duration +5%', false],
  [4000, 'Pickup speed cap +0.10', false],
  [4100, 'Market listings +5', false],
  [4200, 'Mule capacity +100', false],
  [4300, 'Market listings +5', false],
  [4400, 'Buff duration +5%', false],
  [4500, 'Pickup speed cap +0.10', false],
  [4600, 'Market listings +5', false],
  [4700, 'Mule capacity +100', false],
  [4800, 'Market listings +5', false],
  [4900, 'Buff duration +5%', false],
  [5000, 'Pickup speed cap +0.10', false],
];

describe('stamps model', () => {
  it('groups digits', () => {
    expect(groupDigits(0)).toBe('0');
    expect(groupDigits(1234567)).toBe('1,234,567');
  });
  it('sums rewards by name, keeps % and decimals, lists unmatched verbatim', () => {
    expect(aggregateRewards([
      'Mule capacity +100', 'Buff duration +5%', 'Mule capacity +100', 'Pickup speed cap +0.25', 'Buff duration +5%',
      'Pickup speed cap +0.25', 'Market listings +1000', 'A mystery boon',
    ])).toEqual(['Mule capacity +200', 'Buff duration +10%', 'Pickup speed cap +0.50', 'Market listings +1,000', 'A mystery boon']);
  });
  it('keeps a label with trailing text verbatim', () => {
    expect(aggregateRewards(['Mule capacity +100 entries', 'Mule capacity +100 entries'])).toEqual(['Mule capacity +100 entries', 'Mule capacity +100 entries']);
  });
  it('splits compound labels and drops the gem part', () => {
    expect(aggregateRewards(['Pickup speed cap +0.10, Buff duration +5%', 'Portal gem: Drift, Pickup speed cap +0.10', 'Portal gem: Mines']))
      .toEqual(['Pickup speed cap +0.20', 'Buff duration +5%']);
  });
  const reachedAt = (total: number): StampsState =>
    state(LADDER.map(([t, label, gem]) => row(t, label, { reached: t <= total, gem, gemClaimed: gem && t <= total })), { accountTotal: total, highWater: total });
  it('pins the real ladder totals at 5,000 (gem rows carry effects too)', () => {
    expect(buildStampsView(reachedAt(5000)).rewards).toEqual([
      'Market listings +100', 'Mule capacity +1,000', 'Buff duration +50%', 'Pickup speed cap +1.00', 'Portal gems  5 of 5 claimed',
    ]);
  });
  it('pins the real ladder totals at 1,312', () => {
    expect(buildStampsView(reachedAt(1312)).rewards).toEqual([
      'Market listings +30', 'Mule capacity +300', 'Buff duration +10%', 'Pickup speed cap +0.20', 'Portal gems  5 of 5 claimed',
    ]);
  });
  it('a gem row with an effect counts the effect and the gem', () => {
    const v = buildStampsView(state([row(500, 'Portal gem: Drift, Pickup speed cap +0.10', { reached: true, gem: true })], { accountTotal: 500, highWater: 500 }));
    expect(v.rewards).toEqual(['Pickup speed cap +0.10', 'Portal gems  0 of 1 claimed']);
    expect(v.waiting).toBe(1);
  });
  it('next rung uses highWater and the previous rung', () => {
    const v = buildStampsView(state([row(100, 'A +1', { reached: true }), row(400, 'Mule capacity +100'), row(900, 'B +1')], { highWater: 250 }));
    expect(v.next?.title).toBe('Next milestone: 400   150 to go');
    expect(v.next?.fraction).toBeCloseTo(0.5);
    expect(v.next?.reward).toBe('Mule capacity +100');
    expect(v.ladder.map((l) => l.state)).toEqual(['received', 'next', 'later']);
    expect(v.ladder[1].tag).toBe('150 to go');
  });
  it('first rung counts from zero; bar clamps', () => {
    const v = buildStampsView(state([row(200, 'A +1')], { highWater: 50 }));
    expect(v.next?.fraction).toBeCloseTo(0.25);
    expect(buildStampsView(state([row(200, 'A +1')], { highWater: 0 })).next?.fraction).toBe(0);
  });
  it('best note only when highWater exceeds the account total', () => {
    expect(buildStampsView(state([], { accountTotal: 300, highWater: 250 })).bestNote).toBeNull();
    expect(buildStampsView(state([], { accountTotal: 300, highWater: 300 })).bestNote).toBeNull();
    expect(buildStampsView(state([], { accountTotal: 200, highWater: 1250 })).bestNote).toBe('Milestones count your best: 1,250');
  });
  it('all reached', () => {
    const v = buildStampsView(state([row(100, 'A +1', { reached: true })]));
    expect(v.allReached).toBe(true);
    expect(v.next).toBeNull();
  });
  it('gems: tally, waiting note singular and plural, never aggregated by name', () => {
    const g = (t: number, claimed: boolean) => row(t, 'Portal gem: X', { reached: true, gem: true, gemClaimed: claimed });
    const one = buildStampsView(state([g(100, true), g(200, false)]));
    expect(one.rewards).toEqual(['Portal gems  1 of 2 claimed']);
    expect(one.waitingText).toBe('1 portal gem waiting at Deed-Counter Watari Jun');
    expect(buildStampsView(state([g(100, false), g(200, false)])).waitingText).toBe('2 portal gems waiting at Deed-Counter Watari Jun');
    expect(buildStampsView(state([g(100, true)])).waitingText).toBeNull();
  });
  it('waiting counts only gems the account total can claim', () => {
    const g = row(250, 'Portal gem: X', { reached: true, gem: true });
    expect(buildStampsView(state([g], { accountTotal: 200, highWater: 250 })).waitingText).toBeNull();
    expect(buildStampsView(state([g], { accountTotal: 250, highWater: 250 })).waitingText).toBe('1 portal gem waiting at Deed-Counter Watari Jun');
    const g2 = row(100, 'Portal gem: Y', { reached: true, gem: true });
    expect(buildStampsView(state([g2, g], { accountTotal: 200, highWater: 250 })).waiting).toBe(1);
    expect(buildStampsView(state([g], { accountTotal: 200, highWater: 250 })).rewards).toEqual(['Portal gems  0 of 1 claimed']);
  });
  it('disabled shows no body data', () => {
    const v = buildStampsView(state([row(100, 'A +1', { reached: true })], { enabled: false }));
    expect(v.enabled).toBe(false);
    expect(v.ladder).toEqual([]);
    expect(v.rewards).toEqual([]);
  });
  it('totals are formatted', () => {
    const v = buildStampsView(state([], { ownCount: 1200, accountTotal: 34567 }));
    expect([v.own, v.accountTotal]).toEqual(['1,200', '34,567']);
  });
});
