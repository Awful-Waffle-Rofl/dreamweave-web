/**
 * DreamWeave's Field of View default is 110 degrees (owner call 2026-12-08), wider than retail's 90.
 *
 * - A fresh DreamWeave profile (no saved value) starts its optionsSettings.fieldOfView at 110. (main.ts
 *   hands that value to SceneManager.setGameFov on load; that hand-off is not exercised here.)
 * - A saved value always wins, including a saved 90: existing players keep what they have (owner call:
 *   new players only).
 * - The Config page's Defaults button restores 110 in DreamWeave.
 * - The retail edition is untouched: fresh profile and Defaults both stay at retail's 90
 *   (gmConfigUI::InitOptions SetDefaultValue 0x42b40000, verify-core17hf-options-config-defaults.ts).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { GameUI } from '../packages/renderer/src/ui/GameUI.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;
const KEY = 'ac_options_settings_v1';

const dreamWeave = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });

describe('DreamWeave Field of View default', () => {
  const saved: Record<string, unknown> = {};
  beforeAll(() => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const g = globalThis as Record<string, unknown>;
    if (typeof g.requestAnimationFrame !== 'function') {
      g.requestAnimationFrame = () => 0;
      g.cancelAnimationFrame = () => {};
    }
  });
  afterEach(() => {
    domWindow.localStorage.removeItem(KEY);
    resetEdition();
  });
  afterAll(() => {
    domWindow.localStorage.removeItem(KEY);
    resetEdition();
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  it('the constant is 110 and the retail default stays 90', () => {
    expect(GameUI.DREAMWEAVE_FIELD_OF_VIEW).toBe(110);
    expect(GameUI.OPTIONS_DEFAULTS.fieldOfView).toBe(90);
  });

  it('a fresh DreamWeave profile starts at 110, in the static read and on a constructed GameUI', () => {
    dreamWeave();
    domWindow.localStorage.removeItem(KEY);
    expect(GameUI.readPersistedOptionsSettings().fieldOfView).toBe(110);
    const ui = new GameUI(domWindow.document.createElement('div'));
    expect(ui.optionsSettings.fieldOfView).toBe(110);
  });

  it('a fresh retail profile stays at 90', () => {
    resetEdition();
    domWindow.localStorage.removeItem(KEY);
    expect(GameUI.readPersistedOptionsSettings().fieldOfView).toBe(90);
  });

  it('a saved value wins in DreamWeave, including the old default 90 (existing players keep theirs)', () => {
    dreamWeave();
    for (const v of [90, 75, 140]) {
      domWindow.localStorage.setItem(KEY, JSON.stringify({ configUnitsVersion: GameUI.CONFIG_UNITS_VERSION, fieldOfView: v }));
      expect(GameUI.readPersistedOptionsSettings().fieldOfView, String(v)).toBe(v);
    }
  });

  it('a saved blob without the key starts at 110 in DreamWeave', () => {
    dreamWeave();
    domWindow.localStorage.setItem(KEY, JSON.stringify({ configUnitsVersion: GameUI.CONFIG_UNITS_VERSION, cameraAdjustmentSpeed: 50 }));
    const s = GameUI.readPersistedOptionsSettings();
    expect(s.fieldOfView).toBe(110);
    expect(s.cameraAdjustmentSpeed).toBe(50);
  });

  it('the Config page Defaults set is 110 in DreamWeave and 90 in retail', () => {
    dreamWeave();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const dw: any = new GameUI(domWindow.document.createElement('div'));
    dw.optionsTab = 'config';
    expect(dw.optionsPageDefaults().fieldOfView).toBe(110);
    resetEdition();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const retail: any = new GameUI(domWindow.document.createElement('div'));
    retail.optionsTab = 'config';
    expect(retail.optionsPageDefaults().fieldOfView).toBe(90);
  });
});
