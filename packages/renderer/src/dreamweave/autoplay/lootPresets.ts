/** DreamWeave fork, auto-play: the loot presets the Loot switch offers beside the player's own file. */
import { ObjectDescriptionFlag, type LootRule } from '@ac/shared';

export type LootPresetId = 'quest' | 'starter' | 'light';
export const DEFAULT_LOOT_PRESET: LootPresetId = 'quest';

/** The rare icon underlay (0x06005B0C) as a DID test reads it: the low 24 bits. */
const RARE_UNDERLAY = 0x005b0c;

/**
 * DreamWeave's own currency and tokens, by class id (first, last). Only publicly announced items go here; nothing that
 * reveals a quest step (spec "Presets").
 */
const DREAMWEAVE_IDS: ReadonlyArray<readonly [number, number]> = [
  [1000500, 1000999], // class ability tokens
  [1001600, 1001600], // Prismatic Drift Stone
  [1002000, 1002499], // class ability tokens
  [1002531, 1002531], // Raw Drift Crystal
  [1004100, 1004101], // ML Treasure Map, Marae Lassel Doubloon
  [1007000, 1007004], // Fiber, Knot, Knotting Pouch, Pattern, Knotted Thread Cache
  [1007400, 1007402], // Atlan Drift infusions
];

const byIds = (label: string, ids: ReadonlyArray<readonly [number, number]>): LootRule[] => ids.map(([first, last]) => ({
  label, action: 'keep',
  match: { props: [{ kind: 'wcid', key: 0, op: 'ge', value: first }, { kind: 'wcid', key: 0, op: 'le', value: last }] },
}));

const RARES: LootRule = { label: 'Rares', action: 'keep', match: { props: [{ kind: 'did', key: 52, op: 'eq', value: RARE_UNDERLAY }] } };
const DREAMWEAVE_CURRENCY = byIds('DreamWeave currency and tokens', DREAMWEAVE_IDS);

const KEYS: LootRule[] = [
  // The server's item type Key covers lockpicks too; they are left here, before any later rule could take one.
  { label: 'Lockpicks (left)', action: 'ignore', match: { types: ['Key'], descFlags: ObjectDescriptionFlag.Lockpick } },
  { label: 'Keys', action: 'keep', match: { types: ['Key'] } },
];

const COMMON: LootRule[] = [
  RARES,
  { label: 'Pyreals and trade notes', action: 'keep', match: { types: ['Money', 'Promissory Note'] } },
  ...DREAMWEAVE_CURRENCY,
  ...KEYS,
  // The full buff list burns these. The type keeps out look-alikes that are no component.
  { label: 'Spell components', action: 'keep', match: { types: ['Spell Components'], name: '( Scarab| Pea)$|^Prismatic Taper$' } },
  // By the Healer flag, which carried kits have too: the count of what is held reads the same rule. The server sets that
  // flag on stamina and mana kits as well, so the name narrows it to the ones that heal health.
  { label: 'Healing kits', action: 'keep-up-to', count: 5, match: { descFlags: ObjectDescriptionFlag.Healer, name: 'Healing|Health Kit|Herbal Kit' } },
];

/** Starting values, to be tuned from live runs against how fast a starting pack fills. */
const BY_WORTH: LootRule[] = [
  { label: 'Worth 2,500 and light', action: 'keep', match: { valueAtLeast: 2500, burdenAtMost: 50 } },
  { label: 'Worth 10,000', action: 'keep', match: { valueAtLeast: 10_000, burdenAtMost: 300 } },
];

/**
 * What DreamWeave's own quests ask for and creatures drop, by class id (first, last). The ids come from the server
 * repo's tools/loot-catalog/dreamweave-items.tsv, plus the later turn-ins missing there. Ids only, under one label: a
 * name here would give a quest away.
 */
const DREAMWEAVE_QUEST_IDS: ReadonlyArray<readonly [number, number]> = [
  [1000048, 1000048], [1000084, 1000084], [1000107, 1000107], [1000137, 1000137], [1000168, 1000168],
  [1001075, 1001075], [1001200, 1001200], [1002545, 1002545], [1002548, 1002548],
  [1003065, 1003065], [1003220, 1003221], [1003224, 1003225], [1003233, 1003240], [1003242, 1003243],
  [1003368, 1003368], [1003378, 1003382], [1003384, 1003384], [1003862, 1003862],
  [1004121, 1004121], [1005511, 1005511], [1006153, 1006160],
  [1008460, 1008461], [1008755, 1008757], [1008802, 1008802],
  [1009203, 1009203], [1009226, 1009226], [1009287, 1009287],
];

const MISC = ['Misc'];
const trophy = (label: string, name: string, more: LootRule['match'] = {}): LootRule => ({ label, action: 'keep', match: { name, ...more } });
const upTo = (count: number, label: string, name: string, more: LootRule['match'] = {}): LootRule => ({ label, action: 'keep-up-to', count, match: { name, ...more } });

/** Up to `count` of each kind: one rule a kind, as a rule counts everything it matches and each kind is a quest of its own. */
const eachUpTo = (count: number, names: string[]): LootRule[] => names.map((name) => upTo(count, name, `^${name}$`));

/**
 * The "Quest & Trophies" part of the DreamWeave Beginner loot template on www.acdreamweave.com (its trophy list is
 * curated from LootSnob V4): every rule that is on there, and those off there that take a creature's drop a step of
 * our quest guides waits for by class id (marked "guide"). Left out: Summoning essences, picked by rating as gear is.
 * No more of what the guides name is added (owner 2026-12-27).
 */
const TROPHIES: LootRule[] = [
  // Quest trophies.
  trophy('Lucky Gold Letter', 'Lucky Gold Letter'), // guide
  trophy('Scarlet Red Letter', 'Scarlet Red Letter'), // guide
  trophy('Clay Figurine', 'Clay Figurine'),
  trophy('Corrupted Essence', 'Corrupted Essence'),
  trophy('Crystal shards', 'Cracked Shard|Tiny Shard|Small Shard'),
  trophy('Daimyo mask', 'Daimyo', { types: ['Armor'] }),
  trophy('Dire Champion Token', 'Dire Champion Token'),
  trophy('Eater jaws', 'Eater Jaw'),
  trophy('Augmentation gems', 'Augmentation Gem'),
  // By their own names: the template's "Spine|Carapace" also takes a 2,400 burden shell no quest wants.
  trophy('Olthoi egg orchard trophies', '^Olthoi (Ripper Spine|(Slasher|Slayer) Carapace|Larvae Steak)', { types: MISC }),
  trophy('Insignia', '^((?!Gold Tumerok).)*Insignia', { types: MISC }),
  trophy('Torn Strip of Parchment', 'Torn Strip of Parchment'),
  trophy('Infused Amber Shard', 'Infused Amber Shard'),
  trophy('Viridian Essence', 'Viridian Essence'),
  trophy('Large Stone Tablet', 'Large Stone Tablet'),
  trophy('Idol Gem', '^Idol Gem$'), // guide
  trophy('Ornate Bone Key', 'Ornate Bone Key'), // guide
  trophy('Vial of Organic Acid', 'Vial of Organic Acid'), // guide
  trophy('Flagging items', "Yellow Jewel|Swamp Stone|Sezzherei's Lair"), // guide
  // The gems that open a quest's dungeon.
  trophy('Quest portal gems', "Dark Monolith Caverns|Drudge Fight|Gold Hill Ruins|Lair of The Homunculus|Niffis Fighting Pits|Oubliette|Resting Place|Cavernous Olthoi Chasm|Dark Towers|Caul Asylum|The Orphanage", { types: ['Gem'] }), // guide
  // guide
  ...eachUpTo(10, ['Armored Tusker Tusk', 'Assailer Tusk', 'Devastator Tusk', "Fledgemaster's Tusk", 'Female Tusker Tusk', 'Goldenback Tusker Tusk', 'Male Tusker Tusk', 'Plated Tusker Tusk',
    'Rampager Tusk', 'Sharp Tusker Slave Tusk', 'Silver Tusker Tusk', 'Snow Tusker Leader Tusk', 'Tusker Crimsonback Tusk', 'Tusker Guard Tusk', 'Tusker Liberator Tusk', 'Tusker Redeemer Tusk', 'Tusker Slave Tusk']),
  // guide
  ...eachUpTo(10, ['Brood Matron Pincer', 'Eviscerator Pincer', 'Gardener Pincer', 'Harvester Pincer', 'Hive Eviscerator Pincer', 'Hive Warrior Pincer', 'Legionary Pincer', 'Mutilator Pincer',
    'Soldier Pincer', 'Warrior Pincer', 'Worker Pincer']),
  upTo(20, 'Red Veined Grub', 'Red Veined Grub'),
  upTo(3, 'Olthoi scent glands', 'Coruscating Olthoi Scent Gland'),
  upTo(20, 'Blighted Mana Crystal', 'Blighted Mana Crystal'), // guide
  upTo(20, 'Glowing Jungle Lily', 'Glowing Jungle Lily'), // guide
  upTo(30, 'Glowing Moar Gland', 'Glowing Moar Gland'), // guide
  upTo(10, 'Phyntos Honey', '^Phyntos Honey$'), // guide
  upTo(1, "Phyntos Queen's Abdomen", "Phyntos Queen's Abdomen"), // guide
  upTo(8, 'Pyre Skeleton Jaw', 'Pyre Skeleton Jaw'), // guide
  upTo(10, 'Snow Tusker Blood', 'Snow Tusker Blood'),
  upTo(15, 'Broken Stone Tablet', 'Broken Stone Tablet'), // guide
  upTo(15, "Engraved A'nekshay Bracers", "Engraved A'nekshay Bracers"), // guide
  upTo(15, 'Prickly Pear', 'Prickly Pear'), // guide
  upTo(1, 'Butterscotch Suckling', 'Butterscotch Suckling'), // guide
  // Boss trophies. The template's pyreal rule takes the first two by its bare "Bar"; ours names them.
  ...eachUpTo(1, ['Robber Baron Head', "Barbaric Mukkir Nest-lord's Head"]),
  ...["Giant Blessed Moarsman's Severed Head", "Tchk'Tain the Tender's Severed Head", "Moarsman Blight-caller's Severed Head", "Tch'Keryk the Emissary's Severed Head"].map((name) => upTo(1, name, name)),
  ...['Stone Fists', 'Azaxis', "Crowley's", 'Demon Swarm', 'The Master', 'Gladiator Diemos', 'Pumpkin King', 'Thunder Chicken', 'Very Mad Cow'].map((name) => upTo(1, `${name} token`, `${name}.* Token$`)),
  upTo(1, 'Golden Egg', '^Golden Egg$'),
  trophy('Singularity Caul boss trophies', "Scroll of Raven Fury|Atakir's Blade|Gikar's Dream|Plaguefang's Hide|Puppeteer's Skull|Scourge's Hide|Snarl's Hide|Carenzi Fangs|Doll's Eye|Doomshark Hide|Nefane|Mite Leg Bone"),
  // Currency and crafting drops.
  // (A Misc item to the server, as the Ornate Bone Key is: the Keys rule does not see it.)
  trophy('Shattered Legendary Key', 'Shattered Legendary Key'),
  trophy('Quest currency', "Colosseum Coin|A'nekshay Token|Small Olthoi Venom Sac|Ornate Gear Marker|Ancient Mhoire Coin|Mutated Olthoi Gland"),
  trophy('Ancient trinkets', 'Trinket', { types: ['Gem'] }),
  trophy('Coconut', '^Coconut$', { types: ['Cooking Base'] }),
  trophy('Gem of Luminance', 'Luminance'),
  trophy('Identification Plate', 'Identification Plate'),
  trophy('Mattekar hides', '(Hoary|Canescent|Swarthy) Mattekar'),
  trophy('Society Band', 'Society Band'),
  trophy("Ulgrim's Scroll", "Ulgrim's Scroll"),
  trophy('Pyreal motes, slivers, nuggets and bars', 'Pyreal (Mote|Sliver|Nugget|Bar)s?$', { types: MISC }),
  trophy('Diamond Powder', 'Diamond Powder'),
  trophy('Aetherium', 'Aetherium-infused Gear|Large Aetherium Power Core'),
  upTo(10, 'Aetherium Power Core', '^Aetherium Power Core$'), // guide
  trophy('Rynthid masks', 'Rynthid', { types: ['Armor'] }),
  trophy('Purified Mouryou weapons', 'Mouryou'),
  upTo(1000, 'Encapsulated Spirit', 'Encapsulated Spirit'),
];

/** Quest items only: no gear by its worth, no coins, components or healing kits (owner 2026-12-27; the default). */
const QUEST: LootRule[] = [
  RARES,
  { label: 'Trade notes', action: 'keep', match: { types: ['Promissory Note'] } },
  ...DREAMWEAVE_CURRENCY,
  ...byIds('DreamWeave quest items', DREAMWEAVE_QUEST_IDS),
  ...KEYS,
  ...TROPHIES,
];

/** In the order the filter list shows them. */
export const LOOT_PRESETS: Readonly<Record<LootPresetId, { label: string; rules: LootRule[] }>> = {
  quest: { label: 'Quest Items', rules: QUEST },
  starter: { label: 'Starter', rules: [...COMMON, ...BY_WORTH] },
  light: { label: 'Light', rules: COMMON },
};
