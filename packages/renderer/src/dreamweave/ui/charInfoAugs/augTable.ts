/**
 * DreamWeave Character Information augmentation list: the static table.
 *
 * Built from the augmentation / NPC recon (aug-npc-map.json: ACE PropertyInt ids, the retail and fork NPC
 * placements, the gem prices). Gearcraft (293) and Nether resistance (327) are left out: no NPC sells them.
 * Group order is the approved mockup's. `max` 0 means no cap (the DreamWeave gems). Luminance costs are
 * per level; the three DreamWeave gems are priced in Blank Augmentation Gems on a Fibonacci curve
 * (ACE CustomAugmentations.cs: cost(owned) = fib(owned + 1)).
 */

export interface AugNpc {
  name: string;
  town: string;
  /** Map coordinates as the retail map reads them ('95.6N, 57.1W'); null where the NPC has none. */
  coords: string | null;
  /** True when the coordinates are a landblock-centre guess (indoor cell), so the tooltip says "about". */
  approx?: boolean;
  /** Free-form qualifier such as 'Levels 1-5'; '' when there is none. */
  note: string;
}

export interface AugEntry {
  /** PropertyInt id the server sends the count in. */
  id: number;
  name: string;
  /** Most the character can hold; 0 = uncapped. */
  max: number;
  desc: string;
  /** Price line for the tooltip; null leaves the Cost line out. */
  cost: string | null;
  npcs: AugNpc[];
}

export interface AugGroup {
  name: string;
  kind: 'xp' | 'lum';
  items: AugEntry[];
}

export const AUG_GROUPS: readonly AugGroup[] = [
  {
    name: 'Attributes', kind: 'xp',
    items: [
      { id: 218, name: 'Reinforcement of the Lugians', max: 10, desc: 'Using this gem will grant you 5 extra points to your innate Strength attribute.', cost: '500 million XP',
        npcs: [{ name: 'Fiun Luunere', town: 'Fiun', coords: '95.6N, 57.1W', note: '' }] },
      { id: 219, name: 'Bleeargh\'s Fortitude', max: 10, desc: 'Using this gem will grant you 5 extra points to your innate Endurance attribute.', cost: '500 million XP',
        npcs: [{ name: 'Fiun Ruun', town: 'Fiun', coords: '95.6N, 57.1W', note: '' }] },
      { id: 220, name: 'Oswald\'s Enhancement', max: 10, desc: 'Using this gem will grant you 5 extra points to your innate Coordination attribute.', cost: '500 million XP',
        npcs: [{ name: 'Fiun Bayaas', town: 'Fiun', coords: '95.6N, 57.1W', note: '' }] },
      { id: 221, name: 'Siraluun\'s Blessing', max: 10, desc: 'Using this gem will grant you 5 extra points to your innate Quickness attribute.', cost: '500 million XP',
        npcs: [{ name: 'Fiun Riish', town: 'Fiun', coords: '95.6N, 57.1W', note: '' }] },
      { id: 222, name: 'Enduring Calm', max: 10, desc: 'Using this gem will grant you 5 extra points to your innate Focus attribute.', cost: '500 million XP',
        npcs: [{ name: 'Fiun Vasherr', town: 'Fiun', coords: '95.6N, 57.1W', note: '' }] },
      { id: 223, name: 'Steadfast Will', max: 10, desc: 'Using this gem will grant you 5 extra points to your innate Self attribute.', cost: '500 million XP',
        npcs: [{ name: 'Fiun Noress', town: 'Fiun', coords: '95.6N, 57.1W', note: '' }] },
    ],
  },
  {
    name: 'Resistances', kind: 'xp',
    items: [
      { id: 240, name: 'Blade Turner', max: 2, desc: 'Using this gem will grant you 10% extra resistance to Slashing damage.', cost: '2 billion XP',
        npcs: [{ name: 'Ilin Wis', town: 'Hebian-to', coords: '39.5S, 83.2E', note: '' }] },
      { id: 241, name: 'Arrow Turner', max: 2, desc: 'Using this gem will grant you 10% extra resistance to Piercing damage.', cost: '2 billion XP',
        npcs: [{ name: 'Kyujo Rujen', town: 'Hebian-to', coords: '39.3S, 83.4E', note: '' }] },
      { id: 242, name: 'Mace Turner', max: 2, desc: 'Using this gem will grant you 10% extra resistance to Bludgeon damage.', cost: '2 billion XP',
        npcs: [{ name: 'Nawamara Dia', town: 'Hebian-to', coords: '39.3S, 83.1E', note: '' }] },
      { id: 243, name: 'Caustic Enhancement', max: 2, desc: 'Using this gem will grant you 10% extra resistance to Acid damage.', cost: '2 billion XP',
        npcs: [{ name: 'Shujio Milao', town: 'Hebian-to', coords: '38.9S, 83.3E', note: '' }] },
      { id: 244, name: 'Fiery Enhancement', max: 2, desc: 'Using this gem will grant you 10% extra resistance to Fire damage.', cost: '2 billion XP',
        npcs: [{ name: 'Rikshen Ri', town: 'Hebian-to', coords: '39.1S, 83.3E', note: '' }] },
      { id: 245, name: 'Icy Enhancement', max: 2, desc: 'Using this gem will grant you 10% extra resistance to Cold damage.', cost: '2 billion XP',
        npcs: [{ name: 'Lu Bao', town: 'Hebian-to', coords: '39.1S, 83.3E', note: '' }] },
      { id: 246, name: 'Storm\'s Enhancement', max: 2, desc: 'Using this gem will grant you 10% extra resistance to Electric damage.', cost: '2 billion XP',
        npcs: [{ name: 'Enli Yuo', town: 'Hebian-to', coords: '39.2S, 83.3E', note: '' }] },
    ],
  },
  {
    name: 'Combat', kind: 'xp',
    items: [
      { id: 300, name: 'Master of the Steel Circle', max: 1, desc: 'Your skill at using all melee weapons is increased.', cost: '2 billion XP',
        npcs: [{ name: 'Carlito Gallo', town: 'Silyun', coords: '87.3N, 70.5W', note: '' }] },
      { id: 301, name: 'Master of the Focused Eye', max: 1, desc: 'Your skill at using all missile weapons is increased.', cost: '2 billion XP',
        npcs: [{ name: 'Kilaf', town: 'Zaikhal', coords: '13.6N, 0.6E', note: '' }] },
      { id: 302, name: 'Master of the Five Fold Path', max: 1, desc: 'Your skill at casting all schools of magic is increased.', cost: '2 billion XP',
        npcs: [{ name: 'Rahina bint Zalanis', town: 'Zaikhal', coords: '13.6N, 0.6E', note: '' }] },
      { id: 309, name: 'Frenzy of the Slayer', max: 1, desc: 'Using this gem will increase your damage rating by 3.', cost: '2 billion XP',
        npcs: [{ name: 'Neela Nashua', town: 'Bandit Castle', coords: '66.3N, 49.8E', note: '' }] },
      { id: 310, name: 'Iron Skin of the Invincible', max: 1, desc: 'Using this gem will increase your damage reduction rating by 3.', cost: '2 billion XP',
        npcs: [{ name: 'Emily Yarow', town: 'Cragstone', coords: '24.8N, 48.4E', note: '' }] },
      { id: 298, name: 'Eye of the Remorseless', max: 1, desc: 'Using this gem will increase your chance of critical hits by 1%.', cost: '4 billion XP',
        npcs: [{ name: 'Anfram Mellow', town: 'Ayan Baqur', coords: '60.0S, 87.8W', note: '' }] },
      { id: 299, name: 'Hand of the Remorseless', max: 1, desc: 'Using this gem increases critical damage by 3%.', cost: '4 billion XP',
        npcs: [{ name: 'Alishia bint Aldan', town: 'Ayan Baqur', coords: '60.0S, 87.8W', note: '' }] },
      { id: 233, name: 'Critical Protection', max: 1, desc: 'Using this gem will grant you limited protection from critical hits.', cost: '1 billion XP',
        npcs: [{ name: 'Piersanti Linante', town: 'Sanamar', coords: '69.5N, 62.4W', note: '' }] },
      { id: 326, name: 'Jack of All Trades', max: 1, desc: 'Your versatility is increased.', cost: '4 billion XP',
        npcs: [{ name: 'Arianna the Adept', town: 'Bandit Castle', coords: '66.4N, 49.8E', note: '' }] },
    ],
  },
  {
    name: 'Magic', kind: 'xp',
    items: [
      { id: 294, name: 'Infused Creature Magic', max: 1, desc: 'Using this gem will remove your need to use a focus for Creature Magic.', cost: '2 billion XP',
        npcs: [{ name: 'Gustuv Lansdown', town: 'Cragstone', coords: '24.8N, 48.4E', note: '' }] },
      { id: 295, name: 'Infused Item Magic', max: 1, desc: 'Using this gem will remove your need to use a focus for Item Magic.', cost: '2 billion XP',
        npcs: [{ name: 'Gan Fo', town: 'Hebian-to', coords: '38.9S, 83.1E', note: '' }] },
      { id: 296, name: 'Infused Life Magic', max: 1, desc: 'Using this gem will remove your need to use a focus for Life Magic.', cost: '2 billion XP',
        npcs: [{ name: 'Akemi Fei', town: 'Hebian-to', coords: '38.9S, 83.1E', note: '' }] },
      { id: 297, name: 'Infused War Magic', max: 1, desc: 'Using this gem will remove your need to use a focus for War Magic.', cost: '2 billion XP',
        npcs: [{ name: 'Raphel Detante', town: 'Silyun', coords: '87.3N, 70.5W', note: '' }] },
      { id: 328, name: 'Infused Void Magic', max: 1, desc: 'Using this gem will remove your need to use a focus for Void Magic.', cost: '2 billion XP',
        npcs: [{ name: 'Morathe', town: 'Wilderness', coords: '88.0S, 67.2W', approx: true, note: '' }] },
      { id: 238, name: 'Archmage\'s Endurance', max: 5, desc: 'Using this gem will grant you 20% extra duration on the spells you cast.', cost: '1 billion XP',
        npcs: [{ name: 'Nawamara Ujio', town: 'Mayoi', coords: '61.8S, 81.9E', note: '' }] },
      { id: 232, name: 'Enduring Enchantment', max: 1, desc: 'After using this gem, spells that were cast on you prior to death will remain in effect when you resurrect at your Lifestone.', cost: '4 billion XP',
        npcs: [{ name: 'Erik Festus', town: 'Ayan Baqur', coords: '59.8S, 87.8W', note: '' }] },
    ],
  },
  {
    name: 'Crafting', kind: 'xp',
    items: [
      { id: 224, name: 'Ciandra\'s Essence', max: 1, desc: 'Using this gem will specialize your skill in Salvaging and raise your skill points accordingly.', cost: '1 billion XP',
        npcs: [{ name: 'Robert Crow', town: 'Cragstone', coords: '25.4N, 48.3E', note: '' }] },
      { id: 225, name: 'Yoshi\'s Essence', max: 1, desc: 'Using this gem will specialize your skill in Item Tinkering and raise your skill points accordingly.', cost: '1 billion XP',
        npcs: [{ name: 'Brienne Carlus', town: 'Cragstone', coords: '25.4N, 48.3E', note: '' }] },
      { id: 226, name: 'Jibril\'s Essence', max: 1, desc: 'Using this gem will specialize your skill in Armor Tinkering and raise your skill points accordingly.', cost: '1 billion XP',
        npcs: [{ name: 'Joshun Felden', town: 'Cragstone', coords: '25.4N, 48.3E', note: '' }] },
      { id: 227, name: 'Celdiseth\'s Essence', max: 1, desc: 'Using this gem will specialize your skill in Magic Item Tinkering and raise your skill points accordingly.', cost: '1 billion XP',
        npcs: [{ name: 'Burrell Sammrun', town: 'Cragstone', coords: '25.4N, 48.3E', note: '' }] },
      { id: 228, name: 'Koga\'s Essence', max: 1, desc: 'Using this gem will specialize your skill in Weapon Tinkering and raise your skill points accordingly.', cost: '1 billion XP',
        npcs: [{ name: 'Lenor Turk', town: 'Cragstone', coords: '25.4N, 48.3E', note: '' }] },
      { id: 235, name: 'Ciandra\'s Fortune', max: 4, desc: 'Using this gem will make you receive 25% more material each time you salvage.', cost: '1 billion XP',
        npcs: [{ name: 'Kris Cennis', town: 'Cragstone', coords: '25.4N, 48.3E', note: '' }] },
      { id: 236, name: 'Charmed Smith', max: 1, desc: 'Using this gem will give you a 5% better chance to succeed on imbue craft interactions.', cost: '2 billion XP',
        npcs: [{ name: 'Lug', town: 'Refuge', coords: '2.1N, 95.1E', note: '' }] },
    ],
  },
  {
    name: 'Utility', kind: 'xp',
    items: [
      { id: 229, name: 'Shadow of the Seventh Mule', max: 1, desc: 'Using this gem will grant you an extra, eighth pack slot to carry your treasure and equipment.', cost: '4 billion XP',
        npcs: [{ name: 'Dumida bint Ruminre', town: 'Zaikhal', coords: '13.8N, 0.5E', note: '' }] },
      { id: 230, name: 'Might of the Seventh Mule', max: 5, desc: 'Using this gem will give you 20% more burden-carrying capacity for each gem used.', cost: '1 billion XP',
        npcs: [{ name: 'Husoon', town: 'Zaikhal', coords: '13.8N, 0.5E', note: '' }] },
      { id: 231, name: 'Clutch of the Miser', max: 3, desc: 'Using this gem will cause you to lose five fewer items at death.', cost: '2 billion XP',
        npcs: [{ name: 'Rohula bint Ludun', town: 'Ayan Baqur', coords: '59.8S, 87.8W', note: '' }] },
      { id: 234, name: 'Quick Learner', max: 1, desc: 'Using this gem will grant you 5% extra experience for each creature you kill.', cost: '4 billion XP',
        npcs: [{ name: 'Rickard Dumalia', town: 'Silyun', coords: '87.3N, 70.6W', note: '' }] },
      { id: 237, name: 'Innate Renewal', max: 2, desc: 'Using this gem will grant you a 100% bonus to your regeneration of Health, Mana, and Stamina while lying down, resulting in a doubled regeneration rate.', cost: '1 billion XP',
        npcs: [{ name: 'Alison Dulane', town: 'Bandit Castle', coords: '66.3N, 49.7E', note: '' }] },
    ],
  },
  {
    name: 'DreamWeave', kind: 'xp',
    items: [
      { id: 9062, name: 'Nacci\'s Vault Expansion', max: 0, desc: 'A gem carrying an accountant\'s meticulous patience: use it and the ledger of your account\'s mule vault grows by one hundred entries, for good, shared across every character you own.', cost: 'Blank Augmentation Gems: 1, 1, 2, 3, 5, 8, ... (Fibonacci, by how many you own)',
        npcs: [{ name: 'Nacci Vellatore', town: 'Drift Network, south wing', coords: null, note: '' }] },
      { id: 9063, name: 'Bo\'s Quickened Grasp', max: 0, desc: 'A gem cut to catch light between the fingers rather than in front of the eye: use it and your hands learn to close on an object a tenth faster than before.', cost: 'Blank Augmentation Gems: 1, 1, 2, 3, 5, 8, ... (Fibonacci, by how many you own)',
        npcs: [{ name: 'Bo Winterholt', town: 'Drift Network, south wing', coords: null, note: '' }] },
      { id: 9064, name: 'Fi\'s Lingering Casting', max: 0, desc: 'A gem the color of a held breath: use it and your spells linger a tenth longer than they otherwise would.', cost: 'Blank Augmentation Gems: 1, 1, 2, 3, 5, 8, ... (Fibonacci, by how many you own)',
        npcs: [{ name: 'Fi Amashiro', town: 'Drift Network, south wing', coords: null, note: '' }] },
    ],
  },
  {
    name: 'Auras', kind: 'lum',
    items: [
      { id: 333, name: 'Aura of Valor', max: 10, desc: '+1 damage rating per level.', cost: '100,000 to 550,000 luminance per level',
        npcs: [{ name: 'Nalicana', town: 'Asheron\'s Castle', coords: '21.0N, 69.2E', note: 'Levels 1-5' }, { name: 'Token-Steward Ilsaneth', town: 'Asheron\'s Castle', coords: '20.9N, 69.2E', note: 'Aura tokens' }, { name: 'Liam of Gelid', town: 'Wilderness', coords: '27.2S, 100.8W', approx: true, note: 'Levels 6-10 (Seer)' }, { name: 'Ka\'hiri', town: 'Wilderness', coords: '27.2S, 48.8E', approx: true, note: 'Levels 6-10 (Seer)' }] },
      { id: 334, name: 'Aura of Protection', max: 10, desc: '+1 damage reduction rating per level.', cost: '100,000 to 550,000 luminance per level',
        npcs: [{ name: 'Nalicana', town: 'Asheron\'s Castle', coords: '21.0N, 69.2E', note: 'Levels 1-5' }, { name: 'Token-Steward Ilsaneth', town: 'Asheron\'s Castle', coords: '20.9N, 69.2E', note: 'Aura tokens' }, { name: 'Shade of Lady Adja', town: 'Wilderness', coords: '82.4S, 93.5E', approx: true, note: 'Levels 6-10 (Seer)' }, { name: 'Lord Tyragar', town: 'Silyun', coords: '87.3N, 70.4W', note: 'Levels 6-10 (Seer)' }] },
      { id: 335, name: 'Aura of Glory', max: 10, desc: '+1 critical damage rating per level.', cost: '100,000 to 550,000 luminance per level',
        npcs: [{ name: 'Nalicana', town: 'Asheron\'s Castle', coords: '21.0N, 69.2E', note: 'Levels 1-5' }, { name: 'Token-Steward Ilsaneth', town: 'Asheron\'s Castle', coords: '20.9N, 69.2E', note: 'Aura tokens' }, { name: 'Liam of Gelid', town: 'Wilderness', coords: '27.2S, 100.8W', approx: true, note: 'Levels 6-10 (Seer)' }] },
      { id: 336, name: 'Aura of Temperance', max: 10, desc: '+1 critical damage reduction rating per level.', cost: '100,000 to 550,000 luminance per level',
        npcs: [{ name: 'Nalicana', town: 'Asheron\'s Castle', coords: '21.0N, 69.2E', note: 'Levels 1-5' }, { name: 'Token-Steward Ilsaneth', town: 'Asheron\'s Castle', coords: '20.9N, 69.2E', note: 'Aura tokens' }, { name: 'Lord Tyragar', town: 'Silyun', coords: '87.3N, 70.4W', note: 'Levels 6-10 (Seer)' }] },
      { id: 338, name: 'Aura of Aetheric Vision', max: 5, desc: '+0.1% Aetheria surge chance per level.', cost: '100,000 to 300,000 luminance per level',
        npcs: [{ name: 'Nalicana', town: 'Asheron\'s Castle', coords: '21.0N, 69.2E', note: 'Levels 1-5' }, { name: 'Token-Steward Ilsaneth', town: 'Asheron\'s Castle', coords: '20.9N, 69.2E', note: 'Aura tokens' }] },
      { id: 339, name: 'Aura of Mana Flow', max: 5, desc: 'Your items burn about 5% less mana per level.', cost: '100,000 to 300,000 luminance per level',
        npcs: [{ name: 'Nalicana', town: 'Asheron\'s Castle', coords: '21.0N, 69.2E', note: 'Levels 1-5' }, { name: 'Token-Steward Ilsaneth', town: 'Asheron\'s Castle', coords: '20.9N, 69.2E', note: 'Aura tokens' }] },
      { id: 340, name: 'Aura of Mana Infusion', max: 5, desc: 'Mana stones give your items 5% more mana per level.', cost: '100,000 to 300,000 luminance per level',
        npcs: [{ name: 'Nalicana', town: 'Asheron\'s Castle', coords: '21.0N, 69.2E', note: 'Levels 1-5' }, { name: 'Token-Steward Ilsaneth', town: 'Asheron\'s Castle', coords: '20.9N, 69.2E', note: 'Aura tokens' }] },
      { id: 342, name: 'Aura of Purity', max: 5, desc: '+1 healing rating per level.', cost: '100,000 to 300,000 luminance per level',
        npcs: [{ name: 'Nalicana', town: 'Asheron\'s Castle', coords: '21.0N, 69.2E', note: 'Levels 1-5' }, { name: 'Token-Steward Ilsaneth', town: 'Asheron\'s Castle', coords: '20.9N, 69.2E', note: 'Aura tokens' }] },
      { id: 343, name: 'Aura of the Craftsman', max: 5, desc: '+1 to your crafting skill checks per level.', cost: '100,000 to 300,000 luminance per level',
        npcs: [{ name: 'Nalicana', town: 'Asheron\'s Castle', coords: '21.0N, 69.2E', note: 'Levels 1-5' }, { name: 'Token-Steward Ilsaneth', town: 'Asheron\'s Castle', coords: '20.9N, 69.2E', note: 'Aura tokens' }] },
      { id: 344, name: 'Aura of Specialization', max: 5, desc: '+2 to your specialized skills per level.', cost: '350,000 to 550,000 luminance per level',
        npcs: [{ name: 'Ka\'hiri', town: 'Wilderness', coords: '27.2S, 48.8E', approx: true, note: 'Levels 6-10 (Seer)' }, { name: 'Shade of Lady Adja', town: 'Wilderness', coords: '82.4S, 93.5E', approx: true, note: 'Levels 6-10 (Seer)' }] },
      { id: 365, name: 'Aura of the World', max: 10, desc: '+1 to all skills per level.', cost: '100,000 to 1,000,000 luminance per level',
        npcs: [{ name: 'Nalicana', town: 'Asheron\'s Castle', coords: '21.0N, 69.2E', note: 'Levels 1-5' }, { name: 'Token-Steward Ilsaneth', town: 'Asheron\'s Castle', coords: '20.9N, 69.2E', note: 'Aura tokens' }] },
    ],
  },
];
