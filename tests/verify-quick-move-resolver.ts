/**
 * Ctrl+click quick move, the pure part: the resolver's nine gestures and panel priority, the modifier test and the
 * browser-local setting (design: docs/superpowers/specs/2026-12-06-ctrl-click-quick-move-design.md).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  QUICK_MOVE_PANEL_PRIORITY, isMacPlatform, quickMoveModifierHeld, resolveQuickMove,
  type QuickMoveAction, type QuickMovePanels, type QuickMoveSource,
} from '../packages/renderer/src/dreamweave/input/quickMove.js';
import {
  QUICK_MOVE_STORE_KEY, readQuickMoveEnabled, setQuickMoveEnabled,
} from '../packages/renderer/src/dreamweave/input/quickMoveSettings.js';

const NONE: QuickMovePanels = { trade: false, vendor: false, salvage: false, housePayment: false, container: false };
const only = (k: keyof QuickMovePanels): QuickMovePanels => ({ ...NONE, [k]: true });
const SOURCES: QuickMoveSource[] = ['pack', 'sidePackItem', 'worn', 'shopWare', 'buyListEntry', 'sellListEntry', 'containerItem'];

describe('resolveQuickMove: one panel open (the nine gestures)', () => {
  const rows: Array<[keyof QuickMovePanels, QuickMoveSource, QuickMoveAction]> = [
    ['vendor', 'shopWare', 'buyNow'],
    ['vendor', 'pack', 'sellListAdd'],
    ['vendor', 'buyListEntry', 'listRemove'],
    ['vendor', 'sellListEntry', 'listRemove'],
    ['trade', 'pack', 'tradeAdd'],
    ['trade', 'worn', 'tradeAddWorn'],
    ['salvage', 'pack', 'salvageAdd'],
    ['salvage', 'worn', 'salvageAdd'],
    ['housePayment', 'pack', 'housePaymentAdd'],
    ['container', 'containerItem', 'containerTake'],
    ['container', 'pack', 'containerStore'],
  ];
  for (const [panel, source, action] of rows) {
    it(`${panel} + ${source} -> ${action}`, () => expect(resolveQuickMove(source, only(panel))).toBe(action));
  }
  it('every other (panel, source) pair is none', () => {
    const listed = new Set(rows.map(([p, s]) => `${p}/${s}`));
    for (const panel of QUICK_MOVE_PANEL_PRIORITY) {
      for (const source of SOURCES) {
        if (listed.has(`${panel}/${source}`)) continue;
        expect(resolveQuickMove(source, only(panel)), `${panel}/${source}`).toBe('none');
      }
    }
  });
  it('no panel open is none for every source', () => {
    for (const source of SOURCES) expect(resolveQuickMove(source, NONE)).toBe('none');
  });
  it('a side-pack item is never quick-moved', () => {
    for (const panel of QUICK_MOVE_PANEL_PRIORITY) expect(resolveQuickMove('sidePackItem', only(panel))).toBe('none');
  });
});

describe('resolveQuickMove: priority trade, vendor, salvage, house payment, container', () => {
  it('lists the order', () => {
    expect([...QUICK_MOVE_PANEL_PRIORITY]).toEqual(['trade', 'vendor', 'salvage', 'housePayment', 'container']);
  });
  it('every pair of open panels is decided by the earlier one', () => {
    for (let i = 0; i < QUICK_MOVE_PANEL_PRIORITY.length; i++) {
      for (let j = i + 1; j < QUICK_MOVE_PANEL_PRIORITY.length; j++) {
        const both = { ...NONE, [QUICK_MOVE_PANEL_PRIORITY[i]]: true, [QUICK_MOVE_PANEL_PRIORITY[j]]: true } as QuickMovePanels;
        for (const source of SOURCES) {
          expect(resolveQuickMove(source, both), `${QUICK_MOVE_PANEL_PRIORITY[i]}+${QUICK_MOVE_PANEL_PRIORITY[j]}/${source}`)
            .toBe(resolveQuickMove(source, only(QUICK_MOVE_PANEL_PRIORITY[i])));
        }
      }
    }
  });
  it('trade beats vendor for a pack item; vendor beats container', () => {
    expect(resolveQuickMove('pack', { ...NONE, trade: true, vendor: true })).toBe('tradeAdd');
    expect(resolveQuickMove('pack', { ...NONE, vendor: true, container: true })).toBe('sellListAdd');
    expect(resolveQuickMove('pack', { ...NONE, salvage: true, housePayment: true, container: true })).toBe('salvageAdd');
  });
});

describe('quickMoveModifierHeld', () => {
  it('Windows/Linux: ctrlKey, not metaKey', () => {
    expect(quickMoveModifierHeld({ ctrlKey: true }, false)).toBe(true);
    expect(quickMoveModifierHeld({ metaKey: true }, false)).toBe(false);
    expect(quickMoveModifierHeld({}, false)).toBe(false);
  });
  it('macOS: metaKey, not ctrlKey', () => {
    expect(quickMoveModifierHeld({ metaKey: true }, true)).toBe(true);
    expect(quickMoveModifierHeld({ ctrlKey: true }, true)).toBe(false);
  });
  it('isMacPlatform never throws and reads the platform string', () => {
    const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const setNav = (v: unknown): void => { Object.defineProperty(globalThis, 'navigator', { value: v, configurable: true }); };
    try {
      setNav({ platform: 'MacIntel' }); expect(isMacPlatform()).toBe(true);
      setNav({ platform: 'iPhone' }); expect(isMacPlatform()).toBe(false);
      setNav({ platform: 'Win32' }); expect(isMacPlatform()).toBe(false);
      setNav({ platform: 'Win32', userAgentData: { platform: 'macOS' } }); expect(isMacPlatform()).toBe(true);
      setNav(undefined); expect(isMacPlatform()).toBe(false);
    } finally {
      if (had) Object.defineProperty(globalThis, 'navigator', had); else delete (globalThis as Record<string, unknown>).navigator;
    }
  });
});

describe('quick move setting', () => {
  const store = new Map<string, string>();
  let had: PropertyDescriptor | undefined;
  const install = (ls: unknown): void => { Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true }); };
  beforeEach(() => {
    had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    store.clear();
    install({ getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
    setQuickMoveEnabled(true); // clears any unpersisted state from an earlier test
  });
  afterEach(() => {
    if (had) Object.defineProperty(globalThis, 'localStorage', had); else delete (globalThis as Record<string, unknown>).localStorage;
  });

  it('defaults ON with nothing stored', () => {
    store.clear();
    expect(readQuickMoveEnabled()).toBe(true);
  });
  it('round-trips off and on', () => {
    setQuickMoveEnabled(false);
    expect(readQuickMoveEnabled()).toBe(false);
    expect(JSON.parse(store.get(QUICK_MOVE_STORE_KEY)!)).toEqual({ v: 1, enabled: false });
    setQuickMoveEnabled(true);
    expect(readQuickMoveEnabled()).toBe(true);
  });
  it('corrupt, other-version and non-boolean stores read ON', () => {
    for (const raw of ['{not json', 'null', '7', '{"v":2,"enabled":false}', '{"v":1,"enabled":"no"}', '{"enabled":false}']) {
      store.set(QUICK_MOVE_STORE_KEY, raw);
      expect(readQuickMoveEnabled(), raw).toBe(true);
    }
  });
  it('a blocked store reads ON and a write never throws (the change holds for the page)', () => {
    install({ getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    expect(readQuickMoveEnabled()).toBe(true);
    expect(() => setQuickMoveEnabled(false)).not.toThrow();
    expect(readQuickMoveEnabled()).toBe(false);
  });
});
