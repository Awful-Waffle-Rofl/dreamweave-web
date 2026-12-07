/**
 * The item-appraisal builder context, assembled in ONE place for both the Examine window and the item hover popover.
 *
 * `buildItemAppraisalText` needs more than the reply: the object's own weenie fields (valid locations, ammo type, ...)
 * from wherever the client holds the object, the viewer's Shield skill, the era's nether flag and the DAT name
 * resolvers. main.ts used to assemble that inline for the Examine path only. Both callers now go through here, so the
 * popover can never print a different line than Examine would (owner rule: every row is a line the builder prints).
 *
 * Pure: the callers hand in what they hold.
 */
import type { IdentifyResponseData } from '../../../network/ServerMessageHandler.js';
import { resolveAppraisedWeenie } from '../../../ui/examine/appraisedWeenie.js';
import type { ItemAppraisalContext, ItemAppraisalResolvers } from '../../../ui/examine/ItemAppraisalText.js';

/** Anything that carries weenie fields (a world object, a pack or worn row, a CreateObject record, a merchandise row). */
export type WeenieSource = object | null | undefined | false;

export interface ItemAppraisalContextInputs {
  /** The places the client holds the object, in priority order (see resolveAppraisedWeenie). */
  weenieSources: readonly WeenieSource[];
  /** The viewer's Shield skill (id 48): current level and advancement class; absent while the skill table is unloaded. */
  viewerShieldSkill?: { current: number; advancementClass: number };
  /** The era has no nether damage (`!gameUI.eraSupports('netherDamage')`). */
  noNetherDamage: boolean;
  resolvers: ItemAppraisalResolvers;
}

export function buildItemAppraisalContext(data: IdentifyResponseData, inputs: ItemAppraisalContextInputs): ItemAppraisalContext {
  return {
    appraisalSuccess: data.success ?? true,
    weenie: resolveAppraisedWeenie(inputs.weenieSources, !!data.hookProfile),
    viewerShieldSkill: inputs.viewerShieldSkill,
    noNetherDamage: inputs.noNetherDamage,
    resolvers: inputs.resolvers,
  };
}
