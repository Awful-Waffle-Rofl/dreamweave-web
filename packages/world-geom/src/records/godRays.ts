/**
 * The god rays record (W4): where the sun is on the screen this frame and how strongly screen-space light shafts show, as three-free data. The host's god rays hook
 * (dreamweave/acgl2/godRaysHost.ts) WRITES it once per frame from the `godRays` effect, the sun disc, the viewer's interior state and the world camera; the acgl2 install
 * (dreamweave/acgl2/install.ts) hands it to the post chain (`PostChain.godRays`, read by the god rays stage `post/GodRaysStage.ts`, whose `enabled()` is `strength > 0`).
 *
 * Why a record read by the post chain and not a FrameInput field: the chain asks every stage `enabled()` at `post.active()`, BEFORE the frame input is built (frame.ts), so a FrameInput
 * field would be a frame late (or absent) exactly when the stage decides whether the chain runs. The grade's switch travels the same way (`PostChain.grade`).
 *
 * The maths here is pure: `projectDirection` (a direction through the view and projection to a screen position) and `godRaysStrength` (every gate, as one number in 0..1 that eases
 * to 0 at the limits so the rays never pop). Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory.
 * No allocation after construction.
 */
export interface GodRaysRecord {
  /** 0 = no rays this frame (the stage is off and the chain falls back to the inline grade); up to 1 = full strength. Everything below is meaningful only above 0. */
  strength: number;
  /** The sun disc's position on the screen, 0..1 across the picture (x right, y UP, the framebuffer's own orientation); may lie outside 0..1 while the sun is off-screen but near. */
  x: number;
  y: number;
  /** The picture's width over its height (the radial window and the sun's distance from the centre are measured in a round metric). */
  aspect: number;
  /** The ray tint: the sun's colour times its intensity, RETAIL's gamma-space value as the scene is, each channel 0..1. */
  r: number;
  g: number;
  b: number;
  /** The live debug knobs (gain, sky share, reach: packages/acgl2/src/shaders/godRays.ts). -1 = none, the shipped value; the stage clamps. */
  gain?: number;
  skyShare?: number;
  reach?: number;
}

export function createGodRaysRecord(): GodRaysRecord { return { strength: 0, x: 0.5, y: 0.5, aspect: 1, r: 1, g: 1, b: 1, gain: -1, skyShare: -1, reach: -1 }; }

/** The shared record the god rays hook writes and the acgl2 install reads. */
export const godRaysRecord: GodRaysRecord = createGodRaysRecord();

/** The sun's distance from the view centre, in SCREEN WIDTHS, at and below which the rays are at full strength, and at which they are gone (a smooth ease between). */
export const GODRAYS_FULL_WITHIN = 0.9;
export const GODRAYS_GONE_BEYOND = 1.2;
/** The eye-space depth (clip w) below which the sun is "behind the camera" (a direction in front has w > 0; the margin keeps the divide away from the singularity). */
export const GODRAYS_MIN_W = 1e-3;
/** The sun's elevation (the disc direction's y, i.e. sin of the angle above the horizon) over which the rays ease in: none at or below FLOOR, full at or above FULL. */
export const GODRAYS_ELEVATION_FLOOR = -0.02;
export const GODRAYS_ELEVATION_FULL = 0.06;

/** `smoothstep(e0, e1, x)`. */
function smooth(e0: number, e1: number, x: number): number {
  const t = x <= e0 ? 0 : x >= e1 ? 1 : (x - e0) / (e1 - e0);
  return t * t * (3 - 2 * t);
}

/**
 * Project the direction (dx, dy, dz) (a world-space direction: only the view's rotation applies) with acgl2's `view` (column-major f64) and `proj` (column-major) to a screen position:
 * `out.x`, `out.y` = 0..1 across the picture (x right, y up), `out.w` = the direction's clip w (its depth in front of the camera; <= 0 is behind). Returns false, writing nothing, when the
 * direction is behind the camera (w below GODRAYS_MIN_W). Pure.
 */
export function projectDirection(view: ArrayLike<number>, proj: ArrayLike<number>, dx: number, dy: number, dz: number, out: { x: number; y: number; w: number }): boolean {
  // eye = view * (d, 0): the rotation part only (a direction has no translation).
  const ex = view[0] * dx + view[4] * dy + view[8] * dz;
  const ey = view[1] * dx + view[5] * dy + view[9] * dz;
  const ez = view[2] * dx + view[6] * dy + view[10] * dz;
  // clip = proj * (eye, 0): the translation column of `proj` drops out the same way.
  const cx = proj[0] * ex + proj[4] * ey + proj[8] * ez;
  const cy = proj[1] * ex + proj[5] * ey + proj[9] * ez;
  const cw = proj[3] * ex + proj[7] * ey + proj[11] * ez;
  if (!(cw > GODRAYS_MIN_W)) return false;
  out.x = (cx / cw) * 0.5 + 0.5;
  out.y = (cy / cw) * 0.5 + 0.5;
  out.w = cw;
  return true;
}

/**
 * Every gate of the rays as one number: 0 unless the effect is `on`, the sun disc is `shown`, the viewer is outdoors and the sun stands in front of the camera within
 * GODRAYS_GONE_BEYOND screen widths of the view centre (`dist`, measured by the caller: see `sunDistanceWidths`); eased in by the sun's elevation and the disc's arc-window weight
 * (`windowWeight`, sunAimWeightOf: 1 inside the window, easing to 0 over its last stretch) and eased out over the last stretch of the distance limit. Pure.
 */
export function godRaysStrength(on: boolean, shown: boolean, outdoors: boolean, inFront: boolean, dist: number, elevation: number, windowWeight: number): number {
  if (!on || !shown || !outdoors || !inFront) return 0;
  if (!(dist < GODRAYS_GONE_BEYOND)) return 0;
  const near = 1 - smooth(GODRAYS_FULL_WITHIN, GODRAYS_GONE_BEYOND, dist);
  const up = smooth(GODRAYS_ELEVATION_FLOOR, GODRAYS_ELEVATION_FULL, elevation);
  const w = windowWeight < 0 ? 0 : windowWeight > 1 ? 1 : windowWeight;
  return near * up * w;
}

/** The distance of a screen position (0..1, y up) from the view centre in screen WIDTHS (the vertical offset is divided by the aspect, so a circle on the screen is a circle here). */
export function sunDistanceWidths(x: number, y: number, aspect: number): number {
  const dx = x - 0.5, dy = (y - 0.5) / (aspect > 0 ? aspect : 1);
  return Math.sqrt(dx * dx + dy * dy);
}
