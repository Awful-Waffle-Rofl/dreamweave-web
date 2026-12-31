/**
 * The server's stamp ladder: threshold, gem, crate tier, Drift Pack and wire label, generated from ACE
 * Content/quest-stamps/milestones.json. The wire sends the JSON label as it is (QuestStampMilestones.cs).
 */
import type { StampLadderRow, StampsState } from '../../packages/renderer/src/dreamweave/quests/questTracker.js';

const LADDER: Array<[number, boolean, 0 | 1 | 2 | 3, boolean, string]> = [
  [100, true, 0, false, 'Portal gem: Marketplace, Market listings +5'],
  [200, false, 0, false, 'Mule capacity +100'],
  [250, true, 1, false, 'Portal gem: Town Network'],
  [300, false, 0, false, 'Market listings +5'],
  [400, false, 0, false, 'Buff duration +5%'],
  [500, true, 1, false, 'Portal gem: Drift, Pickup speed cap +0.10'],
  [600, false, 0, false, 'Market listings +5'],
  [700, false, 0, false, 'Mule capacity +100'],
  [750, true, 1, false, 'Portal gem: Mines'],
  [800, false, 0, false, 'Market listings +5'],
  [900, false, 0, false, 'Buff duration +5%'],
  [1000, true, 1, true, 'Portal gem: Plateau, Pickup speed cap +0.10'],
  [1100, false, 0, false, 'Market listings +5'],
  [1200, false, 0, false, 'Mule capacity +100'],
  [1250, true, 2, false, 'Portal gem: Lifestone'],
  [1300, false, 0, false, 'Market listings +5'],
  [1400, false, 0, false, 'Buff duration +5%'],
  [1500, true, 2, false, 'Portal gem: Allegiance Mansion, Pickup speed cap +0.10'],
  [1600, false, 0, false, 'Market listings +5'],
  [1700, false, 0, false, 'Mule capacity +100'],
  [1750, false, 2, false, ''],
  [1800, false, 0, false, 'Market listings +5'],
  [1900, false, 0, false, 'Buff duration +5%'],
  [2000, false, 2, true, 'Pickup speed cap +0.10'],
  [2100, false, 0, false, 'Market listings +5'],
  [2200, false, 0, false, 'Mule capacity +100'],
  [2250, false, 3, false, ''],
  [2300, false, 0, false, 'Market listings +5'],
  [2400, false, 0, false, 'Buff duration +5%'],
  [2500, false, 3, false, 'Pickup speed cap +0.10'],
  [2600, false, 0, false, 'Market listings +5'],
  [2700, false, 0, false, 'Mule capacity +100'],
  [2750, false, 3, false, ''],
  [2800, false, 0, false, 'Market listings +5'],
  [2900, false, 0, false, 'Buff duration +5%'],
  [3000, false, 3, true, 'Pickup speed cap +0.10'],
  [3100, false, 0, false, 'Market listings +5'],
  [3200, false, 0, false, 'Mule capacity +100'],
  [3250, false, 3, false, ''],
  [3300, false, 0, false, 'Market listings +5'],
  [3400, false, 0, false, 'Buff duration +5%'],
  [3500, false, 3, false, 'Pickup speed cap +0.10'],
  [3600, false, 0, false, 'Market listings +5'],
  [3700, false, 0, false, 'Mule capacity +100'],
  [3750, false, 3, false, ''],
  [3800, false, 0, false, 'Market listings +5'],
  [3900, false, 0, false, 'Buff duration +5%'],
  [4000, false, 3, true, 'Pickup speed cap +0.10'],
  [4100, false, 0, false, 'Market listings +5'],
  [4200, false, 0, false, 'Mule capacity +100'],
  [4250, false, 3, false, ''],
  [4300, false, 0, false, 'Market listings +5'],
  [4400, false, 0, false, 'Buff duration +5%'],
  [4500, false, 3, false, 'Pickup speed cap +0.10'],
  [4600, false, 0, false, 'Market listings +5'],
  [4700, false, 0, false, 'Mule capacity +100'],
  [4750, false, 3, false, ''],
  [4800, false, 0, false, 'Market listings +5'],
  [4900, false, 0, false, 'Buff duration +5%'],
  [5000, false, 3, true, 'Pickup speed cap +0.10'],
];

/**
 * The ladder as a character at `total` stamps gets it. `claimed` lists the rungs whose rewards were all collected;
 * `claimedCrates` those whose crate (and pack) the account collected while this character's gem is still there.
 */
export function ladderState(
  total: number, o: { highWater?: number; claimed?: number[]; claimedCrates?: number[]; enabled?: boolean } = {},
): StampsState {
  const highWater = o.highWater ?? total;
  const rows: StampLadderRow[] = LADDER.map(([threshold, gem, crate, pack, label]) => {
    const all = o.claimed?.includes(threshold) ?? false;
    const account = all || (o.claimedCrates?.includes(threshold) ?? false);
    return {
      threshold, reached: threshold <= highWater, gem, gemClaimed: gem && all, crate, crateClaimed: crate > 0 && account,
      pack, packClaimed: pack && account, label,
    };
  });
  return { ownCount: total, accountTotal: total, highWater, enabled: o.enabled ?? true, rows };
}
