/**
 * Far haze, fog reach math: how far the fog may be pushed out given the tier target and how far terrain is
 * actually loaded, the scaled fog start, the camera far plane, an eased fog end, and the shared far state the
 * horizon effect writes and haze reads. Pure: no three.js, no DOM.
 */

/** Per-tier fog end target, metres, for the reference retail fog end HAZE_REFERENCE_FAR_M (scaled by scaledTarget). */
export const HAZE_FOG_TARGET_M: Readonly<Record<'low' | 'medium' | 'high', number>> = { low: 3000, medium: 4500, high: 6000 };

/**
 * The retail fog end the tier targets are written for: the Sunny day value, 2400 m. Targets scale with the retail fog end
 * (owner ruling, 2026-12-02), so a short retail fog stays proportionally short: at night (retail 400 m) the targets are
 * 500 / 750 / 1000 m, not the day's 3000 / 4500 / 6000.
 */
export const HAZE_REFERENCE_FAR_M = 2400;

/** A tier target scaled to the current retail fog end: tierTarget x retailFar / HAZE_REFERENCE_FAR_M. */
export function scaledTarget(tierTarget: number, retailFar: number): number {
  return (tierTarget * retailFar) / HAZE_REFERENCE_FAR_M;
}

/** One landblock (192 m): terrain edge slack kept inside the fog, and the far plane's slack past it. */
export const MARGIN_M = 192;

/**
 * The farthest the fog's origin can stand from the camera, metres. In the Enhanced presets the fog is measured per pixel from the CHARACTER (acgl2 `Frame.fogOrigin`), and the core clamps the
 * origin to `ANCHOR_REL_MAX_M` from the camera (acgl2 `writeAnchorRel`: a test pins the two equal; the renderer imports the core's types only): a character farther than that, as the camera is at full zoom-out
 * pitched steeply down, is measured from its x and z with the height pulled in until the offset is this long (turning moves nothing, and the origin is continuous across the bound); only a character past `ANCHOR_MISMATCH_MAX_M` (a frame mismatch) is refused and fogs from the eye. So a pixel's fog
 * distance differs from its camera distance by at most this. The margins below were written for camera-measured fog; each holds with this much extra (tests/verify-dreamweave-gfx-haze.ts):
 *  - the far plane: a pixel at view depth `plane` is at least `plane` from the camera, so at least `plane - FOG_ORIGIN_MAX_OFFSET_M` from the character, still past the fog end (`farPlaneFogSlackM`);
 *  - the ring's coverage of the fog circle (horizon/index.ts HORIZON_REACH_INFLATE_M): the circle the fog shows is centred on the character, up to this far from where the camera put it, which uses 64 of the
 *    89 m the old 384 m inflation had to spare (the ring's reach is geometry, measured from the camera, and does not move);
 *  - the sky-clear plane and RING_REACH_PAD_M are geometry (how far a ring vertex stands from the camera), not fog: unchanged.
 * The boom itself can be longer than this (CAMERA_FAR_LIMIT / cos(elevation), about 100 m looking straight down): the origin is then held at this offset (the character's x and z, the height pulled in), so these margins
 * (which assume at most this) still hold and the fog does not pop as the pitch passes the threshold.
 */
export const FOG_ORIGIN_MAX_OFFSET_M = 64;

/** Metres by which a camera far plane at `plane` still clears a fog ending `fogEnd` metres from the character, with the origin at its worst offset from the camera. Never negative while the margin holds. */
export function farPlaneFogSlackM(plane: number, fogEnd: number): number {
  return plane - FOG_ORIGIN_MAX_OFFSET_M - fogEnd;
}

/**
 * The fog end to use (`target` is already scaled by scaledTarget). With a loaded ring, exactly min(target, ringOuterM - MARGIN_M): the fog must hide the ring's
 * edge, so there is no retail floor. Without a ring, max(retailFar, min(target, blocks*192 - 192)) where blocks is
 * min(drawDistanceBlocks, loadedDrawDistanceBlocks): the grid edge that is actually loaded and drawn, so after a teleport
 * or a draw-distance raise the fog never eases out over an unloaded front. Haze never shortens the retail fog.
 */
export function effectiveFogEnd(i: {
  retailFar: number; target: number; drawDistanceBlocks: number; loadedDrawDistanceBlocks?: number; ringOuterM: number | null;
}): number {
  if (i.ringOuterM !== null) return Math.min(i.target, i.ringOuterM - MARGIN_M);
  const blocks = Math.min(i.drawDistanceBlocks, i.loadedDrawDistanceBlocks ?? i.drawDistanceBlocks);
  return Math.max(i.retailFar, Math.min(i.target, blocks * MARGIN_M - MARGIN_M));
}

/** Fog start scaled in proportion to the fog end. */
export function scaledFogNear(retailNear: number, retailFar: number, newFar: number): number {
  return retailNear * (newFar / retailFar);
}

/**
 * The scene-depth margin below 1 that the god rays (acgl2 `GODRAYS_SKY_DEPTH`, 0.9999995) read as "nothing was drawn here". A test pins this equal to that constant, so the two cannot drift.
 */
export const SKY_DEPTH_EPS = 5e-7;

/**
 * The near plane the sky-clear term is computed for: the un-zoomed retail near (`RETAIL_ZNEAR`, SceneManager.ts; a test pins them equal). The portal-arrival zoom shrinks the live near to 0.01 and below, and a
 * plane derived from that swings to 11 km or, past `reach * eps`, collapses to the reach itself; the plane is computed for the base lens and does not move with the zoom.
 */
export const BASE_NEAR_M = 0.1;

/**
 * How far past the ring's published outer radius a ring vertex can stand from the camera (metres): the horizon books' own reach inflation (HORIZON_REACH_INFLATE_M = 2 blocks = 384; a test pins the sum to
 * that constant), the diagonal of the farthest included block (192 * sqrt 2, rounded up to 272), the camera's centre block being up to one block off the anchor (diagonal 272), and the camera's offset inside
 * its own block (96 * sqrt 2 = 136). Measured on the real ring at High, draw distance 15, 81 camera positions: the farthest vertex was 7411.3 m for an outer radius of 6384.
 */
export const RING_REACH_PAD_M = 384 + 272 + 272 + 136;

/** The farthest distance any vertex of a ring with this published outer radius can stand from the camera. */
export function ringReachM(drawnOuterM: number): number {
  return drawnOuterM + RING_REACH_PAD_M;
}

/**
 * The nearest far plane at which a surface `reachM` away along the view axis still stores a depth BELOW the god rays' sky threshold. Depth is `(1 - n/z) / (1 - n/f)` for near `n` and far `f`, so a
 * surface reads as sky once `1/z <= 1/f + (eps/n) (1 - n/f)`; solving for `f` at `z = reachM` gives `(1 - eps) / (1/reachM - eps/n)`, padded 1 percent for the depth buffer's own steps. At the 4 km plane
 * the threshold sat at 4 km and the ring was inside it; at a 6192 m plane it sits at 6006 m, inside the 6384 m ring, so the ring's far peaks read as sky (and a plane that cuts the ring slices its far peaks).
 * Without a finite answer (`reachM` past n / eps) the reach itself is returned.
 */
export function skyClearPlane(reachM: number, near: number): number {
  const inv = 1 / reachM - SKY_DEPTH_EPS / near;
  if (!(inv > 0) || !(near > 0)) return reachM;
  return ((1 - SKY_DEPTH_EPS) / inv) * 1.01;
}

/**
 * Camera far plane for a fog end: past the fog end by MARGIN_M, and never below `retailPlane`, the camera's own far plane as
 * haze found it (retail RETAIL_ZFAR, 4000), so haze can only ever push the plane out and Classic's plane never moves.
 * With a horizon ring drawn (`ring`: the farthest distance any ring vertex can stand from the camera, and the camera's near plane) the plane also clears that reach (no planar cut through the ring's far
 * peaks, which turned as the camera did) and the god rays' sky threshold (skyClearPlane).
 */
export function farPlaneFor(fogEnd: number, retailPlane: number, ring?: { reachM: number; near: number }): number {
  const plane = Math.max(retailPlane, fogEnd + MARGIN_M);
  return ring ? Math.max(plane, skyClearPlane(ring.reachM, ring.near)) : plane;
}

/** Linear ease of a value toward a target at |target - start| / seconds per second. Starts at the retail Sunny fog end. */
export class FogEase {
  private cur = 2400;
  private from = 2400;
  private to = 2400;
  constructor(private readonly seconds = 1.0) {}
  set(target: number): void {
    this.from = this.cur;
    this.to = target;
  }
  step(dt: number): number {
    if (!(dt > 0)) return this.cur;
    if (!(this.seconds > 0)) { this.cur = this.to; return this.cur; }
    const d = (Math.abs(this.to - this.from) / this.seconds) * dt;
    this.cur = this.cur < this.to ? Math.min(this.to, this.cur + d) : Math.max(this.to, this.cur - d);
    return this.cur;
  }
  get value(): number { return this.cur; }
  snap(v: number): void { this.cur = this.from = this.to = v; }
}

/**
 * Shared mutable far state. The horizon installer writes the ring edges (`ringOuterM`, `ringDrawnM`); haze writes the rest.
 * - `ringOuterM`: the ring radius haze may push its fog to (published only for complete, current ring).
 * - `ringDrawnM`: the outer radius of the complete ring still on screen (kept while a move rebuilds it and through a shed);
 *   null before a ring is complete, once it is dropped (a teleport, teardown) and while it is hidden. With both null, haze snaps a fog end that is above its goal instead of easing it
 *   (haze/index.ts), because nothing past the grid edge is drawn any more.
 * - `fogEndM`: the fog end the fog actually shows (the extension's last returned far, on the sky's fog-tick cadence).
 * - `fogGoalM`: the fog end haze is easing toward (retail while haze is released or easing back).
 * - `fogGoalRingM`: the ringOuterM haze computed that goal with (null: a no-ring goal, or haze released).
 * The horizon ring, after a shed, hides once its edge is unpublished, haze's goal no longer uses it (fogGoalRingM null), and
 * the fog shown has reached that goal: |fogEndM - fogGoalM| < 1 (horizon/index.ts).
 */
export const farState: {
  ringOuterM: number | null; ringDrawnM: number | null; fogEndM: number; fogGoalM: number; fogGoalRingM: number | null;
} = {
  ringOuterM: null, ringDrawnM: null, fogEndM: 2400, fogGoalM: 2400, fogGoalRingM: null,
};
