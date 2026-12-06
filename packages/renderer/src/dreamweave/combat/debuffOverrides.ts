/**
 * Client-side identity overrides for two class-ability debuffs that the server sends under a borrowed spell id
 * (debuff-feed-v1 carries only `u32 spellId` + `f32 remaining`, so the id is all the client has):
 *  - 6324 "Gauntlet Vulnerability Self" is Hunter's Mark (ACE HuntersMarkAbility.MarkIdentitySpell). No player can cast
 *    it, so every 6324 on a creature is a Hunter's Mark.
 *  - 5947 "Apprentice Soldier's Dirty Fighting Aptitude" is Pocket Sand (ACE Player_ClassAbilityCombat.TryPocketSand),
 *    but a monster's attack-skills debuff (DebuffEffect.ApplyAttackSkills) and real Dirty Fighting send the same id with
 *    the same shape, and nothing on the wire (no caster, no category, no flags) tells them apart, so the label names both.
 * Each gets its own inline badge instead of the borrowed spell's icon. Every other spell id is untouched.
 */

export interface DebuffOverride { name: string; iconUrl: string }

const svgUrl = (body: string): string =>
  `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${body}</svg>`)}`;

/** A red crosshair on a dark disc. */
const HUNTERS_MARK_ICON = svgUrl(
  '<circle cx="16" cy="16" r="15" fill="#2a1414" stroke="#7a2a2a" stroke-width="1"/>'
  + '<circle cx="16" cy="16" r="8" fill="none" stroke="#e24a3a" stroke-width="2"/>'
  + '<path d="M16 3v8M16 21v8M3 16h8M21 16h8" stroke="#e24a3a" stroke-width="2" stroke-linecap="round"/>'
  + '<circle cx="16" cy="16" r="1.6" fill="#ffd36b"/>');

/** A sand-coloured fistful of flying grains on a dark disc. */
const POCKET_SAND_ICON = svgUrl(
  '<circle cx="16" cy="16" r="15" fill="#2b2418" stroke="#7a6a3a" stroke-width="1"/>'
  + '<path d="M7 20c3-6 8-9 14-9 2 0 4 1 4 3 0 3-4 6-9 7-4 1-8 1-9-1z" fill="#d8b56a"/>'
  + '<g fill="#f0d79a"><circle cx="24" cy="9" r="1.6"/><circle cx="27" cy="14" r="1.3"/><circle cx="22" cy="5.5" r="1.1"/>'
  + '<circle cx="27.5" cy="19.5" r="1"/><circle cx="12" cy="25" r="1.2"/></g>');

export const HUNTERS_MARK_SPELL_ID = 6324;
export const POCKET_SAND_SPELL_ID = 5947;

const OVERRIDES: ReadonlyMap<number, DebuffOverride> = new Map([
  [HUNTERS_MARK_SPELL_ID, { name: "Hunter's Mark", iconUrl: HUNTERS_MARK_ICON }],
  [POCKET_SAND_SPELL_ID, { name: 'Pocket Sand / Dirty Fighting', iconUrl: POCKET_SAND_ICON }],
]);

export function debuffOverride(spellId: number): DebuffOverride | null {
  return OVERRIDES.get(spellId) ?? null;
}
