/**
 * Fixtures only the item popover VIEW tests and gallery use. They live apart from `itemPopoverFixtures.ts` (whose
 * `FIXTURES` list is pinned one-to-one by the model golden test) and go through the same builder context.
 */
import { aceAppraisal } from './aceAppraisal.js';
import type { PopoverFixture } from './itemPopoverFixtures.js';

const MISSILE_LAUNCHER = 0x400000;

/**
 * The widest launcher headline: a 3-digit Damage Modifier raised by an enchantment, a 3-digit Damage Bonus and a
 * 2-digit Elemental Damage Bonus, beside "Fast (25)" with its own buff mark.
 */
export const WORST_CASE_LAUNCHER: PopoverFixture = {
  name: 'worst-case launcher', title: 'Yumi of the Raging Inferno',
  weenie: { validLocations: MISSILE_LAUNCHER, ammoType: 1 },
  data: aceAppraisal({
    guid: 0x80000001, flags: 0,
    propertiesInt: new Map([[19, 18450], [5, 600], [353, 8], [204, 28], [115, 260], [176, 47]]),
    propertiesFloat: new Map([[29, 1.08], [147, 1.5], [149, 1.03]]),
    propertiesString: new Map([[16, 'A bow with a very wide headline.']]),
    spellBook: [4], activeEnchantments: [],
    weaponProfile: { damageType: 0x10, weaponTime: 25, weaponSkill: 47, damage: 120, damageVariance: 0, damageMod: 2.2, weaponLength: 0, maxVelocity: 27, weaponOffense: 1.0, maxVelocityEstimated: 0 },
    weaponEnchantment: { highlight: 0x20 | 0x4, color: 0x20 | 0x4 },
  }),
};
