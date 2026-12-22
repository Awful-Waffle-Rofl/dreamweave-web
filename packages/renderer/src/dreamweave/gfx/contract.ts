/**
 * Enhanced Graphics - shared contract (Phase 0, 2026-12-01).
 *
 * The one file the Phase 0 tracks share. The pipeline (GfxPipeline / install), the settings store
 * and options UI (GfxSettings) and the measurement tool (tools/gfx-ab.ts) each build against these
 * types only, never against each other's internals. Change it only with all three in mind.
 *
 * Semantics:
 * - preset 'classic' means the Enhanced pipeline is OFF: no off-screen frame, no shader extension,
 *   rendering exactly as upstream/retail. It is the default.
 * - Any other preset runs the off-screen pipeline. Each effect flag turns one effect on. In Phase 0
 *   no effect is implemented yet, so every non-classic preset must look like Classic.
 * - A temporary shed (frame-time controller) lowers the ACTIVE preset without changing the player's
 *   chosen one and is never persisted.
 */

export type GfxPreset = 'classic' | 'low' | 'medium' | 'high';

/** Lowest to highest. A shed steps one entry left (floor 'low'); a restore steps back toward the chosen preset. */
export const GFX_PRESET_ORDER: readonly GfxPreset[] = ['classic', 'low', 'medium', 'high'];

export interface GfxEffects {
  /** Sky/ground ambient tint (Phase 1). */
  hemi: boolean;
  /** Colour grade and highlight shoulder (Phase 1). */
  grade: boolean;
  /** Maximum anisotropic texture filtering (Phase 1). */
  aniso: boolean;
  /** Screen-space ambient occlusion (Phase 2). */
  ao: boolean;
  /** Bloom glow around light sources (Phase 2). */
  bloom: boolean;
  /** Outdoor lamp, torch and elemental-weapon lights (Phase 3). */
  lights: boolean;
  /** Sun shadows (Phase 4). */
  shadows: boolean;
  /** Smoothed shading and per-pixel lighting (Phase 5). */
  smoothing: boolean;
  /** The Veil night sky in place of the retail star dome (sky/index.ts). */
  sky: boolean;
  /** Antialiased cut-out edges: alpha-to-coverage on alpha-tested surfaces, leaves and fences (the effect flag survives in the contract; nothing installs it any more). */
  foliage: boolean;
  /** Cloud detail on the retail cloud layers: smooth sampling, wispy edges, a faint sun glow (clouds/index.ts). */
  clouds: boolean;
  /** Sky detail: 1.5x moons with a clean, detailed disc, and smooth dithered sampling of the day dome (skydetail/index.ts). */
  skydetail: boolean;
  /**
   * Enhanced water, Low: water texture flow and a subtle sky tint by view angle (water/index.ts). The three water
   * flags imply downward: waterdetail implies water and watermirror implies both (water/contract.ts waterLevel).
   */
  water: boolean;
  /** Enhanced water, Medium: ripple normals, sun glint, Fresnel sky reflection, shoreline foam and a depth tint. */
  waterdetail: boolean;
  /** Enhanced water, High: a planar mirror of terrain and buildings on the water in view. */
  watermirror: boolean;
  /** Distance haze: far terrain and objects fade toward the sky colour, so the view distance reads as atmosphere instead of a hard edge. */
  haze: boolean;
  /** Far shading: reduced-LOD terrain blocks are lit from the full-resolution slopes, so distant hills keep their shape (farshading/index.ts). */
  farShading: boolean;
  /** Soft glow edges (Medium and up): particles, additive surfaces and the player ring fade out where they sink into terrain or a wall, instead of stopping on a hard line (acgl2/softGlowHost.ts). */
  softGlow: boolean;
  /**
   * Multiple Pass Alpha (Medium and up): tree needles and leaves, fences and grilles (the alpha-tested clip-map surfaces) blend by their texture alpha instead of cutting out at the test reference, drawn
   * last with no depth write, as retail's `Render.MultiPassAlpha` option does (acgl2/multiPassAlphaHost.ts); canopies read fuller and softer. Classic keeps retail's default (off).
   */
  multiPassAlpha: boolean;
  /**
   * Smoothed alpha-test edges (Medium and up): the alpha-tested clip-map surfaces (tree needles and leaves, fences, grilles) cut out with alpha-to-coverage whose coverage is read from four sub-pixel
   * alpha taps, so the edge stays crisp and antialiased at any resolution, where retail's single test reads soft once a texel covers several pixels (acgl2/foliageHost.ts). Works without `foliage`.
   * With `multiPassAlpha` on as well, `multiPassAlpha` wins (a blended clip row has no cut-out to smooth). Classic keeps retail's hard test.
   */
  smoothAlphaTest: boolean;
  /**
   * Horizon ring (Medium and up, owner): a low-poly, vertex-coloured terrain ring from the edge of the drawn landscape out
   * past the fog end, so the longer haze fog never shows the grid edge (horizon/index.ts).
   */
  horizon: boolean;
  /** God rays (High): screen-space light shafts from the sun disc through trees and buildings, a post stage on frames with the sun on or near the screen (acgl2/godRaysHost.ts). */
  godRays: boolean;
  /** Player ring (High): a thin white ring and a soft warm light pool on the ground round the local player (acgl2/playerRingHost.ts). */
  playerRing: boolean;
  /** Sun glare (High): a soft additive glare around the visible sun disc, drawn as a depth-tested marker (acgl2/sunGlareHost.ts). */
  sunGlare: boolean;
  /** Vivid colour grade (High, W1): the grade runs with a brighter, warmer, more contrasty preset (Warm / Vivid / Golden hour; default Vivid) in place of today's constants. Needs `grade`. */
  vividGrade: boolean;
  /**
   * Passive grass (PoC, owner approval pending): short blades on grassy terrain near the camera (acgl2 grass/, dreamweave/acgl2/grassHost.ts). Medium and High only: a Low or Classic frame never has it,
   * whatever this says. Not in any preset yet, so it is an override that defaults off.
   */
  grass: boolean;
}

export const NO_EFFECTS: Readonly<GfxEffects> = Object.freeze({
  hemi: false, grade: false, aniso: false, ao: false, bloom: false, lights: false, shadows: false, smoothing: false, sky: false, foliage: false, clouds: false, skydetail: false,
  water: false, waterdetail: false, watermirror: false, haze: false, farShading: false, softGlow: false, multiPassAlpha: false, smoothAlphaTest: false, horizon: false, grass: false, sunGlare: false, playerRing: false, godRays: false, vividGrade: false,
});

export interface GfxState {
  /** What the player chose (persisted). */
  chosen: GfxPreset;
  /** What is rendering now: `chosen`, or lower while the frame-time controller has shed. */
  active: GfxPreset;
  /** Effects in force for `active`, after per-effect overrides. All false when active is 'classic'. */
  effects: Readonly<GfxEffects>;
  /**
   * Effects of the CHOSEN preset, after per-effect overrides (NO_EFFECTS when chosen is 'classic'). A shed
   * leaves them as they are. Wave C's shader steps compile by these (`compile: { effect }`), so a shed never
   * recompiles a program.
   */
  chosenEffects: Readonly<GfxEffects>;
}

/** Implemented by GfxSettings; consumed by the pipeline, the frame-time controller and tools. */
export interface GfxController {
  get(): GfxState;
  /** Called after every change of chosen, active or effects. Returns an unsubscribe function. */
  subscribe(fn: (s: GfxState) => void): () => void;
  /**
   * Player choice. Persists unless `persist: false` (tools and tests). `clearOverrides` also drops every per-effect
   * override (live and, when persisting, stored), so the effects are exactly the preset's and a shed can lower them.
   */
  setPreset(p: GfxPreset, opts?: { persist?: boolean; clearOverrides?: boolean }): void;
  /** Per-effect overrides on top of the chosen preset's defaults. Persists unless `persist: false`. */
  setEffects(patch: Partial<GfxEffects>, opts?: { persist?: boolean }): void;
  /** Frame-time controller: step `active` one preset lower, never below 'low'. Returns false at the floor. */
  shed(): boolean;
  /** Frame-time controller: step `active` one preset back toward `chosen`. Returns false if already there. */
  restore(): boolean;
}

/** Debug and tool handle: main.ts sets `window.__ac.gfx` to the live GfxController. */
export const GFX_DEBUG_HANDLE = 'gfx';
