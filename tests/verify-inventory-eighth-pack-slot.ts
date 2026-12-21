/**
 * The side-pack column follows the player's ContainersCapacity (ACE raises it from 7 to 8 with the Pack Slot
 * augmentation; retail sizes the list by _containersCapacity). Real GameUI in happy-dom: the DOM carries one
 * cell per capacity, the 8th holds the 8th pack and opens it, a capacity change with the panel open adds the
 * cell, and the cells sit INSIDE the list frame so the DAT scrollbar has content to scroll once they overflow.
 * happy-dom has no scroll geometry, so the scroll structure is asserted, not scrollTop.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const HAPPY_DOM_PKG = ['happy', 'dom'].join('-');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let domWindow: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mod: any = await import(/* @vite-ignore */ HAPPY_DOM_PKG);
  domWindow = new mod.Window({ innerWidth: 1600, innerHeight: 900 });
} catch { /* skip */ }
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;
const INVENTORY_ELEMENT_IDS = [0x100001d0, 0x100001cd, 0x100001ce, 0x100001cf];
class NoopObserver { observe(): void {} unobserve(): void {} disconnect(): void {} takeRecords(): unknown[] { return []; } }

const PLAYER = 0x50000003;
const packGuid = (n: number): number => 0x80000100 + n;

describe.skipIf(!domWindow)('side-pack column follows ContainersCapacity (real GameUI)', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mod: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;

  const packs = (n: number) => Array.from({ length: n }, (_, i) => ({
    id: packGuid(i + 1), weenieClassId: 166, name: `Pack${i + 1}`, value: 0, burden: 1, stackSize: 1, maxStackSize: 1,
    stackable: false, containerId: PLAYER, itemsCapacity: 24,
  }));
  const sideSlots = (): HTMLElement[] => {
    const frame = domWindow.document.querySelector('[data-dat-pack-list]');
    return [...frame.children].filter((d: HTMLElement) => d.style.width === '36px' && d.style.height === '36px');
  };
  const open = (nPacks: number, capacity: number | undefined) => {
    domWindow.document.body.innerHTML = '';
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new mod.GameUI(container);
    ui.layoutRenderer = {
      renderPanel: (_id: number, parent: HTMLElement) => {
        const root = domWindow.document.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of INVENTORY_ELEMENT_IDS) { const el = domWindow.document.createElement('div'); root.appendChild(el); elements.set(id, el); }
        return { root, elements, setText: () => {}, close: () => { root.remove(); } };
      },
    };
    ui.setSidePackGuids([PLAYER, ...packs(nPacks).map((p) => p.id)]);
    ui.toggleInventory();
    ui.setInventoryData(packs(nPacks), [], 51, 15000, undefined, capacity);
  };

  beforeAll(async () => {
    const g = globalThis as Record<string, unknown>;
    for (const key of DOM_GLOBALS) { saved[key] = g[key]; g[key] = key === 'window' ? domWindow : domWindow[key]; }
    saved.MutationObserver = g.MutationObserver; saved.ResizeObserver = g.ResizeObserver;
    g.MutationObserver = NoopObserver; g.ResizeObserver = NoopObserver;
    mod = await import('../packages/renderer/src/ui/GameUI.js');
  });
  afterAll(() => {
    const g = globalThis as Record<string, unknown>;
    for (const key of [...DOM_GLOBALS, 'MutationObserver', 'ResizeObserver']) { if (saved[key] === undefined) delete g[key]; else g[key] = saved[key]; }
  });

  it('capacity 7 shows 7 cells in a 252 px frame: the list fits, so there is nothing to scroll', () => {
    open(7, 7);
    const slots = sideSlots();
    expect(slots).toHaveLength(7);
    expect(slots.map((s) => s.style.top)).toEqual(['0px', '36px', '72px', '108px', '144px', '180px', '216px']);
    const frame = domWindow.document.querySelector('[data-dat-pack-list]');
    expect(frame.style.height).toBe('252px');
    expect(frame.style.overflow).toBe('hidden');
    expect(7 * 36).toBeLessThanOrEqual(parseInt(frame.style.height, 10));
  });

  it('capacity 8 with 8 packs shows 8 cells; the 8th holds the 8th pack and opens it', () => {
    open(8, 8);
    const slots = sideSlots();
    expect(slots).toHaveLength(8);
    expect(slots[7].style.top).toBe('252px');
    expect(slots[7].style.pointerEvents).toBe('auto');
    // the cells overflow the 252 px frame: the DAT scrollbar bound to it has content to scroll
    const frame = domWindow.document.querySelector('[data-dat-pack-list]');
    expect(parseInt(slots[7].style.top, 10) + 36).toBeGreaterThan(parseInt(frame.style.height, 10));
    expect(frame.style.pointerEvents).toBe('none');
    expect(domWindow.document.querySelector('[data-dat-scrollbar]')).toBeTruthy();
    slots[7].dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(ui.selectedPackSlot).toBe(8);
    expect(domWindow.document.body.textContent).toContain('Contents of Pack8');
  });

  it('a capacity change 7 -> 8 while the panel is open adds the cell', () => {
    open(7, 7);
    expect(sideSlots()).toHaveLength(7);
    ui.setSidePackGuids([PLAYER, ...packs(8).map((p) => p.id)]);
    ui.setInventoryData(packs(8), [], 51, 15000, undefined, 8);
    expect(sideSlots()).toHaveLength(8);
    sideSlots()[7].dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(ui.selectedPackSlot).toBe(8);
  });

  it('a capacity raise with no new pack yet shows the empty 8th cell', () => {
    open(7, 7);
    ui.setInventoryData(packs(7), [], 51, 15000, undefined, 8);
    expect(sideSlots()).toHaveLength(8);
  });
});
