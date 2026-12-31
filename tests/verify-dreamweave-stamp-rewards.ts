/** Quest stamp rewards (dreamweave/quests/stampRewards): what waits at Watari Jun, its wording and the Stamps tab's view. */
import { describe, expect, it } from 'vitest';
import { buildStampsView, rewardList, StampNotices, waitingRewards, waitingText, type StampReward, type StampsView } from '../packages/renderer/src/dreamweave/quests/stampRewards.js';
import { ladderState } from './_harness/stampLadder.js';

const CLOSED = { earlier: false, later: false };
const reward = (threshold: number, kind: StampReward['kind'], name: string): StampReward => ({ threshold, kind, name });
const ns = (v: StampsView): string[] => v.rows.map((r) => r.n);
const at = (v: StampsView, n: string) => v.rows.find((r) => r.n === n)!;

describe('waiting at Watari Jun', () => {
  it('612 stamps with 100 and 250 collected: the Drift gem and its Low crate', () => {
    expect(waitingRewards(ladderState(612, { claimed: [100, 250] }))).toEqual([reward(500, 'gem', 'Drift gem'), reward(500, 'crate', 'Low crate')]);
  });
  it('names each crate tier and the pack, in threshold order', () => {
    const w = waitingRewards(ladderState(2250, { claimed: [100, 250, 500, 750] }));
    expect(w.map((r) => `${r.threshold} ${r.name}`)).toEqual([
      '1000 Plateau gem', '1000 Low crate', '1000 Drift Pack', '1250 Lifestone gem', '1250 Medium crate', '1500 Allegiance Mansion gem',
      '1500 Medium crate', '1750 Medium crate', '2000 Medium crate', '2000 Drift Pack', '2250 High crate',
    ]);
  });
  it('nothing without a state, with the system off, or at 0', () => {
    expect(waitingRewards(null)).toEqual([]);
    expect(waitingRewards(ladderState(5000, { enabled: false }))).toEqual([]);
    expect(waitingRewards(ladderState(0))).toEqual([]);
  });
  it('a gem needs the account total, a crate and pack only the reached bit', () => {
    const w = waitingRewards(ladderState(960, { highWater: 1000, claimed: [100, 250, 500, 750] }));
    expect(w.map((r) => r.name)).toEqual(['Low crate', 'Drift Pack']);
  });
  it('rows in any order give the same list, in threshold order', () => {
    const s = ladderState(612, { claimed: [100] });
    expect(waitingRewards({ ...s, rows: [...s.rows].reverse() })).toEqual(waitingRewards(s));
  });
  it('a gem row whose label names no place is still named and waiting', () => {
    const s = ladderState(100);
    const rows = s.rows.map((r) => (r.threshold === 100 ? { ...r, label: 'Market listings +5' } : r));
    expect(waitingRewards({ ...s, rows })).toEqual([reward(100, 'gem', 'Portal gem')]);
  });
  it('an alt with the account crates collected and its own gem not: the gem alone', () => {
    const s = ladderState(260, { claimed: [100], claimedCrates: [250] });
    expect(waitingRewards(s)).toEqual([reward(250, 'gem', 'Town Network gem')]);
  });
});

describe('reward wording', () => {
  const g = (n: string) => reward(1, 'gem', n);
  const c = (n: string) => reward(1, 'crate', n);
  const p = reward(1, 'pack', 'Drift Pack');
  it('gems, crates, packs, with equal names grouped', () => {
    expect(rewardList([p, c('Low crate'), g('Drift gem'), c('Low crate'), p])).toBe('Drift gem, 2 Low crates, 2 Drift Packs');
    expect(rewardList([])).toBe('');
  });
  it('past four groups: the first three and more', () => {
    expect(rewardList([g('A gem'), g('B gem'), g('C gem'), c('Low crate')])).toBe('A gem, B gem, C gem, Low crate');
    expect(rewardList([g('A gem'), g('B gem'), g('C gem'), c('Low crate'), p])).toBe('A gem, B gem, C gem and more');
  });
  it('counts them for the tooltip', () => {
    expect(waitingText(1)).toBe('1 reward waiting at Watari Jun');
    expect(waitingText(2)).toBe('2 rewards waiting at Watari Jun');
  });
});

describe('stamps view', () => {
  it('612: headline, next payout, ready box, the shown rungs and both ends', () => {
    const v = buildStampsView(ladderState(612, { claimed: [100, 250] }), CLOSED);
    expect([v.total, v.totalLabel]).toEqual(['612', 'stamps on this account']);
    expect([v.payGap, v.payWhat]).toEqual(['138 to the next payout:', 'Mines gem, Low crate']);
    expect(v.barPct).toBe(45);
    expect(v.ready).toBe('Drift gem, Low crate');
    expect(v.bestNote).toBeNull();
    expect(v.earlierText).toBe('Show 5 earlier milestones');
    expect(v.laterText).toBe('Show the rest, up to 5,000');
    expect(ns(v)).toEqual(['500', '600', 'You', '700', '750', '800', '900', '1,000']);
    expect(at(v, '500')).toMatchObject({ what: 'Drift gem, Low crate', muted: 'Pickup speed cap +0.10', tag: 'Ready', tone: 'ready', shape: 'diamond' });
    expect(at(v, '600')).toMatchObject({ what: 'Market listings +5', muted: '', tag: '', tone: 'passed', shape: 'circle' });
    expect(at(v, 'You')).toMatchObject({ what: '612', muted: '', tag: '88 to the next one', tone: 'you', shape: 'bar' });
    expect(at(v, '700')).toMatchObject({ what: 'Mule capacity +100', tag: 'in 88', tone: 'next' });
    expect(at(v, '750')).toMatchObject({ what: 'Mines gem, Low crate', muted: '', tag: 'in 138', tone: 'next', shape: 'diamond' });
    expect(at(v, '800')).toMatchObject({ tag: 'in 188', tone: 'ahead' });
    expect(at(v, '1,000')).toMatchObject({ what: 'Plateau gem, Low crate, Drift Pack', muted: 'Pickup speed cap +0.10' });
  });
  it('the bar never reads full while a payout is still ahead', () => {
    expect(buildStampsView(ladderState(1999), CLOSED).barPct).toBe(99);
    expect(buildStampsView(ladderState(612), CLOSED).barPct).toBe(45);
  });
  it('rows in any order give the same view', () => {
    const s = ladderState(612, { claimed: [100, 250] });
    const open = { earlier: true, later: true };
    expect(buildStampsView({ ...s, rows: [...s.rows].reverse() }, open)).toEqual(buildStampsView(s, open));
  });
  it('earlier and later open the whole ladder; a collected rung says so', () => {
    const v = buildStampsView(ladderState(612, { claimed: [100, 250] }), { earlier: true, later: true });
    expect([v.earlierText, v.laterText]).toEqual(['Hide earlier milestones', 'Show fewer']);
    expect(ns(v).slice(0, 4)).toEqual(['100', '200', '250', '300']);
    expect(ns(v).at(-1)).toBe('5,000');
    expect(at(v, '100')).toMatchObject({ what: 'Marketplace gem', muted: 'Market listings +5', tag: 'Collected', tone: 'passed' });
    expect(at(v, '1,750')).toMatchObject({ what: 'Medium crate', muted: '', shape: 'diamond' });
  });
  it('one earlier milestone, one stamp', () => {
    expect(buildStampsView(ladderState(200, { claimed: [100] }), CLOSED).earlierText).toBe('Show 1 earlier milestone');
    expect(buildStampsView(ladderState(1), CLOSED).totalLabel).toBe('stamp on this account');
  });
  it('0 stamps: You first, nothing earlier, nothing ready', () => {
    const v = buildStampsView(ladderState(0), CLOSED);
    expect(ns(v)).toEqual(['You', '100', '200', '250', '300', '400']);
    expect(v.earlierText).toBeNull();
    expect(v.ready).toBeNull();
    expect(v.barPct).toBe(0);
    expect([v.payGap, v.payWhat]).toEqual(['100 to the next payout:', 'Marketplace gem']);
    expect(at(v, 'You').tag).toBe('100 to the next one');
  });
  it('5,000 stamps: every payout and milestone reached', () => {
    const v = buildStampsView(ladderState(5000), CLOSED);
    expect([v.payGap, v.payWhat, v.barPct]).toEqual(['Every payout reached', '', 100]);
    expect(at(v, 'You')).toMatchObject({ what: '5,000', muted: 'Every milestone reached', tag: '' });
    expect(v.laterText).toBeNull();
    expect(ns(v).at(-1)).toBe('You');
  });
  it('best above the total: placed by the best, and a gem the total no longer covers is not ready', () => {
    const s = ladderState(960, { highWater: 1040, claimed: [100, 250, 500, 750], claimedCrates: [1000] });
    const v = buildStampsView(s, CLOSED);
    expect(v.total).toBe('960');
    expect(v.bestNote).toBe('Milestones count your best: 1,040');
    expect(v.ready).toBeNull();
    expect(at(v, 'You').what).toBe('1,040');
    expect(at(v, '1,000')).toMatchObject({ what: 'Plateau gem', muted: 'Low crate, Drift Pack collected, Pickup speed cap +0.10', tag: 'Gem in 40', tone: 'passed' });
  });
  it('a ready rung names what waits; the collected part is muted', () => {
    const v = buildStampsView(ladderState(520, { claimed: [100, 250], claimedCrates: [500] }), CLOSED);
    expect(at(v, '500')).toMatchObject({ what: 'Drift gem', muted: 'Low crate collected, Pickup speed cap +0.10', tag: 'Ready', tone: 'ready' });
  });
  it('a ready crate beside a gem the total no longer covers', () => {
    const v = buildStampsView(ladderState(230, { highWater: 260, claimed: [100] }), CLOSED);
    expect(at(v, '250')).toMatchObject({ what: 'Low crate', muted: 'Gem in 20', tag: 'Ready' });
  });
  it('a crate-only rung has a name although its label is empty', () => {
    const v = buildStampsView(ladderState(1700), CLOSED);
    expect(at(v, '1,750')).toMatchObject({ what: 'Medium crate', muted: '', tag: 'in 50', shape: 'diamond' });
    expect(v.payWhat).toBe('Medium crate');
  });
});

describe('stamp notices', () => {
  const claimed = [100];
  const s = (total: number, o: Parameters<typeof ladderState>[1] = {}) => ladderState(total, { claimed, ...o });

  it('the first state is the baseline', () => {
    expect(new StampNotices().next(s(2000))).toBeNull();
  });
  it('740 to 760: one notice for 750 with its rewards', () => {
    const n = new StampNotices();
    n.next(s(740));
    expect(n.next(s(760))).toEqual({ threshold: 750, rewards: [reward(750, 'gem', 'Mines gem'), reward(750, 'crate', 'Low crate')] });
    expect(n.next(s(760))).toBeNull();
  });
  it('240 to 510: one notice for 500 with everything new', () => {
    const n = new StampNotices();
    n.next(s(240));
    const got = n.next(s(510));
    expect(got?.threshold).toBe(500);
    expect(got?.rewards.map((r) => `${r.threshold} ${r.name}`)).toEqual(['250 Town Network gem', '250 Low crate', '500 Drift gem', '500 Low crate']);
  });
  it('a rung that pays nothing at Watari is silent', () => {
    const n = new StampNotices();
    n.next(s(590));
    expect(n.next(s(610))).toBeNull();
  });
  it('the total falling and rising again under the same best is silent', () => {
    const n = new StampNotices();
    n.next(s(760));
    expect(n.next(s(700, { highWater: 760 }))).toBeNull();
    expect(n.next(s(760))).toBeNull();
  });
  it('a gem the total does not cover is not announced', () => {
    const n = new StampNotices();
    n.next(s(240));
    expect(n.next(s(240, { highWater: 260 }))?.rewards.map((r) => r.name)).toEqual(['Low crate']);
  });
  it('the system turned on is silent', () => {
    const n = new StampNotices();
    n.next(s(100, { enabled: false }));
    expect(n.next(s(2000))).toBeNull();
    expect(n.next(s(2000, { enabled: false }))).toBeNull();
    expect(n.next(s(2500))).toBeNull();
  });
  it('no state, then a high count, is silent', () => {
    const n = new StampNotices();
    n.next(s(100));
    expect(n.next(null)).toBeNull();
    expect(n.next(s(2000))).toBeNull();
  });
  it('reset, then a high count, is silent', () => {
    const n = new StampNotices();
    n.next(s(100));
    n.reset();
    expect(n.next(s(2000))).toBeNull();
  });
});
