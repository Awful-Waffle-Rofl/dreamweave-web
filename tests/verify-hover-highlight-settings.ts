/** The hover highlight settings store (`dw.hoverHighlight`): defaults, round trip, bad values. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHoverHighlightRecord } from '@ac/world-geom/records/hoverHighlight.js';
import { HOVER_HIGHLIGHT_DEFAULTS, HOVER_HIGHLIGHT_STORE_KEY, applySettingsToRecord, readHoverHighlightSettings, settingsOfRecord, writeHoverHighlightSettings } from '../packages/renderer/src/dreamweave/hover/hoverHighlightSettings.ts';

let store: Map<string, string>;
beforeEach(() => {
  store = new Map();
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('hover highlight settings', () => {
  it('the key is dw.hoverHighlight and the defaults are off, 0.35, yellow, no pulse, no held', () => {
    expect(HOVER_HIGHLIGHT_STORE_KEY).toBe('dw.hoverHighlight');
    expect(readHoverHighlightSettings()).toEqual({ explicit: false, style: 0, strength: 0.35, r: 1, g: 0.85, b: 0.2, pulseHz: 0, withHeld: false });
  });
  it('a write reads back under the key', () => {
    const s = { explicit: true, style: 1, strength: 0.6, r: 0.1, g: 0.9, b: 0.5, pulseHz: 1.5, withHeld: true };
    writeHoverHighlightSettings(s);
    expect(store.has('dw.hoverHighlight')).toBe(true);
    expect(readHoverHighlightSettings()).toEqual(s);
  });
  it('bad stored values fall back per field to the defaults', () => {
    store.set(HOVER_HIGHLIGHT_STORE_KEY, JSON.stringify({ style: 9, strength: -1, r: 'x', g: 2, b: null, pulseHz: 99, withHeld: 'yes' }));
    expect(readHoverHighlightSettings()).toEqual(HOVER_HIGHLIGHT_DEFAULTS);
    store.set(HOVER_HIGHLIGHT_STORE_KEY, JSON.stringify({ explicit: true, style: 1, strength: 0.5, g: 5 }));
    expect(readHoverHighlightSettings()).toEqual({ ...HOVER_HIGHLIGHT_DEFAULTS, explicit: true, style: 1, strength: 0.5 });
    store.set(HOVER_HIGHLIGHT_STORE_KEY, JSON.stringify({ style: 2 })); // glow and rim do not ship
    expect(readHoverHighlightSettings().style).toBe(0);
    store.set(HOVER_HIGHLIGHT_STORE_KEY, JSON.stringify({ style: 1.5 }));
    expect(readHoverHighlightSettings().style).toBe(0);
  });
  it('corrupt JSON, a non-object and a blocked store read as defaults', () => {
    store.set(HOVER_HIGHLIGHT_STORE_KEY, '{nope');
    expect(readHoverHighlightSettings()).toEqual(HOVER_HIGHLIGHT_DEFAULTS);
    store.set(HOVER_HIGHLIGHT_STORE_KEY, '7');
    expect(readHoverHighlightSettings()).toEqual(HOVER_HIGHLIGHT_DEFAULTS);
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    expect(readHoverHighlightSettings()).toEqual(HOVER_HIGHLIGHT_DEFAULTS);
    expect(() => writeHoverHighlightSettings({ ...HOVER_HIGHLIGHT_DEFAULTS })).not.toThrow();
  });
  it('the record round trip carries every look field, leaves the guid alone, and lays the effective style on the record', () => {
    const rec = createHoverHighlightRecord();
    rec.guid = 42;
    const look = { explicit: false, style: 0, strength: 1, r: 0, g: 0.5, b: 1, pulseHz: 2, withHeld: true };
    applySettingsToRecord(rec, look, 'high');
    expect(rec.guid).toBe(42);
    expect(rec.style).toBe(1); // no choice under High
    applySettingsToRecord(rec, look, 'classic');
    expect(rec.style).toBe(0);
    applySettingsToRecord(rec, { ...look, explicit: true, style: 1 }, 'classic');
    expect(rec.style).toBe(1);
    writeHoverHighlightSettings({ ...HOVER_HIGHLIGHT_DEFAULTS, explicit: true, style: 1 });
    expect(settingsOfRecord(rec)).toEqual({ explicit: true, style: 1, strength: 1, r: 0, g: 0.5, b: 1, pulseHz: 2, withHeld: true });
  });
});
