/**
 * Wires the item hover popover into the game: the controller, with the host's pieces (the HUD container and scale, the
 * quiet appraisal sender, the shared builder context, the viewer's stats) composed into the controller's deps.
 *
 * main.ts calls this once, only for the DreamWeave edition on the end-of-retail appraisal text; nothing else in the
 * client references the popover, so a retail or 1999 page never constructs any of it.
 */
import { isDreamWeave } from '../../edition.js';
import type { IdentifyResponseData } from '../../../network/ServerMessageHandler.js';
import type { ItemIconSpec } from '../../../ui/ItemIconComposite.js';
import type { ItemAppraisalContext } from '../../../ui/examine/ItemAppraisalText.js';
import { examineTitle } from '../../../ui/examine/ExaminationWindow.js';
import { examineHeldItem, resolveExamineHeader, type ExamineSource, type HeldItemSource } from '../../../ui/examineHeader.js';
import { createItemPopoverController, type ItemPopoverController } from './ItemPopoverController.js';
import type { PopoverIcon } from './popoverModel.js';
import { buildPopoverModel } from './popoverContent.js';
import type { ViewerSnapshot } from './requirements.js';
import { getItemPopoverSettings } from './settings.js';

export interface ItemPopoverItemInfo {
  /** `examineTitle(...)`: the name (with the stack count) the Examine window would title the item with. */
  title: string;
  icon?: PopoverIcon;
  /** The composited icon's inputs, for the host's item-icon renderer. */
  iconSpec?: ItemIconSpec;
}

/** Where the client holds an item besides the world (main.ts `appraisedItemSources`). */
export interface ItemPopoverSources {
  obj?: (ExamineSource & { stackSize?: number }) | null;
  held?: (HeldItemSource & { stackSize?: number }) | null;
  /** A shop ware's merchandise row. */
  stock?: HeldItemSource | null;
}

/**
 * The card's name and icon, composed the way the Examine window titles and icons the same item: the world object, else
 * our pack or gear, else the open container's (or the shop's) row, with the stack count and the appraisal's name.
 */
export function composeItemPopoverInfo(
  guid: number, data: IdentifyResponseData | undefined, src: ItemPopoverSources, containerItems: Array<HeldItemSource & { guid: number }>,
): ItemPopoverItemInfo {
  const { obj, held, stock } = src;
  const rows = stock ? [...containerItems, { ...stock, guid }] : containerItems;
  const header = resolveExamineHeader(guid, obj, examineHeldItem(guid, held, rows), data?.propertiesString);
  return {
    title: examineTitle(header.name, obj?.stackSize ?? held?.stackSize ?? 1, data?.propertiesString),
    icon: header.iconId ? { iconId: header.iconId, overlayId: header.overlayDid, underlayId: header.underlayDid } : undefined,
    iconSpec: header.iconId ? { iconDid: header.iconId, overlayDid: header.overlayDid, underlayDid: header.underlayDid, itemType: header.itemType, effects: header.effects } : undefined,
  };
}

export interface ItemPopoverWiringDeps {
  /** `gameUI.itemPopoverHost()`. */
  host: { root: HTMLElement; hudScale: () => number; iconUrl: (spec: ItemIconSpec) => string | null };
  /** The shared builder context (main.ts `itemAppraisalContext`) for a reply. */
  context(data: IdentifyResponseData): ItemAppraisalContext;
  /** Name and icon of the item from wherever the client holds it; `data` is absent while the appraisal is pending. */
  item(guid: number, data?: IdentifyResponseData): ItemPopoverItemInfo;
  viewer(): ViewerSnapshot | null;
  spellName(id: number): string | undefined;
  /** The quiet appraisal sender: `quietAppraisals.add(guid); sendIdentifyAction(guid, true)`. */
  send(guid: number): void;
  canRequest(guid: number): boolean;
  win?: Window;
  doc?: Document;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => () => void;
}

export function wireItemPopover(deps: ItemPopoverWiringDeps): ItemPopoverController {
  const win = deps.win ?? window;
  const doc = deps.doc ?? document;
  const iconUrlOf = (info: ItemPopoverItemInfo): string | null => (info.iconSpec ? deps.host.iconUrl(info.iconSpec) : null);
  return createItemPopoverController({
    root: deps.host.root,
    win, doc,
    now: deps.now ?? (() => performance.now()),
    schedule: deps.schedule ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); }),
    settings: getItemPopoverSettings,
    hudScale: deps.host.hudScale,
    send: deps.send,
    canRequest: deps.canRequest,
    build: (_guid, data) => buildPopoverModel(data, {
      context: deps.context,
      header: (guid, d) => { const i = deps.item(guid, d); return { title: i.title, icon: i.icon }; },
      viewer: deps.viewer,
      spellName: deps.spellName,
    }),
    describe: (guid, data) => { const i = deps.item(guid, data); return { title: i.title, iconUrl: iconUrlOf(i) }; },
  });
}

/**
 * The only construction point main.ts uses: the DreamWeave edition on the end-of-retail appraisal text. Anything else
 * (retail webAC, or a 1999 world whose Examine text is the 1999 client's) gets null, so no listener, no cache and no
 * tooltip change ever exists there.
 */
export function maybeWireItemPopover(appraisalText: 'eor' | 'ac1999', deps: ItemPopoverWiringDeps): ItemPopoverController | null {
  if (!isDreamWeave() || appraisalText !== 'eor') return null;
  return wireItemPopover(deps);
}
