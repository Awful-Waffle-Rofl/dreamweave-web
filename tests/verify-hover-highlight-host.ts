/** The hover highlight's live switches: the installer registered through a real GfxDebugRegistry reaches the record and the store. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHoverHighlightRecord } from '@ac/world-geom/records/hoverHighlight.js';
import { GfxDebugRegistry, type GfxRuntime } from '../packages/renderer/src/dreamweave/gfx/runtime.ts';
import { installHoverHighlight, installHoverHighlightFor } from '../packages/renderer/src/dreamweave/hover/hoverHighlightHost.ts';
import { GFX_FEATURES } from '../packages/renderer/src/dreamweave/gfx/install.ts';

let store: Map<string, string>;
beforeEach(() => {
  store = new Map();
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
});
afterEach(() => { vi.unstubAllGlobals(); });

function rig() {
  const debug = new GfxDebugRegistry();
  const rt = { debugSwitch: (n: string, f: (on: boolean) => void) => debug.addSwitch(n, f), debugValue: (n: string, f: (v: number) => void) => debug.addValue(n, f), debugInfo: (n: string, f: () => unknown) => debug.addInfo(n, f) } as unknown as GfxRuntime;
  const rec = createHoverHighlightRecord();
  installHoverHighlightFor(rec)(rt);
  return { debug, rec };
}

describe('hover highlight gfx debug switches', () => {
  it("gfxDebug.set('hoverStyle', 1) returns true and reaches the record and the store", () => {
    const { debug, rec } = rig();
    expect(debug.set('hoverStyle', 1)).toBe(true);
    expect(rec.style).toBe(1);
    expect(JSON.parse(store.get('dw.hoverHighlight')!).style).toBe(1);
  });
  it('every value and the switch are registered and write their field', () => {
    const { debug, rec } = rig();
    expect(debug.set('hoverStrength', 0.7)).toBe(true);
    expect(debug.set('hoverR', 0.1)).toBe(true);
    expect(debug.set('hoverG', 0.2)).toBe(true);
    expect(debug.set('hoverB', 0.3)).toBe(true);
    expect(debug.set('hoverPulse', 2)).toBe(true);
    expect(debug.set('hoverWithHeld', true)).toBe(true);
    expect([rec.strength, rec.r, rec.g, rec.b, rec.pulseHz, rec.withHeld]).toEqual([0.7, 0.1, 0.2, 0.3, 2, true]);
    expect(debug.set('hoverStyle', true)).toBe(false); // a value refuses a boolean
    expect(debug.set('hoverStyle', NaN)).toBe(false);
  });
  it('out-of-range values clamp (style into 0..1: glow and rim do not ship)', () => {
    const { debug, rec } = rig();
    debug.set('hoverStyle', 7); expect(rec.style).toBe(1);
    debug.set('hoverStyle', 2); expect(rec.style).toBe(1);
    debug.set('hoverStyle', -2); expect(rec.style).toBe(0);
    debug.set('hoverR', 5); expect(rec.r).toBe(1);
  });
  it("the 'hover' info reports the guid and the handle count", () => {
    const { debug, rec } = rig();
    rec.guid = 77; rec.handleCount = 2;
    expect(debug.info().hover).toMatchObject({ guid: 77, handles: 2 });
  });
  it('installing loads the stored look into the record', () => {
    store.set('dw.hoverHighlight', JSON.stringify({ explicit: true, style: 1, strength: 0.9 }));
    const { rec } = rig();
    expect(rec.style).toBe(1);
    expect(rec.strength).toBe(0.9);
  });
  it('the installer is part of GFX_FEATURES (not a GfxEffects key)', () => {
    expect(GFX_FEATURES).toContain(installHoverHighlight);
  });
});
