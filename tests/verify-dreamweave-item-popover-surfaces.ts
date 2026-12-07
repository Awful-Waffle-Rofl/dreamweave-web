/**
 * Item popover surfaces: the six HUD item surfaces each stamp their cells through the real GameUI builders
 * (`markItemPopoverCell`: decimal unsigned guid + a surface from the closed set), the popover replaces the name tooltip
 * on marked cells only, and a real pointer move over a real pack cell reaches the controller through the HUD root.
 *
 * The container panel (loot cells and the side packs of an opened container) needs the real layout DATs and skips
 * without them, like the other container-panel tests.
 */
import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { fixtureByName, itemAppraisalContext } from './_harness/itemPopoverFixtures.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { ITEM_POPOVER_SURFACES, readItemPopoverCell } from '../packages/renderer/src/dreamweave/ui/itemPopover/markCell.js';
import { maybeWireItemPopover } from '../packages/renderer/src/dreamweave/ui/itemPopover/wireItemPopover.js';
import { setItemPopoverEnabled } from '../packages/renderer/src/dreamweave/ui/itemPopover/settings.js';

const DW = { edition: 'dreamweave', features: { automation: false, telemetry: false } } as never;
const hasDats = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);
const INVENTORY_ELEMENT_IDS = [0x100001d0, 0x100001cd, 0x100001ce, 0x100001cf];

const PLAYER = 0x50000001;
const PACK_A = 0x80000a01;
const SWORD = 0x80000b01; // 0x80000b01 > 2^31: the guid must come out unsigned
const item = (id: number, containerId: number, extra: Record<string, unknown> = {}) => ({
  id, weenieClassId: id & 0xffff, name: `Item ${id.toString(16)}`, value: 1, burden: 1, iconDid: 0x06001022,
  stackSize: 1, maxStackSize: 1, stackable: false, containerId, ...extra,
});

/** Every marked cell under `root`, as { guid, surface }. */
const marked = (root: ParentNode): Array<{ guid: number; surface: string }> =>
  [...root.querySelectorAll('[data-ac-item-guid]')].map((e) => readItemPopoverCell(e as HTMLElement)!);

describe('item popover surfaces (real GameUI builders, stubbed layout)', () => {
  let fx: GameUIFixture;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let hud: HTMLElement;
  beforeAll(async () => {
    fx = await mountGameUI();
    ui = fx.ui;
    hud = ui.itemPopoverHost().root;
    ui.layoutRenderer = {
      renderPanel: (_layoutId: number, parent: HTMLElement) => {
        const root = fx.win.document.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of INVENTORY_ELEMENT_IDS) {
          const el = fx.win.document.createElement('div');
          root.appendChild(el);
          elements.set(id, el);
        }
        return { root, elements, setText: () => {}, close: () => { root.remove(); } };
      },
    };
  });
  afterAll(() => { resetEdition(); fx?.teardown(); });
  afterEach(() => { setItemPopoverEnabled(true); });

  /** A fake LayoutHandle for the strips and trade lists: the list and scroll elements, nothing else. */
  const strip = (ids: number[]) => {
    const elements = new Map<number, HTMLElement>();
    for (const id of ids) {
      const el = fx.win.document.createElement('div') as HTMLElement;
      el.style.width = '510px';
      hud.appendChild(el);
      elements.set(id, el);
    }
    return { elements, descs: new Map(), setVisible: () => {}, setText: () => {} };
  };

  it('pack_theInventoryGridCellIsMarkedWithAnUnsignedDecimalGuid', () => {
    ui.setInventoryData([item(SWORD, PLAYER)], [], 1, 100);
    if (!ui.inventoryPanelHandle) ui.toggleInventory(); else ui.renderInventoryPanel();
    const cell = ui.inventoryPanelHandle.elements.get(0x100001cf).querySelector('[data-ac-item-surface="pack"]') as HTMLElement;
    expect(cell).not.toBeNull();
    expect(cell.dataset.acItemGuid).toBe(String(SWORD));
    expect(Number(cell.dataset.acItemGuid)).toBeGreaterThan(0x7fffffff);
    expect(readItemPopoverCell(cell)).toEqual({ guid: SWORD, surface: 'pack' });
    // The mark sits on the element that carries the name tooltip, so one check can tell the two apart.
    expect(cell.dataset.acTooltipText).toBe(`Item ${SWORD.toString(16)}`);
  });

  it('paperdoll_aWornItemsSlotIsMarked_anEmptySlotIsNot', () => {
    const SLOT_MASK = 0x200000; // Shield
    ui.setInventoryData([], [{ id: 0x80000c01, name: 'Kite Shield', iconDid: 0x06001022, slot: SLOT_MASK, stackSize: 1 }], 1, 100);
    const def = { x: 8, y: 172, mask: SLOT_MASK, label: 'Shield', tex: 0x06000f6c };
    const worn = ui.buildInventoryEquipSlot(def) as HTMLElement;
    expect(readItemPopoverCell(worn)).toEqual({ guid: 0x80000c01, surface: 'paperdoll' });
    ui.setInventoryData([], [], 1, 100);
    expect((ui.buildInventoryEquipSlot(def) as HTMLElement).dataset.acItemGuid).toBeUndefined();
  });

  it('sidepack_theInventoryPackColumn_marksSidePacksButNotTheMainPackWhichIsThePlayer', () => {
    ui.setInventoryData([item(PACK_A, PLAYER, { itemType: 0x200, itemsCapacity: 24 })], [], 1, 100);
    ui.setSidePackGuids([PLAYER, PACK_A]);
    const main = ui.buildInventoryPackSlot(0, 0) as HTMLElement;
    const side = ui.buildInventoryPackSlot(1, 36) as HTMLElement;
    expect(main.dataset.acItemGuid).toBeUndefined();
    expect(readItemPopoverCell(side)).toEqual({ guid: PACK_A, surface: 'sidepack' });
  });

  it('trade_bothListsCellsAreMarked', () => {
    const items = [
      { name: 'Ring', guid: 0x80000d01, iconDid: 0x06001022 },
      { name: 'Gem', guid: 0x80000d02, iconDid: 0x06001022 },
    ];
    const h = strip([0x1, 0x2]);
    ui.renderTradeItemList(h, 0x1, 0x2, items, false, () => 0, () => {});
    expect(marked(h.elements.get(0x1)!)).toEqual([{ guid: 0x80000d01, surface: 'trade' }, { guid: 0x80000d02, surface: 'trade' }]);
  });

  it('vendor_merchandiseCellsAreMarked_aRowWithoutAGuidIsNot', () => {
    const items = [
      { guid: 0x80000e01, name: 'Long Sword', price: 250, stackSize: 1, iconDid: 0x06001022 },
      { name: 'No guid yet', price: 1, stackSize: 1, iconDid: 0x06001022 },
    ];
    const h = strip([0x1, 0x2]);
    ui.renderVendorItemStrip(h, 0x1, 0x2, items, () => false, () => {}, () => 0, () => {});
    expect(marked(h.elements.get(0x1)!)).toEqual([{ guid: 0x80000e01, surface: 'vendor' }]);
  });

  it('examineHoldsAppraisalTarget_onlyWhileACreatureOrCharacterPageIsUp', () => {
    // ACE keeps one appraisal target; only a creature or character page re-appraises it (examineUseTime), so only
    // those pages must keep the popover from taking it. An item page and a spell page never re-appraise.
    const saved = { handle: ui.examinePanelHandle, page: ui.examineCurrentPage, guid: ui.examineCurrentGuid, next: ui.examineNextUpdate };
    try {
      ui.examinePanelHandle = null; ui.examineCurrentPage = 'creature';
      expect(ui.examineHoldsAppraisalTarget).toBe(false); // no window open
      ui.examinePanelHandle = {};
      for (const [page, holds] of [['creature', true], ['character', true], ['item', false], ['spell', false]] as const) {
        ui.examineCurrentPage = page;
        expect(ui.examineHoldsAppraisalTarget).toBe(holds);
      }
      // The same fact from the other side (examineUseTime): a creature page re-appraises its object, an item page does not.
      ui.examineCurrentGuid = 0x80000042;
      ui.examineCurrentPage = 'creature'; ui.examineNextUpdate = 0;
      expect(ui.examineUseTime(1000, false)).toBe(0x80000042);
      ui.examineCurrentPage = 'item'; ui.examineNextUpdate = 0;
      expect(ui.examineUseTime(1000, false)).toBe(0);
    } finally {
      ui.examinePanelHandle = saved.handle; ui.examineCurrentPage = saved.page; ui.examineCurrentGuid = saved.guid; ui.examineNextUpdate = saved.next;
    }
  });

  it('theClosedSurfaceSetIsExactlyTheSix', () => {
    expect([...ITEM_POPOVER_SURFACES].sort()).toEqual(['loot', 'pack', 'paperdoll', 'sidepack', 'trade', 'vendor']);
  });

  describe('through the real HUD root', () => {
    const sent: number[] = [];
    let ctl: ReturnType<typeof maybeWireItemPopover>;
    const tipOf = (): HTMLElement | null => fx.win.document.querySelector('.ac-dat-tooltip:not(.dw-item-popover)') as HTMLElement | null;
    const popover = (): HTMLElement | null => fx.win.document.querySelector('.dw-item-popover') as HTMLElement | null;
    let nowS = 1000;
    let timers: Array<{ at: number; fn: () => void }> = [];
    const clock = { now: () => nowS * 1000, schedule: (fn: () => void, ms: number) => { const t = { at: nowS * 1000 + ms, fn }; timers.push(t); return () => { timers = timers.filter((x) => x !== t); }; } };
    const advance = (ms: number): void => {
      nowS += ms / 1000;
      const due = timers.filter((t) => t.at <= nowS * 1000);
      timers = timers.filter((t) => t.at > nowS * 1000);
      for (const t of due) t.fn();
    };

    beforeAll(() => {
      setEdition(DW);
      sent.length = 0;
      ctl = maybeWireItemPopover('eor', {
        host: ui.itemPopoverHost(),
        context: () => itemAppraisalContext(fixtureByName('melee sword')),
        item: () => ({ title: 'Steel Sword of Vigor' }),
        viewer: () => null, spellName: () => undefined,
        send: (g) => { sent.push(g); }, canRequest: () => true,
        win: fx.win, doc: fx.win.document, now: clock.now, schedule: clock.schedule,
      });
      expect(ctl).not.toBeNull();
    });
    afterAll(() => { ctl?.dispose(); });

    const hoverTooltip = (el: HTMLElement): void => {
      ui.hudTooltipNow = () => nowS;
      ui.hudHitTest = () => el;
      el.dispatchEvent(new fx.win.MouseEvent('mousemove', { bubbles: true, clientX: 200, clientY: 200 }));
      nowS += 0.3; ui.checkHudTooltip();
    };

    it('aPointerMoveOverARealPackCellShowsThePopoverAfterTheDwell_andOnlyTheNameTooltipGoes', () => {
      ui.setInventoryData([item(SWORD, PLAYER)], [], 1, 100);
      if (!ui.inventoryPanelHandle) ui.toggleInventory(); else ui.renderInventoryPanel();
      const cell = ui.inventoryPanelHandle.elements.get(0x100001cf).querySelector('[data-ac-item-surface="pack"]') as HTMLElement;
      cell.dispatchEvent(new fx.win.MouseEvent('pointermove', { bubbles: true }));
      advance(250);
      expect(sent).toEqual([SWORD]);
      expect(popover()).not.toBeNull();
      // The name tooltip machine: a marked, tagged cell shows no name tooltip while the popover is on ...
      hoverTooltip(cell);
      expect(tipOf()).toBeNull();
      // ... an unmarked tagged element still does ...
      const plain = fx.win.document.createElement('div') as HTMLElement;
      hud.appendChild(plain);
      ui.tagHudTooltip(plain, 'Plain tip');
      hoverTooltip(plain);
      expect(tipOf()?.dataset.acText).toBe('Plain tip');
      // ... and with the popover off the marked cell's name tooltip is back.
      fx.win.document.dispatchEvent(new fx.win.MouseEvent('mousemove', { bubbles: true, clientX: 0, clientY: 0 }));
      setItemPopoverEnabled(false);
      hoverTooltip(cell);
      expect(tipOf()?.dataset.acText).toBe(`Item ${SWORD.toString(16)}`);
      plain.remove();
    });

    it('aCtrlClickQuickMove_hidesThePopoverAtThePress_andItDoesNotComeBackUntilThePointerMoves', () => {
      ui.setInventoryData([item(SWORD, PLAYER)], [], 1, 100);
      if (!ui.inventoryPanelHandle) ui.toggleInventory(); else ui.renderInventoryPanel();
      const cell = ui.inventoryPanelHandle.elements.get(0x100001cf).querySelector('[data-ac-item-surface="pack"]') as HTMLElement;
      let clicks = 0;
      cell.addEventListener('click', () => { clicks++; }); // stands in for the quick move's own click handler
      cell.dispatchEvent(new fx.win.MouseEvent('pointerdown', { bubbles: true })); // forget any earlier latch
      cell.dispatchEvent(new fx.win.MouseEvent('pointermove', { bubbles: true }));
      advance(250);
      expect(popover()).not.toBeNull();
      // Ctrl+click is a real press then a click: every quick-move path in GameUI runs on `click`, after the press.
      cell.dispatchEvent(new fx.win.MouseEvent('pointerdown', { bubbles: true, ctrlKey: true }));
      expect(popover()).toBeNull();
      cell.dispatchEvent(new fx.win.MouseEvent('click', { bubbles: true, ctrlKey: true, detail: 1 }));
      advance(2000);
      expect(clicks).toBe(1);
      expect(popover()).toBeNull();
      cell.dispatchEvent(new fx.win.MouseEvent('pointermove', { bubbles: true, ctrlKey: true }));
      advance(250);
      expect(popover()).not.toBeNull(); // a pointer still resting over a cell shows it again after a fresh dwell
    });
  });
});

describe.skipIf(!hasDats)('item popover surfaces (container panel, real layout DATs)', () => {
  let fx: GameUIFixture;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  beforeAll(async () => {
    fx = await mountGameUI();
    const dat = await import('@ac/dat-parser');
    const portal = openDat(DAT_PATHS.portal);
    const local = openDat(DAT_PATHS.local);
    dat.setMasterPropertyTypes(dat.parseMasterProperty(portal.getReader(0x39000001)));
    dat.registerStringTable(dat.parseStringTable(local.getReader(0x23000001)));
    const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.js');
    const tex = { getTextureDataURL: (id: number) => `data:tex-${id.toString(16)}`, getTextureDataURLWithAlpha: (id: number) => `data:tex-${id.toString(16)}` };
    ui = fx.ui;
    ui.layoutRenderer = new LayoutRenderer(local, tex as never, null);
  });
  afterAll(() => fx?.teardown());

  it('loot_chestItemsAreMarked_andSidepack_nestedContainersButNotTheChestItself', () => {
    const CHEST = 0x80003000; const SACK = 0x80003001; const GEM = 0x80003100;
    ui.showContainerPanel(CHEST, [
      { guid: SACK, name: 'Sack', iconDid: 0x0600102c, stackSize: 1, containerId: CHEST, isContainer: true, itemsCapacity: 24 },
      { guid: GEM, name: 'Gem', iconDid: 0x06001022, stackSize: 1, containerId: CHEST },
    ], 12, { name: 'Chest', iconDid: 0x06001022, itemsCapacity: 12 });
    ui.setContainerPackGuids([CHEST, SACK]);
    ui.renderContainerPanel();
    const all = marked(fx.win.document);
    expect(all.filter((m) => m.surface === 'sidepack')).toEqual([{ guid: SACK, surface: 'sidepack' }]);
    expect(all.filter((m) => m.surface === 'loot').map((m) => m.guid)).toContain(GEM);
    expect(all.some((m) => m.guid === CHEST)).toBe(false); // the chest itself is the ground container, not an item to appraise
  });
});
