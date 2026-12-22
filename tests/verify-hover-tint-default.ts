/** The hover tint's default by graphics preset: the effective-style function, the live follow of preset changes, the prototype blob, the console switch as an explicit choice. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHoverHighlightRecord } from '@ac/world-geom/records/hoverHighlight.js';
import { createGfxSettings } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { GfxDebugRegistry, GfxEffectsFanout, type GfxRuntime } from '../packages/renderer/src/dreamweave/gfx/runtime.ts';
import type { GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { installHoverHighlightFor } from '../packages/renderer/src/dreamweave/hover/hoverHighlightHost.ts';
import {
  HOVER_HIGHLIGHT_DEFAULTS, HOVER_HIGHLIGHT_STORE_KEY, effectiveHoverStyle, isHoverHighlightEnabled, readHoverHighlightSettings, resetHoverHighlightMemory, setHoverHighlightEnabled, clearHoverHighlightChoice, hoverHighlightChoice, restoreHoverHighlightChoice,
} from '../packages/renderer/src/dreamweave/hover/hoverHighlightSettings.ts';

let store: Map<string, string>;
beforeEach(() => {
  store = new Map();
  resetHoverHighlightMemory();
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
});
afterEach(() => { vi.unstubAllGlobals(); });

const PRESETS: GfxPreset[] = ['classic', 'low', 'medium', 'high'];
const none = { style: 0, explicit: false };

describe('effectiveHoverStyle', () => {
  it('no choice: 0 for Classic, 1 for Low, Medium and High', () => {
    expect(PRESETS.map((p) => effectiveHoverStyle(p, none))).toEqual([0, 1, 1, 1]);
  });
  it('an explicit on or off wins on every preset', () => {
    for (const p of PRESETS) {
      expect(effectiveHoverStyle(p, { style: 1, explicit: true }), `on ${p}`).toBe(1);
      expect(effectiveHoverStyle(p, { style: 0, explicit: true }), `off ${p}`).toBe(0);
    }
  });
  it('the stored style alone is not a choice (a non-explicit style 0 under High reads on)', () => {
    expect(effectiveHoverStyle('high', { style: 0, explicit: false })).toBe(1);
    expect(effectiveHoverStyle('classic', { style: 1, explicit: false })).toBe(0);
  });
});

describe('the prototype blob', () => {
  it('a style 0 or 1 written by the console switches, with no explicit field, does not pin the player', () => {
    for (const style of [0, 1]) {
      store.set(HOVER_HIGHLIGHT_STORE_KEY, JSON.stringify({ style, strength: 0.5 }));
      const s = readHoverHighlightSettings();
      expect(s.explicit).toBe(false);
      expect(s.strength).toBe(0.5);
      expect(PRESETS.map((p) => effectiveHoverStyle(p, s))).toEqual([0, 1, 1, 1]);
    }
  });
  it('explicit must be the boolean true', () => {
    store.set(HOVER_HIGHLIGHT_STORE_KEY, JSON.stringify({ style: 0, explicit: 'yes' }));
    expect(readHoverHighlightSettings().explicit).toBe(false);
    expect(readHoverHighlightSettings()).toEqual({ ...HOVER_HIGHLIGHT_DEFAULTS });
  });
});

describe('the Options toggle store', () => {
  it('shows the preset default, then the stored explicit choice on every preset', () => {
    expect(PRESETS.map((p) => isHoverHighlightEnabled(p))).toEqual([false, true, true, true]);
    setHoverHighlightEnabled(false);
    expect(PRESETS.map((p) => isHoverHighlightEnabled(p))).toEqual([false, false, false, false]);
    setHoverHighlightEnabled(true);
    expect(PRESETS.map((p) => isHoverHighlightEnabled(p))).toEqual([true, true, true, true]);
    expect(JSON.parse(store.get(HOVER_HIGHLIGHT_STORE_KEY)!)).toMatchObject({ explicit: true, style: 1 });
  });
  it('clearing the choice (Defaults) returns to following the preset: High on, then Classic off', () => {
    setHoverHighlightEnabled(true);
    clearHoverHighlightChoice();
    expect(hoverHighlightChoice()).toEqual({ explicit: false, style: 0 });
    expect(PRESETS.map((p) => isHoverHighlightEnabled(p))).toEqual([false, true, true, true]);
  });
  it('restoring a choice (Reset) puts back what was stored, explicit or not', () => {
    setHoverHighlightEnabled(false);
    const before = hoverHighlightChoice();
    setHoverHighlightEnabled(true);
    restoreHoverHighlightChoice(before);
    expect(isHoverHighlightEnabled('high')).toBe(false);
    restoreHoverHighlightChoice({ explicit: false, style: 0 });
    expect(isHoverHighlightEnabled('high')).toBe(true);
  });
  it('clearing moves a live record that follows the preset', () => {
    const { rec, setPreset } = rig();
    setPreset('high');
    setHoverHighlightEnabled(false); expect(rec.style).toBe(0);
    clearHoverHighlightChoice(); expect(rec.style).toBe(1);
    setPreset('classic'); expect(rec.style).toBe(0);
  });
  it('a blocked store keeps the choice for the page', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    setHoverHighlightEnabled(false);
    expect(isHoverHighlightEnabled('high')).toBe(false);
  });
});

/** A real controller behind a runtime whose onEffects is the real fan-out, driven the way install.ts drives it. */
function rig() {
  const debug = new GfxDebugRegistry();
  const ctl = createGfxSettings({ storage: null });
  const fanout = new GfxEffectsFanout(() => ({}) as never);
  const rt = {
    state: () => ctl.get(), onEffects: (fn: never) => fanout.subscribe(fn),
    debugSwitch: (n: string, f: (on: boolean) => void) => debug.addSwitch(n, f), debugValue: (n: string, f: (v: number) => void) => debug.addValue(n, f), debugInfo: (n: string, f: () => unknown) => debug.addInfo(n, f),
  } as unknown as GfxRuntime;
  const rec = createHoverHighlightRecord();
  installHoverHighlightFor(rec)(rt);
  const shed = (): boolean => { const did = ctl.shed(); const s = ctl.get(); fanout.emit(s.effects, s.chosenEffects); return did; };
  const setPreset = (p: GfxPreset): void => {
    ctl.setPreset(p, { persist: false });
    const s = ctl.get();
    fanout.emit(s.active === 'classic' ? { ...s.effects } : s.effects, s.chosenEffects);
  };
  return { rec, debug, setPreset, ctl, shed };
}

describe('the installer follows the preset', () => {
  it('no choice: Classic off, Low/Medium/High on, flipping live in both directions', () => {
    const { rec, setPreset } = rig();
    expect(rec.style).toBe(0); // Classic at install
    setPreset('low'); expect(rec.style).toBe(1);
    setPreset('medium'); expect(rec.style).toBe(1);
    setPreset('high'); expect(rec.style).toBe(1);
    setPreset('classic'); expect(rec.style).toBe(0);
    setPreset('high'); expect(rec.style).toBe(1);
  });
  it('a shed from High leaves the tint on and the chosen preset unchanged', () => {
    const { rec, setPreset, ctl, shed } = rig();
    setPreset('high');
    expect(shed()).toBe(true);
    expect(ctl.get().active).toBe('medium');
    expect(ctl.get().chosen).toBe('high');
    expect(rec.style).toBe(1);
  });
  it('installing under an Enhanced preset starts on', () => {
    store.clear();
    const debug = new GfxDebugRegistry();
    const ctl = createGfxSettings({ storage: null });
    ctl.setPreset('medium', { persist: false });
    const rec = createHoverHighlightRecord();
    installHoverHighlightFor(rec)({ state: () => ctl.get(), onEffects: () => () => {}, debugSwitch: (n: string, f: (on: boolean) => void) => debug.addSwitch(n, f), debugValue: (n: string, f: (v: number) => void) => debug.addValue(n, f), debugInfo: (n: string, f: () => unknown) => debug.addInfo(n, f) } as unknown as GfxRuntime);
    expect(rec.style).toBe(1);
  });
  it('an explicit choice does not move with the preset', () => {
    for (const on of [true, false]) {
      store.clear(); resetHoverHighlightMemory();
      const { rec, setPreset } = rig();
      setHoverHighlightEnabled(on);
      expect(rec.style).toBe(on ? 1 : 0);
      for (const p of ['low', 'classic', 'high', 'medium'] as const) { setPreset(p); expect(rec.style, `${on} ${p}`).toBe(on ? 1 : 0); }
    }
  });
  it('the Options toggle moves the live record at once', () => {
    const { rec, setPreset } = rig();
    setPreset('high');
    setHoverHighlightEnabled(false); expect(rec.style).toBe(0);
    setHoverHighlightEnabled(true); expect(rec.style).toBe(1);
  });
  it("the console hoverStyle switch is an explicit choice: it holds across a preset change", () => {
    const { rec, debug, setPreset } = rig();
    setPreset('high');
    expect(debug.set('hoverStyle', 0)).toBe(true);
    expect(JSON.parse(store.get(HOVER_HIGHLIGHT_STORE_KEY)!)).toMatchObject({ explicit: true, style: 0 });
    setPreset('medium'); expect(rec.style).toBe(0);
    debug.set('hoverStyle', 1);
    setPreset('classic'); expect(rec.style).toBe(1);
  });
  it('a tuning switch does not turn a preset default into a stored choice', () => {
    const { rec, debug, setPreset } = rig();
    setPreset('high');
    debug.set('hoverStrength', 0.8);
    expect(JSON.parse(store.get(HOVER_HIGHLIGHT_STORE_KEY)!).explicit).toBe(false);
    setPreset('classic'); expect(rec.style).toBe(0);
    expect(rec.strength).toBe(0.8);
  });
});
