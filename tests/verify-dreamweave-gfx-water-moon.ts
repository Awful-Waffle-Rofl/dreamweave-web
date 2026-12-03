/**
 * Enhanced water, Medium and High: the moon glint (owner ruling 2026-12-03, "moon sparkle").
 *
 * - The writer (water/moonGlint.ts, through uniforms.ts writeWaterFrameUniforms) reads the moon pivots SkyboxRenderer
 *   builds, by their skyGfxId tag, with or without the skydetail effect: direction from the disc as drawn, colour from
 *   the disc's opacity faded by elevation; 0 below the horizon, hidden, indoors, sealed, or with no sky.
 * - The GLSL: tiers 2 and 3 carry the moon term beside the sun glint, weighted by (1 - mw); the tier 1 (Low) text is
 *   byte-identical to origin/main's before the moon glint, and every program key suffix is unchanged.
 * - On the real DATs (skipped without them): the writer finds both moons in the real sky at night.
 */
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { writeWaterFrameUniforms, waterUniforms, waterUniformsOff } from '../packages/renderer/src/dreamweave/gfx/water/uniforms.js';
import { moonGlintFade, WATER_MOON_GFX_IDS, writeWaterMoonUniforms } from '../packages/renderer/src/dreamweave/gfx/water/moonGlint.js';
import { GLSL_WA_MOON_GLINT, waterFragmentPars } from '../packages/renderer/src/dreamweave/gfx/water/patch.js';
import { WATER_MOON_UNIFORMS, waterCacheSuffix } from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import {
  WATER_GLINT_POWER, WATER_MOON_GLINT_FADE_Y, WATER_MOON_GLINT_POWER, WATER_MOON_GLINT_SCALE,
} from '../packages/renderer/src/dreamweave/gfx/water/constants.js';
import { skyDetailTargets } from '../packages/renderer/src/dreamweave/gfx/skydetail/index.js';
import { createWaterPatchFeature } from '../packages/renderer/src/dreamweave/gfx/water/materials.js';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { dirAt, elOf, azOf, angleDeg } from './_harness/sunDisc.js';

const [MOON_A, MOON_B] = WATER_MOON_GFX_IDS;

interface MoonSpec { gfxId: number; el: number; az: number; visible?: boolean; opacity?: number }

/**
 * A sky group as SkyboxRenderer shapes it: the group at the viewer, one pivot per moon tagged skyGfxId, holding the
 * textured disc (not DAT-additive: skyDetailTargets' disc rule) 1000 m out along (el, az), and Moon B's additive halo
 * beside it. The sun pivot first, so the finder must pick by tag.
 */
function sky(viewer: THREE.Vector3, moons: MoonSpec[]): THREE.Group {
  const group = new THREE.Group();
  group.position.copy(viewer);
  const sun = new THREE.Group(); sun.userData.skyGfxId = 0x01001348;
  sun.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: new THREE.Texture() })));
  group.add(sun);
  for (const m of moons) {
    const pivot = new THREE.Group();
    pivot.userData.skyGfxId = m.gfxId;
    pivot.visible = m.visible ?? true;
    const at = dirAt(m.el, m.az).multiplyScalar(1000);
    const mat = new THREE.MeshBasicMaterial({ map: new THREE.Texture(), transparent: true, opacity: m.opacity ?? 1 });
    const disc = new THREE.Mesh(new THREE.PlaneGeometry(20, 20).translate(at.x, at.y, at.z), mat);
    const halo = new THREE.Mesh(new THREE.PlaneGeometry(40, 40).translate(at.x, at.y, at.z), new THREE.MeshBasicMaterial({ map: new THREE.Texture() }));
    halo.material.userData.skyDatAdditive = true;
    pivot.add(halo, disc);
    group.add(pivot);
  }
  group.updateMatrixWorld(true);
  return group;
}

const VIEWER = new THREE.Vector3(1200, 35, -800);

/**
 * How many THREE.Vector3 were constructed while `fn` ran: the constructor's `this.x = x` hits an accessor installed on
 * the prototype for the duration (instances made before keep their own data property and are unaffected).
 */
function vector3sMadeBy(fn: () => unknown): number {
  const store = Symbol('x');
  let made = 0;
  type Slot = { [store]?: number };
  Object.defineProperty(THREE.Vector3.prototype, 'x', {
    configurable: true,
    get(this: Slot) { return this[store]; },
    set(this: Slot, v: number) { if (!(store in this)) made++; this[store] = v; },
  });
  try { fn(); } finally { delete (THREE.Vector3.prototype as unknown as { x?: number }).x; }
  return made;
}
const write = (skyObjects: THREE.Object3D | null, indoors = false, v = VIEWER, activeLevel: 0 | 1 | 2 | 3 = 2): void =>
  writeWaterFrameUniforms({ time: 0, activeLevel, cameraX: v.x, cameraY: v.y, cameraZ: v.z, sky: null, sun: null, skyObjects, indoors });

/** How many times the sky group's children were read (skyDetailTargets' scan and cache check both read them). */
function countChildReads(g: THREE.Object3D): { n: number } {
  const c = { n: 0 };
  const kids = g.children;
  Object.defineProperty(g, 'children', { configurable: true, get: () => { c.n++; return kids; } });
  return c;
}
const col = (i: 0 | 1): number[] => (i === 0 ? waterUniforms.dwWaMoon0 : waterUniforms.dwWaMoon1).value.toArray().map((x) => +x.toFixed(6));
const dir = (i: 0 | 1): THREE.Vector3 => (i === 0 ? waterUniforms.dwWaMoonDir0 : waterUniforms.dwWaMoonDir1).value;

describe('water moon glint: the writer reads the moon pivots', () => {
  it('each moon slot gets its own disc direction and glint colour, by tag (Moon A slot 0, Moon B slot 1)', () => {
    // Listed B first, so the slots must come from the tag, not the order.
    write(sky(VIEWER, [{ gfxId: MOON_B, el: 66, az: 50 }, { gfxId: MOON_A, el: 35, az: 31 }]));
    expect([+elOf(dir(0)).toFixed(3), +azOf(dir(0)).toFixed(3)]).toEqual([35, 31]);
    expect([+elOf(dir(1)).toFixed(3), +azOf(dir(1)).toFixed(3)]).toEqual([66, 50]);
    expect(col(0)).toEqual([WATER_MOON_GLINT_SCALE, WATER_MOON_GLINT_SCALE, WATER_MOON_GLINT_SCALE]);
    expect(col(1)).toEqual([WATER_MOON_GLINT_SCALE, WATER_MOON_GLINT_SCALE, WATER_MOON_GLINT_SCALE]);
  });

  it('fades with elevation like the sun glint: 0 at and below the horizon, linear up to WATER_MOON_GLINT_FADE_Y, full above', () => {
    const halfEl = Math.asin(WATER_MOON_GLINT_FADE_Y / 2) / (Math.PI / 180);
    write(sky(VIEWER, [{ gfxId: MOON_A, el: -5, az: 10 }, { gfxId: MOON_B, el: halfEl, az: 10 }]));
    expect(col(0)).toEqual([0, 0, 0]);
    expect(col(1)[0]).toBeCloseTo(WATER_MOON_GLINT_SCALE / 2, 6);
    expect([moonGlintFade(-0.1), moonGlintFade(0), moonGlintFade(WATER_MOON_GLINT_FADE_Y / 4), moonGlintFade(0.2), moonGlintFade(0.9)]).toEqual([0, 0, 0.25, 1, 1]);
  });

  it('scales by the disc opacity (the retail translucency)', () => {
    write(sky(VIEWER, [{ gfxId: MOON_A, el: 40, az: 0, opacity: 0.4 }]));
    expect(col(0)[0]).toBeCloseTo(WATER_MOON_GLINT_SCALE * 0.4, 6);
  });

  it('0 for a hidden moon pivot (outside its arc window), a hidden sky group (sealed), indoors, and with no sky', () => {
    const lit = (): number => col(0)[0] + col(1)[0];
    write(sky(VIEWER, [{ gfxId: MOON_A, el: 40, az: 0, visible: false }, { gfxId: MOON_B, el: 40, az: 90 }]));
    expect([col(0)[0], col(1)[0]]).toEqual([0, WATER_MOON_GLINT_SCALE]);
    const g = sky(VIEWER, [{ gfxId: MOON_A, el: 40, az: 0 }, { gfxId: MOON_B, el: 40, az: 90 }]);
    write(g);
    expect(lit()).toBeGreaterThan(0);
    g.visible = false; // SkyboxRenderer hides the whole group in a sealed interior
    write(g);
    expect(lit()).toBe(0);
    g.visible = true;
    write(g, true);
    expect(lit()).toBe(0);
    write(null);
    expect(lit()).toBe(0);
    // A sky with no moons at all (a day group or region without them).
    write(sky(VIEWER, []));
    expect(lit()).toBe(0);
    // Turning water off clears them too.
    write(g);
    waterUniformsOff();
    expect(lit()).toBe(0);
  });

  it('allocates nothing per frame: the scan is cached, the uniform objects are kept, and no Vector3 is constructed', () => {
    const g = sky(VIEWER, [{ gfxId: MOON_A, el: 40, az: 0 }, { gfxId: MOON_B, el: 40, az: 90 }]);
    const t0 = skyDetailTargets(g);
    const objs = [waterUniforms.dwWaMoonDir0.value, waterUniforms.dwWaMoon0.value, waterUniforms.dwWaMoonDir1.value, waterUniforms.dwWaMoon1.value];
    for (let i = 0; i < 5; i++) write(g);
    expect(skyDetailTargets(g)).toBe(t0);
    expect([waterUniforms.dwWaMoonDir0.value, waterUniforms.dwWaMoon0.value, waterUniforms.dwWaMoonDir1.value, waterUniforms.dwWaMoon1.value]).toEqual(objs);
    for (let i = 0; i < 4; i++) expect([waterUniforms.dwWaMoonDir0.value, waterUniforms.dwWaMoon0.value, waterUniforms.dwWaMoonDir1.value, waterUniforms.dwWaMoon1.value][i]).toBe(objs[i]);
    // No Vector3 is constructed per frame (a prototype setter on x counts constructions while it is installed).
    expect(vector3sMadeBy(() => { for (let i = 0; i < 50; i++) write(g); })).toBe(0);
    // The counter itself works: one construction is one count.
    expect(vector3sMadeBy(() => new THREE.Vector3())).toBe(1);
  });
});

describe('water moon glint: Medium and High only', () => {
  it('at Low (level 1) and with water off the colours are 0 and the sky is never scanned; Medium and High write them', () => {
    const g = sky(VIEWER, [{ gfxId: MOON_A, el: 40, az: 0 }, { gfxId: MOON_B, el: 40, az: 90 }]);
    write(g, false, VIEWER, 3);
    expect(col(0)[0]).toBe(WATER_MOON_GLINT_SCALE);
    const reads = countChildReads(g);
    for (const lvl of [1, 0] as const) {
      write(g, false, VIEWER, lvl);
      expect([lvl, col(0)[0], col(1)[0], reads.n]).toEqual([lvl, 0, 0, 0]);
    }
    write(g, false, VIEWER, 2);
    expect([col(0)[0], reads.n > 0]).toEqual([WATER_MOON_GLINT_SCALE, true]);
  });
});

describe('water moon glint: the frame hook passes the env through', () => {
  const ctx = (env: GfxWorldEnv): GfxFrameContext => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.copy(VIEWER);
    return { renderer: null as never, scene: new THREE.Scene(), camera, effects: NO_EFFECTS, env, frame: 1 };
  };
  it('reads env.skyObjects() at the camera, and indoorView() / sealedInterior() turn it off', () => {
    const g = sky(VIEWER, [{ gfxId: MOON_A, el: 30, az: 200 }]);
    const f = createWaterPatchFeature();
    const medium = { ...NO_EFFECTS, water: true, waterdetail: true };
    f.onEffects(medium, medium);
    const base = { ...NULL_ENV, skyObjects: () => g };
    f.before(ctx(base));
    expect([+elOf(dir(0)).toFixed(3), +azOf(dir(0)).toFixed(3), col(0)[0]]).toEqual([30, 200, WATER_MOON_GLINT_SCALE]);
    f.before(ctx({ ...base, indoorView: () => true }));
    expect(col(0)[0]).toBe(0);
    f.before(ctx({ ...base, sealedInterior: () => true }));
    expect(col(0)[0]).toBe(0);
    // Low: the hook never even asks for the sky objects; the switch off: the same.
    let asked = 0;
    const counting = { ...base, skyObjects: () => { asked++; return g; } };
    const low = { ...NO_EFFECTS, water: true };
    f.onEffects(low, low);
    f.before(ctx(counting));
    expect([asked, col(0)[0]]).toEqual([0, 0]);
    f.onEffects(medium, medium);
    f.before(ctx(counting));
    expect([asked, col(0)[0]]).toEqual([1, WATER_MOON_GLINT_SCALE]);
    f.setMoonGlint(false);
    f.before(ctx(counting));
    expect([asked, col(0)[0]]).toEqual([1, 0]);
    f.setMoonGlint(true);
    f.onEffects(NO_EFFECTS, NO_EFFECTS);
  });
});

describe('water moon glint: the GLSL', () => {
  // sha256 of waterFragmentPars() at origin/main 5731513, before the moon glint (its text was then the same for every tier).
  const LOW_PARS_SHA256_16 = 'fa8a1f16940e0586';
  const sha = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);

  it('the tier 1 (Low) text is byte-identical to origin/main\'s and names no moon uniform', () => {
    const low = waterFragmentPars(1);
    expect(sha(low)).toBe(LOW_PARS_SHA256_16);
    expect(low).not.toMatch(/dwWaMoon/);
    // Nor the real sky reflection's (Low keeps the gradient, owner ruling 2026-12-03).
    expect(low).not.toMatch(/dwWaSkyCube|dwWaSkyOn|dwWaSkyAt/);
  });

  it('program keys are unchanged: one suffix per role, tier and running flag, as before', () => {
    const keys: string[] = [];
    for (const role of [1, 2, 3] as const) for (const tier of [1, 2, 3] as const) for (const r of [false, true]) keys.push(waterCacheSuffix(role, tier, r));
    expect(new Set(keys).size).toBe(18);
    expect([waterCacheSuffix(1, 1, false), waterCacheSuffix(2, 3, true), waterCacheSuffix(3, 2, false)]).toEqual(['|dwWater:11', '|dwWater:23r', '|dwWater:32']);
  });

  it('tiers 2 and 3 declare the four moon uniforms once and add the moon term once, right after the sun glint, inside the tier 2 block', () => {
    for (const tier of [2, 3] as const) {
      const pars = waterFragmentPars(tier);
      for (const [n, t] of Object.entries(WATER_MOON_UNIFORMS)) expect(pars.split(`uniform ${t} ${n};`).length - 1, n).toBe(1);
      expect(pars.split(GLSL_WA_MOON_GLINT).length - 1).toBe(1);
      const sunAt = pars.indexOf(`* dwWaSun * ( 1.0 - mw );\n`);
      const moonAt = pars.indexOf(GLSL_WA_MOON_GLINT);
      expect(moonAt).toBe(sunAt + `* dwWaSun * ( 1.0 - mw );\n`.length);
      // inside the `#if DW_WA_TIER >= 2` block of dwWaShade (before its `d = mix( dl1, dl2, l2 );`), so a shed (l2 = 0) hides it
      const body = pars.slice(pars.indexOf('void dwWaShade('));
      const open = body.indexOf('#if DW_WA_TIER >= 2\n\tvec3 N = dwWaRipple(');
      expect(open).toBeGreaterThan(0);
      expect(body.indexOf(GLSL_WA_MOON_GLINT)).toBeGreaterThan(open);
      expect(body.indexOf(GLSL_WA_MOON_GLINT)).toBeLessThan(body.indexOf('d = mix( dl1, dl2, l2 );'));
    }
    // The term: each moon's lobe at its own exponent, times its colour, all times (1 - mw) like the sun.
    expect(GLSL_WA_MOON_GLINT).toBe(`\tdl2 += ( pow( max( dot( r, dwWaMoonDir0 ), 0.0 ), ${WATER_MOON_GLINT_POWER}.0 ) * dwWaMoon0 + pow( max( dot( r, dwWaMoonDir1 ), 0.0 ), ${WATER_MOON_GLINT_POWER}.0 ) * dwWaMoon1 ) * ( 1.0 - mw );\n`);
    expect(WATER_MOON_GLINT_POWER).toBeLessThan(WATER_GLINT_POWER);
  });
});

const haveDat = existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDat)('water moon glint on the real sky (EoL DATs)', () => {
  it('the writer finds both moons in the real SkyboxRenderer sky at t = 0.16, at the measured directions, and neither at noon', async () => {
    const { SkyboxRenderer } = await import('../packages/renderer/src/effects/SkyboxRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { RegionDesc } = await import('@ac/dat-parser');
    const portal = openDat(DAT_PATHS.portal);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    const mr = new ModelRenderer(portal, new MaterialFactory(portal, new TextureManager(portal)));
    const s = new SkyboxRenderer(region.skyInfo, region.gameTime);
    s.pinDayGroup('Sunny');
    s.initSkyObjects(mr as never);
    const viewer = new THREE.Vector3(0, 2, 0);
    const at = (t: number): void => {
      s.updateTimeOfDay(t);
      s.updateSkyObjectPositions(viewer);
      s.skyObjectsGroup!.updateMatrixWorld(true);
      writeWaterMoonUniforms(s.skyObjectsGroup, false, viewer.x, viewer.y, viewer.z, waterUniforms);
    };
    at(0.16);
    // Measured headless (water-night, 2026-12-03): Moon A el 34.1 az -32.1, Moon B el 51.4 az -65.4 at t = 0.16.
    expect(angleDeg(dir(0), dirAt(34.1, -32.1))).toBeLessThan(0.2);
    expect(angleDeg(dir(1), dirAt(51.4, -65.4))).toBeLessThan(0.2);
    expect([col(0)[0], col(1)[0]]).toEqual([WATER_MOON_GLINT_SCALE, WATER_MOON_GLINT_SCALE]);
    at(0.5);
    expect([col(0)[0], col(1)[0]]).toEqual([0, 0]); // both outside their arc windows at noon
  }, 120_000);
});
