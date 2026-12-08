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
