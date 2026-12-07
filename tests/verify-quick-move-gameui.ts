/**
 * Ctrl+click quick move (1/3 and 2/3): vendor, trade, salvage and house payment, on the real GameUI cells in happy-dom. Each test dispatches a real
 * mousedown + mouseup + click with ctrlKey and asserts that the path the player's drag or button already uses ran.
 * Design: docs/superpowers/specs/2026-12-06-ctrl-click-quick-move-design.md
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { QUICK_MOVE_STORE_KEY, setQuickMoveEnabled } from '../packages/renderer/src/dreamweave/input/quickMoveSettings.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'PointerEvent'] as const;

const PLAYER_GUID = 0x50000001;
const ARROW = 0x8000aaaa;
const SWORD = 0x8000bbbb;
const BAG = 0x8000dddd;
const BAG_CHILD = 0x8000eeee;
const SHIELD = 0x8000ffff; // a different material from the Dirk
const USTG = 0x8000a001;
const ARROW2 = 0x8000aaab;
const CHEST = 0x70112233;
const WARES = [
  { guid: 0x80001001, weenieClassId: 1, name: 'Mana Scarab', pluralName: 'Mana Scarabs', stackSize: -1, descStackSize: 1, maxStackSize: 1, itemType: 0x1000, burden: 1, price: 50, unitValue: 40, priceRate: 1.25, pricing: 'vendorSells' },
  { guid: 0x80001002, weenieClassId: 2, name: 'Lead Scarab', pluralName: 'Lead Scarabs', stackSize: -1, descStackSize: 1, maxStackSize: 1, itemType: 0x1000, burden: 1, price: 30, unitValue: 24, priceRate: 1.25, pricing: 'vendorSells' },
];
const ITEMS_LIST = 0x100000bd;
const BUY_LIST = 0x100000c5;
const SELL_LIST = 0x100000ce;

/** A real press with modifier state and the OS click count. */
function press(el: Element, init: { ctrl?: boolean; meta?: boolean; detail?: number; x?: number; y?: number } = {}): void {
  const o = { bubbles: true, cancelable: true, button: 0, detail: init.detail ?? 1, ctrlKey: !!init.ctrl, metaKey: !!init.meta, clientX: init.x ?? 0, clientY: init.y ?? 0 };
  el.dispatchEvent(new domWindow.MouseEvent('mousedown', o));
  el.dispatchEvent(new domWindow.MouseEvent('mouseup', o));
  el.dispatchEvent(new domWindow.MouseEvent('click', o));
}
const ctrl = (el: Element, detail = 1): void => press(el, { ctrl: true, detail });
/** A ctrl+click at a screen position (the same-spot buy rule reads it). */
const ctrlAt = (el: Element, x: number, y: number, detail = 1): void => press(el, { ctrl: true, detail, x, y });

describe('ctrl+click quick move: vendor and trade cells', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let roots: HTMLElement[] = [];
  let buys: Array<{ guid: number; amount: number }>;
  let used: number[];
  let toTrade: number[];
  let wornToTrade: number[];
  let errors: string[];
  let housePay: Array<[number, string]>;
  let taken: number[];
  let tradeSplits: number[];

  const makeHandle = (parent: HTMLElement) => {
    const root = domWindow.document.createElement('div');
    parent.appendChild(root);
    roots.push(root);
    const elements = new Map<number, HTMLElement>();
    for (let id = 0x100000b7; id <= 0x100000d6; id++) {
      const el = domWindow.document.createElement('div');
      el.dataset.list = String(id);
      el.style.width = '510px';
      root.appendChild(el);
      elements.set(id, el);
    }
    for (const id of [0x100001cd, 0x100001ce, 0x100001cf, 0x100001d0, 0x10000063, 0x10000064, 0x10000065, 0x10000066, 0x10000067, 0x10000068, 0x10000069, 0x1000006a, 0x1000006b, 0x10000071, 0x10000072]) {
      const el = domWindow.document.createElement('div');
      root.appendChild(el);
      elements.set(id, el);
    }
    return {
      root, elements, descs: new Map(),
      setText: () => {}, setVisible: () => {}, setState: () => {}, setFill: () => {}, setPalette: () => {}, setTexture: () => {},
      setInteractive: (id: number, fn?: (id: number, el: HTMLElement) => void) => {
        const el = elements.get(id);
        if (el && fn) el.addEventListener('click', () => fn(id, el));
      },
      close: () => { root.remove(); }, destroy: () => { root.remove(); },
    };
  };
  /** The live cell `i` of list element `listId` (the newest render). */
  const cellOf = (listId: number, i: number): HTMLElement => {
    const lists = roots.map(r => r.querySelector(`[data-list="${listId}"]`)).filter((x): x is HTMLElement => !!x && x.isConnected);
    return lists[lists.length - 1].querySelector(`[data-item-cell="${i}"]`) as HTMLElement;
  };
  const packCell = (guid: number): HTMLElement => ui.inventoryPanelHandle.elements.get(0x100001cf).querySelector(`[data-inv-guid="${guid}"]`);
  const dw = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });
  const openVendor = (): void => {
    ui.showVendorWindow('Test Vendor', WARES, [
      { guid: ARROW, weenieClassId: 300, name: 'Arrow', pluralName: 'Arrows', price: 10, burden: 1, stackSize: 42, itemType: 0x100 },
      { guid: ARROW2, weenieClassId: 303, name: 'Bolt', pluralName: 'Bolts', price: 10, burden: 1, stackSize: 7, itemType: 0x100 },
    ], '1.25', '0.90', undefined, undefined, 0x70110001, { itemTypes: 0x100, minValue: 0, maxValue: 25000 });
  };
  const openTrade = (): void => { ui.tradeVisible = true; ui.tradeData.partnerGuid = 0x50000099; };

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const mod = await import('../packages/renderer/src/ui/GameUI.js');
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new mod.GameUI(container);
    ui.layoutRenderer = {
      render: (_id: number, parent: HTMLElement) => makeHandle(parent),
      renderPanel: (_id: number, parent: HTMLElement) => makeHandle(parent),
    };
    ui.uiManager.setScreen('game');
    ui.renderHUD();
    ui.inventoryItemsCapacity = 102;
    ui.inventoryContainersCapacity = 7;
  });
  afterAll(() => { resetEdition(); restoreDomGlobals(DOM_GLOBALS, saved); roots = []; });

  beforeEach(() => {
    dw();
    domWindow.localStorage.removeItem(QUICK_MOVE_STORE_KEY);
    setQuickMoveEnabled(true);
    ui.quickMoveRepeat.reset(); // one GameUI serves every test: the repeat guard must not carry a click over
    buys = []; used = []; toTrade = []; wornToTrade = []; errors = []; housePay = []; taken = []; tradeSplits = [];
    ui.setContainerCallbacks({ onTakeItem: (g: number) => { taken.push(g); } });
    ui.hud.coinValue = 1_000_000;
    ui.setVendorCallbacks({ onBuy: (guid: number, amount: number) => { buys.push({ guid, amount }); } });
    ui.setDragCallbacks({
      onUseObject: (g: number) => { used.push(g); },
      onDropToTrade: (g: number) => { toTrade.push(g); tradeSplits.push(ui.toolbarSplitSize); },
      onDropEquippedToTrade: (s: number) => { wornToTrade.push(s); },
      onDropToHousePayment: (g: number, tab: string) => { housePay.push([g, tab]); },
    });
    ui.displayErrorText = (t: string) => { errors.push(t); };
    ui.setInventoryData(
      [
        { id: ARROW, weenieClassId: 300, name: 'Arrow', value: 42, burden: 1, itemType: 0x100, stackSize: 42, maxStackSize: 250, stackable: true, containerId: PLAYER_GUID },
        { id: SWORD, weenieClassId: 301, name: 'Dirk', value: 100, burden: 5, itemType: 0x1, containerId: PLAYER_GUID, materialType: 0x3d },
        { id: SHIELD, weenieClassId: 303, name: 'Kite Shield', value: 100, burden: 5, itemType: 0x1, containerId: PLAYER_GUID, materialType: 0x40 },
        { id: BAG, weenieClassId: 304, name: 'Satchel', value: 1, burden: 1, itemType: 0x200, containerId: PLAYER_GUID },
        { id: BAG_CHILD, weenieClassId: 305, name: 'Spare Dirk', value: 10, burden: 5, itemType: 0x1, containerId: BAG, materialType: 0x3d },
        { id: ARROW2, weenieClassId: 303, name: 'Bolt', value: 7, burden: 1, itemType: 0x100, stackSize: 7, maxStackSize: 250, stackable: true, containerId: PLAYER_GUID },
      ],
      [{ id: 0x8000cccc, weenieClassId: 302, name: 'Blade', value: 10, burden: 5, itemType: 0x2, containerId: PLAYER_GUID, slot: 0x100000, materialType: 0x3d }],
      30, 15000,
    );
    if (!ui.inventoryVisible) ui.toggleInventory(); else ui.renderInventoryPanel();
  });
  afterEach(() => {
    ui.hideVendorWindow();
    ui.hideSalvagePanel();
    ui.slumlordVisible = false;
    ui.slumlordOp = 'buy';
    ui.hideContainerPanel?.();
    ui.tradeVisible = false;
    ui.tradeData.partnerGuid = 0;
    ui.itemTargetModeClick = null;
    resetEdition();
  });

  // ---- row 1: shop ware -> the Buy button's path
  it('row 1: ctrl+click on a shop ware buys it (one unit)', () => {
    openVendor();
    ctrl(cellOf(ITEMS_LIST, 1));
    expect(buys).toEqual([{ guid: WARES[1].guid, amount: 1 }]);
  });
  it('row 1: with too little money nothing is bought and the refusal shows', () => {
    openVendor();
    ui.hud.coinValue = 1;
    ctrl(cellOf(ITEMS_LIST, 0));
    expect(buys).toEqual([]);
    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/enough money/i);
  });
  it('row 1: a plain click on a ware only selects it', () => {
    openVendor();
    press(cellOf(ITEMS_LIST, 1));
    expect(buys).toEqual([]);
    expect(ui.hud.target?.id).toBe(WARES[1].guid);
  });

  // ---- row 2: pack item with the vendor open -> the sell list holds the WHOLE stack
  it('row 2: ctrl+click on a pack stack puts the whole stack on the sell list', () => {
    openVendor();
    // A split lowered between the press (which selects) and the release must not leak into the quick move.
    const cell = packCell(ARROW);
    const o = { bubbles: true, cancelable: true, button: 0, detail: 1, ctrlKey: true };
    cell.dispatchEvent(new domWindow.MouseEvent('mousedown', o));
    ui.setToolbarSplitSize(5);
    cell.dispatchEvent(new domWindow.MouseEvent('mouseup', o));
    cell.dispatchEvent(new domWindow.MouseEvent('click', o));
    expect(ui.vendorData.sellList).toEqual([{ guid: ARROW, qty: 42 }]);
    expect(ui.vendorData.tab).toBe(2);
  });
  it('row 2: a plain click on the pack stack leaves the sell list empty', () => {
    openVendor();
    press(packCell(ARROW));
    expect(ui.vendorData.sellList).toEqual([]);
  });

  // ---- row 3: list entries are removed like their double-click
  it('row 3: ctrl+click on a sell-list entry removes it', () => {
    openVendor();
    ctrl(packCell(ARROW));
    expect(ui.vendorData.sellList.length).toBe(1);
    ui.quickMoveRepeat.reset(); // the player waited out QUICK_MOVE_REPEAT_MS before removing it again
    ctrl(cellOf(SELL_LIST, 0));
    expect(ui.vendorData.sellList).toEqual([]);
  });
  it('row 3: ctrl+click on a buy-list entry removes it', () => {
    openVendor();
    ui.vendorData.buyList = [{ guid: WARES[0].guid, qty: 1 }];
    ui.vendorData.tab = 1;
    ui.renderVendorPanel();
    ctrl(cellOf(BUY_LIST, 0));
    expect(ui.vendorData.buyList).toEqual([]);
  });

  // ---- rows 4 and 5: trade
  it('row 4: ctrl+click on a pack item adds it to the trade', () => {
    openTrade();
    ctrl(packCell(SWORD));
    expect(toTrade).toEqual([SWORD]);
  });
  it('row 5: ctrl+click on a worn item adds it to the trade', () => {
    openTrade();
    const slot = domWindow.document.querySelector('[data-equip-guid="0x8000cccc"]'.replace('0x8000cccc', String(0x8000cccc)));
    expect(slot).toBeTruthy();
    ctrl(slot);
    expect(wornToTrade).toEqual([0x100000]);
  });
  it('trade beats vendor when both are open', () => {
    openVendor();
    openTrade();
    ctrl(packCell(ARROW));
    expect(toTrade).toEqual([ARROW]);
    expect(ui.vendorData.sellList).toEqual([]);
  });

  // ---- row 6: salvage panel
  const openSalvage = (): void => { ui.showSalvagePanel(USTG); };
  it('row 6: ctrl+click on a pack item adds it to the salvage list', () => {
    openSalvage();
    ctrl(packCell(SWORD));
    expect(ui.getSalvageQueue()).toEqual([SWORD]);
  });
  it('row 6: ctrl+click on a worn item adds it to the salvage list', () => {
    openSalvage();
    ctrl(domWindow.document.querySelector(`[data-equip-guid="${0x8000cccc}"]`));
    expect(ui.getSalvageQueue()).toEqual([0x8000cccc]);
  });
  it('row 6: a pack adds its contents', () => {
    openSalvage();
    ctrl(packCell(BAG));
    expect(ui.getSalvageQueue()).toEqual([BAG_CHILD]);
  });
  it('row 6: a different-material item is refused (not listed, the existing refusal is not silenced)', () => {
    ui.optionsSettings.salvageMultipleMaterialsAtOnce = false;
    openSalvage();
    ctrl(packCell(SWORD));
    ctrl(packCell(SHIELD));
    expect(ui.getSalvageQueue()).toEqual([SWORD]);
  });
  it('row 6: a successful add redraws the salvage panel, a refusal does not', () => {
    ui.optionsSettings.salvageMultipleMaterialsAtOnce = false;
    openSalvage();
    let redraws = 0;
    const real = ui.renderSalvagePanel.bind(ui);
    ui.renderSalvagePanel = () => { redraws++; real(); };
    try {
      ctrl(packCell(SWORD));
      expect(redraws).toBe(1);
      ctrl(packCell(SHIELD));
      expect(redraws).toBe(1);
    } finally { delete ui.renderSalvagePanel; }
  });
  it('row 6: a plain click with salvage open adds nothing', () => {
    openSalvage();
    press(packCell(SWORD));
    expect(ui.getSalvageQueue()).toEqual([]);
  });
  it('trade beats salvage when both are open', () => {
    openSalvage();
    openTrade();
    ctrl(packCell(SWORD));
    expect(toTrade).toEqual([SWORD]);
    expect(ui.getSalvageQueue()).toEqual([]);
  });

  // ---- row 7: house payment tray
  it('row 7: ctrl+click on a pack item hands it to the shown tab (buy)', () => {
    ui.slumlordVisible = true;
    ctrl(packCell(SWORD));
    expect(housePay).toEqual([[SWORD, 'buy']]);
  });
  /** A ctrl+click whose split is lowered between the press (which selects) and the release. */
  const ctrlWithLoweredSplit = (el: Element): void => {
    const o = { bubbles: true, cancelable: true, button: 0, detail: 1, ctrlKey: true };
    el.dispatchEvent(new domWindow.MouseEvent('mousedown', o));
    ui.setToolbarSplitSize(3);
    el.dispatchEvent(new domWindow.MouseEvent('mouseup', o));
    el.dispatchEvent(new domWindow.MouseEvent('click', o));
  };
  it('row 7: the whole stack is selected (a lowered split does not leak)', () => {
    ui.slumlordVisible = true;
    ctrlWithLoweredSplit(packCell(ARROW));
    expect(housePay).toEqual([[ARROW, 'buy']]);
    expect(ui.toolbarSplitSize).toBe(42);
  });
  it('row 6: the whole stack is selected (a lowered split does not leak)', () => {
    openSalvage();
    ctrlWithLoweredSplit(packCell(ARROW));
    expect(ui.toolbarSplitSize).toBe(42);
  });
  it('row 7: the rent tab shown sends rent', () => {
    ui.slumlordVisible = true;
    ui.slumlordOp = 'rent';
    ctrl(packCell(SWORD));
    expect(housePay).toEqual([[SWORD, 'rent']]);
  });
  it('row 7: a worn item is not a house payment source', () => {
    ui.slumlordVisible = true;
    ctrl(domWindow.document.querySelector(`[data-equip-guid="${0x8000cccc}"]`));
    expect(housePay).toEqual([]);
  });
  it('row 7: a plain click and the house panel closed do nothing', () => {
    ui.slumlordVisible = true;
    press(packCell(SWORD));
    ui.slumlordVisible = false;
    ctrl(packCell(SWORD));
    expect(housePay).toEqual([]);
  });
  it('salvage beats house payment when both are open', () => {
    openSalvage();
    ui.slumlordVisible = true;
    ctrl(packCell(SWORD));
    expect(ui.getSalvageQueue()).toEqual([SWORD]);
    expect(housePay).toEqual([]);
  });

  // ---- guards
  it('no panel open: a ctrl+click does nothing but select', () => {
    ctrl(packCell(SWORD));
    expect(toTrade).toEqual([]);
    expect(used).toEqual([]);
  });
  it('a plain click with the trade open adds nothing', () => {
    openTrade();
    press(packCell(SWORD));
    expect(toTrade).toEqual([]);
  });
  it('the setting off leaves ctrl+click unchanged', () => {
    openTrade();
    setQuickMoveEnabled(false);
    ctrl(packCell(SWORD));
    expect(toTrade).toEqual([]);
  });
  it('not the DreamWeave edition: unchanged', () => {
    resetEdition();
    openTrade();
    ctrl(packCell(SWORD));
    expect(toTrade).toEqual([]);
  });
  it('Windows/Linux: the meta key alone is not the modifier', () => {
    openTrade();
    press(packCell(SWORD), { meta: true });
    expect(toTrade).toEqual([]);
  });
  it('an armed target mode that consumed the press blocks the quick move', () => {
    openTrade();
    ui.itemTargetModeClick = () => true;
    ctrl(packCell(SWORD));
    expect(toTrade).toEqual([]);
    ui.itemTargetModeClick = null;
    ctrl(packCell(SWORD));
    expect(toTrade).toEqual([SWORD]);
  });
  it('a ctrl+double-click (detail 2) never fires Use while a quick move applies', () => {
    openTrade();
    ctrl(packCell(SWORD), 1);
    ctrl(packCell(SWORD), 2);
    expect(used).toEqual([]);
    expect(toTrade).toEqual([SWORD]); // the same item inside QUICK_MOVE_REPEAT_MS moved nothing the second time
  });

  // ---- burst clicks: `detail` is not consulted, the same-item repeat guard is
  describe('burst clicks (same-item repeat guard)', () => {
    const STACK_WARE = { guid: 0x80001003, weenieClassId: 3, name: 'Mana Charm', pluralName: 'Mana Charms', stackSize: 20, descStackSize: 1, maxStackSize: 100, itemType: 0x1000, burden: 1, price: 50, unitValue: 40, priceRate: 1.25, pricing: 'vendorSells' };
    const SINGLE_WARE = WARES[0];
    const MULE_WCID = 1003150;
    const openShop = (wares: unknown[], wcid?: number, sells: unknown[] = [], vendorGuid = 0x70110001): void => {
      ui.showVendorWindow('Shop', wares, sells, '1.25', '0.90', undefined, undefined, vendorGuid, { itemTypes: 0x100, minValue: 0, maxValue: 25000 }, wcid);
    };
    afterEach(() => { vi.restoreAllMocks(); });

    it('two fast ctrl+clicks (detail 1, 2) on two DIFFERENT pack items both go to the trade', () => {
      openTrade();
      ctrl(packCell(SWORD), 1);
      ctrl(packCell(SHIELD), 2);
      expect(toTrade).toEqual([SWORD, SHIELD]);
      expect(used).toEqual([]);
    });
    it('a long burst (detail 1..4) on four different pack items moves all four', () => {
      openTrade();
      ctrl(packCell(SWORD), 1); ctrl(packCell(SHIELD), 2); ctrl(packCell(ARROW), 3); ctrl(packCell(ARROW2), 4);
      expect(toTrade).toEqual([SWORD, SHIELD, ARROW, ARROW2]);
    });
    it('fast ctrl+clicks onto the sell list add each different item', () => {
      openVendor();
      ctrl(packCell(ARROW), 1);
      ctrl(packCell(ARROW2), 2);
      expect(ui.vendorData.sellList.map((e: { guid: number }) => e.guid)).toEqual([ARROW, ARROW2]);
    });
    it('the same pack item twice inside 500 ms moves once, after 500 ms it moves again', () => {
      let t = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => t);
      openTrade();
      ctrl(packCell(SWORD), 1);
      t += 499;
      ctrl(packCell(SWORD), 3);
      expect(toTrade).toEqual([SWORD]);
      t += 1;
      ctrl(packCell(SWORD), 1);
      expect(toTrade).toEqual([SWORD, SWORD]);
    });
    it('two fast ctrl+clicks on the same non-mule shop ware send ONE buy', () => {
      openShop([SINGLE_WARE, STACK_WARE], 12345);
      ctrl(cellOf(ITEMS_LIST, 1), 1);
      ctrl(cellOf(ITEMS_LIST, 1), 2);
      expect(buys.length).toBe(1);
      expect(buys[0].guid).toBe(STACK_WARE.guid);
    });
    it('a vendor of unknown wcid (none passed) is treated as a shop: one buy', () => {
      openShop([STACK_WARE]);
      ctrl(cellOf(ITEMS_LIST, 0), 1);
      ctrl(cellOf(ITEMS_LIST, 0), 2);
      expect(buys.length).toBe(1);
    });
    it('fast ctrl+clicks on two different wares buy each', () => {
      openShop([SINGLE_WARE, WARES[1]], 12345);
      ctrlAt(cellOf(ITEMS_LIST, 0), 40, 60, 1);
      ctrlAt(cellOf(ITEMS_LIST, 1), 80, 60, 2);
      expect(buys.map(b => b.guid)).toEqual([SINGLE_WARE.guid, WARES[1].guid]);
    });
    it('on the mule vendor (wcid 1003150) two fast ctrl+clicks on a stacked ware send TWO buys', () => {
      openShop([STACK_WARE], MULE_WCID);
      ctrl(cellOf(ITEMS_LIST, 0), 1);
      ctrl(cellOf(ITEMS_LIST, 0), 2);
      expect(buys.length).toBe(2);
      expect(buys.every(b => b.guid === STACK_WARE.guid)).toBe(true);
    });
    it('on the mule vendor a non-stack ware repeated inside the window sends one buy', () => {
      openShop([SINGLE_WARE], MULE_WCID);
      ctrl(cellOf(ITEMS_LIST, 0), 1);
      ctrl(cellOf(ITEMS_LIST, 0), 2);
      expect(buys.length).toBe(1);
    });
    it('F4: after a mule, a DIFFERENT non-mule vendor does not inherit the exception (one buy)', () => {
      openShop([STACK_WARE], MULE_WCID);
      openShop([STACK_WARE], 12345, [], 0x70110002);
      ctrl(cellOf(ITEMS_LIST, 0), 1);
      ctrl(cellOf(ITEMS_LIST, 0), 2);
      expect(buys.length).toBe(1);
    });
    it('F4: a refresh of the same mule vendor (wcid passed again) keeps the exception', () => {
      openShop([STACK_WARE], MULE_WCID);
      openShop([STACK_WARE], MULE_WCID);
      ctrl(cellOf(ITEMS_LIST, 0), 1);
      ctrl(cellOf(ITEMS_LIST, 0), 2);
      expect(buys.length).toBe(2);
    });
    it('F4: a refresh WITHOUT the wcid turns the exception off (the caller must keep passing it)', () => {
      openShop([STACK_WARE], MULE_WCID);
      openShop([STACK_WARE]);
      ctrl(cellOf(ITEMS_LIST, 0), 1);
      ctrl(cellOf(ITEMS_LIST, 0), 2);
      expect(buys.length).toBe(1);
    });
    it('F2: a buy refused for money does not arm the window: the retry on the same ware buys', () => {
      openShop([SINGLE_WARE], 12345);
      ui.hud.coinValue = 1;
      ctrlAt(cellOf(ITEMS_LIST, 0), 40, 60);
      expect(buys).toEqual([]);
      expect(errors.length).toBe(1);
      ui.hud.coinValue = 1_000_000;
      ctrlAt(cellOf(ITEMS_LIST, 0), 40, 60);
      expect(buys.length).toBe(1);
    });
    it('F1: the shop re-renders between two fast clicks so the neighbour lands under the cursor: ONE buy', () => {
      openShop([SINGLE_WARE, WARES[1]], 12345);
      ctrlAt(cellOf(ITEMS_LIST, 0), 40, 60, 1);
      expect(buys.map(b => b.guid)).toEqual([SINGLE_WARE.guid]);
      openShop([WARES[1]], 12345); // ACE's ApproachVendor after the buy: the bought ware is gone, the neighbour is now cell 0
      ctrlAt(cellOf(ITEMS_LIST, 0), 40, 60, 2);
      expect(buys.map(b => b.guid)).toEqual([SINGLE_WARE.guid]);
    });
    it('R2-1: on the MULE vendor a different singleton ware sliding under the cursor is still bought (two buys)', () => {
      openShop([SINGLE_WARE, WARES[1]], MULE_WCID);
      ctrlAt(cellOf(ITEMS_LIST, 0), 40, 60, 1);
      openShop([WARES[1]], MULE_WCID);
      ctrlAt(cellOf(ITEMS_LIST, 0), 40, 60, 2);
      expect(buys.map(b => b.guid)).toEqual([SINGLE_WARE.guid, WARES[1].guid]);
    });
    it('same-spot rule is skipped for a click with no real position (0,0): two different wares both buy', () => {
      openShop([SINGLE_WARE, WARES[1]], 12345);
      ctrl(cellOf(ITEMS_LIST, 0), 1);
      openShop([WARES[1]], 12345);
      ctrl(cellOf(ITEMS_LIST, 0), 2);
      expect(buys.length).toBe(2);
    });
    it('same-spot rule is skipped for detail 0 (keyboard or scripted click)', () => {
      openShop([SINGLE_WARE, WARES[1]], 12345);
      ctrlAt(cellOf(ITEMS_LIST, 0), 40, 60, 0);
      openShop([WARES[1]], 12345);
      ctrlAt(cellOf(ITEMS_LIST, 0), 40, 60, 0);
      expect(buys.length).toBe(2);
    });
    it('R2-2: a sell-list add the vendor refuses does not arm the window: the retry reaches it again', () => {
      vi.spyOn(Date, 'now').mockImplementation(() => 3_000_000);
      openVendor(); // the vendor takes missiles only; the Dirk is refused
      const accept = vi.spyOn(ui, 'acceptVendorSellDrag');
      ctrl(packCell(SWORD), 1);
      ctrl(packCell(SWORD), 2);
      expect(accept).toHaveBeenCalledTimes(2);
      expect(accept.mock.results.every(r => r.value === false)).toBe(true);
      expect(ui.vendorData.sellList).toEqual([]);
    });
    it('F1: the same neighbour click at a different spot buys it', () => {
      openShop([SINGLE_WARE, WARES[1]], 12345);
      ctrlAt(cellOf(ITEMS_LIST, 0), 40, 60, 1);
      openShop([WARES[1]], 12345);
      ctrlAt(cellOf(ITEMS_LIST, 0), 140, 60, 2);
      expect(buys.map(b => b.guid)).toEqual([SINGLE_WARE.guid, WARES[1].guid]);
    });
    it('a sell-list add repeated on the same item inside the window is dropped even on the mule', () => {
      openShop([STACK_WARE], MULE_WCID, [{ guid: ARROW, weenieClassId: 300, name: 'Arrow', pluralName: 'Arrows', price: 10, burden: 1, stackSize: 42, itemType: 0x100 }]);
      ctrl(packCell(ARROW), 1);
      ctrl(packCell(ARROW), 2);
      expect(ui.vendorData.sellList).toEqual([{ guid: ARROW, qty: 42 }]);
    });
    it('removing a list entry just added (same guid, inside the window) is dropped, after the window it works', () => {
      let t = 2_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => t);
      openVendor();
      ctrl(packCell(ARROW));
      ctrl(cellOf(SELL_LIST, 0));
      expect(ui.vendorData.sellList.length).toBe(1);
      t += 500;
      ctrl(cellOf(SELL_LIST, 0));
      expect(ui.vendorData.sellList).toEqual([]);
    });
    it('a burst on the head of the sell list removes each entry in turn (different guids both run)', () => {
      openVendor();
      ctrl(packCell(ARROW));
      ctrl(packCell(ARROW2));
      ui.quickMoveRepeat.reset(); // the adds were a moment ago
      ctrl(cellOf(SELL_LIST, 0), 1);
      ctrl(cellOf(SELL_LIST, 0), 2);
      expect(ui.vendorData.sellList).toEqual([]);
    });
  });
  it('a native dblclick with ctrlKey is vetoed when an action applies, and acts when none does', () => {
    const native = (el: Element): void => { el.dispatchEvent(new domWindow.MouseEvent('dblclick', { bubbles: true, cancelable: true, button: 0, detail: 2, ctrlKey: true })); };
    openTrade();
    native(packCell(SWORD));
    expect(used).toEqual([]);
    ui.tradeVisible = false;
    native(packCell(SWORD));
    expect(used).toEqual([SWORD]);
  });
  it('with nothing open a ctrl+double-click on a pack item still Uses it, as before', () => {
    ctrl(packCell(SWORD), 1);
    ctrl(packCell(SWORD), 2);
    expect(used).toEqual([SWORD]);
  });
  it('a side-pack item is not quick-moved, so its ctrl+double-click still Uses', () => {
    openTrade();
    ui.selectedPackSlot = 1;
    ui.renderInventoryPanel();
    const cell = ui.inventoryPanelHandle.elements.get(0x100001cf).querySelector(`[data-inv-guid="${SWORD}"]`);
    expect(cell).toBeTruthy();
    ctrl(cell, 1); ctrl(cell, 2);
    expect(toTrade).toEqual([]);
    expect(used).toEqual([SWORD]);
    ui.selectedPackSlot = 0;
    ui.renderInventoryPanel();
  });
  it('ctrl+double-click on a worn slot with the trade open adds once and never Uses', () => {
    openTrade();
    const slot = () => domWindow.document.querySelector(`[data-equip-guid="${0x8000cccc}"]`);
    ctrl(slot(), 1);
    ctrl(slot(), 2);
    expect(wornToTrade).toEqual([0x100000]);
    expect(used).toEqual([]);
  });
  it('ctrl+double-click on a worn slot with nothing open still Uses it', () => {
    const slot = () => domWindow.document.querySelector(`[data-equip-guid="${0x8000cccc}"]`);
    ctrl(slot(), 1);
    ctrl(slot(), 2);
    expect(used).toEqual([0x8000cccc]);
  });
  it('ctrl+double-click on a chest item takes it once (the first click), not twice', () => {
    ui.showContainerPanel(CHEST, [{ guid: 0x80009999, name: 'Gem', iconDid: 0, itemType: 0x1 }]);
    const cell = () => domWindow.document.querySelector('[data-ac-container-guid]');
    expect(cell()).toBeTruthy();
    ctrl(cell(), 1);
    ctrl(cell(), 2);
    expect(taken).toEqual([0x80009999]);
  });
  it('not the DreamWeave edition: a ctrl+double-click still Uses', () => {
    resetEdition();
    openTrade();
    ctrl(packCell(SWORD), 1);
    ctrl(packCell(SWORD), 2);
    expect(used).toEqual([SWORD]);
    expect(toTrade).toEqual([]);
  });

  // ---- one gesture, one move: the second click of a double-click moves nothing
  it('ctrl+double-click on a shop ware buys once', () => {
    openVendor();
    ctrl(cellOf(ITEMS_LIST, 1), 1);
    ctrl(cellOf(ITEMS_LIST, 1), 2);
    expect(buys).toEqual([{ guid: WARES[1].guid, amount: 1 }]);
  });
  it('ctrl+double-click on sell-list cell 0 of [A, B]: the list shifts, so the second click removes B (a different item)', () => {
    openVendor();
    ctrl(packCell(ARROW));
    ctrl(packCell(ARROW2));
    expect(ui.vendorData.sellList.map((e: { guid: number }) => e.guid)).toEqual([ARROW, ARROW2]);
    ui.quickMoveRepeat.reset(); // the adds were a moment ago
    ctrl(cellOf(SELL_LIST, 0), 1);
    ctrl(cellOf(SELL_LIST, 0), 2);
    expect(ui.vendorData.sellList.map((e: { guid: number }) => e.guid)).toEqual([]);
  });
  it('ctrl+double-click on buy-list cell 0 of [A, B]: the list shifts, so the second click removes B (a different item)', () => {
    openVendor();
    ui.vendorData.buyList = [{ guid: WARES[0].guid, qty: 1 }, { guid: WARES[1].guid, qty: 1 }];
    ui.vendorData.tab = 1;
    ui.renderVendorPanel();
    ctrl(cellOf(BUY_LIST, 0), 1);
    ctrl(cellOf(BUY_LIST, 0), 2);
    expect(ui.vendorData.buyList.map((e: { guid: number }) => e.guid)).toEqual([]);
  });
  it('a pack stack ctrl+double-clicked into the trade is offered once', () => {
    openTrade();
    ctrl(packCell(ARROW), 1);
    ctrl(packCell(ARROW), 2);
    expect(toTrade).toEqual([ARROW]);
  });
  it('row 4: a split lowered between press and release still trades the whole stack', () => {
    openTrade();
    const cell = packCell(ARROW);
    const o = { bubbles: true, cancelable: true, button: 0, detail: 1, ctrlKey: true };
    cell.dispatchEvent(new domWindow.MouseEvent('mousedown', o));
    ui.setToolbarSplitSize(5);
    cell.dispatchEvent(new domWindow.MouseEvent('mouseup', o));
    cell.dispatchEvent(new domWindow.MouseEvent('click', o));
    expect(toTrade).toEqual([ARROW]);
    expect(tradeSplits).toEqual([42]);
  });

  // ---- macOS: Cmd is the modifier, Ctrl+click is a right-click there
  describe('on macOS', () => {
    let had: PropertyDescriptor | undefined;
    beforeEach(() => {
      had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      Object.defineProperty(globalThis, 'navigator', { value: { platform: 'MacIntel' }, configurable: true });
    });
    afterEach(() => {
      if (had) Object.defineProperty(globalThis, 'navigator', had); else delete (globalThis as Record<string, unknown>).navigator;
    });
    it('a Cmd+click quick-moves', () => {
      openTrade();
      press(packCell(SWORD), { meta: true });
      expect(toTrade).toEqual([SWORD]);
    });
    it('a Ctrl+click does not, and its double-click still Uses', () => {
      openTrade();
      ctrl(packCell(SWORD), 1);
      ctrl(packCell(SWORD), 2);
      expect(toTrade).toEqual([]);
      expect(used).toEqual([SWORD]);
    });
  });
  it('a plain double-click still Uses the item', () => {
    press(packCell(SWORD), { detail: 1 });
    press(packCell(SWORD), { detail: 2 });
    expect(used).toEqual([SWORD]);
  });
});
