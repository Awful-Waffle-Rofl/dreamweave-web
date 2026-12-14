/**
 * Enhanced Graphics sky detail (effect `skydetail`, dreamweave/gfx/skydetail): the moon bake against golden values
 * computed by the owner-approved REFERENCE (dw-web-sky-samples moons.mjs M2 path with lib.mjs, run unchanged on the
 * same input), the scan that finds the moons, the sun and the dome in the sky group, and the three-free record the feature
 * writes for acgl2 (C4-sd: nothing is patched in three any more). Every assertion calls the shipped functions (no source
 * text is read).
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, GFX_FEATURES, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import {
  createSkyDetailInstaller, installSkyDetail, MOON_SCALE, SKYDETAIL_DEBUG_INFO, SKYDETAIL_HOOK_ID, skyDetailTargets, SUN_GFX_ID, type SkyDetailFeature,
} from '../packages/renderer/src/dreamweave/gfx/skydetail/index.js';
import { bakeMoon, fnv1a, MOON_BAKE_PARAMS, type MoonBakeParams } from '../packages/renderer/src/dreamweave/gfx/skydetail/moonBake.js';
import { bakeSun, SUN_BAKE_SIZE } from '../packages/renderer/src/dreamweave/gfx/skydetail/sunBake.js';
import { runMoonBake } from '../packages/renderer/src/dreamweave/gfx/skydetail/moonBakeRunner.js';
import { createSkyDetailRecord, type SkyDetailRecord } from '@ac/world-geom/records/skyDetail.js';
import type { GfxExpectTable } from '../tools/lib/gfx-ab-expect/types.ts';
import { SKYDETAIL_TABLE } from '../tools/lib/gfx-ab-expect/skydetail.ts';
import { EXPECT_TABLES } from '../tools/lib/gfx-ab-expect/index.ts';
import { variantSpec } from '../tools/lib/gfx-ab-lib.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';

const MOON_A = 0x01001f67;
const MOON_B = 0x01001f6a;

// ---------------------------------------------------------------- golden input (identical text in the reference run)

/**
 * A deterministic 256 x 256 clip-map disc: centre (131, 123), radius 98, 1-bit alpha, colour 0 outside (as
 * Texture.toRGBAWithPalette writes a clip-map's cut-out texels). The reference golden run built the same bytes.
 */
function synthDisc(W = 256, cx = 131, cy = 123, r = 98): Uint8Array<ArrayBuffer> {
  const d = new Uint8Array(W * W * 4);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      if (dx * dx + dy * dy > r * r) continue;
      const h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663)) >>> 0;
      const k = (y * W + x) * 4;
      d[k] = Math.min(255, 40 + Math.floor(x * 0.6) + (h % 40));
      d[k + 1] = Math.min(255, 30 + Math.floor(y * 0.5) + ((h >>> 8) % 50));
      d[k + 2] = Math.min(255, 60 + ((h >>> 16) % 120));
      d[k + 3] = 255;
    }
  }
  return d;
}

/**
 * Golden values printed by the REFERENCE on synthDisc() (moons.mjs functions verbatim, lib.mjs helpers; output =
 * save(toSrgb(big)) colour and aaDisc(big, fit, 512) alpha, both rounded as save() rounds), 2026-12-02. Texels are
 * [x, y, r, g, b, a] at the 512 bake.
 */
const GOLDEN = {
  fit: { cx: 0.51171875, cy: 0.48046875, r: 0.38281341449861533 },
  A: {
    fnv: 3865402007,
    texels: [[0, 0, 0, 0, 0, 0], [100, 100, 0, 0, 0, 0], [262, 246, 144, 124, 110, 255], [300, 200, 161, 106, 156, 255], [262, 50, 121, 57, 90, 255],
      [460, 246, 190, 97, 120, 0], [459, 246, 192, 97, 122, 0], [200, 420, 140, 147, 166, 255], [511, 511, 0, 0, 0, 0]],
  },
  B: {
    fnv: 3348213757,
    texels: [[0, 0, 0, 0, 0, 0], [100, 100, 0, 0, 0, 0], [262, 246, 143, 123, 109, 255], [300, 200, 163, 108, 159, 255], [262, 50, 117, 55, 87, 255],
      [460, 246, 193, 98, 122, 0], [459, 246, 199, 102, 127, 0], [200, 420, 133, 140, 157, 255], [511, 511, 0, 0, 0, 0]],
  },
  /** The reference on the real retail discs (the recon's palette-decoded clip-map PNGs of 0x06003894 / 0x06003898). */
  realA: 3142608690,
  realB: 2225606792,
};

function texel(r: { width: number; data: Uint8Array }, x: number, y: number): number[] {
  const k = (y * r.width + x) * 4;
  return [x, y, ...r.data.slice(k, k + 4)];
}

describe('skydetail: the moon bake matches the approved reference', () => {
  it('Moon A parameters (seed 5, 900 craters): checksum, texels and fit equal the reference run', () => {
    const r = bakeMoon({ width: 256, height: 256, data: synthDisc() }, MOON_BAKE_PARAMS[MOON_A]);
    expect([r.width, r.height]).toEqual([512, 512]);
    expect(r.fit).toEqual(GOLDEN.fit);
    expect(GOLDEN.A.texels.map(([x, y]) => texel(r, x, y))).toEqual(GOLDEN.A.texels);
    expect(fnv1a(r.data)).toBe(GOLDEN.A.fnv);
  });

  it('Moon B parameters (seed 9, no craters): checksum and texels equal the reference run', () => {
    const r = bakeMoon({ width: 256, height: 256, data: synthDisc() }, MOON_BAKE_PARAMS[MOON_B]);
    expect(GOLDEN.B.texels.map(([x, y]) => texel(r, x, y))).toEqual(GOLDEN.B.texels);
    expect(fnv1a(r.data)).toBe(GOLDEN.B.fnv);
  });

  it('is deterministic, and the per-moon parameters are the reference\'s', () => {
    expect(MOON_BAKE_PARAMS[MOON_A]).toEqual({ seed: 5, craters: 900 });
    expect(MOON_BAKE_PARAMS[MOON_B]).toEqual({ seed: 9, craters: 0 });
    const src = { width: 64, height: 64, data: synthDisc(64, 30, 33, 24) };
    expect(Buffer.from(bakeMoon(src, MOON_BAKE_PARAMS[MOON_A]).data).equals(Buffer.from(bakeMoon(src, MOON_BAKE_PARAMS[MOON_A]).data))).toBe(true);
  });

  it('the rim is anti-aliased: partial alpha only in a thin band at the fitted radius, opaque inside, clear outside', () => {
    const r = bakeMoon({ width: 256, height: 256, data: synthDisc() }, MOON_BAKE_PARAMS[MOON_B]);
    const S = r.width, cx = r.fit.cx * S, cy = r.fit.cy * S, R = r.fit.r * S;
    let partial = 0, wrong = 0;
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const a = r.data[(y * S + x) * 4 + 3];
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (a > 0 && a < 255) { partial++; if (Math.abs(d - R) > 1) wrong++; }
        if (d < R - 1 && a !== 255) wrong++;
        if (d > R + 1 && a !== 0) wrong++;
      }
    }
    expect(wrong).toBe(0);
    expect(partial).toBeGreaterThan(2 * Math.PI * R * 0.8); // roughly one texel all the way round
  });

  it('rejects a non-square or empty disc', () => {
    expect(() => bakeMoon({ width: 4, height: 8, data: new Uint8Array(128) }, MOON_BAKE_PARAMS[MOON_A])).toThrow(/square/);
    expect(() => bakeMoon({ width: 8, height: 8, data: new Uint8Array(256) }, MOON_BAKE_PARAMS[MOON_A])).toThrow(/no opaque/);
  });
});

const HAS_PORTAL = existsSync(DAT_PATHS.portal);

describe.skipIf(!HAS_PORTAL)('skydetail: the real retail discs, decoded by the renderer itself', () => {
  it('the disc map ModelRenderer builds for each moon bakes to the reference\'s bytes (palette-decoded clip map, not greyscale)', () => {
    const portal = openDat(DAT_PATHS.portal);
    const mr = new ModelRenderer(portal, new MaterialFactory(portal, new TextureManager(portal)));
    for (const [gfxId, want] of [[MOON_A, GOLDEN.realA], [MOON_B, GOLDEN.realB]] as const) {
      const group = mr.createMesh(gfxId)!;
      const maps = group.children.map((c) => ((c as THREE.Mesh).material as THREE.MeshBasicMaterial).map!);
      const disc = maps.find((m) => (m.image as { width: number }).width === 256)!;
      const img = disc.image as { width: number; height: number; data: Uint8Array };
      expect(fnv1a(bakeMoon(img, MOON_BAKE_PARAMS[gfxId]).data)).toBe(want);
    }
  });
});

// ---------------------------------------------------------------- the sun bake

/**
 * A deterministic sun-like source (identical text in the reference run): a flat bright core of radius 9 at (cx, cy),
 * an exponential halo with 12 rays, and a little per-texel hash noise; R8G8B8 decoded, so alpha 255.
 */
function synthSun(N = 128, cx = 62.3, cy = 66.1): Uint8Array<ArrayBuffer> {
  const d = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy, r = Math.hypot(dx, dy), th = Math.atan2(dy, dx);
      const core = r < 9 ? 1 : Math.exp(-(r - 9) / 7);
      const rays = 1 + 0.35 * Math.cos(th * 12) * Math.min(1, r / 12);
      const h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663)) >>> 0;
      const k = (y * N + x) * 4;
      const v = Math.min(1, core * rays);
      d[k] = Math.min(255, Math.round(255 * v) + (h % 5));
      d[k + 1] = Math.min(255, Math.round(235 * v) + ((h >>> 8) % 5));
      d[k + 2] = Math.min(255, Math.round(180 * v) + ((h >>> 16) % 5));
      d[k + 3] = 255;
    }
  }
  return d;
}

/**
 * Golden values printed by the REFERENCE (dw-web-sky-samples sun.mjs, its code from `const N=sun.w;` up to the render
 * section run verbatim with lib.mjs's rand) evaluating rebuilt(u, v, true, true) at the texel centres of a 512 square,
 * each channel round(clamp01(v) * 255), alpha 255, 2026-12-02. Texels are [x, y, r, g, b, a].
 */
const SUN_GOLDEN = {
  synth: {
    cx: 62.3031005846317, cy: 66.09513801986132, edge: 20, fnv: 101804685,
    texels: [[0, 0, 1, 1, 1, 255], [256, 256, 249, 231, 177, 255], [249, 264, 120, 112, 86, 255], [300, 200, 49, 45, 35, 255],
      [200, 330, 55, 51, 39, 255], [380, 256, 13, 12, 10, 255], [256, 120, 9, 9, 7, 255], [511, 511, 1, 1, 1, 255]],
  },
  /** The reference on the real retail sun (the recon's decode of 0x0600388d). */
  real: { cx: 61.496129496103784, cy: 63.657263127745935, edge: 8.75, fnv: 1913368600 },
};

describe('skydetail: the sun bake matches the approved reference', () => {
  it('synthetic sun: centre, core edge, checksum and texels equal the reference run', () => {
    const r = bakeSun({ width: 128, height: 128, data: synthSun() });
    expect([r.width, r.height]).toEqual([SUN_BAKE_SIZE, SUN_BAKE_SIZE]);
    expect([r.centre[0], r.centre[1], r.edge]).toEqual([SUN_GOLDEN.synth.cx, SUN_GOLDEN.synth.cy, SUN_GOLDEN.synth.edge]);
    expect(SUN_GOLDEN.synth.texels.map(([x, y]) => texel(r, x, y))).toEqual(SUN_GOLDEN.synth.texels);
    expect(fnv1a(r.data)).toBe(SUN_GOLDEN.synth.fnv);
  });

  it('rejects a non-square or black source', () => {
    expect(() => bakeSun({ width: 4, height: 8, data: new Uint8Array(128) })).toThrow(/square/);
    expect(() => bakeSun({ width: 8, height: 8, data: new Uint8Array(256) })).toThrow(/black/);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('skydetail: the real retail sun, decoded by the renderer itself', () => {
  it('the sun map ModelRenderer builds for 0x01001348 bakes to the reference\'s bytes', () => {
    const portal = openDat(DAT_PATHS.portal);
    const mr = new ModelRenderer(portal, new MaterialFactory(portal, new TextureManager(portal)));
    const group = mr.createMesh(SUN_GFX_ID)!;
    const map = ((group.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial).map!;
    const img = map.image as { width: number; height: number; data: Uint8Array };
    expect([img.width, img.height]).toEqual([128, 128]);
    const r = bakeSun(img);
    expect([r.centre[0], r.centre[1], r.edge]).toEqual([SUN_GOLDEN.real.cx, SUN_GOLDEN.real.cy, SUN_GOLDEN.real.edge]);
    expect(fnv1a(r.data)).toBe(SUN_GOLDEN.real.fnv);
  });
});

// ---------------------------------------------------------------- the bake runner

describe('skydetail: the bake runner', () => {
  const src = { width: 32, height: 32, data: synthDisc(32, 16, 16, 12) };
  const p: MoonBakeParams = { seed: 3, craters: 4 };
  const want = (): string => Buffer.from(bakeMoon(src, p).data).toString('hex');

  it('bakes on the main thread when there is no worker', async () => {
    const r = await runMoonBake(src, p, { makeWorker: () => null });
    expect(Buffer.from(r.data).toString('hex')).toBe(want());
  });

  it('a sun request bakes the sun (512 square), and a moon-sized worker answer for it is refused', async () => {
    const sunSrc = { width: 32, height: 32, data: synthSun(32, 15.6, 16.4) };
    const sunWant = Buffer.from(bakeSun(sunSrc).data).toString('hex');
    expect(Buffer.from((await runMoonBake(sunSrc, { kind: 'sun' }, { makeWorker: () => null })).data).toString('hex')).toBe(sunWant);
    const w = {
      onmessage: null as ((e: MessageEvent) => void) | null, onerror: null, onmessageerror: null, terminate() {},
      postMessage() { queueMicrotask(() => w.onmessage!({ data: { width: 64, height: 64, data: new Uint8Array(64 * 64 * 4) } } as MessageEvent)); },
    };
    const r = await runMoonBake(sunSrc, { kind: 'sun' }, { makeWorker: () => w as unknown as Worker });
    expect([r.width, Buffer.from(r.data).toString('hex') === sunWant]).toEqual([SUN_BAKE_SIZE, true]);
  });

  it('falls back to the main thread when the worker errors or answers with nothing usable, and copies the source', async () => {
    const posted: unknown[] = [];
    const fake = (behave: 'error' | 'junk'): Worker => {
      const w = {
        onmessage: null as ((e: MessageEvent) => void) | null, onerror: null as (() => void) | null, onmessageerror: null,
        terminate() {}, postMessage(msg: { data: Uint8Array }) {
          posted.push(msg);
          expect(msg.data).not.toBe(src.data);
          queueMicrotask(() => (behave === 'error' ? w.onerror!() : w.onmessage!({ data: { width: 1, height: 1, data: new Uint8Array(4) } } as MessageEvent)));
        },
      };
      return w as unknown as Worker;
    };
    for (const b of ['error', 'junk'] as const) {
      const r = await runMoonBake(src, p, { makeWorker: () => fake(b) });
      expect(Buffer.from(r.data).toString('hex')).toBe(want());
    }
    expect(posted).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- fixtures for the feature

function fakeController(chosen: GfxPreset = 'classic'): GfxController {
  const fx = (pp: GfxPreset) => (pp === 'classic' ? NO_EFFECTS : presetEffects(pp));
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen), chosenEffects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  return {
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (pp) => set({ chosen: pp, active: pp, effects: fx(pp), chosenEffects: fx(pp) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    shed: () => false,
    restore: () => false,
  };
}

type SkyMat = THREE.MeshLambertMaterial & { map: THREE.DataTexture };

/** A retail-lit sky material as SkyboxRenderer builds one (CustomBlending SRC_ALPHA / ONE for an arc). */
function skyMaterial(map: THREE.DataTexture, opts: { base?: boolean; additive?: boolean } = {}): SkyMat {
  const m = new THREE.MeshLambertMaterial({
    map, transparent: false, depthWrite: false, depthTest: false,
    ...(opts.base ? { blending: THREE.NormalBlending } : {
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneFactor,
    }),
  });
  applyRetailLighting(m, 'sky');
  m.userData.skyDatAdditive = opts.additive === true;
  return m as SkyMat;
}

function dataTex(w: number, h: number, data = new Uint8Array(w * h * 4)): THREE.DataTexture {
  const t = new THREE.DataTexture(data, w, h);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/**
 * Moon B's GfxObj as SkyboxRenderer builds it: pivot (skyGfxId) > gfxobj group (scale 1/4) > disc + halo sub-meshes
 * sharing one position array (the vertices from the dat, AC axes swizzled to x, z, y like buildGfxObjGeometry),
 * each with its own index.
 */
function moonB(discMap: THREE.DataTexture) {
  const ac = [[2122.2, 334.9, -185], [2122.2, 334.9, 185], [2010, 738, 185], [2010, 738, -185],
    [2143.5, 288.3, -259], [2143.5, 288.3, 259], [1990.1, 817.7, 259], [1990.1, 817.7, -259]];
  const positions = new Float32Array(ac.flatMap(([x, y, z]) => [x, z, y]));
  const attr = new THREE.BufferAttribute(positions, 3);
  const mk = (idx: number[], mat: THREE.Material): THREE.Mesh => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', attr);
    g.setIndex(idx);
    return new THREE.Mesh(g, mat);
  };
  const disc = mk([0, 1, 2, 0, 2, 3], skyMaterial(discMap));
  const halo = mk([4, 5, 6, 4, 6, 7], skyMaterial(dataTex(8, 8), { additive: true }));
  const gfx = new THREE.Group();
  gfx.scale.setScalar(1 / 4);
  gfx.add(disc, halo);
  const pivot = new THREE.Group();
  pivot.userData.skyGfxId = MOON_B;
  pivot.rotation.set(0.3, 1.1, -0.2);
  pivot.position.set(5, 6, 7);
  pivot.add(gfx);
  return { pivot, disc, halo, positions };
}

function domePivot(gfxId: number): { pivot: THREE.Group; mats: SkyMat[] } {
  const pivot = new THREE.Group();
  pivot.userData.skyBase = true;
  pivot.userData.skyGfxId = gfxId;
  const gfx = new THREE.Group();
  const mats = [skyMaterial(dataTex(64, 128), { base: true }), skyMaterial(dataTex(128, 128), { base: true })];
  for (const m of mats) gfx.add(new THREE.Mesh(new THREE.BufferGeometry(), m));
  pivot.add(gfx);
  return { pivot, mats };
}

interface Rig {
  ctrl: GfxController;
  inst: ReturnType<typeof installEnhancedGraphics>;
  group: THREE.Group;
  moon: ReturnType<typeof moonB>;
  dome: ReturnType<typeof domePivot>;
  other: SkyMat;
  /** The sun pivot's mesh, when the rig was asked for one. */
  sun: THREE.Mesh | null;
  env: GfxWorldEnv & { sealed: boolean };
  debug: GfxDebugTools;
  feature: () => SkyDetailFeature;
  record: SkyDetailRecord;
  frame(): void;
}

function rig(preset: GfxPreset = 'classic', opts: { sun?: boolean } = {}): Rig {
  const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null } as GfxSceneHost & { scene: THREE.Scene };
  const ctrl = fakeController(preset);
  const moon = moonB(dataTex(32, 32, synthDisc(32, 16, 16, 12)));
  const dome = domePivot(0x010015ee);
  const other = skyMaterial(dataTex(16, 16));
  const otherPivot = new THREE.Group();
  otherPivot.userData.skyGfxId = 0x010015ef; // the star dome: neither a moon, the sun nor the base dome
  otherPivot.add(new THREE.Mesh(new THREE.BufferGeometry(), other));
  const group = new THREE.Group();
  group.add(dome.pivot, otherPivot, moon.pivot);
  let sun: THREE.Mesh | null = null;
  if (opts.sun) {
    const sunPivot = new THREE.Group();
    sunPivot.userData.skyGfxId = SUN_GFX_ID;
    sun = new THREE.Mesh(new THREE.BufferGeometry(), skyMaterial(dataTex(32, 32, synthSun(32, 15.6, 16.4)), { additive: true }));
    const gfx = new THREE.Group();
    gfx.scale.setScalar(1 / 4);
    gfx.add(sun);
    sunPivot.add(gfx);
    group.add(sunPivot);
  }
  const env = { ...NULL_ENV, sealed: false, skyObjects: () => group, sealedInterior: () => env.sealed } as Rig['env'];
  let hook: GfxFrameHook | null = null;
  let feature: SkyDetailFeature | null = null;
  const record = createSkyDetailRecord();
  const installer = createSkyDetailInstaller({ onCreated: (f) => { feature = f; }, bakeDeps: { makeWorker: () => null }, record });
  const capture: GfxFeatureInstaller = (rt) => installer({
    ...rt,
    pipeline: {
      addFrameHook: (h) => { hook = h; return rt.pipeline.addFrameHook(h); },
    },
  });
  const bag: Record<string, unknown> = {};
  const inst = installEnhancedGraphics({ sceneManager: host, controller: ctrl, setShaderExtension: () => {}, env, features: [capture], debugBag: bag });
  const renderer = { capabilities: { getMaxAnisotropy: () => 16 } } as unknown as THREE.WebGLRenderer;
  return {
    ctrl, inst, group, moon, dome, other, sun, env, record,
    debug: bag[GFX_DEBUG_TOOLS] as GfxDebugTools,
    feature: () => feature!,
    frame: () => {
      const ctx: GfxFrameContext = { renderer, scene: host.scene, camera: host.camera, effects: ctrl.get().effects, env, frame: 1 };
      hook!.before!(ctx);
    },
  };
}

const hex = (id: number): string => id.toString(16);
const discsOf = (r: SkyDetailRecord) => r.discs.slice(0, r.discCount);
const moonsOf = (r: SkyDetailRecord) => r.moons.slice(0, r.moonCount);

// ---------------------------------------------------------------- the feature and its record

describe('skydetail: wiring', () => {
  it('skydetail is an effect flag, off in Classic, on from Low', () => {
    expect(NO_EFFECTS.skydetail).toBe(false);
    expect(presetEffects('classic').skydetail).toBe(false);
    for (const pp of ['low', 'medium', 'high'] as const) expect(presetEffects(pp).skydetail).toBe(true);
  });

  it('is a default feature and registers one hook and the skydetail report (no probe switch: acgl2 draws it)', () => {
    expect(GFX_FEATURES).toContain(installSkyDetail);
    const r = rig('low');
    try {
      expect(r.inst.pipeline.frameHookIds).toEqual(['scaffold', SKYDETAIL_HOOK_ID]);
      expect(Object.keys(r.debug.info())).toContain(SKYDETAIL_DEBUG_INFO);
      expect(r.debug.set('skydetailProbe', true)).toBe(false);
    } finally { r.inst.uninstall(); }
  });

  it('finds the base dome materials and the moons (disc = the non-additive sub-mesh), nothing else', () => {
    const r = rig();
    const t = skyDetailTargets(r.group);
    expect(t.domes).toEqual(r.dome.mats);
    expect(t.moons.map((m) => [m.gfxId, m.disc])).toEqual([[MOON_B, r.moon.disc]]);
    expect(t.suns).toEqual([]); // the rig's other pivot is the star dome
    expect(skyDetailTargets(null)).toEqual({ domes: [], moons: [], suns: [] });
  });
});

describe('skydetail: the record', () => {
  it('writes nothing in Classic, and moves nothing in three', () => {
    const r = rig('classic', { sun: true });
    const before = [r.moon.disc.scale.toArray(), r.moon.disc.position.toArray(), (r.moon.disc.material as SkyMat).map, (r.dome.mats[0] as SkyMat).dithering];
    r.frame();
    expect([r.record.on, r.record.domeOn, r.record.moonCount, r.record.discCount]).toEqual([false, false, 0, 0]);
    r.inst.uninstall();
    const lo = rig('low', { sun: true });
    const after = [lo.moon.disc.scale.toArray(), lo.moon.disc.position.toArray(), (lo.moon.disc.material as SkyMat).map, (lo.dome.mats[0] as SkyMat).dithering];
    lo.frame();
    // Low: the record is on, and three's meshes, maps and materials are exactly what they were (no patch, no scale, no map swap, no dithering)
    expect([lo.moon.disc.scale.toArray(), lo.moon.disc.position.toArray(), (lo.moon.disc.material as SkyMat).map, (lo.dome.mats[0] as SkyMat).dithering]).toEqual(after);
    expect(before[0]).toEqual([1, 1, 1]);
    expect(lo.record.on).toBe(true);
    lo.inst.uninstall();
  });

  it('on from Low: the dome sampling on, the moon found at 1.5x, and a disc entry only once its bake is ready (retail meanwhile)', async () => {
    const r = rig('low');
    r.frame();
    expect([r.record.on, r.record.domeOn, r.record.moonScale, moonsOf(r.record), r.record.discCount]).toEqual([true, true, MOON_SCALE, [MOON_B], 0]);
    expect((r.debug.info()[SKYDETAIL_DEBUG_INFO] as { pending: boolean }).pending).toBe(true);
    await r.feature().idle();
    r.frame();
    const d = discsOf(r.record);
    expect(d).toHaveLength(1);
    const want = bakeMoon({ width: 32, height: 32, data: synthDisc(32, 16, 16, 12) }, MOON_BAKE_PARAMS[MOON_B]);
    expect([d[0].gfxId, d[0].kind, d[0].width, d[0].height, d[0].data.length]).toEqual([MOON_B, 'moon', want.width, want.height, want.width * want.height * 4]);
    expect(d[0].bakeId).toMatch(new RegExp(`^dw-sky-${hex(MOON_B)}#\\d+$`));
    expect(Buffer.from(d[0].data).equals(Buffer.from(want.data))).toBe(true); // the bytes are the shipped bake of the source map
    r.inst.uninstall();
  });

  it('the dome sampling is off in a sealed interior (the discs and the scale stay), and Classic clears the record', async () => {
    const r = rig('low');
    r.frame();
    await r.feature().idle();
    r.env.sealed = true;
    r.frame();
    expect([r.record.on, r.record.domeOn, r.record.discCount]).toEqual([true, false, 1]);
    r.env.sealed = false;
    r.ctrl.setPreset('classic');
    expect([r.record.on, r.record.domeOn, r.record.moonCount, r.record.discCount]).toEqual([false, false, 0, 0]); // cleared at once, not on the next frame
    r.frame();
    expect(r.record.on).toBe(false);
    r.inst.uninstall();
  });

  it('the bake is made once per source image: re-enabling reuses the same record entry, a re-decoded disc (same bytes) reuses the bake', async () => {
    const r = rig('low');
    r.frame();
    await r.feature().idle();
    r.frame();
    const first = discsOf(r.record)[0];
    r.ctrl.setPreset('classic');
    r.ctrl.setPreset('low');
    r.frame();
    expect(discsOf(r.record)[0]).toBe(first); // the same entry object: the adopter copies it once
    const disc = r.moon.disc.material as SkyMat;
    const img = disc.map.image as { width: number; height: number; data: Uint8Array };
    disc.map = dataTex(img.width, img.height, new Uint8Array(img.data)); // TextureManager decoded it again
    r.frame();
    expect(discsOf(r.record)[0]).toBe(first);
    expect((r.debug.info()[SKYDETAIL_DEBUG_INFO] as { bakes: unknown[] }).bakes).toHaveLength(1); // no second 1 MB
    r.inst.uninstall();
  });

  it('survives a day-group rebuild: the new dome is found, the moon of the new sky is found, nothing is left of the old', async () => {
    const r = rig('low');
    r.frame();
    r.group.remove(r.moon.pivot, r.dome.pivot);
    r.frame();
    expect([r.record.on, r.record.domeOn, r.record.moonCount]).toEqual([false, false, 0]); // only the star dome is left: nothing to act on
    const fresh = domePivot(0x010015f0);
    r.group.add(fresh.pivot);
    r.frame();
    expect([r.record.on, r.record.domeOn]).toEqual([true, true]);
    await r.feature().idle();
    r.inst.uninstall();
  });

  it('a disc map without an RGBA8 image is reported (bakes + error) and drawn retail, while the moon still scales', () => {
    const r = rig('low');
    const disc = r.moon.disc.material as SkyMat;
    const bad = new THREE.DataTexture(new Float32Array(32 * 32 * 4) as never, 32, 32);
    disc.map = bad;
    r.frame();
    r.frame();
    const info = r.debug.info()[SKYDETAIL_DEBUG_INFO] as { error: string | null; bakes: Array<{ state: string; error: string | null }>; pending: boolean };
    expect(info.error).toMatch(/moon disc 0x01001f6a map has no RGBA8 image/);
    expect(info.bakes).toEqual([expect.objectContaining({ state: 'failed', error: info.error })]);
    expect(info.pending).toBe(false);
    expect(disc.map).toBe(bad);
    expect([moonsOf(r.record), r.record.moonScale, r.record.discCount]).toEqual([[MOON_B], MOON_SCALE, 0]);
    r.inst.uninstall();
  });

  it('an override turning skydetail off clears the record; other effects keep running', async () => {
    const r = rig('low');
    r.frame();
    await r.feature().idle();
    r.frame();
    expect(r.record.on).toBe(true);
    r.ctrl.setEffects({ skydetail: false });
    expect([r.record.on, r.record.discCount]).toEqual([false, 0]);
    r.frame();
    expect(r.record.on).toBe(false);
    expect(r.feature().wanted).toBe(false);
    r.inst.uninstall();
  });
});

describe('skydetail: the sun', () => {
  it('bakes the sun (same size, no scale) into a record entry once ready; a sun map without an RGBA8 image is reported and drawn retail', async () => {
    const r = rig('low', { sun: true });
    r.frame();
    await r.feature().idle();
    r.frame();
    const d = discsOf(r.record);
    expect(d.map((x) => [x.gfxId, x.kind, x.width]).sort()).toEqual([[MOON_B, 'moon', bakeMoon({ width: 32, height: 32, data: synthDisc(32, 16, 16, 12) }, MOON_BAKE_PARAMS[MOON_B]).width], [SUN_GFX_ID, 'sun', bakeSun({ width: 32, height: 32, data: synthSun(32, 15.6, 16.4) }).width]].sort());
    expect(moonsOf(r.record)).toEqual([MOON_B]); // the sun is not scaled
    r.inst.uninstall();
    const bad = rig('low', { sun: true });
    (bad.sun!.material as SkyMat).map = new THREE.DataTexture(new Float32Array(32 * 32 * 4) as never, 32, 32);
    bad.frame();
    const info = bad.debug.info()[SKYDETAIL_DEBUG_INFO] as { error: string | null };
    expect(info.error).toMatch(/sun 0x01001348 map has no RGBA8 image/);
    bad.inst.uninstall();
  });
});

describe('skydetail: gfx-ab rows', () => {
  it('the skydetail table is the base rows plus the sky-detail rows, with no probe row and no probe variant', () => {
    const tables = EXPECT_TABLES.skydetail as readonly GfxExpectTable[];
    expect(tables).toContain(SKYDETAIL_TABLE);
    for (const t of tables) for (const row of t.rows) expect([row.a, row.b]).not.toContain('fx:skydetail-probe');
    expect(() => variantSpec('fx:skydetail-probe')).toThrow(/unknown capture/);
    expect(variantSpec('fx:skydetail').debug).toEqual({});
  });
});
