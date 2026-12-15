/**
 * BUG.ac1999-bilinear-no-mips + BUG.ac1999-grey-lighting — the 1999 client's D3D6 hardware path,
 * as era rules (EraWorldRules.textureSampling / lightColour), end of retail and Dark Majesty
 * pinned unchanged.
 *
 * Samplers: Render_SetupD3DDevice @ 0x43d2a0 sets stage 0 MINFILTER / MAGFILTER = LINEAR and never
 * MIPFILTER; ImgTex_InitOther @ 0x42a34f creates every D3D texture with one level (DDSD 0x1007, no
 * MIPMAP caps). The 1999 Options page (PerformancePanel @ 0x594e00) has no filtering choice.
 *
 * Lighting: a 1999 vertex carries one intensity (vertex + 0x44: sun 0x5832b0, directional 0x5832f0,
 * point 0x583330, no colour read); the landscape is the scalar arm of 0x47d8a0 (its coloured arm
 * needs render modes 5-8, which WinMain never passes); the pre-lit draw 0x5836e0 writes I·255 into
 * R, G and B of a textured polygon. So the sun, the ambient and every DAT light are white at their
 * own level on a 1999 world.
 *
 * Drives the shipped TextureSamplerPrefs, SkyboxRenderer and ObjectLights.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { textureFilteringOption } from '../packages/renderer/src/era/EraWorldRules.js';
import {
  TextureSamplerPrefs, TEXTURE_FILTERING, SHARP_MIP_LOD_BIAS, fixedSamplerFilters, samplerFilters,
  type TextureFilteringMode,
} from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { eraLightColor, lightColourRule } from '@ac/world-geom/lightingMath.js';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import type { LightInfo } from '../packages/dat-parser/src/file-types/SetupModel.js';

const R1999 = eraClientRules(eraProfile('ac1999-retail'));
const EOR = eraClientRules(eraProfile('eor'));
const DM = eraClientRules(eraProfile('classic-dereth'));

describe('the era rules', () => {
  it('1999 fixes bilinear without mips and white lights; end of retail and Dark Majesty keep the prefs and colour', () => {
    expect(R1999.world.textureSampling).toBe('bilinearNoMips');
    expect(R1999.world.lightColour).toBe('intensityOnly');
    expect(textureFilteringOption(R1999.world)).toBe(false);
    for (const r of [EOR, DM]) {
      expect(r.world.textureSampling).toBe('prefs');
      expect(r.world.lightColour).toBe('rgb');
      expect(textureFilteringOption(r.world)).toBe(true);
    }
  });
});

describe('TextureSamplerPrefs: the era sampling rule', () => {
  it('prefs (end of retail / Dark Majesty): every filtering choice is unchanged and mips stay on', () => {
    const p = new TextureSamplerPrefs();
    p.setMaxAnisotropy(16);
    expect(p.samplingRule).toBe('prefs');
    expect(p.setSamplingRule('prefs')).toBe(false);
    for (const mode of [0, 1, 2, 3] as TextureFilteringMode[]) {
      p.set({ textureFiltering: mode });
      const f = samplerFilters(mode, 16);
      expect(p.effectiveMipFilter()).toBe(f.mipFilter);
      expect(p.effectiveAnisotropy()).toBe(f.anisotropy);
      expect(p.mipLodBias).toBe(mode === TEXTURE_FILTERING.SHARP ? SHARP_MIP_LOD_BIAS : 0);
    }
    // The retail default (Trilinear) keeps linear mips; Bilinear demotes them to point.
    p.set({ textureFiltering: TEXTURE_FILTERING.TRILINEAR });
    expect(p.effectiveMipFilter()).toBe('linear');
    p.set({ textureFiltering: TEXTURE_FILTERING.BILINEAR });
    expect(p.effectiveMipFilter()).toBe('nearest');
  });

  it('bilinearNoMips (1999): no mip chain, anisotropy 1, no LOD bias, whatever was stored', () => {
    const p = new TextureSamplerPrefs();
    p.setMaxAnisotropy(16);
    p.set({ textureFiltering: TEXTURE_FILTERING.SHARP }); // a value an end-of-retail session stored
    expect(p.mipLodBias).toBe(SHARP_MIP_LOD_BIAS);
    expect(p.setSamplingRule('bilinearNoMips')).toBe(true);
    expect(p.samplingRule).toBe('bilinearNoMips');
    expect(p.mipLodBias).toBe(0);
    const check = () => {
      expect(p.effectiveMipFilter()).toBe('none');
      expect(p.effectiveAnisotropy()).toBe(1);
    };
    check();
    // The Config choice no longer reaches the samplers, and the stored value is kept.
    for (const mode of [0, 1, 2, 3] as TextureFilteringMode[]) {
      p.set({ textureFiltering: mode });
      check();
      expect(p.mipLodBias).toBe(0);
      expect(p.textureFiltering).toBe(mode);
    }
    p.set({ textureFiltering: TEXTURE_FILTERING.ANISOTROPIC });
    p.setMaxAnisotropy(8);
    p.setAnisotropyBoost(true);
    check();
    expect(fixedSamplerFilters('prefs')).toBeNull();
    expect(fixedSamplerFilters('bilinearNoMips')).toEqual({ mipFilter: 'none', anisotropy: 1 });
  });
});

const sky = (dirColor: number, ambColor: number): SkyboxRenderer => {
  const frame = { begin: 0, dirBright: 0.8, dirHeading: 90, dirPitch: 45, dirColor,
    ambBright: 0.4, ambColor, minWorldFog: 0, maxWorldFog: 1000, worldFogColor: 0xff808080, worldFog: 0, skyObjReplace: [] };
  const s = new SkyboxRenderer({ tickSize: 0.8, lightTickSize: 15, dayGroups: [{ chanceOfOccur: 1,
    dayName: 'S', skyObjects: [], skyTime: [frame, { ...frame, begin: 0.5 }] }] } as never,
    { dayLength: 1e9, zeroTimeOfYear: 0, zeroYear: 10, daysPerYear: 360 } as never);
  s.update(0.8);
  return s;
};
/** The light tick's output as the lights record holds it (raw colour 0..1, level kept apart), shaped as the old three lights were read. */
const lights = (s: SkyboxRenderer) => ({
  sunLight: { color: { toArray: () => Array.from(s.lights.sunColor) }, intensity: s.lights.sunIntensity },
  ambientLight: { color: { toArray: () => Array.from(s.lights.ambientColor) }, intensity: s.lights.ambientIntensity },
});

function light(over: Partial<LightInfo> = {}): LightInfo {
  return {
    viewerSpaceLocation: { origin: { x: 0.5, y: 1, z: 2 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
    color: 0xffc89664, intensity: 3, falloff: 8, coneAngle: 0, ...over,
  } as LightInfo;
}

describe('light colour: white at its own level on 1999, the DAT colour elsewhere', () => {
  afterEach(() => { lightColourRule.value = 'rgb'; });

  it('eraLightColor: the raw bytes under rgb, white under intensityOnly', () => {
    expect(eraLightColor(0xffc89664, 'rgb')).toEqual([0xc8 / 255, 0x96 / 255, 0x64 / 255]);
    expect(eraLightColor(0xffc89664, 'intensityOnly')).toEqual([1, 1, 1]);
  });

  it('the sun and ambient: the 1999 region\'s 0xDCDCDC (and a tinted day) draw white at the DAT level on 1999 only', () => {
    for (const [dir, amb] of [[0xffdcdcdc, 0xffdcdcdc], [0xffffc080, 0xffc864ff]]) {
      lightColourRule.value = R1999.world.lightColour;
      const a = lights(sky(dir, amb));
      expect(a.sunLight.color.toArray()).toEqual([1, 1, 1]);
      expect(a.ambientLight.color.toArray()).toEqual([1, 1, 1]);
      expect(a.sunLight.intensity).toBeCloseTo(0.8, 6);
      expect(a.ambientLight.intensity).toBeCloseTo(0.4, 6);
      for (const r of [EOR, DM]) {
        lightColourRule.value = r.world.lightColour;
        const b = lights(sky(dir, amb));
        expect(b.sunLight.color.toArray()).toEqual(eraLightColor(dir, 'rgb'));
        expect(b.ambientLight.color.toArray()).toEqual(eraLightColor(amb, 'rgb'));
        expect(b.sunLight.intensity).toBeCloseTo(0.8, 6);
        expect(b.ambientLight.intensity).toBeCloseTo(0.4, 6);
      }
    }
  });

  // Object lights (a torch white at its intensity on 1999, its colour elsewhere): acgl2 builds them now, pinned in tests/verify-acgl2-object-lights.ts.
});
