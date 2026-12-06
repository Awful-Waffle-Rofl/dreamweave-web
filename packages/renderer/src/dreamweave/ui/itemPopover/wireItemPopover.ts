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
