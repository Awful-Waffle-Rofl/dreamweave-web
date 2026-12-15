/**
 * Enhanced Graphics: clear nights (dreamweave/gfx/sky/clearNights.ts; owner ruling 2026-12-02, "Favor clear nights. Days can
 * keep retail density."). The per-night choice, the night weight from the star dome, and what the installed frame hook writes into the three-free
 * `skyVeil` record (`cloudScale`, which acgl2's sky pass multiplies the cloud layers' opacity by; no material is touched), on plain three objects shaped
 * like SkyboxRenderer's sky group, plus the SkyboxRenderer and env wiring the hook reads.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  CLEAR_NIGHTS_DEBUG_SWITCH, CLEAR_NIGHTS_HOOK_ID, NIGHT_COVER_SCALE, cloudOpacityScale, createClearNightsInstaller, nightCover, nightOf,
  type ClearNightsState, type NightCover,
} from '../packages/renderer/src/dreamweave/gfx/sky/clearNights.js';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, createGfxWorldEnv, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxRuntime } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { createSkyVeilRecord } from '@ac/world-geom/records/skyVeil.js';
import { GFX_FEATURES } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { installClearNights } from '../packages/renderer/src/dreamweave/gfx/sky/clearNights.js';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';

afterEach(() => { resetEdition(); });

describe('clear nights: the per-night choice', () => {
  it('a night keeps one number from dusk to dawn: the evening\'s day, also after midnight', () => {
    expect(nightOf(100, 0.75)).toBe(100);
    expect(nightOf(100, 0.99)).toBe(100);
    expect(nightOf(101, 0.01)).toBe(100); // after midnight the day steps; the night does not
    expect(nightOf(101, 0.3)).toBe(100);
    expect(nightOf(101, 0.5)).toBe(101);
  });

  it('is deterministic and close to 50 / 30 / 20 percent clear / partly / dense over 60 nights and over 100000', () => {
    const share = (n: number, from: number): Record<NightCover, number> => {
      const c: Record<NightCover, number> = { clear: 0, partly: 0, dense: 0 };
      for (let i = 0; i < n; i++) c[nightCover(from + i)]++;
      return c;
    };
    expect(nightCover(1234)).toBe(nightCover(1234));
    const big = share(100000, 3600);
    expect(Math.abs(big.clear / 100000 - 0.5)).toBeLessThan(0.01);
    expect(Math.abs(big.partly / 100000 - 0.3)).toBeLessThan(0.01);
    expect(Math.abs(big.dense / 100000 - 0.2)).toBeLessThan(0.01);
    // 60 consecutive nights from a live-era day: every kind occurs, no kind runs away
    const sixty = share(60, 3730);
    for (const k of ['clear', 'partly', 'dense'] as const) expect(sixty[k]).toBeGreaterThan(5);
    expect(sixty.clear).toBeGreaterThan(sixty.dense);
  });

  it('the opacity factor is retail by day, the cover\'s scale at full night, and blends linearly at dusk', () => {
    for (const c of ['clear', 'partly', 'dense'] as const) {
      expect(cloudOpacityScale(c, 0)).toBe(1);
      expect(cloudOpacityScale(c, 1)).toBeCloseTo(NIGHT_COVER_SCALE[c], 12);
      expect(cloudOpacityScale(c, 0.5)).toBeCloseTo(1 - 0.5 * (1 - NIGHT_COVER_SCALE[c]), 12);
    }
    expect(NIGHT_COVER_SCALE.dense).toBe(1);
    expect(NIGHT_COVER_SCALE.clear).toBeLessThan(NIGHT_COVER_SCALE.partly);
  });
});

// ------------------------------------------------------------------- the installed hook on a sky-shaped group

interface Fixture {
  group: THREE.Group;
  cloud: THREE.MeshLambertMaterial;
  dome: THREE.MeshLambertMaterial;
  weather: THREE.Object3D;
}

/** A sky group as SkyboxRenderer builds it: the star dome pivot (tagged), one cloud layer pivot (tagged), one weather pivot. */
function skyGroup(domeOpacity: number, cloudOpacity = 0.8, withWeather = false): Fixture {
  const group = new THREE.Group();
  const dome = new THREE.MeshLambertMaterial({ opacity: domeOpacity });
  const domePivot = new THREE.Group().add(new THREE.Mesh(new THREE.BufferGeometry(), dome));
  domePivot.userData = { skyStaticOverlay: true, skyGfxId: 0x010015ef, skyCloud: false, skyWeather: false };
  // fog false: SkyboxRenderer fogs a sky layer only under the server fog override (three's default is true)
  const cloud = new THREE.MeshLambertMaterial({ map: new THREE.Texture(), opacity: cloudOpacity, fog: false });
  const cloudPivot = new THREE.Group().add(new THREE.Mesh(new THREE.BufferGeometry(), cloud));
  cloudPivot.userData = { skyCloud: true, skyWeather: false };
  const weather = new THREE.Group().add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial({ map: new THREE.Texture() })));
  weather.userData = { skyCloud: false, skyWeather: true };
  group.add(domePivot, cloudPivot);
  if (withWeather) group.add(weather);
  return { group, cloud, dome, weather };
}

function installed(effects: GfxEffects) {
  const hooks: GfxFrameHook[] = [];
  const switches: Record<string, (on: boolean) => void> = {};
  let state!: ClearNightsState;
  const record = createSkyVeilRecord();
  let onEffectsCb: ((e: GfxEffects) => void) | null = null;
  const rt = {
    pipeline: { addFrameHook: (h: GfxFrameHook) => { hooks.push(h); return () => {}; } },
    onEffects: (cb: (e: GfxEffects) => void) => { onEffectsCb = cb; return () => {}; },
    debugSwitch: (n: string, fn: (on: boolean) => void) => { switches[n] = fn; return () => {}; },
    debugInfo: () => () => {},
  } as unknown as GfxRuntime;
  createClearNightsInstaller((s) => { state = s; }, record)(rt);
  const frame = (env: GfxWorldEnv, fx: GfxEffects = effects): GfxFrameContext => ({ effects: fx, env, frame: 1 } as unknown as GfxFrameContext);
  return { hook: hooks[0], switches, state: () => state, frame, record, effects: (e: GfxEffects) => onEffectsCb?.(e) };
}

/** An env for a sky group at an absolute day and time of day. */
const envFor = (group: THREE.Object3D, absoluteDay: number, timeOfDay: number, sealed = false): GfxWorldEnv => ({
  ...NULL_ENV, skyObjects: () => group, absoluteDay: () => absoluteDay, timeOfDay: () => timeOfDay, sealedInterior: () => sealed,
});

/** A night number of each cover, found by search (the hash is fixed). */
const nightWith = (c: NightCover): number => { for (let n = 1000; ; n++) if (nightCover(n) === c) return n; };

describe('clear nights: the frame hook on the retail cloud layers', () => {
  const LOW = presetEffects('low');

  it('registers one hook, `clearnights`, and is one of the installed features', () => {
    expect(installed(LOW).hook.id).toBe(CLEAR_NIGHTS_HOOK_ID);
    expect(GFX_FEATURES).toContain(installClearNights);
  });

  it('at full night on a clear night the record carries the clear scale; no material is touched, and the next day frame is retail again', () => {
    const { hook, frame, state, record } = installed(LOW);
    const f = skyGroup(1, 0.8);
    const night = nightWith('clear');
    hook.before!(frame(envFor(f.group, night, 0.8)));
    expect(state()).toMatchObject({ lastReason: 'thinned', lastCover: 'clear', lastNight: night });
    expect(record.cloudScale).toBeCloseTo(NIGHT_COVER_SCALE.clear, 12);
    expect(f.cloud.opacity).toBe(0.8); // three's retail opacity is never touched: acgl2 multiplies by the record's factor
    expect(f.dome.opacity).toBe(1); // the stars are never touched
    const day = skyGroup(0, 0.8);
    hook.before!(frame(envFor(day.group, night, 0.5)));
    expect(record.cloudScale).toBe(1); // reset at the start of every frame
  });

  it('the same night after midnight (day number + 1) keeps the same cover', () => {
    const { hook, frame, record } = installed(LOW);
    const f = skyGroup(1, 0.8);
    const night = nightWith('partly');
    hook.before!(frame(envFor(f.group, night + 1, 0.05)));
    expect(record.cloudScale).toBeCloseTo(NIGHT_COVER_SCALE.partly, 12);
  });

  it('a dense night and the day (star dome opacity 0) leave the clouds retail', () => {
    const { hook, frame, state, record } = installed(LOW);
    const night = skyGroup(1, 0.8);
    hook.before!(frame(envFor(night.group, nightWith('dense'), 0.8)));
    expect([record.cloudScale, state().lastReason]).toEqual([1, 'dense']);
    const day = skyGroup(0, 0.8);
    hook.before!(frame(envFor(day.group, nightWith('clear'), 0.5)));
    expect([record.cloudScale, state().lastReason]).toEqual([1, 'day']);
  });

  it('dusk follows the star dome\'s opacity: a half-faded dome thins the clouds half way, no pop', () => {
    const { hook, frame, record } = installed(LOW);
    const f = skyGroup(0.5, 0.8);
    hook.before!(frame(envFor(f.group, nightWith('clear'), 0.76)));
    expect(record.cloudScale).toBeCloseTo(cloudOpacityScale('clear', 0.5), 12);
    expect(record.cloudScale).toBeGreaterThan(NIGHT_COVER_SCALE.clear);
    expect(record.cloudScale).toBeLessThan(1);
  });

  it('a day group with weather keeps retail cover: rain never falls from a clear sky', () => {
    const { hook, frame, state, record } = installed(LOW);
    const f = skyGroup(1, 0.8, true);
    hook.before!(frame(envFor(f.group, nightWith('clear'), 0.8)));
    expect([record.cloudScale, state().lastReason]).toEqual([1, 'weather']);
  });

  it('a player with weather turned off sees no rain, so a Rainy night thins like any other', () => {
    const { hook, frame, state, record } = installed(LOW);
    const f = skyGroup(1, 0.8, true);
    f.weather.visible = false; // SkyboxRenderer.setWeatherEnabled(false) hides every weather pivot
    hook.before!(frame({ ...envFor(f.group, nightWith('clear'), 0.8), weatherEnabled: () => false }));
    expect(state().lastReason).toBe('thinned');
    expect(record.cloudScale).toBeCloseTo(NIGHT_COVER_SCALE.clear, 12);
  });

  it('Classic (no `sky` effect), a sealed interior and the debug switch leave the clouds retail; the factor was thinned first, so each is a reset', () => {
    const night = nightWith('clear');
    const a = installed(NO_EFFECTS);
    const f1 = skyGroup(1, 0.8);
    a.record.cloudScale = 0.05; // what a previous frame left
    a.hook.before!(a.frame(envFor(f1.group, night, 0.8)));
    expect(a.record.cloudScale).toBe(1);
    const b = installed(LOW);
    const f2 = skyGroup(1, 0.8);
    b.hook.before!(b.frame(envFor(f2.group, night, 0.8)));
    expect(b.record.cloudScale).toBeLessThan(1);
    b.hook.before!(b.frame(envFor(f2.group, night, 0.8, true)));
    expect(b.record.cloudScale).toBe(1);
    b.hook.before!(b.frame(envFor(f2.group, night, 0.8)));
    expect(b.record.cloudScale).toBeLessThan(1);
    b.switches[CLEAR_NIGHTS_DEBUG_SWITCH](false);
    b.hook.before!(b.frame(envFor(f2.group, night, 0.8)));
    expect(b.record.cloudScale).toBe(1);
    expect(f2.cloud.opacity).toBe(0.8);
  });

  it('turning `sky` off through the effects subscription puts the factor back to retail at once', () => {
    const y = installed(LOW);
    const f = skyGroup(1, 0.8);
    y.hook.before!(y.frame(envFor(f.group, nightWith('clear'), 0.8)));
    expect(y.record.cloudScale).toBeLessThan(1);
    y.effects({ ...LOW, sky: false });
    expect(y.record.cloudScale).toBe(1);
  });

  it('every preset that shows the Veil (Low, Medium, High) thins; the frame\'s own effects decide', () => {
    for (const p of ['low', 'medium', 'high'] as const) {
      expect(presetEffects(p).sky).toBe(true);
      const { hook, frame, record } = installed(presetEffects(p));
      const f = skyGroup(1, 0.8);
      hook.before!(frame(envFor(f.group, nightWith('clear'), 0.8)));
      expect(record.cloudScale).toBeLessThan(1);
    }
    const y = installed(LOW);
    const g = skyGroup(1, 0.8);
    y.hook.before!(y.frame(envFor(g.group, nightWith('clear'), 0.8), { ...LOW, sky: false }));
    expect(y.record.cloudScale).toBe(1);
  });
});

describe('clear nights: what the hook reads is wired', () => {
  it('SkyboxRenderer tags a weather sky object\'s pivot or Setup anchor skyWeather, and nothing else', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const sky = new SkyboxRenderer({
      tickSize: 30, lightTickSize: 30,
      dayGroups: [{
        chanceOfOccur: 5, dayName: 'Rainy',
        skyObjects: [
          { beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0.013, texVelocityY: -0.013, defaultGFXObjectId: 0x01004c35, defaultPESObjectId: 0, properties: 2 },
          { beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: -2, defaultGFXObjectId: 0x01004c42, defaultPESObjectId: 0, properties: 0x4 },
          // the storm Setup (thunder and lightning): a weather object with an anchor, not a mesh pivot
          { beginTime: 0.03, endTime: 0.19, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: 0x02000ba6, defaultPESObjectId: 0, properties: 0x4 },
          { beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: 0x02000714, defaultPESObjectId: 0, properties: 0 },
        ],
        skyTime: [0, 0.5].map((begin) => ({
          begin, dirBright: 0.25, dirHeading: 90, dirPitch: 0.9, dirColor: 0xffdcdcdc, ambBright: 0.4, ambColor: 0xffc864ff,
          minWorldFog: 0, maxWorldFog: 400, worldFogColor: 0xff171728, worldFog: 1, skyObjReplace: [],
        })),
      }],
    } as never);
    sky.initSkyObjects({
      createMesh: () => new THREE.Group().add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial({ map: new THREE.DataTexture(new Uint8Array(16), 2, 2) }))),
      getSurface: () => null,
    } as never);
    const kids = sky.skyObjectsGroup!.children;
    expect(kids.map((p) => p.name.slice(0, 9))).toEqual(['sky_obj_1', 'sky_setup', 'sky_setup']); // the cloud layer (object 0) is a record layer, no pivot, since C4-sk layer 2
    expect(kids.map((p) => p.userData.skyWeather)).toEqual([true, true, false]);
    // a Rainy group whose only weather is a storm Setup still counts as weather
    const stormOnly = new THREE.Group().add(kids[1].clone());
    const { hook, frame, state, record } = installed(presetEffects('low'));
    const f = skyGroup(1, 0.8);
    f.group.add(stormOnly.children[0]);
    hook.before!(frame(envFor(f.group, nightWith('clear'), 0.8)));
    expect([record.cloudScale, state().lastReason]).toEqual([1, 'weather']);
  });

  it('the env hands the hook SkyboxRenderer\'s absolute day and weather switch', () => {
    const env = createGfxWorldEnv({
      skybox: { lights: null, isSealedInterior: false, currentAbsoluteDay: 3734, isWeatherEnabled: false },
      setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null,
    });
    expect(env.absoluteDay()).toBe(3734);
    expect(env.weatherEnabled()).toBe(false);
    expect(NULL_ENV.absoluteDay()).toBe(0);
    expect(NULL_ENV.weatherEnabled()).toBe(true);
  });
});
