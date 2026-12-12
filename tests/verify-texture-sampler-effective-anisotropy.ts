/**
 * TextureSamplerPrefs.effectiveAnisotropy(): the one anisotropy rule. acgl2 (dreamweave/acgl2 FrameInput) reads it instead of re-deriving three's
 * rule, so it must equal what `applyTo` sets on a registered texture in every state, and three's output must be what it was before the
 * extraction. The expected values come from the PRE-extraction rule (applyTo's inline expression and main.ts's getter), written out here, not from
 * effectiveAnisotropy itself.
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { TEXTURE_FILTERING, TextureSamplerPrefs, type TextureFilteringMode } from '../packages/renderer/src/models/TextureSamplerPrefs.js';

const MODES: TextureFilteringMode[] = [TEXTURE_FILTERING.BILINEAR, TEXTURE_FILTERING.TRILINEAR, TEXTURE_FILTERING.SHARP, TEXTURE_FILTERING.ANISOTROPIC];

/** The rule as it was before the extraction (applyTo's `samplerFilters` + boost lines, and main.ts's acgl2 getter): fixed era = 1, else the cap when Anisotropic or boosted. */
function previousRule(mode: TextureFilteringMode, boost: boolean, fixed: boolean, max: number): number {
  if (fixed) return 1;
  return boost || mode === TEXTURE_FILTERING.ANISOTROPIC ? Math.max(1, Math.floor(max)) : 1;
}

function makeTexture(): THREE.DataTexture {
  return new THREE.DataTexture(new Uint8Array(8 * 8 * 4), 8, 8, THREE.RGBAFormat);
}

describe('TextureSamplerPrefs.effectiveAnisotropy', () => {
  for (const max of [1, 8, 16]) {
    for (const mode of MODES) {
      for (const boost of [false, true]) {
        for (const fixed of [false, true]) {
          it(`filtering ${mode}, boost ${boost}, fixed era ${fixed}, device cap ${max}: equals the old rule and the registered texture's anisotropy`, () => {
            const prefs = new TextureSamplerPrefs();
            prefs.setMaxAnisotropy(max);
            prefs.set({ textureFiltering: mode });
            prefs.setAnisotropyBoost(boost);
            prefs.setSamplingRule(fixed ? 'bilinearNoMips' : 'prefs');
            const tex = prefs.register(makeTexture(), 'environment');
            const want = previousRule(mode, boost, fixed, max);
            expect(prefs.effectiveAnisotropy()).toBe(want);
            expect(tex.anisotropy).toBe(want); // three's output: what applyTo put on the texture
          });
        }
      }
    }
  }

  it('follows later changes (the cap, the boost, the filtering) and keeps the registered texture in step', () => {
    const prefs = new TextureSamplerPrefs();
    const tex = prefs.register(makeTexture(), 'environment');
    expect(prefs.effectiveAnisotropy()).toBe(tex.anisotropy);
    prefs.setMaxAnisotropy(16); prefs.setAnisotropyBoost(true);
    expect(prefs.effectiveAnisotropy()).toBe(16);
    expect(tex.anisotropy).toBe(16);
    prefs.setAnisotropyBoost(false);
    expect(prefs.effectiveAnisotropy()).toBe(tex.anisotropy);
    prefs.set({ textureFiltering: TEXTURE_FILTERING.ANISOTROPIC });
    expect(prefs.effectiveAnisotropy()).toBe(16);
    expect(tex.anisotropy).toBe(16);
  });
});
