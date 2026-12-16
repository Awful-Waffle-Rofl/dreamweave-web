/**
 * TextureSamplerPrefs.effectiveAnisotropy(): the one anisotropy rule acgl2 (dreamweave/acgl2 FrameInput) reads. The expected values come from the
 * PRE-extraction rule (the old applyTo's inline expression and main.ts's getter), written out here, not from effectiveAnisotropy itself. (The
 * registered-three-texture half of this test went with the registry: acgl2 owns its textures.)
 */
import { describe, expect, it } from 'vitest';
import { TEXTURE_FILTERING, TextureSamplerPrefs, type TextureFilteringMode } from '../packages/renderer/src/models/TextureSamplerPrefs.js';

const MODES: TextureFilteringMode[] = [TEXTURE_FILTERING.BILINEAR, TEXTURE_FILTERING.TRILINEAR, TEXTURE_FILTERING.SHARP, TEXTURE_FILTERING.ANISOTROPIC];

/** The rule as it was before the extraction (applyTo's `samplerFilters` + boost lines, and main.ts's acgl2 getter): fixed era = 1, else the cap when Anisotropic or boosted. */
function previousRule(mode: TextureFilteringMode, boost: boolean, fixed: boolean, max: number): number {
  if (fixed) return 1;
  return boost || mode === TEXTURE_FILTERING.ANISOTROPIC ? Math.max(1, Math.floor(max)) : 1;
}

describe('TextureSamplerPrefs.effectiveAnisotropy', () => {
  for (const max of [1, 8, 16]) {
    for (const mode of MODES) {
      for (const boost of [false, true]) {
        for (const fixed of [false, true]) {
          it(`filtering ${mode}, boost ${boost}, fixed era ${fixed}, device cap ${max}: equals the old rule`, () => {
            const prefs = new TextureSamplerPrefs();
            prefs.setMaxAnisotropy(max);
            prefs.set({ textureFiltering: mode });
            prefs.setAnisotropyBoost(boost);
            prefs.setSamplingRule(fixed ? 'bilinearNoMips' : 'prefs');
            const want = previousRule(mode, boost, fixed, max);
            expect(prefs.effectiveAnisotropy()).toBe(want);
          });
        }
      }
    }
  }

  it('follows later changes (the cap, the boost, the filtering)', () => {
    const prefs = new TextureSamplerPrefs();
    expect(prefs.effectiveAnisotropy()).toBe(1);
    prefs.setMaxAnisotropy(16); prefs.setAnisotropyBoost(true);
    expect(prefs.effectiveAnisotropy()).toBe(16);
    prefs.setAnisotropyBoost(false);
    expect(prefs.effectiveAnisotropy()).toBe(1);
    prefs.set({ textureFiltering: TEXTURE_FILTERING.ANISOTROPIC });
    expect(prefs.effectiveAnisotropy()).toBe(16);
  });
});
