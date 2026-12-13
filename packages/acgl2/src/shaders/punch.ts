/**
 * `punch` program: depth-only portal punch, retail's `D3DPolyRender::DrawPortalPolyInternal @ 0059bc90`: depth test ALWAYS with depth write on, every vertex at z = 0.99999899
 * (the far plane; alpha 0 under SRCALPHA blending, so no colour). It ERASES the terrain's depth inside the portal's screen footprint, so the building's cells drawn next
 * (`PView::DrawCells @ 005a4840`) show through the terrain at a doorway or a pit opening. The pipeline (`PIPE_PUNCH`) supplies ALWAYS, colour off and depth write on; this
 * program supplies the far z: NDC z = `PUNCH_NDC_Z` for every vertex (z = k * w, so the interpolated depth is the constant k across the polygon). Same part/block vertex
 * path as `mesh` (so a punch draw list is a mesh draw list); the host masks colour (cache.colorMask(false,...)).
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
${GLSL_BLOCKS}${partFetch(p)}void main() {
  vec3 n;
  vec3 rel = partToCameraRel(a_pos, a_normal, n);
  gl_Position = u_viewProj * vec4(rel, 1.0);
  gl_Position.z = ${PUNCH_NDC_Z.toFixed(8)} * gl_Position.w; // retail: every punch vertex at the far plane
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
