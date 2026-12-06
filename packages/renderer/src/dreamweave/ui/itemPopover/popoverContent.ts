/**
 * Builds the popover's view model from one raw appraisal reply: the SAME `buildItemAppraisalText` call the Examine
 * window makes (through the shared context), then the owner-approved additions (title, icon, tag numbers, requirement
 * marks). Pure: everything the host knows comes in through `deps`.
 */
import type { IdentifyResponseData } from '../../../network/ServerMessageHandler.js';
import { chooseExaminePage } from '../../../ui/examine/ExaminationWindow.js';
import { buildItemAppraisalText, type ItemAppraisalContext } from '../../../ui/examine/ItemAppraisalText.js';
import { buildItemPopoverModel, type PopoverIcon, type PopoverModel } from './popoverModel.js';
import { propTagNumbers } from './propTags.js';
import { requirementStatuses, type ViewerSnapshot } from './requirements.js';

export interface PopoverContentDeps {
  /** The shared builder context (main.ts `itemAppraisalContext`) for this reply. */
  context(data: IdentifyResponseData): ItemAppraisalContext;
  /** `examineTitle(...)` of the item and its icon layers, from wherever the client holds the object. */
  header(guid: number, data: IdentifyResponseData): { title: string; icon?: PopoverIcon };
  /** The viewer's stats, or null while the player or the skill table is not loaded (no marks then). */
  viewer(): ViewerSnapshot | null;
  /** Spell name by id (Cast on Strike), undefined when unknown. */
  spellName(id: number): string | undefined;
}

/** The model for `data`, or null when the reply is not an item page (a creature or character profile). */
export function buildPopoverModel(data: IdentifyResponseData, deps: PopoverContentDeps): PopoverModel | null {
  const page = chooseExaminePage({
    hasCreatureProfile: !!data.creatureProfile,
    propertiesString: data.propertiesString, propertiesInt: data.propertiesInt,
  });
  if (page !== 'item') return null;
  const text = buildItemAppraisalText(data, deps.context(data));
  const head = deps.header(data.guid, data);
  const viewer = deps.viewer();
  return buildItemPopoverModel(text, {
    title: head.title,
    icon: head.icon ?? null,
    ints: data.propertiesInt,
    tagNumbers: propTagNumbers(data, deps.spellName),
    reqStatus: viewer ? requirementStatuses(data, viewer) : undefined,
  });
}
