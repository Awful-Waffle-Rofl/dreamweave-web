/**
 * Retail's lighting equations and constants, three-free: the LScape / dungeon ambient floors, the point-light range
 * and static-light factors, the per-vertex mirrors of `calc_point_light` @ 0059c8b0, the D3D hardware light and the
 * AC1999 software light, the sRGB helpers and the light-reach test. The three.js renderer (renderer
 * models/RetailLighting.ts keeps the GLSL patch and the material plumbing and imports this module directly) and the
 * acgl2 renderer share this copy. The decomp anchors are in RetailLighting.ts's header and each doc below.
 */

/** `LScape::min_ambient` — the floor on the DAT ambient level. */
export const LSCAPE_LIGHT_MINIMUM = 0.2;

/** `LScape::calc_object_light`: objects add this fraction of |sunlight| to ambient. */
export const RETAIL_OBJECT_AMBIENT_SUN_FRACTION = 0.2;

/**
 * CORE.17.q.d — the SEALED-cell world ambient is a constant.
 * `CellManager::ChangePosition` @ 004559b0 (on a cell change only — the
 * function returns early while `load_pos.objcell_id` is unchanged): an
 * outdoor cell or a `seen_outside` interior copies `LScape::sunlight` into
 * `Render::world_lights` and calls `SmartBox::SetWorldAmbientLight(
 * LScape::calc_object_light(), LScape::ambient_color)`; a sealed cell first
 * `LScape::release_all`s the landscape (`loaded_cell_id = 0`,
 * `GameSky::SetInactive`) and calls `SetWorldAmbientLight(
 * DUNGEON_LIGHT_MINIMUM, 0xffffffff)` — exe bytes at 0x455aeb
 * `mov edx,[0x79b7fc]; push 0xffffffff; push edx; call 0x4530a0`, the float
 * at .rdata 0x79b7fc = 0.2f. `SetWorldAmbientLight` @ 004530a0 stores
 * `Render::world_lights.ambient_color = RGBColor(colour) · level`, so the
 * dungeon ambient is white 0.2 — for env cells AND the objects in them (the
 * object factor `calc_object_light` is never applied underground).
 *
 * The constant is never overwritten while the viewer stays sealed:
 * `LScape::UseTime` @ 00505880 — the ONLY caller of `set_landscape_lighting`
 * (the light tick) and of the D3D fog-state setters — is gated by
 * `this->loaded_cell_id != 0`, and only `LScape::update_loadpoint` (an
 * outdoor cell: `CellManager::UpdateLoadPoint` @ 00455710 checks
 * `(objcell_id & 0xffff) < 0x100`; the `seen_outside` arm of ChangePosition
 * passes `Position::get_outside_cell_id`) sets it again. So the sun, the
 * ambient and the fog state all FREEZE at their last outdoor tick while the
 * player is in a sealed dungeon, and the next tick after leaving re-lights.
 */
export const DUNGEON_LIGHT_MINIMUM = 0.2;

/** The `SetWorldAmbientLight` colour argument of the sealed-cell arm: white. */
export const DUNGEON_AMBIENT_COLOR = 0xffffffff;

/**
 * CORE.17.q — point/spot light range. `PrimD3DRender::config_hardware_light`
 * @ 0059ad30: `D3DLIGHT.Range = LIGHTINFO.falloff * rangeAdjust`,
 * `Diffuse = color * intensity`, attenuation (0, 1, 0) = 1/d. `rangeAdjust`
 * is acclient.exe .data @ 0x820cc4 = 1.5f (fmul operand at 0059add2).
 */
export const RETAIL_LIGHT_RANGE_ADJUST = 1.5;

/** `F_EPSILON` (0.0002): the slack in `Render::minimize_object_lighting`'s light-reach test. */
export const RETAIL_F_EPSILON = 0.0002;

/**
 * `ambientBoostFactor` (.data @ 0x820cc8 = 1.0f, fmul operand at 0059aeda):
 * `PrimD3DRender::UpdateLightsInternal` multiplies the world ambient by it
 * before SetFFAmbientColor32. Unity at EoL — recorded so the equation is
 * complete, applied nowhere.
 */
export const RETAIL_AMBIENT_BOOST = 1.0;

/** three.js PointLight `distance` for a DAT LightInfo falloff. */
export function retailLightRange(falloff: number): number {
  return falloff * RETAIL_LIGHT_RANGE_ADJUST;
}

/**
 * CORE.17.q.a — `calc_point_light` @ 0059c8b0, the per-vertex static-light
 * term retail burns into env-cell vertex colours (`SetStaticLightingVertexColors`
 * @ 0059cfe0 loops it over `Render::world_lights.sorted_static_lights`):
 *
 *     D = light.origin − vertex;  d = |D|;  range = falloff · static_light_factor
 *     if d < range:
 *       wrap = ( N·D / d + (2·LIGHT_POINT_RANGE − 1) ) / (2·LIGHT_POINT_RANGE)
 *       if wrap > 0:
 *         f = (1 − d / range) · intensity · wrap · ( d > 1 ? 1 / d² : 1 )
 *         sum += min( colour, f · colour )        (per channel)
 *     sum clamped to [0,1] per channel, stored as the vertex diffuse.
 *
 * `static_light_factor` = acclient.exe .data @ 0x820e24 = 1.3f (fmul operand at
 * 0059c901; no runtime writer in the decomp), `LIGHT_POINT_RANGE` = .rdata @
 * 0x7e5430 = 0.75f (fld at 0059c927). So the static range is falloff × 1.3
 * (shorter than the hardware Range of falloff × 1.5), the N·L is WRAPPED —
 * (cos θ + 0.5) / 1.5, a vertex facing 90° away from the torch still takes a
 * third — and the falloff is a linear window times 1/d² beyond one metre,
 * capped at the raw colour.
 */
export const RETAIL_STATIC_LIGHT_FACTOR = 1.3;

/** `LIGHT_POINT_RANGE` (.rdata @ 0x7e5430) — the wrap constant of calc_point_light. */
export const RETAIL_LIGHT_POINT_RANGE = 0.75;

/**
 * The light-class channel. three.js uploads `PointLight.decay` verbatim into
 * the light uniform and the retail patch never uses it as an exponent, so a
 * DAT static light (a cell stab's LightInfo — `state & 1`, the burned-in list)
 * carries `decay = −intensity`: the sign says "static", the magnitude lets the
 * env-cell shader recover the raw colour from three.js's colour × intensity
 * uniform. Hardware lights (the viewer light, effect lights) keep decay ≥ 0.
 */
export function retailStaticLightDecay(intensity: number): number {
  return -Math.abs(intensity);
}

export function isRetailStaticLightDecay(decay: number): boolean {
  return decay < 0;
}

/**
 * A DAT dynamic light (an object's Setup light, `state & 1` clear: a spell projectile, a torch-bearer) carries
 * `decay = intensity` (at least DAT_DYNAMIC_DECAY_MIN), so Enhanced Graphics' per-pixel pool can tell it from the
 * viewer light (decay 1) and recover its raw colour. Nothing else reads a positive decay: the retail term ignores
 * it for hardware lights, and three's built-in materials take the D3D attenuation (`d3dLightsParsBegin`), which
 * has no exponent.
 */
export const DAT_DYNAMIC_DECAY_MIN = 2;
/** A positive decay above this marks a DAT dynamic light (the viewer light and other hardware lights keep 1). */
export const DAT_DYNAMIC_DECAY_THRESHOLD = 1.5;
export function retailDynamicLightDecay(intensity: number): number {
  return Math.max(DAT_DYNAMIC_DECAY_MIN, Math.abs(intensity));
}

/** The env-cell static range as a fraction of the three.js `distance` (= the hardware Range). */
export const RETAIL_STATIC_RANGE_SCALE = RETAIL_STATIC_LIGHT_FACTOR / RETAIL_LIGHT_RANGE_ADJUST;

/** 0x583330's wrap constants (immediates in the function): f = (0.5·d + N·D) × 0.6666667. */
export const AC1999_POINT_WRAP_BIAS = 0.5;
export const AC1999_POINT_WRAP_SCALE = 0.6666667;

export function retailObjectAmbientScale(dirBright: number, ambLevel: number): number {
  if (!(ambLevel > 0)) return 1.0;
  return (ambLevel + RETAIL_OBJECT_AMBIENT_SUN_FRACTION * dirBright) / ambLevel;
}

// ── Rules moved out of the three material stack (acgl2 P3) ────────────────

/**
 * What a light's colour does in the era's client (EraWorldRules.lightColour).
 *
 * - `'rgb'` (end of retail and the classic eras): every light is colour x level, per channel
 *   (CLandBlockStruct::calc_lighting @ 00531700, config_hardware_light @ 0059ad30).
 * - `'intensityOnly'` (AC1999, BUG.ac1999-grey-lighting): the 1999 client lights a vertex with ONE float; no light
 *   colour is read, so every light is white at its own level (the full decomp trail is on `PointLightRule` /
 *   RetailLighting.ts's history and docs/ac1999-support.md).
 */
export type LightColourRule = 'rgb' | 'intensityOnly';

/** The era's light-colour rule, set once at boot (main.ts from EraWorldRules.lightColour). */
export const lightColourRule: { value: LightColourRule } = { value: 'rgb' };

/**
 * A DAT _RGB light colour as the era's client used it: the raw bytes / 255 (`Render::insert_light` @ 0054d1b0 stores
 * `byte * 1/255`) as plain 0..1 channels, or white under 'intensityOnly'. The bytes go in as the WORKING values, not
 * through an sRGB decode.
 */
export function eraLightColor(argb: number, rule: LightColourRule = lightColourRule.value): Rgb {
  if (rule === 'intensityOnly') return [1, 1, 1];
  return [((argb >> 16) & 0xff) / 255, ((argb >> 8) & 0xff) / 255, (argb & 0xff) / 255];
}

/**
 * The four lighting sets retail drew with, keyed by WHAT is drawn (CORE.17.q.b): `landscape` (sun + ambient per vertex,
 * no point lights), `object` (the sun is the only hardware light), `envcell` (cell geometry: no sun, static DAT lights
 * through calc_point_light) and `cellobject` (the objects inside env cells: no sun, the pool lights through the hardware
 * path); `sky` is the sky dome's own set. The decomp anchors are in RetailLighting.ts's header.
 */
export type RetailLightingKind = 'landscape' | 'object' | 'envcell' | 'cellobject' | 'sky';

/** The kinds drawn inside `PView::DrawCells`'s `useSunlightSet(0)` span. */
export function isCellLightingKind(kind: RetailLightingKind): boolean {
  return kind === 'envcell' || kind === 'cellobject';
}

/** Program cache key prefix; the kind is appended (landscape GLSL differs). */
export const RETAIL_LIGHTING_CACHE_KEY = 'acRetailLighting';

export function retailLightingCacheKey(kind: RetailLightingKind): string {
  return `${RETAIL_LIGHTING_CACHE_KEY}:${kind}`;
}

/**
 * The object-ambient scale `(ambient_level + 0.2 * dir_bright) / ambient_level`, one shared holder mutated in place so a
 * single per-light-tick update reaches every reader (the three material uniform holds this same object).
 */
export const objectAmbientScaleState: { value: number } = { value: 1.0 };

/** Per light tick: publish the DAT-derived levels to the object-ambient scale. */
export function setRetailLightLevels(dirBright: number, ambLevel: number): void {
  objectAmbientScaleState.value = retailObjectAmbientScale(dirBright, ambLevel);
}

/** Set the object ambient scale directly: a worker's copy of this module, which receives the value, not the light levels. */
export function setObjectAmbientScale(scale: number): void {
  objectAmbientScaleState.value = scale;
}

export function currentObjectAmbientScale(): number {
  return objectAmbientScaleState.value;
}

/** The lighting kind each retail-lit object (a material, in the three stack) was registered with; weak, so it never pins one. */
export const retailLightingKinds = new WeakMap<object, RetailLightingKind>();

/** The kind a retail-lit object was registered with (undefined = not retail-lit). */
export function retailLightingKindOf(target: object): RetailLightingKind | undefined {
  return retailLightingKinds.get(target);
}

// ── Pure-JS mirror of the retail equation (tests, diagnostics) ────────────

export type Rgb = [number, number, number];

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/**
 * `CLandBlockStruct::calc_lighting` for one vertex. `sunlight` is the
 * dir_bright-scaled vector from GetLighting (so its length is dir_bright).
 */
export function retailLightSum(
  normal: Rgb,
  sunlight: Rgb,
  sunColor: Rgb,
  ambColor: Rgb,
  ambLevel: number,
): Rgb {
  const ndotl = Math.max(0, normal[0] * sunlight[0] + normal[1] * sunlight[1] + normal[2] * sunlight[2]);
  return [
    clamp01(sunColor[0] * ndotl + ambColor[0] * ambLevel),
    clamp01(sunColor[1] * ndotl + ambColor[1] * ambLevel),
    clamp01(sunColor[2] * ndotl + ambColor[2] * ambLevel),
  ];
}

export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** D3D8 modulate: texel (sRGB bytes/255) × light, in gamma space → the displayed sRGB value. */
export function retailShade(texelSrgb: Rgb, light: Rgb): Rgb {
  return [texelSrgb[0] * light[0], texelSrgb[1] * light[1], texelSrgb[2] * light[2]];
}

/**
 * CORE.17.q.a — one D3D fixed-function point light at one vertex
 * (`config_hardware_light`: Diffuse = colour · intensity, Range = falloff ·
 * rangeAdjust, attenuation 1/d, nothing beyond Range). `colour` is the raw
 * DAT bytes / 255; positions in any common frame.
 */
export function retailHardwarePointLight(
  vertex: Rgb, normal: Rgb, lightPos: Rgb, colour: Rgb, intensity: number, falloff: number,
): Rgb {
  const dx = lightPos[0] - vertex[0], dy = lightPos[1] - vertex[1], dz = lightPos[2] - vertex[2];
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(d < retailLightRange(falloff)) || d <= 0) return [0, 0, 0];
  const ndotl = Math.max(0, (normal[0] * dx + normal[1] * dy + normal[2] * dz) / d);
  const f = intensity * ndotl / d;
  return [colour[0] * f, colour[1] * f, colour[2] * f];
}

/**
 * CORE.17.q.a — `calc_point_light` @ 0059c8b0 for one static light at one
 * env-cell vertex (see RETAIL_STATIC_LIGHT_FACTOR). Returns the per-channel
 * contribution before the caller's clamp01 of the running sum.
 */
export function retailStaticPointLight(
  vertex: Rgb, normal: Rgb, lightPos: Rgb, colour: Rgb, intensity: number, falloff: number,
): Rgb {
  const out: Rgb = [0, 0, 0];
  retailStaticPointLightInto(vertex, normal, lightPos, colour, intensity, falloff, out);
  return out;
}

/**
 * `retailStaticPointLight` writing its three channels into `out` instead of returning a new array (allocation-free; the acgl2 cell bake calls it once per vertex
 * per light with reused scratch arrays). `retailStaticPointLight` is this function, so there is one copy of the equation. The vectors are any array-likes of three
 * numbers; `out` may be a Float64Array. Overwrites all three entries of `out` (zeros when the light does not reach the vertex).
 */
export function retailStaticPointLightInto(
  vertex: ArrayLike<number>, normal: ArrayLike<number>, lightPos: ArrayLike<number>, colour: ArrayLike<number>,
  intensity: number, falloff: number, out: { [i: number]: number },
): void {
  out[0] = 0; out[1] = 0; out[2] = 0;
  const dx = lightPos[0] - vertex[0], dy = lightPos[1] - vertex[1], dz = lightPos[2] - vertex[2];
  const d2 = dx * dx + dy * dy + dz * dz;
  const d = Math.sqrt(d2);
  const range = falloff * RETAIL_STATIC_LIGHT_FACTOR;
  if (!(d < range) || d <= 0) return;
  const twoLpr = 2 * RETAIL_LIGHT_POINT_RANGE;
  const wrap = ((normal[0] * dx + normal[1] * dy + normal[2] * dz) / d + (twoLpr - 1)) / twoLpr;
  if (!(wrap > 0)) return;
  const f = (1 - d / range) * intensity * wrap / (d2 > 1 ? d2 : 1);
  out[0] = Math.min(colour[0], f * colour[0]);
  out[1] = Math.min(colour[1], f * colour[1]);
  out[2] = Math.min(colour[2], f * colour[2]);
}

/**
 * BUG.ac1999-point-light-falloff — the 1999 client's point light @ 0x583330 for one light at one
 * vertex (light + 0x48 = intensity, + 0x4c = falloff, both the DAT LightInfo's verbatim: the
 * light record is copied field for field by 0x43f7b0; the viewer light's are SmartBox's
 * 0x62ffb8 / 0x62ffbc). `side` is the caller's ±1 (0x583090's argument: −1 for a polygon's back
 * copy), multiplying N·D:
 *
 *     D = light − vertex;  d = |D|
 *     if d < falloff:
 *       f = (0.5·d + side·N·D) × 0.6666667          (= d · (cos θ + 0.5) / 1.5)
 *       if f > 0:  I += intensity · f / (d² ≤ 1 ? d : d²·d)
 *
 * So intensity × (cos θ + 0.5) / 1.5 × (d > 1 ? 1/d² : 1): end of retail's calc_point_light wrap
 * and inverse square, without its (1 − d / range) window, with range = falloff (not × 1.3) and no
 * cap at the light's colour. Returns the scalar added to vertex + 0x44 (no colour: 'intensityOnly').
 */
export function ac1999PointLight(
  vertex: Rgb, normal: Rgb, lightPos: Rgb, intensity: number, falloff: number, side = 1,
): number {
  const dx = lightPos[0] - vertex[0], dy = lightPos[1] - vertex[1], dz = lightPos[2] - vertex[2];
  const d2 = dx * dx + dy * dy + dz * dz;
  const d = Math.sqrt(d2);
  if (!(d < falloff) || d <= 0) return 0;
  const f = (d * AC1999_POINT_WRAP_BIAS + side * (normal[0] * dx + normal[1] * dy + normal[2] * dz)) * AC1999_POINT_WRAP_SCALE;
  if (!(f > 0)) return 0;
  return intensity * (d2 <= 1 ? f / d : f / (d2 * d));
}

/**
 * JS mirror of the `cellobject` shader gate (`Render::minimize_object_lighting`
 * @ 0054d480): does a point light of `falloff` at `light` reach a part whose
 * drawing sphere is centred at `centre` with `radius` (already × object scale)?
 */
export function retailLightReachesPart(light: readonly number[], falloff: number, centre: readonly number[], radius: number): boolean {
  const dx = light[0] - centre[0], dy = light[1] - centre[1], dz = light[2] - centre[2];
  return dx * dx + dy * dy + dz * dz - (falloff + radius) * (falloff + radius) < RETAIL_F_EPSILON;
}

/** The JS mirror of RetailLighting's GLSL `acD3DAttenuation` (the value three.js's attenuation call is replaced with). */
export function retailD3DAttenuation(distance: number, range: number): number {
  return distance < range ? 1 / Math.max(distance, 0.01) : 0;
}
