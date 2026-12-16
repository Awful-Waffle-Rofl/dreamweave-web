/**
 * `punch` program: the depth-only portal punch, in two passes selected by `u_pass` (the pipeline's `pass`):
 *   u_pass 0, the ERASE (`PIPE_PUNCH`): retail's `D3DPolyRender::DrawPortalPolyInternal @ 0059bc90`: depth test ALWAYS with depth write on, every vertex at z = 0.99999899
 *     (the far plane; alpha 0 under SRCALPHA blending, so no colour). It erases the terrain's depth inside the portal's screen footprint, so the building's cells drawn next
 *     (`PView::DrawCells @ 005a4840`) show through the terrain at a doorway or a pit opening. The pipeline supplies ALWAYS, colour off and depth write on, and a stencil test that
 *     keeps it to the pixels the mark pass set; this program supplies the far z: NDC z = `PUNCH_NDC_Z` for every vertex (z = k * w, so the interpolated depth is the constant k).
 *   u_pass 1, the MARK (`PIPE_PUNCH_MARK`): the portal polygon at its REAL depth, depth test LESS against the terrain, no depth or colour write, a stencil bit written where it passes.
 * Retail runs the erase alone because its per-land-cell order (terrain, then that cell's building) lets a nearer cell's terrain draw over a doorway behind it. This renderer draws ALL
 * terrain first, so an erase alone would also punch a doorway the terrain hides (the owner's depth bug, 2026-12-14: doors, steps and crates drawn over the hill in front of them).
 * The mark pass is pre-acgl2 build fdf0e334's `portalPunchMarkMaterial` (world/PortalPunch.ts): a doorway wholly behind terrain marks nothing, so its erase does nothing.
 * Same part/block vertex path as `mesh` (so a punch draw list is a mesh draw list); the host masks colour (cache.colorMask(false,...)).
 */
import { PORTAL_PUNCH_D3D_Z } from '@ac/world-geom';
import { GLSL_BLOCKS, GLSL_PRECISION, GLSL_VERSION, multiDrawHeader, partFetch, type ShaderParams } from './common.js';

/** The punch's NDC z in GL's [-1, 1] range: D3D's 0.99999899 (retail DrawPortalPolyInternal's vertex z) as 2 z - 1. */
export const PUNCH_NDC_Z = 2 * PORTAL_PUNCH_D3D_Z - 1;

export function punchVertex(p: ShaderParams): string {
  return `${GLSL_VERSION}${multiDrawHeader(p)}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
${GLSL_BLOCKS}${partFetch(p)}uniform int u_pass;
void main() {
  vec3 n;
  vec3 rel = partToCameraRel(a_pos, a_normal, n);
  gl_Position = u_viewProj * vec4(rel, 1.0);
  if (u_pass == 0) gl_Position.z = ${PUNCH_NDC_Z.toFixed(8)} * gl_Position.w; // the erase: retail's every punch vertex at the far plane; the mark (u_pass 1) keeps the real depth
}
`;
}

export function punchFragment(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}out vec4 o_color;
void main() {
  o_color = vec4(0.0);
}
`;
}
