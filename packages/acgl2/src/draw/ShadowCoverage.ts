/**
 * Whole-object shadows (owner rule: an object's shadow is ALL or NOTHING, never a part). The caster pass asks `shadowWholeInMap` once per caster part, with the part's OBJECT sphere (the object's origin and
 * the radius that holds every one of its parts, `World.objRad`), so every part of one object gets the same answer: the object is drawn into the map in full, or not at all. There is no receiver-side fade
 * and no hard cut through a shadow: the map's edge only ever meets ground no included caster shadows.
 *
 * The test is on the map matrix alone (world -> [0,1]^3, the fit's `map`; everything below is read off it, nothing allocates): the object's shadow volume is the capsule from the object sphere, swept along the
 * light away from the sun far enough to reach the ground from the object's top (`(H + SHADOW_COVER_SLACK_M) / sunY` metres, H the object's height above its origin, which is its base, plus slack for
 * the slope of the ground it falls on). The object is whole in the map when that capsule lies inside the map's lateral extent less `SHADOW_COVER_MARGIN` (the receiver's PCF tap and normal offset reach a texel
 * or two past a shadow's edge) and inside its depth range. A low sun makes the capsule long, so at a low sun the largest buildings drop out whole rather than casting a clipped shadow.
 */

/** The share of the map's side kept clear at each edge (a shadow's soft edge, the normal offset). */
export const SHADOW_COVER_MARGIN = 0.03;
/** Metres added to the object's radius when the shadow's reach along the light is worked out (the slope of the ground the shadow falls on). */
export const SHADOW_COVER_SLACK_M = 2;
/** The lowest sun height (y of the unit direction) the reach is worked out with: below it the reach is capped (the strength has faded out there anyway). */
export const SHADOW_COVER_MIN_SUN_Y = 0.05;

/**
 * Whether the shadow volume of the object lies wholly inside the map `m` (world -> [0,1]^3, column-major). The object is the sphere (`ox`, `oy`, `oz`, `radius`) about its origin; `height` is how high its top stands above
 * the origin (default: the radius), which sets how far along the light its shadow reaches.
 */
export function shadowWholeInMap(m: ArrayLike<number>, ox: number, oy: number, oz: number, radius: number, height: number = radius): boolean {
  const ku = Math.sqrt(m[0] * m[0] + m[4] * m[4] + m[8] * m[8]), kw = Math.sqrt(m[2] * m[2] + m[6] * m[6] + m[10] * m[10]);
  if (!(ku > 0) || !(kw > 0)) return false;
  const sx = -m[2] / kw, sy = -m[6] / kw, sz = -m[10] / kw; // unit direction toward the sun
  const len = (height + SHADOW_COVER_SLACK_M) / Math.max(sy, SHADOW_COVER_MIN_SUN_Y);
  const ru = radius * ku, rw = radius * kw, lo = SHADOW_COVER_MARGIN, hi = 1 - SHADOW_COVER_MARGIN;
  // The two ends of the capsule's axis: the sphere's centre and the same point carried `len` along the light, away from the sun.
  const u0 = m[0] * ox + m[4] * oy + m[8] * oz + m[12], v0 = m[1] * ox + m[5] * oy + m[9] * oz + m[13], w0 = m[2] * ox + m[6] * oy + m[10] * oz + m[14];
  const du = -(m[0] * sx + m[4] * sy + m[8] * sz) * len, dv = -(m[1] * sx + m[5] * sy + m[9] * sz) * len, dw = -(m[2] * sx + m[6] * sy + m[10] * sz) * len;
  const u1 = u0 + du, v1 = v0 + dv, w1 = w0 + dw;
  if (u0 - ru < lo || u0 + ru > hi || u1 - ru < lo || u1 + ru > hi) return false;
  if (v0 - ru < lo || v0 + ru > hi || v1 - ru < lo || v1 + ru > hi) return false;
  // Depth: w grows away from the sun. The sphere's sunward side bounds the capsule's start; its end is where the shadow meets the ground, so the slack stands in for that last stretch (the end sphere's far half is
  // underground and holds nothing: counting it excluded a 19 m house 35 m away whose shadow sat well inside the map, measured live 2026-12-21).
  return Math.min(w0, w1) - rw >= 0 && Math.max(w0, w1) + SHADOW_COVER_SLACK_M * kw <= 1;
}
