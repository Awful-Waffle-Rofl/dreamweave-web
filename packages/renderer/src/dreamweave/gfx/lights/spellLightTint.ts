/**
 * Spell projectile light colour (owner report 2026-12-03: "the colour of the lighting does not match the colour of
 * the spell").
 *
 * Most retail spell projectiles carry a WHITE Setup light in the dat: Flame, Frost, Force and Acid Bolt share Setup
 * 0x0200040D (light 0xffffffff, intensity 100, falloff 8), Frost Bolt's own 0x020003F4 is white too, and so are the
 * tier variants 0x02000881-0x02000887. The projectile's colour lives in its particles, which light nothing. So in
 * this edition a white object light takes the colour of the element its object's name names, in the same palette
 * as the (dropped) elemental weapon glow (elementLight.ts). A coloured DAT light (Lightning Bolt 0xffc800ff, Acid Stream
 * 0xff009600) keeps its own colour (ServerObjects `setupLightDefs`: only a white light takes the tint), and a name that names no element keeps white
 * (Force Bolt, Whirling Blade, Shock Wave: physical damage).
 *
 * Matched on whole-word prefixes, case-insensitive, first element in ELEMENT_WORDS order that matches.
 * "Shock" is deliberately absent: Shock Wave is bludgeoning.
 */
import { ObjectDescriptionFlag, ItemType, PhysicsState } from '@ac/shared';
import { elementLightColor, UI_EFFECTS_ACID, UI_EFFECTS_FIRE, UI_EFFECTS_FROST, UI_EFFECTS_LIGHTNING } from './elementLight.js';

/** A colour (rgb 0..1) that replaces a WHITE Setup light's colour, or null (the dat's). acgl2's `ServerObjectInit.lightTint`. */
export type ObjectLightTint = readonly [number, number, number] | null;

/** Nether (void) light: a dim violet, darker than lightning's. */
export const NETHER_LIGHT_COLOR = Object.freeze([0.55, 0.3, 0.8] as const);

const ELEMENT_WORDS: ReadonlyArray<readonly [RegExp, ObjectLightTint]> = [
  [/\b(flam|fire|incinerat|inferno|blaze|scorch|magma|ember|burn)/i, elementLightColor(UI_EFFECTS_FIRE)],
  [/\b(frost|ice\b|icy|cold|hail|snow|freez|blizzard|glacia)/i, elementLightColor(UI_EFFECTS_FROST)],
  [/\b(lightning|electric|thunder)/i, elementLightColor(UI_EFFECTS_LIGHTNING)],
  [/\b(acid|corros|caustic)/i, elementLightColor(UI_EFFECTS_ACID)],
  [/\b(nether|void)/i, NETHER_LIGHT_COLOR],
];

/** The element colour a name names, or null. */
export function elementTintForName(name: string | undefined): ObjectLightTint {
  if (!name) return null;
  for (const [re, c] of ELEMENT_WORDS) if (re.test(name)) return c;
  return null;
}

/** What the tint rule reads from a server object. */
export interface TintSubject { name: string; itemType: number; objectDescFlags: number; physicsState: number }

/**
 * ServerObjectManager.objectLightTint in this edition: a projectile's (PhysicsState Missile, which ACE sets on every
 * spell projectile, SpellProjectile.cs) white lights take its name's element colour. Anything else keeps its Setup
 * lights as the dat has them: portals share a white-light Setup (0x020006F4) and some are named "Consuming Flames" or
 * "Lightning Cistern Core", creatures and players are never projectiles.
 */
export function spellLightTint(obj: TintSubject): ObjectLightTint {
  if ((obj.physicsState & PhysicsState.Missile) === 0) return null;
  if ((obj.itemType & ItemType.Creature) !== 0 || (obj.objectDescFlags & ObjectDescriptionFlag.Player) !== 0) return null;
  return elementTintForName(obj.name);
}

/**
 * The feed's `lightTintOf` source (main.ts): the host's tint rule for the object, read through the manager when it asks (the manager is built after the feed's sources, so it is looked
 * up each time). null: the dat's colours. The result reaches acgl2's `create` as `lightTint` (tests/verify-acgl2-object-feed.ts pins it with the real rule).
 */
export function lightTintSource(manager: () => { objectLightTint: ((obj: never) => ObjectLightTint) | null } | null | undefined): (obj: unknown) => ObjectLightTint {
  return (obj) => manager()?.objectLightTint?.(obj as never) ?? null;
}

/** main.ts's hook point: installs the rule on the object manager in the DreamWeave edition only. */
export function wireSpellLightTint<T extends TintSubject>(dreamWeave: boolean, objects: { objectLightTint: ((obj: T) => ObjectLightTint) | null }): void {
  if (dreamWeave) objects.objectLightTint = spellLightTint;
}
