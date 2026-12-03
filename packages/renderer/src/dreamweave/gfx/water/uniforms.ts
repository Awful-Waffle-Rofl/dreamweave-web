/**
 * Enhanced water: the uniform objects every patched water program reads (plan 3.3, "Uniforms"), and the per-frame
 * writer that fills them from the world env.
 *
 * The shared uniforms are module-level singletons: one object per name for every patched material, made once and
 * never recreated. three.js installs a program's uniform set only on a program-cache MISS (see programs.ts), so a
 * fresh object per patch would be written while the GPU went on reading the first one. `dwWaTint` and `dwWaFoam` are the
 * per-material uniforms (WeakMaps, made on first use, the same objects ever after).
 *
 * Writers: this module writes every shared value except the mirror's (`dwWaMirror`, `dwWaMirrorMat`, `dwWaMirrorH`,
 * `dwWaMirrorOn`), which track 1M (water/mirror.ts) writes. Bind WATER_MIRROR_DUMMY whenever no mirror image is valid.
 *
 * The field textures come from track 1F through setWaterFieldSource (below). With no source bound, the dummies read
 * as "no shore distance, still water, cell base unknown", which turns the depth tint, the flow and the foam off.
 */
import * as THREE from 'three';
import type { GfxSkyColors } from '../env.js';
import { DW_LIGHT_CEILING_HDR } from '../uniforms.js';
import {
  FIELD_STILL, FIELD_VERTEX_TEXEL_OFFSET, RUNNING_WATER_TYPE, WATER_MATERIAL_UNIFORMS, WATER_NOISE_PERIOD_M, WATER_UNIFORMS,
  type WaterLevel, type WaterUniformName,
} from './contract.js';
import { writeWaterMoonUniforms, type WaterMoonUniforms } from './moonGlint.js';
import { WATER_FRESNEL_MAX } from './constants.js';

// ------------------------------------------------------------------------------------------------ dummies

function dummy(rgba: readonly [number, number, number, number], format: THREE.PixelFormat = THREE.RGBAFormat): THREE.DataTexture {
  const data = format === THREE.RedFormat ? new Uint8Array([rgba[0]]) : new Uint8Array(rgba);
  const t = new THREE.DataTexture(data, 1, 1, format, THREE.UnsignedByteType);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.NearestFilter;
  t.minFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  t.colorSpace = THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

/** The per-vertex field with no source: not water, shore distance 0 (no depth tint), still (no flow). */
export const WATER_FIELD_DUMMY: THREE.DataTexture = dummy([0, 0, FIELD_STILL, FIELD_STILL]);
/**
 * The per-cell grid with no source: 128 (0.5), which is neither "base is water" (above 0.75) nor "base is not water"
 * (below 0.25), so neither foam role draws without a real field.
 */
export const WATER_CELLS_DUMMY: THREE.DataTexture = dummy([128, 0, 0, 0], THREE.RedFormat);
/** The mirror image whenever none is bound: one transparent texel (alpha = coverage 0, so the weight is 0). */
export const WATER_MIRROR_DUMMY: THREE.DataTexture = dummy([0, 0, 0, 0]);

// ------------------------------------------------------------------------------------------------ singletons

/**
 * The shared uniform objects, by name (every WATER_UNIFORMS name except the per-material WATER_MATERIAL_UNIFORMS, and the
 * WATER_MOON_UNIFORMS and WATER_SKY_UNIFORMS, which only tier 2 and 3 programs declare).
 */
/** The real sky reflection's singletons (contract.ts WATER_SKY_UNIFORMS; tier 2 and 3 programs only). */
export interface WaterSkyUniforms {
  dwWaSkyCube: { value: THREE.Texture | null };
  dwWaSkyOn: { value: number };
}

/** The night look's singletons (contract.ts WATER_NIGHT_UNIFORMS; tier 2 and 3 programs only). */
export interface WaterNightUniforms {
  dwWaNight: { value: number };
  dwWaNightBody: { value: number };
  dwWaReflCap: { value: number };
  dwWaNightReflBoost: { value: number };
}

/**
 * The night look's shipped values (owner pick 2026-12-03, gfx-ab night grid option 6): the body at 0.35 and the cap
 * raised by 0.35 at full night; the cap itself stays WATER_FRESNEL_MAX, so the day look (dwWaNight 0) is unchanged.
 */
export const WATER_NIGHT_DEFAULTS = Object.freeze({ dwWaNightBody: 0.35, dwWaReflCap: WATER_FRESNEL_MAX, dwWaNightReflBoost: 0.35 });

/**
 * The night signal's sun heights (sin of the elevation): full night at or below sin 1 deg (the DAT night sun sits at pitch
 * 0.9 deg), full day from sin 10 deg (the first dawn and last dusk key of the day groups dumped, region 0x13000000).
 */
export const WATER_NIGHT_SUN_Y = Object.freeze([Math.sin(Math.PI / 180), Math.sin(Math.PI / 18)] as const);

/** 1 - smoothstep(WATER_NIGHT_SUN_Y, sunY): 1 at night, 0 by day, smooth through dawn and dusk. */
export function waterNightness(sunY: number): number {
  const [a, b] = WATER_NIGHT_SUN_Y;
  const t = Math.min(1, Math.max(0, (sunY - a) / (b - a)));
  return 1 - t * t * (3 - 2 * t);
}

export interface WaterSharedUniforms extends WaterMoonUniforms, WaterSkyUniforms, WaterNightUniforms {
  dwWaTime: { value: number };
  dwWaLevel: { value: number };
  dwWaMirrorOn: { value: number };
  dwWaField: { value: THREE.Texture };
  dwWaCells: { value: THREE.Texture };
  dwWaFieldXf: { value: THREE.Vector4 };
  dwWaCamY: { value: number };
  dwWaNoiseOff: { value: THREE.Vector2 };
  dwWaSkyH: { value: THREE.Vector3 };
  dwWaSkyZ: { value: THREE.Vector3 };
  dwWaSunDir: { value: THREE.Vector3 };
  dwWaSun: { value: THREE.Vector3 };
  dwWaMirror: { value: THREE.Texture };
  dwWaMirrorMat: { value: THREE.Matrix4 };
  dwWaMirrorH: { value: number };
  dwWaCeil: { value: number };
  dwWaProbe: { value: number };
}

/** The sky fallback before the sky exists (a neutral daytime blue-grey, display values). */
const SKY_FALLBACK_H: readonly [number, number, number] = [0.62, 0.68, 0.74];
const SKY_FALLBACK_Z: readonly [number, number, number] = [0.36, 0.46, 0.6];

/** The singletons. Never reassign a member: write `.value` (or into the value object). */
export const waterUniforms: Readonly<WaterSharedUniforms> = Object.freeze({
  dwWaTime: { value: 0 },
  dwWaLevel: { value: 0 },
  dwWaMirrorOn: { value: 0 },
  dwWaField: { value: WATER_FIELD_DUMMY as THREE.Texture },
  dwWaCells: { value: WATER_CELLS_DUMMY as THREE.Texture },
  dwWaFieldXf: { value: new THREE.Vector4(0, 0, 1, FIELD_VERTEX_TEXEL_OFFSET) },
  dwWaCamY: { value: 0 },
  dwWaNoiseOff: { value: new THREE.Vector2() },
  dwWaSkyH: { value: new THREE.Vector3(...SKY_FALLBACK_H) },
  dwWaSkyZ: { value: new THREE.Vector3(...SKY_FALLBACK_Z) },
  dwWaSunDir: { value: new THREE.Vector3(0, 1, 0) },
  dwWaSun: { value: new THREE.Vector3() },
  dwWaMirror: { value: WATER_MIRROR_DUMMY as THREE.Texture },
  dwWaMirrorMat: { value: new THREE.Matrix4() },
  dwWaMirrorH: { value: 0 },
  dwWaCeil: { value: DW_LIGHT_CEILING_HDR },
  dwWaProbe: { value: 0 },
  dwWaMoonDir0: { value: new THREE.Vector3(0, 1, 0) },
  dwWaMoon0: { value: new THREE.Vector3() },
  dwWaMoonDir1: { value: new THREE.Vector3(0, 1, 0) },
  dwWaMoon1: { value: new THREE.Vector3() },
  dwWaSkyCube: { value: null },
  dwWaSkyOn: { value: 0 },
  dwWaNight: { value: 0 },
  dwWaNightBody: { value: WATER_NIGHT_DEFAULTS.dwWaNightBody },
  dwWaReflCap: { value: WATER_NIGHT_DEFAULTS.dwWaReflCap },
  dwWaNightReflBoost: { value: WATER_NIGHT_DEFAULTS.dwWaNightReflBoost },
});

// Every shared contract name has a singleton (the per-material ones do not): a contract change fails loudly at load.
for (const name of Object.keys(WATER_UNIFORMS) as WaterUniformName[]) {
  if (WATER_MATERIAL_UNIFORMS.includes(name)) continue;
  if (!(name in waterUniforms)) throw new Error(`water/uniforms: contract uniform ${name} has no singleton`);
}

// ------------------------------------------------------------------------------------------------ per-material tint

/**
 * The depth tint presets (linear RGB multipliers, reached at the field's shore cap): fresh still water, sea, and
 * running water. Look values, tuned with the owner after integration.
 */
export const WATER_TINTS = Object.freeze({
  fresh: Object.freeze([0.8, 0.9, 0.86] as const),
  sea: Object.freeze([0.66, 0.79, 0.9] as const),
  running: Object.freeze([0.9, 0.96, 0.95] as const),
});
/** 0x11 WaterStandingFresh is fresh; 0x12-0x14 (shallow, shallow still, deep sea) are sea; 0x10 is running. */
export function waterTintPreset(terrainType: number): keyof typeof WATER_TINTS {
  if (terrainType === RUNNING_WATER_TYPE) return 'running';
  return terrainType === 0x11 ? 'fresh' : 'sea';
}

const tints = new WeakMap<THREE.Material, { value: THREE.Vector3 }>();

/** A material's `dwWaTint` object: made on first use with its type's preset, the same object ever after. */
export function waterTintUniformOf(material: THREE.Material, terrainType: number): { value: THREE.Vector3 } {
  let u = tints.get(material);
  if (!u) {
    u = { value: new THREE.Vector3(...WATER_TINTS[waterTintPreset(terrainType)]) };
    tints.set(material, u);
  }
  return u;
}

const foams = new WeakMap<THREE.Material, { value: number }>();

/**
 * A material's `dwWaFoam` object: made on first use, the same object ever after. Each patch sets its value: 1 on fine
 * role 2 and role 3 materials, 0 on coarse ones (and on role 1, which draws no foam).
 */
export function waterFoamUniformOf(material: THREE.Material): { value: number } {
  let u = foams.get(material);
  if (!u) { u = { value: 0 }; foams.set(material, u); }
  return u;
}

// ------------------------------------------------------------------------------------------------ field source

/**
 * What track 1F (water/fieldTexture.ts) hands the patch. The orchestrator wires it with
 * `setWaterFieldSource(source)` once the field exists, and `setWaterFieldSource(null)` when it is torn down.
 * - vertex: the per-vertex field texture (`dwWaField`; RGBA8, linear, repeat; contract FIELD_*).
 * - cell: the per-cell grid (`dwWaCells`; R8, nearest, repeat).
 * - xf(cameraX, cameraZ): `dwWaFieldXf` for a camera at three.js world (x, z), i.e.
 *   (camVertex(x, z, N)[0], camVertex(x, z, N)[1], 1 / N, FIELD_VERTEX_TEXEL_OFFSET). Called once per frame, in JS
 *   double precision; the source owns any origin shift between three.js world and landblock world.
 * The textures may be replaced between frames (a resize of N): the source returns the current ones each read.
 */
export interface WaterFieldSource {
  readonly vertex: THREE.Texture;
  readonly cell: THREE.Texture;
  xf(cameraX: number, cameraZ: number): readonly [number, number, number, number];
}

let fieldSource: WaterFieldSource | null = null;

/** Bind (or, with null, unbind) the field the patch samples. Takes effect at the next frame's uniform write. */
export function setWaterFieldSource(source: WaterFieldSource | null): void {
  fieldSource = source;
}

/** The bound field source, or null. */
export function waterFieldSource(): WaterFieldSource | null {
  return fieldSource;
}

// ------------------------------------------------------------------------------------------------ frame writer

/** Positive remainder in JS double precision. */
export function positiveMod(a: number, n: number): number {
  return ((a % n) + n) % n;
}

/** What the writer reads each frame (structural, so tests pass plain objects; the frame hook reuses one, frameInputs). */
export interface WaterFrameInputs {
  /** env.cloudTime(): seconds of the sky's cloud clock (held by freezeTimeOfDay). */
  readonly time: number;
  /** waterLevel(effects in force): the ACTIVE level. */
  readonly activeLevel: WaterLevel;
  /** The camera's world position (three.js world). */
  readonly cameraX: number;
  readonly cameraY: number;
  readonly cameraZ: number;
  /** env.skyColors(): display values, or null before the sky exists (the previous values stay). */
  readonly sky: GfxSkyColors | null;
  /** env.sun(), or null (no glint). */
  readonly sun: THREE.DirectionalLight | null;
  /** env.skyObjects(), the moons' group (moonGlint.ts), or null/absent: no moon glint. */
  readonly skyObjects?: THREE.Object3D | null;
  /** env.indoorView() or env.sealedInterior(): no moon glint, and no night look (dwWaNight 0). */
  readonly indoors?: boolean;
}

/** WaterFrameInputs with every field writable: the frame hook's one reused input object. */
export type WaterFrameInputsMut = { -readonly [K in keyof WaterFrameInputs]: WaterFrameInputs[K] };

const tmpDir = new THREE.Vector3();
const tmpTarget = new THREE.Vector3();

/**
 * Write every shared value the patch owns for this frame (not the mirror's: 1M). The sun glint colour is the
 * light's raw colour times intensity (retail treats light colours as display-space multipliers, RetailLighting's
 * vertex sum), each channel at most 1, faded to 0 as the sun reaches the horizon (sun elevation 0 .. 0.2).
 */
export function writeWaterFrameUniforms(inp: WaterFrameInputs, u: Readonly<WaterSharedUniforms> = waterUniforms): void {
  u.dwWaTime.value = inp.time;
  u.dwWaLevel.value = inp.activeLevel;
  u.dwWaCamY.value = inp.cameraY;
  u.dwWaNoiseOff.value.set(positiveMod(inp.cameraX, WATER_NOISE_PERIOD_M), positiveMod(inp.cameraZ, WATER_NOISE_PERIOD_M));
  if (inp.sky) {
    u.dwWaSkyH.value.set(inp.sky.horizon.r, inp.sky.horizon.g, inp.sky.horizon.b);
    u.dwWaSkyZ.value.set(inp.sky.zenith.r, inp.sky.zenith.g, inp.sky.zenith.b);
  }
  const sun = inp.sun;
  if (sun) {
    sun.updateMatrixWorld();
    sun.target.updateMatrixWorld();
    tmpDir.setFromMatrixPosition(sun.matrixWorld).sub(tmpTarget.setFromMatrixPosition(sun.target.matrixWorld));
    if (tmpDir.lengthSq() > 0) tmpDir.normalize(); else tmpDir.set(0, 1, 0);
    u.dwWaSunDir.value.copy(tmpDir);
    const fade = Math.min(1, Math.max(0, tmpDir.y / 0.2));
    const k = sun.intensity * fade;
    u.dwWaSun.value.set(Math.min(1, sun.color.r * k), Math.min(1, sun.color.g * k), Math.min(1, sun.color.b * k));
    // The night look: never indoors or in a sealed interior (the sky stops its light tick there, so the sun is the
    // outdoor one from before, and dungeon water must not take a stale night).
    u.dwWaNight.value = inp.indoors === true ? 0 : waterNightness(tmpDir.y);
  } else {
    u.dwWaSun.value.set(0, 0, 0);
    u.dwWaNight.value = 0;
  }
  // The moon glint is Medium and High only: below that the colours stay 0 and the sky is never scanned.
  if (inp.activeLevel >= 2) writeWaterMoonUniforms(inp.skyObjects ?? null, inp.indoors === true, inp.cameraX, inp.cameraY, inp.cameraZ, u);
  else { u.dwWaMoon0.value.set(0, 0, 0); u.dwWaMoon1.value.set(0, 0, 0); }
  const src = fieldSource;
  if (src) {
    const xf = src.xf(inp.cameraX, inp.cameraZ);
    u.dwWaField.value = src.vertex;
    u.dwWaCells.value = src.cell;
    u.dwWaFieldXf.value.set(xf[0], xf[1], xf[2], xf[3]);
  } else {
    u.dwWaField.value = WATER_FIELD_DUMMY;
    u.dwWaCells.value = WATER_CELLS_DUMMY;
    u.dwWaFieldXf.value.set(0, 0, 1, FIELD_VERTEX_TEXEL_OFFSET);
  }
}

/**
 * Every value the patch owns turned off (level 0: each patched program draws its retail colour), and the field rebound
 * to the dummies, so the uniforms never retain a field texture that has been (or is about to be) disposed.
 */
export function waterUniformsOff(u: Readonly<WaterSharedUniforms> = waterUniforms): void {
  u.dwWaLevel.value = 0;
  u.dwWaSun.value.set(0, 0, 0);
  u.dwWaMoon0.value.set(0, 0, 0);
  u.dwWaMoon1.value.set(0, 0, 0);
  u.dwWaSkyOn.value = 0;
  u.dwWaNight.value = 0;
  u.dwWaField.value = WATER_FIELD_DUMMY;
  u.dwWaCells.value = WATER_CELLS_DUMMY;
  u.dwWaFieldXf.value.set(0, 0, 1, FIELD_VERTEX_TEXEL_OFFSET);
}
