/**
 * Ctrl+click quick move (3/3): an open external container (rows 8 and 9), on the real GameUI cells in happy-dom.
 * Design: docs/superpowers/specs/2026-12-06-ctrl-click-quick-move-design.md
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { QUICK_MOVE_STORE_KEY, setQuickMoveEnabled } from '../packages/renderer/src/dreamweave/input/quickMoveSettings.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'PointerEvent'] as const;

const PLAYER_GUID = 0x50000001;
const CHEST = 0x7000aaaa;
const ARROW = 0x8000aaaa;
const SWORD = 0x8000bbbb;
const LOOT = [0x90000001, 0x90000002, 0x90000003].map((guid, i) => ({
  guid, name: `Loot ${i}`, pluralName: `Loots ${i}`, iconDid: 0x06001000 + i, stackSize: 1, containerId: CHEST,
}));

function press(el: Element, init: { ctrl?: boolean; detail?: number } = {}): void {
  const o = { bubbles: true, cancelable: true, button: 0, detail: init.detail ?? 1, ctrlKey: !!init.ctrl };
  el.dispatchEvent(new domWindow.MouseEvent('mousedown', o));
  el.dispatchEvent(new domWindow.MouseEvent('mouseup', o));
  el.dispatchEvent(new domWindow.MouseEvent('click', o));
}
const ctrl = (el: Element, detail = 1): void => press(el, { ctrl: true, detail });

describe('ctrl+click quick move: external container', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let roots: HTMLElement[] = [];
  let takes: number[];
  let stores: Array<[number, number | undefined]>;
  let toTrade: number[];
  let closes: number;

  /** A layout handle whose element map makes any asked-for element on demand. */
  const makeHandle = (parent: HTMLElement) => {
    const root = domWindow.document.createElement('div');
    parent.appendChild(root);
    roots.push(root);
    const elements = new Map<number, HTMLElement>();
    const get = elements.get.bind(elements);
    elements.get = (id: number) => {
      let el = get(id);
      if (!el) {
        el = domWindow.document.createElement('div') as HTMLElement;
        el.dataset.list = String(id);
        el.style.width = '510px';
        root.appendChild(el);
        elements.set(id, el);
      }
      return el;
    };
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
  const packCell = (guid: number): HTMLElement => ui.inventoryPanelHandle.elements.get(0x100001cf).querySelector(`[data-inv-guid="${guid}"]`);
  const lootCell = (guid: number): HTMLElement => {
    const cells = [...domWindow.document.querySelectorAll(`[data-ac-container-guid="${guid}"]`)] as HTMLElement[];
    return cells[cells.length - 1];
  };
  const dw = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });
  const openChest = (): void => { ui.showContainerPanel(CHEST, LOOT, -1, { name: 'Chest', iconDid: 0x06001022 }); };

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
  afterAll(() => { ui.hideContainerPanel(); resetEdition(); restoreDomGlobals(DOM_GLOBALS, saved); roots = []; });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    dw();
    domWindow.localStorage.removeItem(QUICK_MOVE_STORE_KEY);
    setQuickMoveEnabled(true);
    ui.quickMoveRepeat.reset(); // one GameUI serves every test: the repeat guard must not carry a click over
    takes = []; stores = []; toTrade = []; closes = 0;
    ui.setContainerCallbacks({
      onTakeItem: (g: number) => { takes.push(g); },
      onStoreItem: (g: number, cell?: number) => { stores.push([g, cell]); },
      onClose: () => { closes++; },
    });
    ui.setDragCallbacks({ onDropToTrade: (g: number) => { toTrade.push(g); }, onUseObject: () => {} });
    ui.setInventoryData(
      [
        { id: ARROW, weenieClassId: 300, name: 'Arrow', value: 42, burden: 1, itemType: 0x100, stackSize: 42, maxStackSize: 250, stackable: true, containerId: PLAYER_GUID },
        { id: SWORD, weenieClassId: 301, name: 'Dirk', value: 100, burden: 5, itemType: 0x1, containerId: PLAYER_GUID },
      ],
      [], 30, 15000,
    );
    if (!ui.inventoryVisible) ui.toggleInventory(); else ui.renderInventoryPanel();
  });
  afterEach(() => {
    ui.hideContainerPanel();
    vi.useRealTimers();
    ui.hideVendorWindow?.();
    ui.tradeVisible = false;
    ui.tradeData.partnerGuid = 0;
    resetEdition();
  });

  it('row 8: ctrl+click on a container item takes it', () => {
    openChest();
    ctrl(lootCell(LOOT[1].guid));
    expect(takes).toEqual([LOOT[1].guid]);
    expect(stores).toEqual([]);
  });
  it('row 8: a plain click on a container item does not take it', () => {
    openChest();
    press(lootCell(LOOT[1].guid));
    expect(takes).toEqual([]);
  });
  it('row 9: ctrl+click on a pack item stores it in the open container (cell 0, the empty row space)', () => {
    openChest();
    ctrl(packCell(SWORD));
    expect(stores).toEqual([[SWORD, 0]]);
    expect(takes).toEqual([]);
  });
  it('row 9: no container open - ctrl+click on a pack item stores nothing', () => {
    ctrl(packCell(SWORD));
    expect(stores).toEqual([]);
  });
  it('three rapid ctrl+clicks send one now and the others only as each settles', () => {
    openChest();
    for (const l of LOOT) ctrl(lootCell(l.guid));
    expect(takes).toEqual([LOOT[0].guid]);
    ui.itemRequestAnswered(LOOT[0].guid);
    expect(takes).toEqual([LOOT[0].guid]); // never inside the network handler that settled it
    vi.advanceTimersByTime(250);
    expect(takes).toEqual([LOOT[0].guid, LOOT[1].guid]);
    ui.quickMoveFailed(LOOT[1].guid);
    vi.advanceTimersByTime(250);
    expect(takes).toEqual(LOOT.map((l) => l.guid));
  });
  it('a takes-then-stores mix goes out one at a time through the same queue', () => {
    openChest();
    ctrl(lootCell(LOOT[0].guid));
    ctrl(packCell(SWORD));
    expect(takes).toEqual([LOOT[0].guid]);
    expect(stores).toEqual([]);
    ui.itemRequestAnswered(LOOT[0].guid);
    vi.advanceTimersByTime(250);
    expect(stores).toEqual([[SWORD, 0]]);
  });
  it('the same item ctrl+clicked twice while in flight is sent once', () => {
    openChest();
    ctrl(lootCell(LOOT[0].guid));
    ctrl(lootCell(LOOT[0].guid));
    ui.itemRequestAnswered(LOOT[0].guid);
    vi.advanceTimersByTime(20000);
    expect(takes).toEqual([LOOT[0].guid]);
  });
  it('closing the container clears the queue', () => {
    openChest();
    for (const l of LOOT) ctrl(lootCell(l.guid));
    ui.hideContainerPanel();
    ui.itemRequestAnswered(LOOT[0].guid);
    vi.advanceTimersByTime(20000);
    expect(takes).toEqual([LOOT[0].guid]);
  });
  it('showing another container clears the queue', () => {
    openChest();
    for (const l of LOOT) ctrl(lootCell(l.guid));
    ui.showContainerPanel(0x7000bbbb, [], -1, { name: 'Other' });
    ui.itemRequestAnswered(LOOT[0].guid);
    vi.advanceTimersByTime(20000);
    expect(takes).toEqual([LOOT[0].guid]);
  });
  it('trade beats the container: a pack ctrl+click adds to the trade, not the chest', () => {
    openChest();
    ui.tradeVisible = true;
    ui.tradeData.partnerGuid = 0x50000099;
    ctrl(packCell(SWORD));
    expect(toTrade).toEqual([SWORD]);
    expect(stores).toEqual([]);
  });
  it('the vendor beats the container: a container item is not taken', () => {
    openChest();
    ui.vendorVisible = true;
    ctrl(lootCell(LOOT[0].guid));
    ui.vendorVisible = false;
    expect(takes).toEqual([]);
  });
  it('ctrl+double-click on a container item is one queued take, never a native Take as well', () => {
    openChest();
    ctrl(lootCell(LOOT[0].guid), 1);
    ctrl(lootCell(LOOT[0].guid), 2);
    ui.itemRequestAnswered(LOOT[0].guid);
    vi.advanceTimersByTime(20000);
    expect(takes).toEqual([LOOT[0].guid]);
  });
  it('a fast burst (detail 1, 2) on two DIFFERENT container items queues both takes, one in flight at a time', () => {
    openChest();
    ctrl(lootCell(LOOT[0].guid), 1);
    ctrl(lootCell(LOOT[1].guid), 2);
    expect(takes).toEqual([LOOT[0].guid]);
    ui.itemRequestAnswered(LOOT[0].guid);
    vi.advanceTimersByTime(20000);
    expect(takes).toEqual([LOOT[0].guid, LOOT[1].guid]);
  });
  it('a plain double-click on a container item still takes it (native)', () => {
    openChest();
    press(lootCell(LOOT[0].guid), { detail: 1 });
    press(lootCell(LOOT[0].guid), { detail: 2 });
    expect(takes).toEqual([LOOT[0].guid]);
  });
  it('the setting off leaves the container ctrl+click alone', () => {
    openChest();
    setQuickMoveEnabled(false);
    ctrl(lootCell(LOOT[0].guid));
    ctrl(packCell(SWORD));
    expect(takes).toEqual([]);
    expect(stores).toEqual([]);
  });
  // ---- review fixes (F1-F4, F2, F6, F7)
  it('F1: a take refused as busy is sent again after 1.2 s, the queue waits behind it', () => {
    openChest();
    ctrl(lootCell(LOOT[0].guid));
    ctrl(lootCell(LOOT[1].guid));
    ui.quickMoveBusy();
    ui.quickMoveFailed(LOOT[0].guid, 0);
    vi.advanceTimersByTime(1199);
    expect(takes).toEqual([LOOT[0].guid]);
    vi.advanceTimersByTime(1);
    expect(takes).toEqual([LOOT[0].guid, LOOT[0].guid]);
    ui.itemRequestAnswered(LOOT[0].guid);
    vi.advanceTimersByTime(250);
    expect(takes).toEqual([LOOT[0].guid, LOOT[0].guid, LOOT[1].guid]);
  });
  it('N1: the live handler order (busy, failed, then itemRequestAnswered) retries the refused take, then goes on', () => {
    openChest();
    ctrl(lootCell(LOOT[0].guid));
    ctrl(lootCell(LOOT[1].guid));
    ui.quickMoveBusy();
    ui.quickMoveFailed(LOOT[0].guid, 0);
    ui.itemRequestAnswered(LOOT[0].guid); // main.ts runs this right after quickMoveFailed
    vi.advanceTimersByTime(1199);
    expect(takes).toEqual([LOOT[0].guid]);
    vi.advanceTimersByTime(1);
    expect(takes).toEqual([LOOT[0].guid, LOOT[0].guid]);
    ui.itemRequestAnswered(LOOT[0].guid);
    vi.advanceTimersByTime(250);
    expect(takes).toEqual([LOOT[0].guid, LOOT[0].guid, LOOT[1].guid]);
  });
  it('F4: a take that put nothing on the wire moves the queue on after the gap, not after the timeout', () => {
    openChest();
    ui.setContainerCallbacks({
      onTakeItem: (g: number) => { takes.push(g); return g !== LOOT[0].guid; },
      onStoreItem: (g: number, cell?: number) => { stores.push([g, cell]); },
      onClose: () => {},
    });
    ctrl(lootCell(LOOT[0].guid));
    ctrl(lootCell(LOOT[1].guid));
    vi.advanceTimersByTime(250);
    expect(takes).toEqual([LOOT[0].guid, LOOT[1].guid]);
  });
  it('F3: a send that throws does not escape itemRequestAnswered, and the queue goes on', () => {
    openChest();
    ui.setContainerCallbacks({
      onTakeItem: (g: number) => { takes.push(g); if (g === LOOT[0].guid) throw new Error('boom'); },
      onStoreItem: () => {}, onClose: () => {},
    });
    expect(() => ctrl(lootCell(LOOT[0].guid))).not.toThrow();
    ctrl(lootCell(LOOT[1].guid));
    vi.advanceTimersByTime(250);
    expect(takes).toEqual([LOOT[0].guid, LOOT[1].guid]);
  });
  it('F6: quickMoveReset (teleport, logout) drops the queue', () => {
    openChest();
    for (const l of LOOT) ctrl(lootCell(l.guid));
    ui.quickMoveReset();
    ui.itemRequestAnswered(LOOT[0].guid);
    vi.advanceTimersByTime(20000);
    expect(takes).toEqual([LOOT[0].guid]);
  });
  it('F2: an armed target mode that consumed the press stores nothing into the open container', () => {
    openChest();
    ui.itemTargetModeClick = () => true;
    ctrl(packCell(SWORD));
    expect(stores).toEqual([]);
    ui.itemTargetModeClick = null;
    ctrl(packCell(SWORD));
    expect(stores).toEqual([[SWORD, 0]]);
  });
  it('F7: a consumed-press flag left over from an earlier press cannot swallow a later click on a chest item', () => {
    openChest();
    ui.quickMoveTargetConsumed = true;
    ctrl(lootCell(LOOT[0].guid));
    expect(takes).toEqual([LOOT[0].guid]);
  });
  it('F7: the store takes the whole stack, whatever split was left lowered', () => {
    openChest();
    const cell = packCell(ARROW);
    const o = { bubbles: true, cancelable: true, button: 0, detail: 1, ctrlKey: true };
    cell.dispatchEvent(new domWindow.MouseEvent('mousedown', o));
    ui.setToolbarSplitSize(5); // lowered between the press and the release
    cell.dispatchEvent(new domWindow.MouseEvent('mouseup', o));
    cell.dispatchEvent(new domWindow.MouseEvent('click', o));
    expect(ui.toolbarSplitSize).toBe(42);
  });
  it('F7: the take takes the whole stack, whatever split was left lowered', () => {
    ui.showContainerPanel(CHEST, [{ ...LOOT[0], stackSize: 30 }], -1, { name: 'Chest' });
    const cell = lootCell(LOOT[0].guid);
    const o = { bubbles: true, cancelable: true, button: 0, detail: 1, ctrlKey: true };
    cell.dispatchEvent(new domWindow.MouseEvent('mousedown', o));
    ui.toolbarMaxSplitSize = 30;
    ui.setToolbarSplitSize(4); // lowered between the press and the release
    cell.dispatchEvent(new domWindow.MouseEvent('mouseup', o));
    cell.dispatchEvent(new domWindow.MouseEvent('click', o));
    expect(ui.toolbarSplitSize).toBe(30);
  });
});
