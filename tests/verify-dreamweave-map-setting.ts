/**
 * DreamWeave "Enhanced map" setting: the store (default ON, corrupt or throwing storage reads ON), the availability
 * gate, and the Options row in the real GameUI (happy-dom, no dats).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mountGameUI, stubLayoutRender, type GameUIFixture } from './_harness/gameui.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import {
  enhancedMapActive, isEnhancedMapEnabled, MAP_OPTION_KEY, MAP_STORE_KEY, onEnhancedMapChange, setEnhancedMapEnabled,
} from '../packages/renderer/src/dreamweave/map/enhancedMapSetting.js';

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string): string | null { return this.m.get(k) ?? null; }
  setItem(k: string, v: string): void { this.m.set(k, v); }
  removeItem(k: string): void { this.m.delete(k); }
  clear(): void { this.m.clear(); }
}

const realLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
function useStorage(s: unknown): void {
  Object.defineProperty(globalThis, 'localStorage', { value: s, configurable: true, writable: true });
}
function restoreStorage(): void {
  if (realLs) Object.defineProperty(globalThis, 'localStorage', realLs);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
}

describe('enhanced map setting store', () => {
  let mem: MemStorage;
  beforeEach(() => { mem = new MemStorage(); useStorage(mem); });
  afterEach(restoreStorage);

  it('defaults to ON', () => { expect(isEnhancedMapEnabled()).toBe(true); });
  it('toggling persists as {v:1, enabled}', () => {
    setEnhancedMapEnabled(false);
    expect(isEnhancedMapEnabled()).toBe(false);
    expect(JSON.parse(mem.getItem(MAP_STORE_KEY)!)).toEqual({ v: 1, enabled: false });
    setEnhancedMapEnabled(true);
    expect(isEnhancedMapEnabled()).toBe(true);
  });
  it('corrupt storage reads ON', () => {
    for (const raw of ['{not json', 'null', '7', '{"v":2,"enabled":false}', '{"v":1,"enabled":"no"}', '{}']) {
      mem.setItem(MAP_STORE_KEY, raw);
      expect(isEnhancedMapEnabled(), raw).toBe(true);
    }
  });
  it('a throwing storage reads ON and does not crash on write', () => {
    const boom = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    useStorage(boom);
    expect(isEnhancedMapEnabled()).toBe(true);
    expect(() => setEnhancedMapEnabled(false)).not.toThrow();
  });
  it('change listeners fire on set and can unsubscribe', () => {
    const seen: boolean[] = [];
    const off = onEnhancedMapChange((b) => seen.push(b));
    setEnhancedMapEnabled(false);
    off();
    setEnhancedMapEnabled(true);
    expect(seen).toEqual([false]);
  });
});

describe('enhancedMapActive', () => {
  beforeEach(() => { useStorage(new MemStorage()); setEdition({ edition: 'dreamweave', features: { automation: false } }); });
  afterEach(() => { restoreStorage(); resetEdition(); });

  it('is true when every condition holds', () => {
    expect(enhancedMapActive({ era: 'eor' })).toBe(true);
    expect(enhancedMapActive({ era: 'eor', imageAvailable: true })).toBe(true);
  });
  it('edition alone can turn it off', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    expect(enhancedMapActive({ era: 'eor', imageAvailable: true })).toBe(false);
  });
  it('era alone can turn it off', () => {
    expect(enhancedMapActive({ era: 'ac1999-retail', imageAvailable: true })).toBe(false);
    expect(enhancedMapActive({ era: null, imageAvailable: true })).toBe(false);
  });
  it('the setting alone can turn it off', () => {
    setEnhancedMapEnabled(false);
    expect(enhancedMapActive({ era: 'eor', imageAvailable: true })).toBe(false);
  });
  it('a missing image alone can turn it off', () => {
    expect(enhancedMapActive({ era: 'eor', imageAvailable: false })).toBe(false);
  });
});

const OPT_IDS = [
  0x10000208, 0x10000210, 0x10000211, 0x10000212, 0x10000213, 0x10000216, 0x10000217,
  0x10000218, 0x1000021a, 0x1000021d, 0x10000220, 0x10000221, 0x10000222, 0x1000050c,
  0x10000520, 0x10000521, 0x1000020d, 0x1000020e, 0x1000050b, 0x1000020f,
];

describe('GameUI Options: Enhanced map row', () => {
  let H: GameUIFixture;
  beforeAll(async () => {
    H = await mountGameUI();
    const doc = H.win.document;
    H.ui.layoutRenderer = {
      renderPanel: (_id: number, parent: HTMLElement) => {
        const root = doc.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of OPT_IDS) { const el = doc.createElement('div'); root.appendChild(el); elements.set(id, el); }
        return {
          root, elements, setState: () => {}, setText: () => {}, setInteractive: () => {}, setVisible: () => {},
          setTexture: () => {}, onClick: () => {}, close: () => { root.remove(); },
        };
      },
      render: stubLayoutRender(H.win.document),
    };
  });
  afterAll(() => { H.teardown(); resetEdition(); });
  beforeEach(() => { H.win.localStorage.removeItem(MAP_STORE_KEY); resetEdition(); });
  afterEach(() => { H.win.localStorage.removeItem(MAP_STORE_KEY); resetEdition(); });

  const row = (): HTMLElement | null => H.ui.optionsPanel?.querySelector(`[data-option-key="${MAP_OPTION_KEY}"]`) ?? null;
  const open = (): void => {
    if (H.ui.optionsPanelPage !== null) H.ui.toggleOptionsPanel();
    H.ui.showOptionsConfigPage(false);
  };

  it('the DreamWeave edition has the row, ON by default', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    open();
    expect(row()).not.toBeNull();
    expect(row()!.dataset.optionOn).toBe('1');
  });
  it('the upstream edition has no row', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    open();
    expect(row()).toBeNull();
  });
  it('the key is not in the shared options save, and the row writes the map store', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    open();
    row()!.click();
    expect(isEnhancedMapEnabled()).toBe(false);
    H.ui.saveOptionsSettings?.();
    const raw = H.win.localStorage.getItem('ac_options_settings_v1');
    expect(raw).not.toBeNull();
    expect(Object.keys(JSON.parse(raw!))).not.toContain(MAP_OPTION_KEY);
  });
  const dw = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });
  const rowOn = (): string | undefined => row()?.dataset.optionOn;

  it('R1: Reset (the opening snapshot) restores the store and the row after it was turned off', () => {
    dw();
    open();
    H.ui.toggleOptionsPanel();
    open(); // second open: the baseline is taken with the seeded key
    expect(H.ui.optionsSnapshot[MAP_OPTION_KEY]).toBe(true);
    row()!.click();
    expect(isEnhancedMapEnabled()).toBe(false);
    H.ui.applyOptionsBulk(H.ui.pickVisiblePageOptions(H.ui.optionsSnapshot));
    expect(isEnhancedMapEnabled()).toBe(true);
    expect(rowOn()).toBe('1');
  });
  it('R1: a first open seeds the key into the Reset baseline from the store', () => {
    dw();
    delete H.ui.optionsSettings[MAP_OPTION_KEY];
    setEnhancedMapEnabled(false);
    open();
    expect(H.ui.optionsSnapshot[MAP_OPTION_KEY]).toBe(false);
  });
  it('R2: Defaults turns it back ON, DreamWeave only', () => {
    dw();
    setEnhancedMapEnabled(false);
    open();
    expect(rowOn()).toBe('0');
    H.ui.applyOptionsBulk(H.ui.pickVisiblePageOptions(H.ui.optionsPageDefaults()));
    expect(isEnhancedMapEnabled()).toBe(true);
    expect(rowOn()).toBe('1');
    setEdition({ edition: 'webac', features: { automation: true } });
    expect(MAP_OPTION_KEY in H.ui.optionsPageDefaults()).toBe(false);
  });
});

describe('a stale key in the shared options save', () => {
  it('dwEnhancedMap:false written there before mounting does not turn the setting off', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const H = await mountGameUI({ clearStorage: false });
    try {
      H.win.localStorage.removeItem(MAP_STORE_KEY);
      H.win.localStorage.setItem('ac_options_settings_v1', JSON.stringify({ [MAP_OPTION_KEY]: false }));
      expect(isEnhancedMapEnabled()).toBe(true);
    } finally { H.teardown(); resetEdition(); }
  });
});
