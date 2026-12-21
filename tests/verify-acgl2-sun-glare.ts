/**
 * Sun glare (Enhanced W2, effect key `sunGlare`): the pure step (inputs -> the marker item fields it writes, or none), the host's reading of the env, the key's place in the tiers and the
 * installer, and the glare texture. Expected numbers are worked by hand in the comments (the effect is new: there is no earlier code to take goldens from).
 */
import { describe, expect, it } from 'vitest';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import type { GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.ts';
import { GFX_FEATURES } from '../packages/renderer/src/dreamweave/gfx/install.ts';
import {
  GLARE_ALPHA, GLARE_ANGULAR_DIAMETER, GLARE_DISTANCE_M, GLARE_TEX_SIZE, SIN_EL_FULL, SIN_EL_NO_WARMTH, SunGlareHost, WARM_B, WARM_G,
  gammaToLinear, glareStrength, installSunGlare, makeGlareTexture, sunGlareStep, type SunGlareEnv, type SunGlareInput,
} from '../packages/renderer/src/dreamweave/acgl2/sunGlareHost.ts';
import { MarkerAdopter, type MarkerTarget } from '../packages/renderer/src/dreamweave/acgl2/markerAdopter.ts';
import { BLEND_ADDITIVE, CULL_NONE, MARKER_QUAD, MarkerRecord, SHADE_SPRITE } from '../packages/world-geom/src/records/markers.ts';
import { createSkyDiscRecord, setSkyDiscs, SKY_SUN_GFX_ID, type SkyDisc } from '../packages/world-geom/src/records/skyDisc.ts';
import { CameraRecord } from '../packages/world-geom/src/records/camera.ts';
import type { SkyLightsRecord } from '../packages/world-geom/src/records/skyLight.ts';

const eff = (patch: Partial<GfxEffects>): GfxEffects => ({ ...NO_EFFECTS, ...patch });

/** A step input with the sun 30 degrees up (sin = 0.5, past the warmth ramp), due north, an upright camera at the origin. */
function input(patch: Partial<SunGlareInput> = {}): SunGlareInput {
  return {
    on: true, indoor: false, shown: true, dirX: 0, dirY: 0.5, dirZ: Math.sqrt(0.75), sunR: 1, sunG: 1, sunB: 1,
    camX: 0, camY: 0, camZ: 0, upX: 0, upY: 1, upZ: 0, size: 1, ...patch,
  };
}

describe('the pure step: when it writes an item', () => {
  it('writes exactly one item for a shown sun above the horizon, outdoors, key on', () => {
    const rec = new MarkerRecord();
    expect(sunGlareStep(rec, 7, input())).toBe(true);
    expect(rec.itemCount).toBe(1);
  });
  it('writes none with the key off, the disc hidden, or the viewer indoors (and does not touch the list)', () => {
    for (const patch of [{ on: false }, { shown: false }, { indoor: true }]) {
      const rec = new MarkerRecord();
      expect(sunGlareStep(rec, 7, input(patch))).toBe(false);
      expect(rec.itemCount).toBe(0);
    }
  });
  it('writes none at the horizon and below it; the strength rises over the elevation ramp', () => {
    const rec = new MarkerRecord();
    expect(sunGlareStep(rec, 7, input({ dirY: 0 }))).toBe(false);
    expect(sunGlareStep(rec, 7, input({ dirY: -0.3 }))).toBe(false);
    expect(rec.itemCount).toBe(0);
    expect(glareStrength(0)).toBe(0);
    expect(glareStrength(-1)).toBe(0);
    expect(glareStrength(SIN_EL_FULL)).toBe(1);
    expect(glareStrength(0.9)).toBe(1);
    expect(glareStrength(SIN_EL_FULL / 2)).toBeCloseTo(0.5, 12); // the smoothstep midpoint
    let prev = 0;
    for (let s = 0.01; s <= SIN_EL_FULL; s += 0.01) { const k = glareStrength(s); expect(k).toBeGreaterThanOrEqual(prev); prev = k; }
  });
  it('the item alpha is the base alpha times the strength', () => {
    const rec = new MarkerRecord();
    sunGlareStep(rec, 7, input({ dirY: SIN_EL_FULL / 2, dirZ: Math.sqrt(1 - (SIN_EL_FULL / 2) ** 2) }));
    expect(rec.items[0].a).toBeCloseTo(GLARE_ALPHA * 0.5, 12);
    const full = new MarkerRecord();
    sunGlareStep(full, 7, input());
    expect(full.items[0].a).toBeCloseTo(GLARE_ALPHA, 12);
  });
});

describe('the pure step: the item it writes', () => {
  it('a camera-facing additive sprite at far depth with the glare texture, no culling', () => {
    const rec = new MarkerRecord();
    sunGlareStep(rec, 7, input());
    const it = rec.items[0];
    expect(it.mesh).toBe(MARKER_QUAD);
    expect(it.shade).toBe(SHADE_SPRITE);
    expect(it.blend).toBe(BLEND_ADDITIVE);
    expect(it.cull).toBe(CULL_NONE);
    expect(it.far).toBe(true);
    expect(it.tex).toBe(7);
  });
  it('the quad centre sits on the ray to the disc, GLARE_DISTANCE_M out from the camera (the sprite hangs up from its position, so the position is half a quad below the centre)', () => {
    const rec = new MarkerRecord();
    sunGlareStep(rec, 7, input({ camX: 100, camY: 5, camZ: -40 }));
    const it = rec.items[0];
    const dz = Math.sqrt(0.75);
    // centre = position + up * size / 2
    const cx = it.x, cy = it.y + it.sy / 2, cz = it.z;
    expect(cx).toBeCloseTo(100, 9);
    expect(cy).toBeCloseTo(5 + 0.5 * GLARE_DISTANCE_M, 9);
    expect(cz).toBeCloseTo(-40 + dz * GLARE_DISTANCE_M, 9);
  });
  it('a rolled camera hangs the quad down its own up axis', () => {
    const rec = new MarkerRecord();
    // up = +x (a camera rolled a quarter turn): the position is half a quad toward -x of the centre
    sunGlareStep(rec, 7, input({ upX: 1, upY: 0, upZ: 0 }));
    const it = rec.items[0];
    expect(it.x + it.sx / 2).toBeCloseTo(0, 9);
    expect(it.y).toBeCloseTo(0.5 * GLARE_DISTANCE_M, 9);
  });
  it('the size is the angular diameter: 2 D tan(d / 2) metres, square, and it scales with the tuning', () => {
    const rec = new MarkerRecord();
    sunGlareStep(rec, 7, input());
    const want = 2 * GLARE_DISTANCE_M * Math.tan(GLARE_ANGULAR_DIAMETER / 2);
    expect(rec.items[0].sx).toBeCloseTo(want, 9);
    expect(rec.items[0].sy).toBeCloseTo(want, 9);
    expect(rec.items[0].sz).toBe(1);
    const big = new MarkerRecord();
    sunGlareStep(big, 7, input({ size: 2 }));
    expect(big.items[0].sx).toBeCloseTo(2 * GLARE_DISTANCE_M * Math.tan(GLARE_ANGULAR_DIAMETER), 9);
    // the angle subtended from the camera is the same at any distance: angle = 2 atan(size / 2 / D)
    expect(2 * Math.atan(rec.items[0].sx / 2 / GLARE_DISTANCE_M)).toBeCloseTo(GLARE_ANGULAR_DIAMETER, 9);
  });
  it('the colour is the sun colour converted from gamma to linear; high in the sky it is not warmed', () => {
    const rec = new MarkerRecord();
    sunGlareStep(rec, 7, input({ dirY: SIN_EL_NO_WARMTH, dirZ: Math.sqrt(1 - SIN_EL_NO_WARMTH ** 2), sunR: 1, sunG: 0.8, sunB: 0.5 }));
    const it = rec.items[0];
    expect(it.r).toBeCloseTo(1, 12);
    expect(it.g).toBeCloseTo(Math.pow(0.8, 2.2), 12); // 0.6121...
    expect(it.b).toBeCloseTo(Math.pow(0.5, 2.2), 12); // 0.2176...
    expect(gammaToLinear(0.5)).toBeCloseTo(0.21764, 4);
    expect(gammaToLinear(2)).toBe(1); // clamped
    expect(gammaToLinear(-1)).toBe(0);
  });
  it('a low sun is warmer than a high one: green and blue fall toward the warm tint, red stays', () => {
    const lo = new MarkerRecord(), hi = new MarkerRecord();
    const low = 0.08;
    sunGlareStep(lo, 7, input({ dirY: low, dirZ: Math.sqrt(1 - low * low) }));
    sunGlareStep(hi, 7, input());
    expect(lo.items[0].r).toBeCloseTo(1, 12);
    expect(lo.items[0].g).toBeLessThan(hi.items[0].g);
    expect(lo.items[0].b).toBeLessThan(hi.items[0].b);
    expect(lo.items[0].b / lo.items[0].g).toBeLessThan(1);
    // at the horizon proper the glare is fully warm (and fully faded): the tint multiplier is WARM_G / WARM_B, checked on the pure ramp just above it
    const edge = new MarkerRecord();
    sunGlareStep(edge, 7, input({ dirY: 1e-6, dirZ: 1 }));
    expect(edge.items[0].g).toBeCloseTo(WARM_G, 3);
    expect(edge.items[0].b).toBeCloseTo(WARM_B, 3);
  });
});

/** A sun disc record: the disc sits at (dx, dy, dz) from the viewer (unit), as the sky draws it. rotY = rotZ = 0 and the centre at the origin, so the direction is the object's position plus the group eps. */
function discAt(dx: number, dy: number, dz: number, shown = true): SkyDisc {
  // skyDiscDirection normalizes pos + (SKY_GROUP_EPS_X, 0, SKY_GROUP_EPS_Z): put the position so that the sum points along (dx, dy, dz) with length 100
  return {
    gfxId: SKY_SUN_GFX_ID, kind: 'sun', index: 0, begin: 0, end: 0, cx: 0, cy: 0, cz: 0, image: null, shown, rotY: 0, rotZ: 0,
    posX: dx * 100 - 1.13, posY: dy * 100, posZ: dz * 100 - 0.61,
  };
}

function cameraLookingNorth(): CameraRecord {
  const cam = new CameraRecord();
  cam.setPose(10, 2, 20, 0, 0, 0, 1);
  cam.update();
  return cam;
}

function makeEnv(over: Partial<SunGlareEnv> & { disc?: SkyDisc | null; rec?: MarkerRecord | null; lightDirY?: number } = {}): { env: SunGlareEnv; rec: MarkerRecord } {
  const rec = over.rec === undefined ? new MarkerRecord() : over.rec;
  const discs = createSkyDiscRecord();
  const d = over.disc === undefined ? discAt(0, 0.5, Math.sqrt(0.75)) : over.disc;
  if (d) setSkyDiscs(discs, [d]);
  const cam = cameraLookingNorth();
  const lights = { sunColor: new Float64Array([1, 0.9, 0.7]), sunDir: new Float64Array([0, over.lightDirY ?? 0.8, 0.6]) } as unknown as SkyLightsRecord;
  const env: SunGlareEnv = {
    skyDiscs: () => discs, sun: () => lights, sealedInterior: () => false, indoorView: () => false, outdoorSurfacesInView: () => true,
    cameraRecord: () => cam, markers: rec ? () => rec : undefined, ...over,
  } as SunGlareEnv;
  return { env, rec: rec ?? new MarkerRecord() };
}

describe('the host: what it reads from the env', () => {
  it('key on, sun shown outdoors: one item, and the glare texture defined once', () => {
    const { env, rec } = makeEnv();
    const host = new SunGlareHost();
    host.frame({ effects: eff({ sunGlare: true }), env });
    expect(host.drawn).toBe(true);
    expect(rec.itemCount).toBe(1);
    expect(rec.textureDefs.length).toBe(1);
    expect(rec.items[0].tex).toBe(rec.textureDefs[0].id);
    rec.begin();
    host.frame({ effects: eff({ sunGlare: true }), env });
    expect(rec.textureDefs.length).toBe(1); // defined once, not per frame
    expect(rec.textureDefs[0].version).toBe(0);
  });
  it('the key off writes NO item and defines nothing, with other overlays items left as they were', () => {
    const { env, rec } = makeEnv();
    const other = rec.next(); other.x = 5; other.sx = 3;
    const host = new SunGlareHost();
    host.frame({ effects: eff({}), env });
    expect(host.drawn).toBe(false);
    expect(rec.itemCount).toBe(1);
    expect(rec.items[0].x).toBe(5);
    expect(rec.textureDefs.length).toBe(0);
    host.frame({ effects: eff({ sunGlare: false, shadows: true }), env });
    expect(rec.itemCount).toBe(1);
  });
  it('each of: no disc, a hidden disc (night), a sealed interior, the indoor view, a frame with no outdoor surfaces: no item', () => {
    const cases: Array<[string, Parameters<typeof makeEnv>[0]]> = [
      ['no disc', { disc: null }],
      ['hidden disc', { disc: discAt(0, 0.5, Math.sqrt(0.75), false) }],
      ['sealed interior', { sealedInterior: () => true }],
      ['indoor view', { indoorView: () => true }],
      ['no outdoor surfaces in view', { outdoorSurfacesInView: () => false }],
      ['no marker record', { rec: null }],
      ['no camera', { cameraRecord: () => null }],
    ];
    for (const [name, over] of cases) {
      const { env, rec } = makeEnv(over);
      const host = new SunGlareHost();
      host.frame({ effects: eff({ sunGlare: true }), env });
      expect(host.drawn, name).toBe(false);
      expect(rec.itemCount, name).toBe(0);
    }
  });
  it('a sun below the horizon writes none', () => {
    const { env, rec } = makeEnv({ disc: discAt(0, -0.2, Math.sqrt(1 - 0.04)) });
    const host = new SunGlareHost();
    host.frame({ effects: eff({ sunGlare: true }), env });
    expect(rec.itemCount).toBe(0);
  });
  it('places the glare along the DISC direction, not the light direction (the light can sit about 20 degrees higher)', () => {
    // disc at 30 degrees; the light record says 53 degrees (sin 0.8)
    const { env, rec } = makeEnv({ lightDirY: 0.8 });
    const host = new SunGlareHost();
    host.frame({ effects: eff({ sunGlare: true }), env });
    const it = rec.items[0];
    // the camera looks north with identity quaternion: up = +y. centre = position + up * size / 2, relative to the camera at (10, 2, 20)
    const cy = it.y + it.sy / 2 - 2;
    const len = Math.hypot(it.x - 10, cy, it.z - 20);
    expect(len).toBeCloseTo(GLARE_DISTANCE_M, 6);
    expect(cy / len).toBeCloseTo(0.5, 2); // the disc's sin(elevation), not 0.8
    // the exact disc direction is the normalized (pos + group eps): posX + 1.13 = 0, posY = 50, posZ + 0.61 = 100 * sqrt(0.75)
    expect((it.z - 20) / len).toBeCloseTo(Math.sqrt(0.75), 6);
    expect(host.last.dirY).toBeCloseTo(0.5, 9);
  });
  it('the tint comes from the frame sunColor (gamma, converted)', () => {
    const { env, rec } = makeEnv();
    const host = new SunGlareHost();
    host.frame({ effects: eff({ sunGlare: true }), env });
    const it = rec.items[0];
    expect(it.r).toBeCloseTo(1, 9);
    expect(it.g).toBeCloseTo(Math.pow(0.9, 2.2), 9);
    expect(it.b).toBeCloseTo(Math.pow(0.7, 2.2), 9);
  });
  it('the key going off frees the texture, and a new record gets its own', () => {
    const { env, rec } = makeEnv();
    const host = new SunGlareHost();
    host.frame({ effects: eff({ sunGlare: true }), env });
    expect(rec.textureDefs.length).toBe(1);
    host.release();
    expect(rec.textureDefs.length).toBe(0);
    const again = makeEnv();
    host.frame({ effects: eff({ sunGlare: true }), env: again.env });
    expect(again.rec.textureDefs.length).toBe(1);
  });
  it('the debug size tuning reaches the quad', () => {
    const a = makeEnv(), b = makeEnv();
    const h1 = new SunGlareHost(), h2 = new SunGlareHost();
    h2.size = 0.5;
    h1.frame({ effects: eff({ sunGlare: true }), env: a.env });
    h2.frame({ effects: eff({ sunGlare: true }), env: b.env });
    expect(b.rec.items[0].sx).toBeLessThan(a.rec.items[0].sx);
    expect(2 * Math.atan(b.rec.items[0].sx / 2 / GLARE_DISTANCE_M)).toBeCloseTo(GLARE_ANGULAR_DIAMETER * 0.5, 9);
  });
});

describe('the installer and the tiers', () => {
  it('is in GFX_FEATURES, High only (Classic, Low and Medium do not have it)', () => {
    expect(GFX_FEATURES).toContain(installSunGlare);
    expect(NO_EFFECTS.sunGlare).toBe(false);
    expect(presetEffects('classic').sunGlare).toBe(false);
    expect(presetEffects('low').sunGlare).toBe(false);
    expect(presetEffects('medium').sunGlare).toBe(false);
    expect(presetEffects('high').sunGlare).toBe(true);
  });
  it('registers one frame hook (before only, no state left by an after), a numeric tuning and a report; the effects listener frees the texture when the key goes off', () => {
    const { env, rec } = makeEnv();
    const hooks: GfxFrameHook[] = [];
    let listener: ((e: GfxEffects) => void) | null = null;
    const values = new Map<string, (v: number) => void>();
    const infos = new Map<string, () => unknown>();
    installSunGlare({
      pipeline: { addFrameHook: (h) => { hooks.push(h); return () => {}; } },
      env: () => env as never, state: () => ({}) as never,
      onEffects: (fn) => { listener = fn as never; return () => {}; },
      debugSwitch: () => () => {},
      debugValue: (n, fn) => { values.set(n, fn); return () => {}; },
      debugInfo: (n, fn) => { infos.set(n, fn); return () => {}; },
    });
    expect(hooks.map((h) => h.id)).toEqual(['sunGlare']);
    expect(hooks[0].after).toBeUndefined();
    hooks[0].before!({ effects: eff({ sunGlare: true }), env } as never);
    expect(rec.itemCount).toBe(1);
    values.get('sunGlareSize')!(2);
    rec.begin();
    hooks[0].before!({ effects: eff({ sunGlare: true }), env } as never);
    expect(rec.items[0].sx).toBeCloseTo(2 * GLARE_DISTANCE_M * Math.tan(GLARE_ANGULAR_DIAMETER), 9);
    expect((infos.get('sunGlare')!() as { drawn: boolean }).drawn).toBe(true);
    listener!(eff({ sunGlare: true }));
    expect(rec.textureDefs.length).toBe(1);
    listener!(eff({}));
    expect(rec.textureDefs.length).toBe(0);
  });
  it('the item survives the adopter copy field for field (the far flag, the additive blend and the texture id reach acgl2)', () => {
    const { env, rec } = makeEnv();
    new SunGlareHost().frame({ effects: eff({ sunGlare: true }), env });
    const sent: Array<Record<string, unknown>> = [];
    const defined: number[] = [];
    const target: MarkerTarget = {
      active: false,
      defineMesh: () => true, removeMesh: () => true,
      defineTexture: (id) => { defined.push(id); return true; }, removeTexture: () => true,
      begin: () => { sent.length = 0; },
      next: () => { const o = {} as Record<string, unknown>; sent.push(o); return o as never; },
    };
    new MarkerAdopter(rec).frame(target);
    expect(sent.length).toBe(1);
    expect(sent[0].far).toBe(true);
    expect(sent[0].blend).toBe(BLEND_ADDITIVE);
    expect(sent[0].shade).toBe(SHADE_SPRITE);
    expect(defined).toEqual([sent[0].tex]);
  });
});

describe('the procedural glare texture', () => {
  const t = makeGlareTexture();
  const alpha = (x: number, y: number): number => t.data[(y * t.width + x) * 4 + 3];
  it('is a square RGBA8 of the stated size with white colour everywhere (the falloff is all alpha)', () => {
    expect(t.width).toBe(GLARE_TEX_SIZE);
    expect(t.height).toBe(GLARE_TEX_SIZE);
    expect(t.data.length).toBe(GLARE_TEX_SIZE * GLARE_TEX_SIZE * 4);
    for (let i = 0; i < t.data.length; i += 4 * 97) { expect(t.data[i]).toBe(255); expect(t.data[i + 1]).toBe(255); expect(t.data[i + 2]).toBe(255); }
  });
  it('a bright core, a soft falloff to nothing at the rim and the corners (no hard square edge)', () => {
    const c = GLARE_TEX_SIZE / 2;
    expect(alpha(c, c)).toBeGreaterThanOrEqual(250);
    expect(alpha(0, 0)).toBe(0);
    expect(alpha(GLARE_TEX_SIZE - 1, GLARE_TEX_SIZE - 1)).toBe(0);
    for (let i = 0; i < GLARE_TEX_SIZE; i++) {
      expect(alpha(i, 0)).toBe(0); expect(alpha(i, GLARE_TEX_SIZE - 1)).toBe(0); expect(alpha(0, i)).toBe(0); expect(alpha(GLARE_TEX_SIZE - 1, i)).toBe(0);
    }
    // along the +x spoke-free direction (a quarter turn from the streaks) the alpha only falls: core > halo > rim
    let prev = 256;
    for (let x = c; x < GLARE_TEX_SIZE; x++) { const a = alpha(x, c); expect(a).toBeLessThanOrEqual(prev); prev = a; }
    // not a white blob: the halo half way out is well below the core
    expect(alpha(c + GLARE_TEX_SIZE / 4, c)).toBeLessThan(alpha(c, c) * 0.4);
  });
  it('is deterministic (the same bytes on every call)', () => {
    const u = makeGlareTexture();
    expect(Buffer.from(u.data).equals(Buffer.from(t.data))).toBe(true);
  });
});
