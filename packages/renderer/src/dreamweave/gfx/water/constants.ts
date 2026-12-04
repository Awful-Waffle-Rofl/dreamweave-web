/**
 * Enhanced water: the plan's numbers (docs/superpowers/plans/2026-12-02-enhanced-water.md, sections 3.2-3.4 and 8), in
 * one place so the tracks agree. The look values (Fresnel, glint, foam band) are starting points the orchestrator tunes
 * with the owner after integration; the names are fixed.
 */

/** Field drain budget per frame, milliseconds (3.2). */
export const FIELD_DRAIN_BUDGET_MS = 1;
/** Shore distance is computed with this many vertices of margin from loaded neighbours (3.2). */
export const FIELD_MARGIN_VERTS = 4;

/** Low: the sky tint's strength, times Fresnel (3.3 L1; stronger turns the sea milky grey). */
export const WATER_L1_SKY_MIX = 0.2;
/** Medium: the Schlick Fresnel sky reflection's cap (3.3 L2). */
export const WATER_FRESNEL_MAX = 0.3;
/** Medium: how far the sky reflection takes on the water's own hue (0 = fog-grey sky, 1 = fully water-tinted). */
export const WATER_REFL_TINT = 0.6;
/**
 * Medium and High: the hue tint's strength on the REAL sky (water/skyCapture.ts's cube), in place of WATER_REFL_TINT,
 * weighted by dwWaSkyOn. The tint exists because the gradient inputs are fog greys; a real sky carries its own colour, and
 * tinting it 60% toward the water hue would flatten clouds and stars. A starting point (owner ruling 2026-12-03: first
 * renders at 0.2 with the Fresnel cap at 0.3), tuned on the noon and night captures.
 */
export const WATER_REFL_TINT_SKY = 0.2;
/** Medium: the sun glint exponent, pow(max(dot(r, L), 0), WATER_GLINT_POWER) (3.3 L2). */
export const WATER_GLINT_POWER = 200;
/**
 * Medium and High: the moon glint (owner ruling 2026-12-03, "moon sparkle"). One specular term per shown moon, beside the
 * sun glint, so night water has something bright to reflect. Measured on the EoL DATs (headless SkyboxRenderer over all 20
 * day groups): the two moons are shown only between t = 0.02 and 0.23 (Moon A 0x01001f67 window 0.04-0.21, peak elevation
 * 45 deg; Moon B 0x01001f6a window 0-0.23, peak 75 deg), with opacity 1 and luminosity 1 throughout (no day-group or phase
 * variation: the renderer exposes no phase, so none is used).
 *
 * The exponent. Lower than the sun's 200 (a 4.8 deg half-width lobe): at 60 the lobe's half-width is about 8.7 deg, close to
 * the +-12 deg the Medium ripples swing the reflected ray, so the sparkles join into a path toward the moon instead of a
 * few isolated pixels. A starting point, tuned on the night captures.
 */
export const WATER_MOON_GLINT_POWER = 60;
/**
 * The moon glint's peak, display units added before the clamp, per moon at full elevation. The moon is a white disc
 * (luminosity 1) but a far dimmer light than the sun, whose glint peaks near 0.75 at noon; 0.35 makes the path clearly
 * brighter than night water (about 0.15) without reaching the clamp on its own. A starting point.
 */
export const WATER_MOON_GLINT_SCALE = 0.35;
/**
 * The moon glint fades in over this rise of the moon direction's y (0 at the horizon, full at 0.2, about 11.5 deg up):
 * the same fade the sun glint uses (uniforms.ts writeWaterFrameUniforms), so a moon setting behind the horizon never
 * leaves a glint path with no moon above it.
 */
export const WATER_MOON_GLINT_FADE_Y = 0.2;

/** Medium: foam draws where the filtered water weight is within this band (3.3 L2). */
export const WATER_FOAM_BAND: readonly [number, number] = Object.freeze([0.35, 0.8]) as readonly [number, number];

/** High: the mirror target is this fraction of the drawing buffer on each axis, capped at WATER_MIRROR_MAX (3.4). */
export const WATER_MIRROR_SCALE = 0.5;
export const WATER_MIRROR_MAX: readonly [number, number] = Object.freeze([1280, 720]) as readonly [number, number];
/** High: the mirror target is freed this long after `watermirror` turns off, milliseconds (3.4). */
export const WATER_MIRROR_FREE_AFTER_MS = 5000;
/** High: the mirror renders only while the camera is above H by more than this, metres (3.4). */
export const WATER_MIRROR_MIN_CLEARANCE_M = 0.05;
/**
 * High: the mirror's oblique clip plane sits this far above H, metres. Land at exactly the water height lies ON an
 * unlifted plane (retail heights step 2 m, and a beach or a flat shore block often sits exactly on H), so float
 * rounding decided, per frame and per triangle, whether it was clipped: whole terrain triangles dropped in and out of
 * the image as the camera turned, and the water beside the shore flickered with them in square sections between the
 * mirror image and the sky and glints it replaces (owner, 2026-12-03). Lifted, that land is clipped every frame; land
 * one height step (2 m) up still reflects. The reflection itself stays about H.
 */
export const WATER_MIRROR_CLIP_LIFT_M = 0.05;
/** High: H scoring, cells / max(d, WATER_MIRROR_SCORE_MIN_D_M)^2 summed per height (3.4). */
export const WATER_MIRROR_SCORE_MIN_D_M = 48;
/** High: another height replaces the current H only when its score beats it by this factor (3.4). */
export const WATER_MIRROR_HYSTERESIS = 1.5;
/** High: render-CPU budget at river-noon, milliseconds (owner ruling, section 8). */
export const WATER_MIRROR_CPU_BUDGET_MS = 0.5;
