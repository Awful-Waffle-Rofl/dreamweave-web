/**
 * DreamWeave ctrl+click quick move: the pure part. Given the cell a ctrl+click landed on and which panels are open,
 * pick the one action to run (design: docs/superpowers/specs/2026-12-06-ctrl-click-quick-move-design.md). No DOM, no
 * GameUI: the caller maps the action onto the path it already has. The resolver covers all nine gestures of the
 * design so later PRs only wire actions; a gesture whose action is not wired yet is the caller's `none`.
 */

/** The kinds of cell a quick move can start from. */
export type QuickMoveSource =
  | 'pack'            // an item in the main pack grid
  | 'sidePackItem'    // an item shown while a side pack is the open one: never quick-moved
  | 'worn'            // a worn item on the paperdoll
  | 'shopWare'        // a vendor's ware in the shop list
  | 'buyListEntry'    // an entry of the vendor Buying list
  | 'sellListEntry'   // an entry of the vendor Selling list
  | 'containerItem';  // an item in the open external container (chest, corpse, house storage)

/** Which panels are open right now. */
export interface QuickMovePanels {
  trade: boolean;
  vendor: boolean;
  salvage: boolean;
  housePayment: boolean;
  container: boolean;
}

export type QuickMoveAction =
  | 'none'
  | 'buyNow'           // 1: buy the ware now, as the Buy button does
  | 'sellListAdd'      // 2: add the whole stack to the sell list
  | 'listRemove'       // 3: remove the entry from its list
  | 'tradeAdd'         // 4: add a pack item to my side of the trade
  | 'tradeAddWorn'     // 5: add a worn item to the trade
  | 'salvageAdd'       // 6: add a pack or worn item to the salvage list
  | 'housePaymentAdd'  // 7: add a pack item to the payment tray
  | 'containerTake'    // 8: take an item out of the container
  | 'containerStore';  // 9: put a pack item into the container

/**
 * The actions the client runs today. The resolver covers all nine gestures, but a cell's double-click is vetoed only
 * for an action that is wired, so an unwired gesture leaves the cell exactly as it was. Each PR adds its actions here.
 */
export const QUICK_MOVE_WIRED: ReadonlySet<QuickMoveAction> = new Set<QuickMoveAction>([
  'buyNow', 'sellListAdd', 'listRemove', 'tradeAdd', 'tradeAddWorn', 'salvageAdd', 'housePaymentAdd',
  'containerTake', 'containerStore',
]);

/** The panel order: the first open panel decides, even when it has nothing for this source (then `none`). */
export const QUICK_MOVE_PANEL_PRIORITY = ['trade', 'vendor', 'salvage', 'housePayment', 'container'] as const;

/** The action a ctrl+click on `source` runs with `panels` open, or `none`. */
export function resolveQuickMove(source: QuickMoveSource, panels: QuickMovePanels): QuickMoveAction {
  for (const panel of QUICK_MOVE_PANEL_PRIORITY) {
    if (!panels[panel]) continue;
    switch (panel) {
      case 'trade':
        return source === 'pack' ? 'tradeAdd' : source === 'worn' ? 'tradeAddWorn' : 'none';
      case 'vendor':
        return source === 'shopWare' ? 'buyNow'
          : source === 'pack' ? 'sellListAdd'
          : source === 'buyListEntry' || source === 'sellListEntry' ? 'listRemove'
          : 'none';
      case 'salvage':
        return source === 'pack' || source === 'worn' ? 'salvageAdd' : 'none';
      case 'housePayment':
        return source === 'pack' ? 'housePaymentAdd' : 'none';
      case 'container':
        return source === 'containerItem' ? 'containerTake' : source === 'pack' ? 'containerStore' : 'none';
    }
  }
  return 'none';
}

/** Whether the page runs on macOS (where Ctrl+click is a right-click, so the quick-move modifier is Cmd). Never throws. */
export function isMacPlatform(): boolean {
  try {
    if (typeof navigator === 'undefined') return false;
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    const p = nav.userAgentData?.platform ?? nav.platform ?? '';
    return /mac/i.test(p) && !/iphone|ipad|ipod/i.test(p);
  } catch {
    return false;
  }
}

/** Whether `e` carries the quick-move modifier: Cmd on macOS, Ctrl elsewhere. */
export function quickMoveModifierHeld(e: { ctrlKey?: boolean; metaKey?: boolean }, mac: boolean = isMacPlatform()): boolean {
  return mac ? e.metaKey === true : e.ctrlKey === true;
}
