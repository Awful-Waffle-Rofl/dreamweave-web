/**
 * The viewer's stats, for the popover's requirement marks (`requirementStatuses`). Read from PlayerState the way the
 * server's checks read the Player: buffed Current and unbuffed Base per skill and attribute, vital maxima WITHOUT the
 * vitae penalty plus the vitae multiplier, level, heritage. `wieldWaived` is left unset on purpose: the PvP-template
 * flag that makes ACE skip every wield check is not sent to the client (known limit).
 */
import type { ViewerSnapshot } from './requirements.js';

/** The slice of PlayerState (and the DAT skill table) the snapshot reads. */
export interface ViewerSource {
  level: number;
  heritage: number;
  skills: { getAdvancementClass(id: number): number };
  attributes: { getCurrent(id: number): number };
  vitae: { vitaePenalty: number };
  getAttributeCurrent(id: number): number;
  getSkillCurrent(id: number, table: Map<number, never>): number;
  getSkillBase(id: number, table: Map<number, never>): number;
  getVitalBaseMax(id: number): number;
  getVitalMaxNoVitae(id: number): number;
}

/** ACE attribute ids (the same numbers the client's AttributeId enum uses). */
const ATTRIBUTE_IDS = [1, 2, 3, 4, 5, 6] as const;
/** ACE MaxHealth 1 / MaxStamina 3 / MaxMana 5 -> the client's VitalId 1 / 2 / 3. */
const VITAL_KEYS: ReadonlyArray<readonly [number, number]> = [[1, 1], [3, 2], [5, 3]];

export function viewerSnapshotFrom(player: ViewerSource, skillTable: { skills: Map<number, unknown> }): ViewerSnapshot {
  const table = skillTable.skills as Map<number, never>;
  const skills = new Map<number, { current: number; base: number; advancementClass: number }>();
  for (const id of table.keys()) {
    skills.set(id, {
      current: player.getSkillCurrent(id, table),
      base: player.getSkillBase(id, table),
      advancementClass: player.skills.getAdvancementClass(id),
    });
  }
  const attributes = new Map<number, { current: number; base: number }>();
  for (const id of ATTRIBUTE_IDS) attributes.set(id, { current: player.getAttributeCurrent(id), base: player.attributes.getCurrent(id) });
  const vitals = new Map<number, { max: number; base: number }>();
  for (const [aceId, vitalId] of VITAL_KEYS) vitals.set(aceId, { max: player.getVitalMaxNoVitae(vitalId), base: player.getVitalBaseMax(vitalId) });
  return {
    skills, attributes, vitals,
    level: player.level,
    // The server's multiplier: 1 with no vitae, 0.95 at a 5% penalty.
    vitae: 1 - player.vitae.vitaePenalty,
    heritageGroup: player.heritage > 0 ? player.heritage : undefined,
  };
}
