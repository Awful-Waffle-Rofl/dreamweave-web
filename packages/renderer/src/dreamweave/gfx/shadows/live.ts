/**
 * Whether the sun shadow pass can draw (the effects in force carry `shadows`), set by the shadows phase's effects
 * listener (index.ts) as the effects change, before the next frame. Read by code that must not hide a caster while
 * the caster pass would read its `visible` (dreamweave/world/doorwayRectCull.ts). `castShadow` alone is not that
 * signal: casters keep it after shadows leave the effects (index.ts disable clears no flag), so a page that was
 * once on High carries castShadow on every caster at Classic too. No imports: a leaf module.
 */
export const sunShadowsLive = { on: false };

/**
 * The shadow pass's gate as it last decided (pass.ts ShadowFrame.gate: the effect on, outdoors, a perspective camera, strength
 * above 0). Read by main.ts as the offscreen-objects expectation for the next frame; a wrong guess is corrected through
 * nearCasterHook before any caster draws.
 */
export const shadowPassGate = { on: false };

/**
 * The shadow casters the doorway cull (dreamweave/world/doorwayRectCull.ts) hid for THIS frame's world draw only, because
 * every pixel they could write is outside the doorway punch. The caster pass draws a map from a different view and still
 * needs them: `drawMaps` (pass.ts) sets them visible around the cascades and hides them again in a `finally`, so the
 * shadows are what they were before the cull skipped the draw. Filled by the cull's update and emptied by its afterRender
 * (which release and the failure path reach), so it is empty whenever no cull hide is in force. Meshes only need a writable `visible`.
 */
export const cullHiddenCasters: { visible: boolean }[] = [];

/**
 * Roots the caster pass leaves out of its maps. acgl2 (dreamweave/acgl2/install.ts) sets it while it draws the terrain, scenery, statics and
 * buildings in place of three: it draws no shadows outside the threeOff shadow takeover (`?acgl2shadow=1`), so a map of those casters would only fall on the objects three still draws, and drawing
 * it is the largest single CPU cost the split leaves behind. `begin` hides the roots (three's caster renderer skips an object whose
 * `visible` is false, and with it its whole subtree) and `end` shows them again; drawMaps (pass.ts) brackets BOTH cascades with them and
 * calls `end` in a `finally`, whatever throws. Null (the default) = every caster is drawn. Callbacks, not roots, so this stays a leaf module.
 */
export const casterExclusion: { begin: (() => void) | null; end: (() => void) | null } = { begin: null, end: null };

/**
 * What acgl2 needs of THIS frame's near cascade to draw its casters into the map and sample it (`?acgl2shadow=1`, dreamweave/acgl2/install.ts): `valid` only between the
 * shadow pass drawing the maps and the end of the frame (the pass clears it at the start of every frame and in `endFrame`). `map` is `shadow.matrix` (world to [0,1]^3, f64
 * column-major), `sun` the unit direction toward the sun the cascade was fitted with, `offset` the normal offset in metres and `bias` the depth bias in map depth units (the
 * receiver's own constants), `target` the near map's render target (typed `unknown` here: this module imports nothing). No allocation: written in place.
 */
export const acgl2ShadowRecord = {
  /**
   * Set by the acgl2 install while `knobs.shadow` is on: asked once per frame by the shadow pass, true = acgl2 draws this frame AND its own near-cascade shadow, so three's pass does not run at all
   * (no traversal, no clears, no far cascade; three's receivers read the receiver off): the pass only fits the near cascade, makes sure its map exists and publishes it here.
   * null = three's pass as ever.
   */
  takeover: null as (() => boolean) | null,
  valid: false, map: new Float64Array(16), sx: 0, sy: 1, sz: 0, strength: 0, offset: 0, bias: 0, size: 0, target: null as unknown,
  /**
   * Whether acgl2 drew its near-cascade casters in the LAST frame it drew (written by the acgl2 install each frame: reset when the host hook starts, set when `drawShadowCasters` cleared and drew).
   * Read between frames, like `shadowPassGate`, by code that must know whether a shadow caster is still needed: under `threeOffOn()` it replaces three's gates, which are stale there
   * (`casterShadowsLive`).
   */
  drawn: false };

/**
 * The near cascade as the shadow pass (pass.ts) last fitted it: the snapped slice centre (world), the unit direction toward
 * the sun, the slice sphere's radius and view depth, the pullback toward the sun and the texel size. `valid` false until the
 * first fit. Read by dreamweave/perf/offscreenObjects.ts, which keeps every creature that may cast into it drawn.
 */
export const nearCasterRecord = { valid: false, cx: 0, cy: 0, cz: 0, sx: 0, sy: 1, sz: 0, radius: 0, centerDepth: 0, pullback: 0, texel: 0 };
/**
 * Called by the shadow pass right after it fits the near cascade and before any caster draws (null: nothing listens). The
 * offscreen-objects safety net wakes any suppressed creature inside the volume actually fitted.
 */
export const nearCasterHook: { fn: (() => void) | null } = { fn: null };

/**
 * Publish the near cascade the shadow pass just fitted into nearCasterRecord (pass.ts recordNear): `center` is the fit's
 * snapped slice centre, `sunZ` the light basis z (unit, toward the sun), `centerDepth` the slice sphere's view depth.
 */
export function publishNearCaster(
  fit: { readonly center: { readonly x: number; readonly y: number; readonly z: number }; readonly radius: number; readonly texel: number },
  sunZ: { readonly x: number; readonly y: number; readonly z: number },
  centerDepth: number,
  pullback: number,
): void {
  const r = nearCasterRecord;
  r.cx = fit.center.x; r.cy = fit.center.y; r.cz = fit.center.z;
  r.sx = sunZ.x; r.sy = sunZ.y; r.sz = sunZ.z;
  r.radius = fit.radius; r.centerDepth = centerDepth; r.pullback = pullback; r.texel = fit.texel;
  r.valid = true;
}

/**
 * Run nearCasterHook (pass.ts recordNear, before any caster draws). A throwing listener is logged once and dropped: it must
 * not take the shadows down (the offscreen-objects wiring catches its own failures and turns itself off first).
 */
export function callNearCasterHook(): void {
  const fn = nearCasterHook.fn;
  if (!fn) return;
  try { fn(); } catch (err) {
    nearCasterHook.fn = null;
    console.error('[dw] near-caster listener failed; dropped', err);
  }
}

/**
 * acgl2 `knobs.threeOff` (dreamweave/acgl2/install.ts): the world frame is drawn by acgl2 alone and three.js renders nothing in it. Installed by the acgl2 host (null = three
 * draws, the default); `threeOffOn()` is read by code that exists only to serve three's draw, so it can stand down: the Enhanced frame hook (no scene target, passes or composite),
 * the object batch's pre-draw walk, and the doorway cull's "three drew this wall once" rule. Callbacks, not state, so this stays a leaf module.
 */
export const threeOffGate: { active: (() => boolean) | null; frames: number } = { active: null, frames: 0 };

/** A threeOff frame was drawn (acgl2's frame, or the clear of a frame it could not draw): a world frame that never bumps three's own `info.render.frame`, so the black-frame watcher counts these. */
export function noteThreeOffFrame(): void { threeOffGate.frames++; }

/** How many threeOff frames have been drawn (see noteThreeOffFrame). */
export function threeOffFrameCount(): number { return threeOffGate.frames; }

/** Whether the frame being drawn now is one acgl2 draws alone (see `threeOffGate`). */
export function threeOffOn(): boolean { return threeOffGate.active !== null && threeOffGate.active(); }

/**
 * Whether shadow casters are live for the frame about to be drawn, by whoever draws them: three's caster pass (the effects in force carry `shadows`, `sunShadowsLive`) or, while acgl2 draws the
 * frame alone, acgl2's own near-cascade draw of the last frame (`acgl2ShadowRecord.drawn`). Three's gates say nothing under threeOff: its pass does not run there.
 */
export function casterShadowsLive(): boolean { return threeOffOn() ? acgl2ShadowRecord.drawn : sunShadowsLive.on; }
