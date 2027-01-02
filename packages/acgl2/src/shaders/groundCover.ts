/**
 * Ground cover (docs/superpowers/specs/2027-01-01-ground-cover-design.md): the shipped cards (style 8) with each plant worked out ONCE per frame instead of once per corner of its cards. NOT retail.
 *
 * `grassPlace` is a capture-only program: one POINT per lattice point (`gl_VertexID`), the rasteriser off, and the plant written into a buffer by transform feedback (grass/CoverCapture.ts). Everything it
 * works out is the card program's own text (shaders/grassStyles.ts `grassCardPlant` and the constants beside it), so it finds the same plants in the same places as style 8. It needs what the card program
 * needs, and the card program's uniforms mean the same: the `Grass`, `Frame` and `Lights` blocks, the land's layer textures, u_gI / u_g / u_gW / u_gS and, with the receiver, the shadow map.
 *
 * ---- The record: COVER_POINT_BYTES (64) bytes a point, four interleaved varyings ----------------------------------------------------------------
 *   o_a0  vec4   xyz = the ground under the plant relative to the camera, metres; w = the plant's height, metres. 0 = nothing grows at this point (every other word is 0 too).
 *   o_a1  uvec4  x = the point's hash (yaw, sway phase and blade seeds follow from it); y = half2 lean (x, z) of the top per metre of height; z = half2 ground slope (dh/dx, dh/dz);
 *                w = half2 size: the style's height and the card width, metres.
 *   o_a2  uvec4  x = half2 plant colour r, g; y = half2 (plant colour b, accent r); z = half2 accent g, b; w = kind | head << 8 | (texture layer + 1) << 16 (COVER_META).
 *   o_a3  vec4   xyz = the plant's light (shadow and lamps in); w = grow 0..1 (the rise at the edge of its reach; the dither coverage follows it).
 * Kind, head, accent and layer are for the looks that are not blades (flowers, stones, gravel). Here the kind is COVER_KIND.blades, the head 0, the accent white and there is no layer.
 */
import { GLSL_PRECISION, GLSL_VERSION } from './common.js';
import { GLSL_GRASS_OFFSCREEN, GLSL_GRASS_VARY, GLSL_CARD_HEIGHT, GLSL_CARD_LEAN_ANGLE, GLSL_CARD_LEAN_SHARE, GLSL_CARD_WIDTH, grassCardColour, grassCardHeader, grassCardLight, grassCardPlant } from './grassStyles.js';
import { GRASS_U, grassSlot } from './grass.js';
import type { ProgramSource } from './index.js';

/** The varyings `grassPlace` captures, interleaved in this order: one vec4 or uvec4 each. */
export const COVER_FEEDBACK: readonly string[] = Object.freeze(['o_a0', 'o_a1', 'o_a2', 'o_a3']);
/** Bytes of one plant's record. */
export const COVER_POINT_BYTES = 64;
/** How a draw reads the record: one attribute per varying, once per instance. `integer` = a uvec4 (vertexAttribIPointer). */
export const COVER_ATTRIBS: readonly { readonly location: number; readonly offset: number; readonly integer: boolean }[] = Object.freeze([
  { location: 0, offset: 0, integer: false }, { location: 1, offset: 16, integer: true }, { location: 2, offset: 32, integer: true }, { location: 3, offset: 48, integer: false },
]);
/** What stands at a point. */
export const COVER_KIND = Object.freeze({ blades: 0 });
/** The meta word `o_a2.w`: the bit each field starts at (the kind starts at 0; each field is 8 bits; the layer is stored plus 1, 0 = none). */
export const COVER_META = Object.freeze({ headShift: 8, layerShift: 16 });

/** The capture's fragment stage: the rasteriser is off while it runs, so it draws nothing. */
const COVER_PLACE_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}void main() {}
`;

function coverPlaceVertex(receive: boolean): string {
  return `${grassCardHeader(receive)}out vec4 o_a0;
flat out uvec4 o_a1;
flat out uvec4 o_a2;
out vec4 o_a3;
// A point where nothing grows: a record of zeros (height 0).
void emitNothing() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  o_a0 = vec4(0.0); o_a1 = uvec4(0u); o_a2 = uvec4(0u); o_a3 = vec4(0.0);
}
${GLSL_GRASS_VARY}${GLSL_GRASS_OFFSCREEN}void main() {
${grassCardPlant('gl_VertexID')}${GLSL_CARD_HEIGHT}${GLSL_CARD_WIDTH}  vec2 lean = vec2(0.0);
  if (hv > 0.0) { // a clump leans one way
    float la = ${GLSL_CARD_LEAN_ANGLE};
    lean = vec2(cos(la), sin(la)) * (${GLSL_CARD_LEAN_SHARE});
  }
  vec3 light;
${grassCardLight(receive, 'light')}  vec3 col;
${grassCardColour('col')}  vec3 accent = vec3(1.0);
  uint kind = ${COVER_KIND.blades}u, head = 0u, layer = 0u;
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  o_a0 = vec4(relCam.x, gy - ${grassSlot(GRASS_U.camY)}, relCam.y, H);
  o_a1 = uvec4(h0, packHalf2x16(lean), packHalf2x16(slope), packHalf2x16(vec2(${grassSlot(GRASS_U.height)}, W)));
  o_a2 = uvec4(packHalf2x16(col.rg), packHalf2x16(vec2(col.b, accent.r)), packHalf2x16(accent.gb), kind | (head << ${COVER_META.headShift}u) | (layer << ${COVER_META.layerShift}u));
  o_a3 = vec4(light, grow);
}
`;
}

/** The capture program `grassPlace`. `receive`: with the card's five-tap shadow. */
export function coverPlaceSource(receive: boolean): ProgramSource {
  return { name: 'grassPlace', vertex: coverPlaceVertex(receive), fragment: COVER_PLACE_FRAGMENT, feedback: COVER_FEEDBACK };
}
