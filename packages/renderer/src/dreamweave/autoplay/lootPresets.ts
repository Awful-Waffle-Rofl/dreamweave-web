/** DreamWeave fork, auto-play: the loot presets the Loot switch offers beside the player's own file. */
import { ObjectDescriptionFlag, type LootRule } from '@ac/shared';

export type LootPresetId = 'starter' | 'light';
export const DEFAULT_LOOT_PRESET: LootPresetId = 'starter';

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

const COMMON: LootRule[] = [
  { label: 'Rares', action: 'keep', match: { props: [{ kind: 'did', key: 52, op: 'eq', value: RARE_UNDERLAY }] } },
  { label: 'Pyreals and trade notes', action: 'keep', match: { types: ['Money', 'Promissory Note'] } },
  ...DREAMWEAVE_IDS.map(([first, last]): LootRule => ({
    label: 'DreamWeave currency and tokens', action: 'keep',
    match: { props: [{ kind: 'wcid', key: 0, op: 'ge', value: first }, { kind: 'wcid', key: 0, op: 'le', value: last }] },
  })),
  // The server's item type Key covers lockpicks too; they are left here, before any later rule could take one.
  { label: 'Lockpicks (left)', action: 'ignore', match: { types: ['Key'], descFlags: ObjectDescriptionFlag.Lockpick } },
  { label: 'Keys', action: 'keep', match: { types: ['Key'] } },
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

export const LOOT_PRESETS: Readonly<Record<LootPresetId, { label: string; rules: LootRule[] }>> = {
  starter: { label: 'Starter', rules: [...COMMON, ...BY_WORTH] },
  light: { label: 'Light', rules: COMMON },
};
