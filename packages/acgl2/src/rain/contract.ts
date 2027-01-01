/**
 * Falling rain drops (NOT retail; on with every preset but Classic, renderer dreamweave/gfx/rain.ts): the shared contract. Import-free, so the host can take it without loading the renderer.
 * In place of the two scrolling rain sheets of the sky, thin streaks fall in world space inside a box that follows the camera (shaders/rain.ts).
 */
/** What a frame asks for (`FrameInput.rain`). Absent or null: the retail sheets, and nothing of this exists. */
export interface RainInput {
  /** Drops at the full opacity of the rain sheet (the count follows that opacity). */
  drops: number;
  /** Fall speed, m/s. */
  fallMps: number;
  /** Wind along the renderer's world x and z, m/s. */
  windX: number;
  windZ: number;
  /** A streak is the path the drop covers in about this long, seconds. */
  shutterSec: number;
  /** Alpha gain. */
  brightness: number;
  /** The roof cover (RainCover.ts): 0 off, 1 on (also when absent), 2 on and redrawn every frame (for measuring). */
  cover?: 0 | 1 | 2;
}
/** The wind is 2.5 m/s along (0.8, 0.6), the foliage sway's wind (shaders/common.ts GLSL_SWAY_CORE). */
export const RAIN_DEFAULTS: Readonly<RainInput> = Object.freeze({ drops: 6000, fallMps: 9, windX: 2.0, windZ: 1.5, shutterSec: 0.045, brightness: 0.8 });
export const RAIN_MAX_DROPS = 20000;
/** The roof cover map: its side in metres and texels, the step its centre snaps to (a whole number of texels), how far it reaches below and above the snapped camera height, and the least time between two drawings made for a change of the world alone. */
export const RAIN_COVER_SIDE_M = 80;
export const RAIN_COVER_TEXELS = 512;
export const RAIN_COVER_STEP_M = 10;
/** A drawn map keeps its centre on an axis until the camera is this far past the step line there, so a camera rocking on a line does not draw every frame. */
export const RAIN_COVER_HOLD_M = 1;
export const RAIN_COVER_DOWN_M = 20;
export const RAIN_COVER_UP_M = 110;
export const RAIN_COVER_MIN_MS = 250;
/** The box the drops wrap round, metres (x, y up, z). */
export const RAIN_BOX_M: readonly [number, number, number] = Object.freeze([32, 16, 32]) as readonly [number, number, number];
/** The box centre is this far from the camera along its forward vector, metres per unit of that vector (x, y, z). */
export const RAIN_CENTRE_M: readonly [number, number, number] = Object.freeze([13.5, 5, 13.5]) as readonly [number, number, number];
/** The sky GfxObjs the drops stand in for: the back sheet (before the world) and the front sheet (after it). */
export const RAIN_SHEET_GFX: readonly [number, number] = Object.freeze([0x01004c42, 0x01004c44]) as readonly [number, number];
