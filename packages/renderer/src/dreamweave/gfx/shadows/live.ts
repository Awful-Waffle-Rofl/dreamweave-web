/**
 * Whether the sun shadow pass can draw (the effects in force carry `shadows`), set by the shadows phase's effects
 * listener (index.ts) as the effects change, before the next frame. Read by code that must not hide a caster while
 * the caster pass would read its `visible` (dreamweave/world/doorwayRectCull.ts). `castShadow` alone is not that
 * signal: casters keep it after shadows leave the effects (index.ts disable clears no flag), so a page that was
 * once on High carries castShadow on every caster at Classic too. No imports: a leaf module.
 */
export const sunShadowsLive = { on: false };
