/**
 * The near sun-shadow cascade's fit, three-free (the port of the host's old gfx/shadows/cascade.ts and the fit half of pass.ts, which drew three's own shadow map).
 *
 * acgl2 draws its own near-cascade depth map (packages/acgl2/src/draw/ShadowPass.ts); the host only has to say WHERE the map sits. That is pure math on what the frame already has:
 * the view and projection of the FrameInput (f64 view with the CORE.18 mirror in it, plain perspective projection: dreamweave/acgl2/frameInput.ts), the camera position and
 * the sun direction. Nothing here knows three.
 *
 * - The cascade bounds a slice of the view frustum (view depth camera.near .. the reach, SH_REACH_M by default) with a sphere. Its radius depends only on the lens, so the map's world extent never
 *   changes as the camera turns. That is the camera-anchored fit, and it is still what a frame without a distance anchor (Map View, before login) gets.
 * - With the distance anchor on (`fit`'s `char` argument: the character's position), the cascade bounds instead the part of the view frustum that lies within the reach PLUS the caster band
 *   (SH_REACH_M + SH_CASTER_BAND_M) of the CHARACTER (`charRegionSphere`): the map covers exactly the on-screen ground a caster within the band can shadow. The chase camera sits on a boom up to 10 m
 *   behind the character, so the camera-based slice reached only ~54 m past the character and moved with the boom; the character-based region does not. Its radius depends on the lens and on where
 *   the character sits in the view (the boom), not on the yaw, and is rounded up to SH_REGION_STEP_M so a pitch wobble does not change the texel every frame.
 * - The light basis depends only on the HELD sun direction: the sun as it was when it last left the held direction by more than `sunStepDeg` (shipped 0,
 *   SH_SUN_STEP_DEFAULT_DEG: it follows every frame, so the shadows move continuously). The sphere centre is projected into the basis and snapped to whole texels, so a fixed world point keeps its fractional texel position as the
 *   camera moves: shadow edges do not shimmer. The texel grid is anchored at a world point near the view (held until the camera is SH_GRID_ANCHOR_M from it): a turn of the basis then moves a
 *   point's place in its texel by (its distance from the anchor) x (the angle), a small fraction of a texel, instead of by its distance from the world origin (kilometres: a random phase at
 *   every turn). The basis' up is world +Z (north), which the sun's east-west path never passes through, so no basis switch happens at the zenith.
 * - `sunStepDeg` below 0 is the earlier rule (SH_LEGACY_FIT): the sun snapped to SH_SUN_STEP_DEG in azimuth and elevation, rebuilt only past SH_SUN_KEY_HYSTERESIS_DEG (a visible jump of
 *   about half a degree every 9 s of play), an unanchored grid and up = world +Y.
 * - The map matrix is what three's DirectionalLightShadow.matrix was: world -> [0,1]^3, the ortho projection of the light's camera (looking from `eye` toward `center`, up = the basis'
 *   `u`, near 0, far `depthRange`) with the 0.5 bias folded in. Depth included, so `clip = 2 * map.xyz - 1` is the light's clip space (acgl2 ShadowPass.build).
 *
 * Everything writes into preallocated Float64Arrays: no per-frame allocation.
 */
import type { ShadowRecord } from './records/shadow.js';

/** The view depth (m) the map covered before the shadow-distance change (the near cascade of the three era: its far cascade was dropped in the acgl2 port). Kept as the legacy fit (`SH_LEGACY_FIT`) the goldens and the live A/B pin. */
export const SH_NEAR_SPLIT_M = 18;
/** View depth (m) where the old far cascade ended: the cap on any reach (and on the camera's far plane). */
export const SH_FAR_END_M = 120;
/**
 * The shadow reach: the view depth (m) out to which the map holds a whole frustum slice (the slice's bounding sphere is the map, so a receiver on the view axis is still covered well past this
 * depth, and one at the screen corner exactly out to it). A building's shadow is whole wherever the building and the ground it falls on are inside the sphere.
 */
export const SH_REACH_M = 64;
/**
 * The caster band (m): a sun-shadow caster comes in at SH_REACH_M from the CHARACTER and goes out only SH_CASTER_BAND_M further (the owner's "chunky" rule, 5 m for shadow casters), and the anchored
 * fit covers the frustum out to SH_REACH_M + SH_CASTER_BAND_M so every caster that is in has its on-screen ground inside the map. acgl2 keeps the same two numbers (`SHADOW_CASTER_IN_M` / `_OUT_M`, draw/ShadowCoverage.ts);
 * a test pins them equal.
 */
export const SH_CASTER_BAND_M = 5;
/** The anchored fit rounds its sphere radius up to a multiple of this (m), so a small change of pitch or boom does not change the texel (and re-snap the map) every frame. */
export const SH_REGION_STEP_M = 0.5;
/** Added to the anchored fit's radius (m) for the sampling of the region's far surface (13 x 13 rays, about 8 degrees apart: the sphere through the samples is short of the true one by well under this). */
export const SH_REGION_SLACK_M = 0.5;
/** The floor of how far (m) the depth range reaches toward the sun beyond the sphere, so tall casters outside the slice still cast. */
export const SH_PULLBACK_M = 150;
/** The tallest caster (m) whose shadow must reach the map from beyond the pullback floor: a building at a low sun casts `height / sunY` metres along the light, so the pullback grows as the sun sinks. */
export const SH_CASTER_HEIGHT_M = 40;
/** The pullback never exceeds this (m): the depth range stays a few hundred metres, well inside a 24-bit depth map's resolution. */
export const SH_PULLBACK_MAX_M = 400;
/** The map's side in texels (the near map's default; the host can change it per page, `shadowMapSize`). */
export const SH_NEAR_MAP_SIZE = 4096;
/** The shadow basis follows the sun in steps of this many degrees (azimuth and elevation), so edges do not crawl. */
export const SH_SUN_STEP_DEG = 0.25;
/** The basis keeps its quantized sun until the sun has moved this far (degrees) from it, so a sun on a step boundary does not flip the basis frame after frame. */
export const SH_SUN_KEY_HYSTERESIS_DEG = 0.4;

/**
 * How far (degrees) the sun may leave the held direction before the basis follows it (the shipped `sunStepDeg`): 0, every frame. Measured live with the soft filter on and the camera fixed (15 s of
 * play, a 640 x 400 crop): following every frame changes about 800 pixels a frame, none strongly; a 0.02 degree hold jumps about 11,000 pixels every ninth frame, and the earlier half-degree steps
 * up to 65,000 at once.
 */
export const SH_SUN_STEP_DEFAULT_DEG = 0;
/**
 * The texel grid's world anchor is held until the camera is this far (m) from it (walking, or a long boom swung round), then re-seated by a WHOLE number of texels along the map's two axes, so
 * the grid lines, and every fixed point's place in its texel, are the same before and after.
 */
export const SH_GRID_ANCHOR_M = 32;
/** The soft filter's penumbra widths (m, fully lit to fully shadowed) by strength: `shadowSoft` 0 (one hardware tap), 1 (4 taps), 2 (9 taps). */
export const SH_SOFT_WIDTHS_M: readonly number[] = [0, 0.08, 0.14];
/** The shipped `shadowSoft` strength. */
export const SH_SOFT_DEFAULT = 2;
/** The filter's tent half width in texels is kept in this range (the lower: about one hardware tap; the upper: what 3 taps per axis cover). */
export const SH_SOFT_MIN_TEXELS = 0.5;
export const SH_SOFT_MAX_TEXELS = 2.5;
/**
 * The extra normal offset and depth bias per texel of half width above the single tap's, as a share of the single tap's own: 0, none. Each tap already compares against the receiver's own plane,
 * and close frames of feet in the open, a torch post and a low-sun slope showed no acne at 0, 0.1 or 0.25; 0 keeps the single tap's contact distance (the `shadowSoftBias` debug value raises it).
 */
export const SH_SOFT_BIAS_PER_TEXEL = 0;
/** The steepest receiver (depth per metre across the map) the soft filter's plane bias follows. */
export const SH_SOFT_MAX_SLOPE = 6;

/** The soft filter's tent half width in texels for a penumbra `widthM` metres wide on a map whose texel is `texelM`: 0 when the width is 0 (one hardware tap). */
export function shadowSoftTexels(widthM: number, texelM: number): number {
  if (!(widthM > 0) || !(texelM > 0)) return 0;
  return Math.max(SH_SOFT_MIN_TEXELS, Math.min(SH_SOFT_MAX_TEXELS, widthM / (2 * texelM)));
}

/** How dark a fully shadowed surface's direct (sun) share gets: 0.72 removes 72% of it. */
export const SH_STRENGTH = 0.72;
/** The dusk fade: strength ramps with the sun's elevation (the y of its unit direction) over this range. */
export const SH_SUN_Y_FADE: readonly [number, number] = [0.02, 0.15];
/** The dusk fade while the sun is aimed at the disc (dreamweave/gfx/shadows/sunAim.ts): sin 5 deg to sin 15 deg of the disc's elevation. */
export const SH_AIM_Y_FADE: readonly [number, number] = [Math.sin((5 * Math.PI) / 180), Math.sin((15 * Math.PI) / 180)];
/** A strength below this counts as off (no map at all): the last minutes of dusk are not worth a caster pass. */
export const SH_STRENGTH_FLOOR = 0.04;
/** Sun intensity (DAT dir_bright) at and above which the strength is full. */
export const SH_FULL_INTENSITY = 0.75;

/** The receiver's normal offset toward the sun, in texels of the cascade. */
export const SH_NORMAL_OFFSET_TEXELS = 1.5;
/** The receiver's constant depth bias (m along the sun direction). */
export const SH_DEPTH_BIAS_M = 0.03;
/** The texel (m) `SH_DEPTH_BIAS_M` was tuned for: the legacy fit's 2 * 21 m / 2048. A fit with a larger texel scales the bias by texel / this. */
export const SH_BIAS_REF_TEXEL_M = 0.0205;

/** A frustum slice's bounding sphere: its centre lies on the view axis `centerDepth` ahead of the camera. */
export interface SliceSphere { centerDepth: number; radius: number }

/**
 * The smallest sphere holding the frustum slice between view depths `near` and `far` (a symmetric perspective frustum). A corner at depth z lies z*k from the view axis, with
 * `k2` = k^2 = tan^2(fov/2) * (1 + aspect^2) (= 1/p5^2 + 1/p0^2 for a projection with elements p0 and p5). The centre equidistant from both caps' corners is
 * c = (n + f)(1 + k^2) / 2; past the far cap it clamps to the far cap's centre, whose corner circle then holds the near cap too. Written to `out`.
 */
export function sliceSphere(k2: number, near: number, far: number, out: SliceSphere): SliceSphere {
  let c = ((near + far) * (1 + k2)) / 2;
  if (c > far) c = far;
  const df = far - c;
  out.centerDepth = c;
  out.radius = Math.sqrt(df * df + far * far * k2);
  return out;
}

/**
 * The sun direction (unit, toward the sun) snapped to `stepDeg` in azimuth and elevation (x east, y up, z north). Written to `out`. Returns the step pair as one number (the
 * basis changes when it does; no string per frame), or -1 for a zero vector (out is straight up).
 */
export function quantizeSunDir(x: number, y: number, z: number, stepDeg: number, out: { [i: number]: number }): number {
  const len = Math.sqrt(x * x + y * y + z * z);
  if (!(len > 0)) { out[0] = 0; out[1] = 1; out[2] = 0; return -1; }
  const yy = Math.max(-1, Math.min(1, y / len));
  const step = (stepDeg * Math.PI) / 180;
  const ei = Math.round(Math.asin(yy) / step);
  const ai = Math.round(Math.atan2(x, z) / step);
  const el = ei * step, az = ai * step;
  const c = Math.cos(el);
  out[0] = Math.sin(az) * c; out[1] = Math.sin(el); out[2] = Math.cos(az) * c;
  // |ai| and |ei| stay far below 2^20 for any step >= 0.001 degrees: the pair packs into one exact integer.
  return (ai + 0x100000) * 0x200000 + (ei + 0x100000);
}

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * How far (m) the depth range reaches toward the sun beyond the sphere at a sun of height `sunY` (the y of its unit direction): the floor `SH_PULLBACK_M`, or the length along the light of
 * a `casterHeightM` caster's shadow when that is longer (`casterHeightM / sunY`), up to `SH_PULLBACK_MAX_M`. `casterHeightM` 0 is the legacy fixed pullback.
 */
export function shadowPullback(sunY: number, casterHeightM: number): number {
  if (!(casterHeightM > 0)) return SH_PULLBACK_M;
  const reach = casterHeightM / Math.max(sunY, 0.01);
  return Math.min(SH_PULLBACK_MAX_M, Math.max(SH_PULLBACK_M, reach));
}

/** What `charRegionSphere` reads (`rangeM`, `farDepth`) and writes (`centerDepth`, `radius`). */
export interface RegionQuery { rangeM: number; farDepth: number; centerDepth: number; radius: number }

const REGION_GRID = 13;
const REGION_PTS = new Float64Array(3 * (REGION_GRID * REGION_GRID + 1));

/**
 * The bounding sphere (centre on the view axis, `centerDepth` ahead of the camera) of the part of the view frustum that lies within `io.rangeM` of the character, out to view depth `io.farDepth`. Written to
 * `io.centerDepth` and `io.radius` (the numbers travel in one object, so none is boxed across the call); false (and `io` untouched) when the frustum holds none of that ball.
 *
 * The region is the cone of the view from the camera, cut by the ball around the character: seen from the camera apex it is star-shaped, so its boundary is the apex plus, for every ray of the view, the
 * point where the ray leaves the ball (or reaches `farDepth`). 13 x 13 rays across the view stand for the surface; the smallest axis-centred sphere holding those points is found by ternary search (the
 * largest distance to a point is convex in the centre's depth), and the radius is rounded up with a slack for the gaps between rays. Everything is in the camera's own frame (the character as seen from
 * the camera: `view` is orthonormal, its mirror only flips the lateral axis), so the answer depends on the lens and on the character's place in the view, never on where in the world the camera is or which way it turns about the vertical.
 * The radius therefore depends on the boom (the character's distance in front of the camera), in `SH_REGION_STEP_M` (0.5 m) steps: a longer boom lengthens the region, a longer region needs a larger sphere.
 */
export function charRegionSphere(view: ArrayLike<number>, proj: ArrayLike<number>, pos: ArrayLike<number>, char: ArrayLike<number>, io: RegionQuery): boolean {
  const rangeM = io.rangeM, farDepth = io.farDepth;
  const p0 = proj[0], p5 = proj[5];
  if (!(p0 !== 0 && p5 !== 0) || !Number.isFinite(p0) || !Number.isFinite(p5) || !(rangeM > 0) || !(farDepth > 0)) return false;
  const tx = 1 / Math.abs(p0), ty = 1 / Math.abs(p5);
  const wx = char[0] - pos[0], wy = char[1] - pos[1], wz = char[2] - pos[2];
  // The character in the camera's frame: x along row 0, y along row 1, z along the forward (minus row 2); each row is a unit vector for the host's view.
  const l0 = Math.sqrt(view[0] * view[0] + view[4] * view[4] + view[8] * view[8]) || 1;
  const l1 = Math.sqrt(view[1] * view[1] + view[5] * view[5] + view[9] * view[9]) || 1;
  const l2 = Math.sqrt(view[2] * view[2] + view[6] * view[6] + view[10] * view[10]) || 1;
  const qx = (view[0] * wx + view[4] * wy + view[8] * wz) / l0;
  const qy = (view[1] * wx + view[5] * wy + view[9] * wz) / l1;
  const qz = -(view[2] * wx + view[6] * wy + view[10] * wz) / l2;
  const qq = qx * qx + qy * qy + qz * qz, rr = rangeM * rangeM;
  const P = REGION_PTS;
  let n = 1; // the apex (the camera) is the first point: P[0..2] = 0
  P[0] = 0; P[1] = 0; P[2] = 0;
  for (let i = 0; i < REGION_GRID; i++) {
    const sx = (-1 + (2 * i) / (REGION_GRID - 1)) * tx;
    for (let j = 0; j < REGION_GRID; j++) {
      const sy = (-1 + (2 * j) / (REGION_GRID - 1)) * ty;
      const inv = 1 / Math.sqrt(sx * sx + sy * sy + 1);
      const ux = sx * inv, uy = sy * inv, uz = inv;
      const b = ux * qx + uy * qy + uz * qz;
      const disc = b * b - qq + rr;
      if (!(disc >= 0)) continue; // this ray misses the ball
      let t = b + Math.sqrt(disc);
      if (!(t > 0)) continue; // the ball is behind this ray
      if (t * uz > farDepth) t = farDepth / uz;
      P[n * 3] = ux * t; P[n * 3 + 1] = uy * t; P[n * 3 + 2] = uz * t;
      n++;
    }
  }
  if (n < 2) return false;
  // The farthest point from the axis point at depth c, squared: max over points of (x^2 + y^2) + (z - c)^2.
  let lo = 0, hi = farDepth;
  for (let it = 0; it < 40; it++) {
    const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3;
    let g1 = 0, g2 = 0;
    for (let k = 0; k < n; k++) {
      const r2 = P[k * 3] * P[k * 3] + P[k * 3 + 1] * P[k * 3 + 1], z = P[k * 3 + 2];
      const a = r2 + (z - m1) * (z - m1), c = r2 + (z - m2) * (z - m2);
      if (a > g1) g1 = a;
      if (c > g2) g2 = c;
    }
    if (g1 < g2) hi = m2; else lo = m1;
  }
  const c = (lo + hi) / 2;
  let g = 0;
  for (let k = 0; k < n; k++) {
    const d = P[k * 3] * P[k * 3] + P[k * 3 + 1] * P[k * 3 + 1] + (P[k * 3 + 2] - c) * (P[k * 3 + 2] - c);
    if (d > g) g = d;
  }
  io.centerDepth = c;
  io.radius = Math.ceil((Math.sqrt(g) + SH_REGION_SLACK_M) / SH_REGION_STEP_M) * SH_REGION_STEP_M;
  return true;
}

/** What a fit is made of: the map's side in texels, the reach in view depth (m) and the caster height that sets the pullback. */
export interface CascadeFitOptions {
  size: number;
  reachM: number;
  casterHeightM: number;
  /** Whole-object shadows (acgl2 `draw/ShadowCoverage.ts`): a caster is drawn only when its whole object's shadow fits the map. False is the legacy per-part box test (a shadow can end at the map's edge). */
  wholeObjects: boolean;
  /** Scale the depth bias with the texel (`SH_DEPTH_BIAS_M` is for a `SH_BIAS_REF_TEXEL_M` texel): a coarser texel needs a larger bias or the sloped ground shows acne. False keeps the legacy constant bias. */
  texelBias: boolean;
  /** How far (degrees) the sun leaves the held direction before the basis follows; 0 = every frame; below 0 = the earlier stepped rule (see the header). */
  sunStepDeg: number;
  /** The soft receiver filter's penumbra width (m); 0 = one hardware tap. */
  softM: number;
}
/** The fit before the shadow-distance change: an 18 m slice in a 2048 map, a fixed 150 m pullback. The live A/B's old arm and what the goldens were computed from. */
export const SH_LEGACY_FIT: Readonly<CascadeFitOptions> = { size: 2048, reachM: SH_NEAR_SPLIT_M, casterHeightM: 0, wholeObjects: false, texelBias: false, sunStepDeg: -1, softM: 0 };
/** The shipped fit. */
export const SH_DEFAULT_FIT: Readonly<CascadeFitOptions> = { size: SH_NEAR_MAP_SIZE, reachM: SH_REACH_M, casterHeightM: SH_CASTER_HEIGHT_M, wholeObjects: true, texelBias: true, sunStepDeg: SH_SUN_STEP_DEFAULT_DEG, softM: SH_SOFT_WIDTHS_M[SH_SOFT_DEFAULT] };

/**
 * The shadow strength: SH_STRENGTH, faded in with the sun's elevation (`sunY`, the y of its unit direction) and its intensity. 0 at night, and 0 below SH_STRENGTH_FLOOR
 * (the gate is then off: no caster pass for an invisible shadow).
 */
export function shadowStrength(sunY: number, intensity: number, band: readonly [number, number] = SH_SUN_Y_FADE): number {
  if (!(intensity > 0)) return 0;
  const s = SH_STRENGTH * smoothstep(band[0], band[1], sunY) * Math.min(1, intensity / SH_FULL_INTENSITY);
  return s < SH_STRENGTH_FLOOR ? 0 : s;
}

/** Whether shadows run this frame: the effect is on, the viewer is outdoors, and the strength is above 0. */
export function shadowsActive(effectOn: boolean, sealedInterior: boolean, strength: number): boolean {
  return effectOn && !sealedInterior && strength > 0;
}

/** The lens the fit reads off a projection matrix (column-major; the mirror's sign on element 0 does not matter): the squared corner slope and the near and far planes. */
export interface ProjLens { k2: number; near: number; far: number }

/**
 * `proj` (a perspective projection: elements 0 = 1/(aspect*tan), 5 = 1/tan, 10 = -(f+n)/(f-n), 14 = -2fn/(f-n)) as the lens `sliceSphere` wants. An infinite far plane reads as
 * Infinity. False (and `out` untouched) for a matrix that is not a usable perspective projection.
 */
export function readProjLens(proj: ArrayLike<number>, out: ProjLens): boolean {
  const p0 = proj[0], p5 = proj[5], p10 = proj[10], p14 = proj[14];
  if (!(p0 !== 0 && p5 !== 0) || !Number.isFinite(p0) || !Number.isFinite(p5)) return false;
  const near = p14 / (p10 - 1);
  if (!(near > 0)) return false;
  const d = p10 + 1;
  let far = d === 0 ? Infinity : p14 / d;
  if (!(far > near)) far = Infinity;
  out.k2 = 1 / (p5 * p5) + 1 / (p0 * p0);
  out.near = near; out.far = far;
  return true;
}

/**
 * One frame's near cascade. Holds what survives from frame to frame (the quantized sun and its basis) and what this frame's fit produced; `publishVolume` and `publishMap`
 * copy it into a ShadowRecord.
 */
export class NearCascadeFit {
  /** The held sun direction the basis is built from. */
  readonly sunQ = new Float64Array([0, 1, 0]);
  /** The held direction's key (NaN until the first fit): the quantized step pair under the earlier rule, else the count of follows. */
  sunKey = Number.NaN;
  /** How many times the quantized sun key changed. */
  sunKeyChanges = 0;
  /** The light basis: `z` toward the sun, `u` the shadow camera's up, `r` = u x z. */
  readonly r = new Float64Array(3);
  readonly u = new Float64Array(3);
  readonly z = new Float64Array(3);
  /** The snapped sphere centre (world) and the shadow camera's position (the centre moved toward the sun by half-extent + pullback). */
  readonly center = new Float64Array(3);
  readonly eye = new Float64Array(3);
  radius = 0;
  /** World size of one texel (2 * radius / size). */
  texel = 0;
  /** The shadow camera's depth range (near 0): 2 * half-extent + pullback. */
  depthRange = 0;
  /** How far (m) the depth range reaches toward the sun beyond the sphere in this fit (`shadowPullback` of the quantized sun). */
  pullback = SH_PULLBACK_M;
  /** The view depth (m) the map covers and the caster height behind the pullback; both may change between frames (the host's debug values), the map then re-fits at once. */
  reachM: number;
  casterHeightM: number;
  /** Whether the pass draws only casters whose whole object's shadow fits the map (`CascadeFitOptions.wholeObjects`). */
  wholeObjects: boolean;
  /** Whether the depth bias follows the texel (`CascadeFitOptions.texelBias`). */
  texelBias: boolean;
  /** `CascadeFitOptions.sunStepDeg` and `.softM`; both may change between frames (the host's debug values). */
  sunStepDeg: number;
  softM: number;
  /** The soft filter's extra bias and normal offset per texel of half width (`SH_SOFT_BIAS_PER_TEXEL`; the host's `shadowSoftBias` debug value changes it). */
  softBiasPerTexel = SH_SOFT_BIAS_PER_TEXEL;
  /** The texel grid's world anchor (smooth rule). */
  readonly anchor = new Float64Array([Number.NaN, 0, 0]);
  /** Whether the basis in force was built under the earlier stepped rule. */
  private legacyBasis = false;
  /** The largest map side the GPU could give (acgl2 reports it when it fell back from `size`): 0 = no limit. The fit then works at `min(size, sizeCap)`, texel snap and bias included. */
  sizeCap = 0;
  /** The slice sphere's view depth. */
  centerDepth = 0;
  /** Whether the last fit was the character-anchored one (`fit` was given a character position and it held part of the view). */
  anchored = false;
  /** World -> [0,1]^3 (column-major). */
  readonly map = new Float64Array(16);
  private readonly lens: ProjLens = { k2: 0, near: 0, far: 0 };
  private readonly sphere: SliceSphere = { centerDepth: 0, radius: 0 };
  private readonly region: RegionQuery = { rangeM: 0, farDepth: 0, centerDepth: 0, radius: 0 };
  private readonly fwd = new Float64Array(3);

  /** The map's side in texels (the wanted one); the texel snap follows `mapSide`. */
  size: number;
  /** The side the map is really fitted for: `size`, or `sizeCap` when the GPU could not give `size`. */
  get mapSide(): number { return this.sizeCap > 0 && this.sizeCap < this.size ? this.sizeCap : this.size; }

  constructor(opts: Partial<CascadeFitOptions> = {}) {
    const o = { ...SH_DEFAULT_FIT, ...opts };
    this.size = o.size; this.reachM = o.reachM; this.casterHeightM = o.casterHeightM; this.wholeObjects = o.wholeObjects; this.texelBias = o.texelBias; this.sunStepDeg = o.sunStepDeg; this.softM = o.softM;
    this.legacyBasis = !(o.sunStepDeg >= 0);
    this.basis();
  }

  /** The basis of `sunQ`: up is world +Z (north) made perpendicular, or world +Y when the sun is near north or south; the earlier rule: +Y, or +Z when the sun is near the zenith. */
  private basis(): void {
    const r = this.r, u = this.u, z = this.z, q = this.sunQ;
    let l = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2]) || 1;
    z[0] = q[0] / l; z[1] = q[1] / l; z[2] = q[2] / l;
    const north = this.legacyBasis ? !(Math.abs(z[1]) < 0.9) : Math.abs(z[2]) < 0.9;
    u[0] = 0; u[1] = north ? 0 : 1; u[2] = north ? 1 : 0;
    const d = u[0] * z[0] + u[1] * z[1] + u[2] * z[2];
    u[0] -= d * z[0]; u[1] -= d * z[1]; u[2] -= d * z[2];
    l = Math.sqrt(u[0] * u[0] + u[1] * u[1] + u[2] * u[2]) || 1;
    u[0] /= l; u[1] /= l; u[2] /= l;
    r[0] = u[1] * z[2] - u[2] * z[1]; r[1] = u[2] * z[0] - u[0] * z[2]; r[2] = u[0] * z[1] - u[1] * z[0];
    l = Math.sqrt(r[0] * r[0] + r[1] * r[1] + r[2] * r[2]) || 1;
    r[0] /= l; r[1] /= l; r[2] /= l;
  }

  /** Move the held sun direction `sunQ` (and its basis) after the sun, under the rule `sunStepDeg` names. */
  private followSun(sun: ArrayLike<number>): void {
    const q = this.sunQ, legacy = !(this.sunStepDeg >= 0);
    if (legacy !== this.legacyBasis) { this.legacyBasis = legacy; this.sunKey = Number.NaN; this.anchor[0] = Number.NaN; }
    if (legacy) {
      // Requantize only once the sun has left the held direction by SH_SUN_KEY_HYSTERESIS_DEG.
      if (Number.isNaN(this.sunKey) || sunAngle(sun, q) > (SH_SUN_KEY_HYSTERESIS_DEG * Math.PI) / 180) {
        const key = quantizeSunDir(sun[0], sun[1], sun[2], SH_SUN_STEP_DEG, q);
        if (key !== this.sunKey) { this.sunKey = key; this.sunKeyChanges++; this.basis(); }
      }
      return;
    }
    const l = Math.sqrt(sun[0] * sun[0] + sun[1] * sun[1] + sun[2] * sun[2]);
    const x = l > 0 ? sun[0] / l : 0, y = l > 0 ? sun[1] / l : 1, z = l > 0 ? sun[2] / l : 0;
    if (!Number.isNaN(this.sunKey)) {
      if (x === q[0] && y === q[1] && z === q[2]) return;
      // The angle from the chord: exact for the hundredths of a degree this compares (acos of the dot is not).
      const dx = x - q[0], dy = y - q[1], dz = z - q[2];
      if (Math.sqrt(dx * dx + dy * dy + dz * dz) <= (this.sunStepDeg * Math.PI) / 180) return;
    }
    q[0] = x; q[1] = y; q[2] = z;
    this.sunKey = ++this.sunKeyChanges;
    this.basis();
  }

  /**
   * Fit the cascade for this frame. `view` and `proj` are the FrameInput's (the mirror carried in the view, a plain perspective projection), `pos` the camera's world position
   * and `sun` the unit direction toward the sun the shadow follows (the host's aimed or retail direction). False, with nothing changed but the sun key, when `proj` is not a usable
   * perspective projection.
   *
   * `char` (the character's world position: the distance anchor's) switches the fit to the character-anchored region (`charRegionSphere`, out to reachM + SH_CASTER_BAND_M from the character); absent or
   * not finite, or when that region is empty, the camera slice as before (Map View, a frame before login).
   */
  fit(view: ArrayLike<number>, proj: ArrayLike<number>, pos: ArrayLike<number>, sun: ArrayLike<number>, char: ArrayLike<number> | null = null): boolean {
    const q = this.sunQ;
    this.followSun(sun);
    const lens = this.lens;
    if (!readProjLens(proj, lens)) return false;
    const farEnd = Math.min(SH_FAR_END_M, lens.far);
    const sp = this.sphere;
    const rg = this.region;
    rg.rangeM = this.reachM + SH_CASTER_BAND_M; rg.farDepth = farEnd;
    this.anchored = char !== null && Number.isFinite(char[0] + char[1] + char[2]) && charRegionSphere(view, proj, pos, char, rg);
    if (this.anchored) { sp.centerDepth = rg.centerDepth; sp.radius = rg.radius; } else sliceSphere(lens.k2, lens.near, Math.min(this.reachM, farEnd), sp);
    this.centerDepth = sp.centerDepth;
    // The camera looks down its local -Z: the world forward is minus row 2 of the view (the mirror only negates row 0).
    const f = this.fwd;
    const fl = Math.sqrt(view[2] * view[2] + view[6] * view[6] + view[10] * view[10]) || 1;
    f[0] = -view[2] / fl; f[1] = -view[6] / fl; f[2] = -view[10] / fl;
    const cx = pos[0] + f[0] * sp.centerDepth, cy = pos[1] + f[1] * sp.centerDepth, cz = pos[2] + f[2] * sp.centerDepth;
    const r = this.r, u = this.u, z = this.z;
    const half = sp.radius;
    const texel = (2 * half) / this.mapSide;
    // The grid's origin in light space: the anchor's projection (smooth rule), the world origin's (earlier rule).
    let gx = 0, gy = 0;
    if (!this.legacyBasis) {
      const a = this.anchor, ax = pos[0] - a[0], ay = pos[1] - a[1], az = pos[2] - a[2];
      if (!(ax * ax + ay * ay + az * az <= SH_GRID_ANCHOR_M * SH_GRID_ANCHOR_M)) {
        if (Number.isFinite(a[0] + a[1] + a[2])) {
          // Re-seat by whole texels along r and u (z is free): the grid stays where it was.
          const dr = Math.round((ax * r[0] + ay * r[1] + az * r[2]) / texel) * texel, du = Math.round((ax * u[0] + ay * u[1] + az * u[2]) / texel) * texel;
          const dz = ax * z[0] + ay * z[1] + az * z[2];
          a[0] += r[0] * dr + u[0] * du + z[0] * dz; a[1] += r[1] * dr + u[1] * du + z[1] * dz; a[2] += r[2] * dr + u[2] * du + z[2] * dz;
        } else { a[0] = pos[0]; a[1] = pos[1]; a[2] = pos[2]; }
      }
      gx = a[0] * r[0] + a[1] * r[1] + a[2] * r[2]; gy = a[0] * u[0] + a[1] * u[1] + a[2] * u[2];
    }
    const x = gx + Math.round((cx * r[0] + cy * r[1] + cz * r[2] - gx) / texel) * texel;
    const y = gy + Math.round((cx * u[0] + cy * u[1] + cz * u[2] - gy) / texel) * texel;
    const zz = cx * z[0] + cy * z[1] + cz * z[2];
    const c = this.center, e = this.eye;
    c[0] = r[0] * x + u[0] * y + z[0] * zz; c[1] = r[1] * x + u[1] * y + z[1] * zz; c[2] = r[2] * x + u[2] * y + z[2] * zz;
    const pull = shadowPullback(q[1], this.casterHeightM);
    this.pullback = pull;
    const back = half + pull;
    e[0] = c[0] + z[0] * back; e[1] = c[1] + z[1] * back; e[2] = c[2] + z[2] * back;
    // Depth range: the eye sits `half + pull` sunward of the centre, so `half + pull` metres reach the centre; the same again past it would put a tall caster's long low-sun shadow (`height / sunY`) beyond w = 1 on the far side
    // (a building facing a low sun lost its whole shadow and popped with the yaw, review of #864). `tail` is that second stretch: the pullback again (grown fits only; the legacy range is 2 * half + 150 as before).
    const tail = this.casterHeightM > 0 ? pull : 0;
    this.radius = sp.radius; this.texel = texel; this.depthRange = 2 * half + pull + tail;
    // map = bias * ortho(-R, R, R, -R, 0, depthRange) * lookAt(eye -> center, up u): u' = 0.5 + (r.(p - eye)) / 2R, v' likewise with u, w' = -(z.(p - eye)) / depthRange.
    const m = this.map, k = 1 / (2 * half), kd = 1 / this.depthRange;
    const re = r[0] * e[0] + r[1] * e[1] + r[2] * e[2], ue = u[0] * e[0] + u[1] * e[1] + u[2] * e[2], ze = z[0] * e[0] + z[1] * e[1] + z[2] * e[2];
    m[0] = r[0] * k; m[4] = r[1] * k; m[8] = r[2] * k; m[12] = 0.5 - re * k;
    m[1] = u[0] * k; m[5] = u[1] * k; m[9] = u[2] * k; m[13] = 0.5 - ue * k;
    m[2] = -z[0] * kd; m[6] = -z[1] * kd; m[10] = -z[2] * kd; m[14] = ze * kd;
    m[3] = 0; m[7] = 0; m[11] = 0; m[15] = 1;
    return true;
  }

  /** Publish this fit's near volume (the slice centre, radius, view depth, pullback and texel, with the sun it was fitted for) into `rec`. */
  publishVolume(rec: ShadowRecord): void {
    rec.cx = this.center[0]; rec.cy = this.center[1]; rec.cz = this.center[2];
    rec.sx = this.z[0]; rec.sy = this.z[1]; rec.sz = this.z[2];
    rec.radius = this.radius; rec.centerDepth = this.centerDepth; rec.pullback = this.pullback; rec.texel = this.texel;
    rec.volumeValid = true;
  }

  /** Publish this fit's map and receiver state into `rec` and mark it valid for the frame. */
  publishMap(rec: ShadowRecord, strength: number): void {
    rec.map.set(this.map);
    rec.sx = this.sunQ[0]; rec.sy = this.sunQ[1]; rec.sz = this.sunQ[2];
    const soft = shadowSoftTexels(this.softM, this.texel), wide = 1 + this.softBiasPerTexel * Math.max(0, soft - SH_SOFT_MIN_TEXELS);
    rec.soft = soft; rec.slope = (SH_SOFT_MAX_SLOPE * this.texel) / this.depthRange;
    rec.strength = strength; rec.offset = this.texel * SH_NORMAL_OFFSET_TEXELS * wide; rec.bias = ((this.texelBias ? SH_DEPTH_BIAS_M * (this.texel / SH_BIAS_REF_TEXEL_M) : SH_DEPTH_BIAS_M) * wide) / this.depthRange; rec.size = this.mapSide; rec.wholeObjects = this.wholeObjects; rec.charAnchored = this.anchored;
    rec.valid = true;
  }
}

/** The angle (radians) between two directions, three's Vector3.angleTo (acos of the clamped cosine; pi/2 when either is zero). */
function sunAngle(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const den = Math.sqrt((a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) * (b[0] * b[0] + b[1] * b[1] + b[2] * b[2]));
  if (den === 0) return Math.PI / 2;
  const t = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / den;
  return Math.acos(Math.max(-1, Math.min(1, t)));
}
