/**
 * Whole-object shadows (owner rule: an object's shadow is ALL or NOTHING, never a part). The caster pass asks `shadowWholeInMap` once per caster part, with the part's OBJECT sphere (the object's origin and
 * the radius that holds every one of its parts, `World.objRad`), so every part of one object gets the same answer: the object is drawn into the map in full, or not at all. There is no receiver-side fade
 * and no hard cut through a shadow: the map's edge only ever meets ground no included caster shadows.
 *
 * The test is on the map matrix alone (world -> [0,1]^3, the fit's `map`; everything below is read off it, nothing allocates). The map's terms are worked out ONCE per build into a `Float64Array` (`shadowCoverPrepare`); the per-part test (`shadowWholeIn`) takes the world's arrays and a row index, never a boxed number: a double argument to a function V8 does not inline is a heap number per call (measured: 5 doubles, about 80 B a call, per caster part, twice a frame): the object's shadow volume is the capsule from the object sphere, swept along the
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
 * The character-anchored caster rule (distance rule P8; `ShadowPass.build` with a frame that carries `anchorChar`): an object casts when it is ON SCREEN (its bounds, or the shadow it throws, meet the camera frustum) and its
 * bounds are within `SHADOW_CASTER_IN_M` of the CHARACTER; once in it stays in until `SHADOW_CASTER_OUT_M` (a 5 m band, so a character jittering on the line does not flip a shadow). The map is fitted to the same region
 * (world-geom `charRegionSphere`, out to the OUT distance), so no containment test is needed or used there: whether an on-screen object casts never depends on where the map happens to sit.
 * world-geom keeps the same numbers as `SH_REACH_M` and `SH_REACH_M + SH_CASTER_BAND_M`; a test pins them equal.
 */
export const SHADOW_CASTER_IN_M = 64;
export const SHADOW_CASTER_OUT_M = 69;
/**
 * Big objects cast whole or not at all. The anchored rule has no map-containment test, so a caster near the out distance can throw a shadow onto ground the map (fitted to the view within OUT of the character) does
 * not hold, and that shadow would be cut at the map's edge. Small casters hardly ever lose anything (a shadow tip a few texels long); a big one loses a real share of its footprint (measured in review on flat ground: radius 10 m at a
 * nearest point of 64 m loses about 1% of its footprint in 8% of placements, radius 20 m about 11% in 46%). So an object whose bounding radius is at least this many metres is decided by its FARTHEST point instead of its nearest:
 * it comes in when its whole sphere lies within SHADOW_CASTER_OUT_M of the character, and goes out only when the farthest point is past OUT plus the same 5 m band. The decision is still a function of the character's distance
 * alone, so it does not depend on the yaw. The pre-P8 rule already required the whole object's shadow to fit the map, so this does not take a shadow away that the rule before it kept. This is the single constant to change if
 * the owner picks another cut (set it huge to treat every object by its nearest point, 0 to hold every object whole).
 */
export const SHADOW_CASTER_BIG_RADIUS_M = 8;

/** Length of the prepared-terms array `shadowCoverPrepare` fills. */
export const SHADOW_COVER_TERMS = 20;
// Layout of the prepared terms: the map's rows u, v, w (4 each, the matrix's row r is m[r], m[4 + r], m[8 + r], m[12 + r]), the two axis scales, the light's step per metre in map space, and 1 / sun height.
const U0 = 0, V0 = 4, W0 = 8, KU = 12, KW = 13, DU = 14, DV = 15, DW = 16, INV_SUN = 17, OK = 18;

/** Fill `c` (`SHADOW_COVER_TERMS` long) with the terms `shadowWholeIn` needs from the map `m` (world -> [0,1]^3, column-major). Allocates nothing. */
export function shadowCoverPrepare(m: ArrayLike<number>, c: Float64Array): void {
  for (let r = 0; r < 3; r++) { c[U0 + r] = m[r * 4]; c[V0 + r] = m[1 + r * 4]; c[W0 + r] = m[2 + r * 4]; }
  c[U0 + 3] = m[12]; c[V0 + 3] = m[13]; c[W0 + 3] = m[14];
  const ku = Math.sqrt(m[0] * m[0] + m[4] * m[4] + m[8] * m[8]), kw = Math.sqrt(m[2] * m[2] + m[6] * m[6] + m[10] * m[10]);
  c[KU] = ku; c[KW] = kw;
  if (!(ku > 0) || !(kw > 0)) { c[OK] = 0; return; }
  const sx = -m[2] / kw, sy = -m[6] / kw, sz = -m[10] / kw; // unit direction toward the sun
  c[DU] = -(m[0] * sx + m[4] * sy + m[8] * sz); c[DV] = -(m[1] * sx + m[5] * sy + m[9] * sz); c[DW] = -(m[2] * sx + m[6] * sy + m[10] * sz); // the map-space step of one metre along the light, away from the sun
  c[INV_SUN] = 1 / Math.max(sy, SHADOW_COVER_MIN_SUN_Y);
  c[OK] = 1;
}

/**
 * Whether the shadow volume of row `i` lies wholly inside the prepared map `c`. The object is the sphere about (`X[i]`, `Y[i]`, `Z[i]`) of radius `R[i]`; `H[i]` is how high its top stands above that origin (0 or less: the radius),
 * which sets how far along the light its shadow reaches. Allocates nothing: every argument is an array, an object or a small integer.
 */
export function shadowWholeIn(c: Float64Array, X: ArrayLike<number>, Y: ArrayLike<number>, Z: ArrayLike<number>, R: ArrayLike<number>, H: ArrayLike<number>, i: number): boolean {
  if (c[OK] === 0) return false;
  const radius = R[i], h = H[i] > 0 ? H[i] : radius;
  const ox = X[i], oy = Y[i], oz = Z[i];
  const ku = c[KU], kw = c[KW];
  const len = (h + SHADOW_COVER_SLACK_M) * c[INV_SUN];
  const ru = radius * ku, rw = radius * kw, lo = SHADOW_COVER_MARGIN, hi = 1 - SHADOW_COVER_MARGIN;
  // The two ends of the capsule's axis: the sphere's centre and the same point carried `len` along the light, away from the sun.
  const u0 = c[U0] * ox + c[U0 + 1] * oy + c[U0 + 2] * oz + c[U0 + 3], v0 = c[V0] * ox + c[V0 + 1] * oy + c[V0 + 2] * oz + c[V0 + 3], w0 = c[W0] * ox + c[W0 + 1] * oy + c[W0 + 2] * oz + c[W0 + 3];
  const u1 = u0 + c[DU] * len, v1 = v0 + c[DV] * len, w1 = w0 + c[DW] * len;
  if (u0 - ru < lo || u0 + ru > hi || u1 - ru < lo || u1 + ru > hi) return false;
  if (v0 - ru < lo || v0 + ru > hi || v1 - ru < lo || v1 + ru > hi) return false;
  // Depth: w grows away from the sun. The sphere's sunward side bounds the capsule's start; its end is where the shadow meets the ground, so the slack stands in for that last stretch (the end sphere's far half is
  // underground and holds nothing: counting it excluded a 19 m house 35 m away whose shadow sat well inside the map, measured live 2026-12-21).
  return Math.min(w0, w1) - rw >= 0 && Math.max(w0, w1) + SHADOW_COVER_SLACK_M * kw <= 1;
}

const SCRATCH_TERMS = new Float64Array(SHADOW_COVER_TERMS);
const SCRATCH_ROW = [new Float64Array(1), new Float64Array(1), new Float64Array(1), new Float64Array(1), new Float64Array(1)];

/**
 * One object, loose numbers (tests and tools; the pass itself uses `shadowCoverPrepare` once and `shadowWholeIn` per row): whether the sphere (`ox`, `oy`, `oz`, `radius`, its top `height` above the origin; default the radius)
 * has its whole shadow volume inside the map `m`. Not for a per-part loop: its numeric arguments are boxed.
 */
export function shadowWholeInMap(m: ArrayLike<number>, ox: number, oy: number, oz: number, radius: number, height: number = radius): boolean {
  shadowCoverPrepare(m, SCRATCH_TERMS);
  const r = SCRATCH_ROW;
  r[0][0] = ox; r[1][0] = oy; r[2][0] = oz; r[3][0] = radius; r[4][0] = height;
  return shadowWholeIn(SCRATCH_TERMS, r[0], r[1], r[2], r[3], r[4], 0);
}
