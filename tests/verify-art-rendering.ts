// @vitest-environment happy-dom
/**
 * Sharp text and art, part A1: the zoom-aware art rendering rule (dreamweave/ui/art/artRendering.ts). Nothing in
 * the game reads the variable yet; this pins the rule table, the live rewrite on a ratio or mode change, the
 * dispose, and the edition gate.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ART_CHROME,
  ART_PIXEL,
  ART_VAR,
  artRenderingFor,
  installArtPolicy,
} from '../packages/renderer/src/dreamweave/ui/art/artRendering.ts';
import { createBrowserVectorTextEnv, type BrowserEnvHost } from '../packages/renderer/src/dreamweave/ui/vectorText/env.ts';
import { createTextModeStore, type TextMode } from '../packages/renderer/src/dreamweave/ui/vectorText/textMode.ts';
import { resetEdition, setEdition, uiArtPolicyAvailable } from '../packages/renderer/src/dreamweave/edition.ts';

beforeEach(() => { setEdition({ edition: 'dreamweave', features: { automation: false } }); });
afterEach(() => { resetEdition(); document.documentElement.style.removeProperty(ART_VAR); });

function memStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => { m.delete(k); },
    setItem: (k, v) => { m.set(k, String(v)); },
  };
}

/** A host whose ratio the test moves; every armed query's listener fires on `setRatio`. */
function fakeHost(initial: number) {
  const listeners = new Set<() => void>();
  const host = {
    devicePixelRatio: initial,
    matchMedia: () => ({
      addEventListener: (_t: 'change', l: () => void) => { listeners.add(l); },
      removeEventListener: (_t: 'change', l: () => void) => { listeners.delete(l); },
    }),
  };
  return {
    host: host as BrowserEnvHost & { devicePixelRatio: number },
    armed: () => listeners.size,
    setRatio(v: number) { host.devicePixelRatio = v; for (const l of [...listeners]) l(); },
  };
}

const read = (): string => document.documentElement.style.getPropertyValue(ART_VAR);

describe('artRenderingFor', () => {
  const DPRS = [0.8, 0.9, 1, 1.0004, 1.1, 1.25, 1.5, 1.75, 2, 2.0004, 2.5, 3];
  const SHARP_AUTO: Record<number, 'pixelated' | 'auto' | null> = {
    0.8: 'auto', 0.9: 'auto', 1: null, 1.0004: null, 1.1: 'auto', 1.25: 'auto', 1.5: 'auto', 1.75: 'auto',
    2: 'pixelated', 2.0004: 'pixelated', 2.5: 'auto', 3: 'pixelated',
  };
  for (const mode of ['sharp', 'auto', 'classic'] as TextMode[]) {
    for (const dpr of DPRS) {
      const want = mode === 'classic' ? null : SHARP_AUTO[dpr];
      it(`${mode} at ${dpr} -> ${want}`, () => { expect(artRenderingFor(mode, dpr)).toBe(want); });
    }
  }

  it('a ratio just outside the tolerance of a whole number is smooth', () => {
    expect(artRenderingFor('sharp', 2.002)).toBe('auto');
    expect(artRenderingFor('sharp', 1.998)).toBe('auto');
    expect(artRenderingFor('sharp', 1.002)).toBe('auto');
  });

  it('an unusable ratio leaves the sites alone', () => {
    for (const bad of [0, -1, NaN, Infinity]) expect(artRenderingFor('sharp', bad)).toBeNull();
  });

  it('the fallbacks are each site kind\'s value today', () => {
    expect(ART_PIXEL).toBe('var(--dw-art-ir, pixelated)');
    expect(ART_CHROME).toBe('var(--dw-art-ir, inherit)');
  });
});

describe('installArtPolicy', () => {
  it('writes the rule for the starting ratio and mode', () => {
    const f = fakeHost(2);
    const dispose = installArtPolicy(document, createTextModeStore(memStorage()), createBrowserVectorTextEnv(f.host));
    expect(read()).toBe('pixelated');
    dispose();
  });

  it('a ratio change rewrites the variable, through the real env re-arm loop', () => {
    const f = fakeHost(1);
    const dispose = installArtPolicy(document, createTextModeStore(memStorage()), createBrowserVectorTextEnv(f.host));
    expect(read()).toBe('');
    f.setRatio(1.5);
    expect(read()).toBe('auto');
    f.setRatio(2);
    expect(read()).toBe('pixelated');
    f.setRatio(1);
    expect(read()).toBe('');
    f.setRatio(3);
    expect(read()).toBe('pixelated');
    dispose();
  });

  it('a mode change rewrites or removes the variable', () => {
    const f = fakeHost(2);
    const store = createTextModeStore(memStorage());
    const dispose = installArtPolicy(document, store, createBrowserVectorTextEnv(f.host));
    expect(read()).toBe('pixelated');
    store.set('classic');
    expect(read()).toBe('');
    store.set('auto');
    expect(read()).toBe('pixelated');
    f.setRatio(1.25);
    expect(read()).toBe('auto');
    store.set('classic');
    expect(read()).toBe('');
    dispose();
  });

  it('dispose unhooks both watchers and clears the variable', () => {
    const f = fakeHost(2);
    const store = createTextModeStore(memStorage());
    const dispose = installArtPolicy(document, store, createBrowserVectorTextEnv(f.host));
    dispose();
    expect(read()).toBe('');
    f.setRatio(1.5);
    store.set('classic');
    store.set('sharp');
    expect(read()).toBe('');
  });

  it('outside the DreamWeave edition nothing is written and nothing is watched', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    expect(uiArtPolicyAvailable()).toBe(false);
    const f = fakeHost(2);
    const store = createTextModeStore(memStorage());
    const dispose = installArtPolicy(document, store, createBrowserVectorTextEnv(f.host));
    expect(read()).toBe('');
    expect(f.armed()).toBe(0);
    f.setRatio(1.5);
    store.set('classic');
    store.set('sharp');
    expect(read()).toBe('');
    dispose();
    expect(read()).toBe('');
  });

  it('the edition switch is on in DreamWeave', () => { expect(uiArtPolicyAvailable()).toBe(true); });
});

describe('happy-dom and var() in image-rendering', () => {
  it('keeps var() through the property, Object.assign and setProperty', () => {
    const a = document.createElement('div');
    a.style.imageRendering = ART_PIXEL;
    const b = document.createElement('div');
    Object.assign(b.style, { imageRendering: ART_CHROME });
    const c = document.createElement('div');
    c.style.setProperty('image-rendering', ART_PIXEL);
    expect(a.style.imageRendering).toBe(ART_PIXEL);
    expect(b.style.imageRendering).toBe(ART_CHROME);
    expect(c.style.getPropertyValue('image-rendering')).toBe(ART_PIXEL);
    expect(a.style.cssText).toBe('image-rendering: var(--dw-art-ir, pixelated);');
  });
});
