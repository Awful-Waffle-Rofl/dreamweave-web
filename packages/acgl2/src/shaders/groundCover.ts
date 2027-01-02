/**
 * Ground cover (docs/superpowers/specs/2027-01-01-ground-cover-design.md): the shipped cards (style 8) with each plant worked out ONCE per frame instead of once per corner of its cards. NOT retail.
 *
 * `grassCover` draws the buffer: one instance a record, the card's own corner walk, facing, sway and seed (GLSL_CARD_*), and the colour of a pixel from a plant picture (shaders/plantPictures.ts) instead of
 * blade shapes worked out in the fragment stage. Every record is drawn as blades with the picture `short`; kind, head, accent and layer are not read yet.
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
import { GLSL_BLOCKS, GLSL_FRAGMENT_FOG, GLSL_PRECISION, GLSL_SWAY_CORE, GLSL_VERSION, GLSL_VERTEX_FOG } from './common.js';
import {
  GLSL_CARD_ACROSS, GLSL_CARD_CORNER, GLSL_CARD_FRAGMENT_HEAD, GLSL_CARD_FRAGMENT_LIB, GLSL_CARD_HEIGHT, GLSL_CARD_LEAN_ANGLE, GLSL_CARD_LEAN_SHARE, GLSL_CARD_RESOLVE, GLSL_CARD_SEED, GLSL_CARD_SWAY,
  GLSL_CARD_WIDTH, GLSL_GRASS_OFFSCREEN, GLSL_GRASS_VARY, GRASS_S, grassCardColour, grassCardHeader, grassCardLight, grassCardPlant,
} from './grassStyles.js';
import { COMP, GLSL_GRASS_HASH, GRASS_FADE_SOLID, GRASS_ROOT_SINK, GRASS_U, f, grassSlot, grassSlot2 } from './grass.js';
import { PLANT_PICTURES, PLANT_SHARE_SCALE, PLANT_SIZE } from './plantPictures.js';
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
/** The meta word `o_a2.w`: the bit each field starts at. Kind (from bit 0) and head are 8 bits each; the layer is bits 16 to 31, stored plus 1 (0 = none), read as `w >> 16u`. */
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
  uint kind = ${COVER_KIND.blades}u, head = 0u, layerPlus1 = 0u;
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  o_a0 = vec4(relCam.x, gy - ${grassSlot(GRASS_U.camY)}, relCam.y, H);
  o_a1 = uvec4(h0, packHalf2x16(lean), packHalf2x16(slope), packHalf2x16(vec2(${grassSlot(GRASS_U.height)}, W)));
  o_a2 = uvec4(packHalf2x16(col.rg), packHalf2x16(vec2(col.b, accent.r)), packHalf2x16(accent.gb), kind | (head << ${COVER_META.headShift}u) | (layerPlus1 << ${COVER_META.layerShift}u));
  o_a3 = vec4(light, grow);
}
`;
}

/** The capture program `grassPlace`. `receive`: with the card's five-tap shadow. */
export function coverPlaceSource(receive: boolean): ProgramSource {
  return { name: 'grassPlace', vertex: coverPlaceVertex(receive), fragment: COVER_PLACE_FRAGMENT, feedback: COVER_FEEDBACK };
}

/** The width of a plant's second and third card `dist` metres from the lattice centre: whole up to 0.75 times `farM`, gone from 1.25 times it. */
export const GLSL_COVER_NARROW = `float coverNarrow(float w, float dist, float farM) {
  return w * (1.0 - smoothstep(0.75 * farM, 1.25 * farM, dist));
}
`;

/**
 * The draw's two corrections for small plants, fitted on the real-GL smoke against look 8 (covered area and brightness).
 * COVER_SHARP, alpha to coverage only: below `belowPx` pixels wide the coverage is steepened by width / belowPx (never under `least`), about `mid`.
 * COVER_TINY, cards under `belowPx` pixels wide (in full one pixel lower): a mip `bias` levels finer, coverage under `cut` dropped and the rest raised by `gain`, and the colour raised by `light`.
 */
const COVER_SHARP = Object.freeze({ belowPx: 25, least: 0.35, mid: 0.45 });
const COVER_TINY = Object.freeze({ belowPx: 3.5, bias: 1.0, cut: 0.3, gain: 0.5, light: 0.07 });
const COVER_MODE = `u_gS[${GRASS_S.alphaMode >> 2}].${COMP[GRASS_S.alphaMode & 3]}`;

const COVER_FAR = `u_gS[${GRASS_S.coverFar >> 2}].${COMP[GRASS_S.coverFar & 3]}`;

/** The varyings of the draw program, vertex `out` and fragment `in`. */
const coverVaryings = (dir: 'in' | 'out'): string => `${dir} vec3 v_col;
${dir} vec3 v_light;
${dir} vec3 v_rel;
${dir} vec2 v_fog;
flat ${dir} float v_fade;
${dir} vec2 v_uv;
flat ${dir} float v_layer;
`;

function coverDrawVertex(): string {
  const short = PLANT_PICTURES.short;
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}layout(location = 0) in vec4 a_p0;
layout(location = 1) in uvec4 a_p1;
layout(location = 2) in uvec4 a_p2;
layout(location = 3) in vec4 a_p3;
uniform vec4 u_g[4];
uniform vec4 u_gS[4];
${GLSL_VERTEX_FOG}${GLSL_SWAY_CORE}${GLSL_GRASS_HASH}${coverVaryings('out')}// Nothing here: a position outside the clip volume (the corners of one quad all take this together, so no triangle survives clipping).
void emitNothing() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  v_col = vec3(0.0); v_light = vec3(0.0); v_rel = vec3(0.0); v_fog = vec2(0.0, 1.0); v_fade = 0.0; v_uv = vec2(0.0); v_layer = 0.0;
}
${GLSL_COVER_NARROW}void main() {
  float H = a_p0.w;
  if (H <= 0.0) { emitNothing(); return; }
  uint h0 = a_p1.x;
  vec2 relCam = a_p0.xz;
${GLSL_CARD_CORNER}  float W = unpackHalf2x16(a_p1.w).y;
  float farM = ${COVER_FAR};
  if (q > 0 && farM > 0.0) { // far plants: one card, the others narrow away
    W = coverNarrow(W, length(relCam - ${grassSlot2(GRASS_U.anchorX)}), farM);
    if (W <= 0.001) { emitNothing(); return; }
  }
${GLSL_CARD_ACROSS}  vec2 horiz = relCam + right * ((uu - 0.5) * W) + unpackHalf2x16(a_p1.y) * (vv * H); // the clump's lean, per metre of height
  vec3 pos = vec3(horiz.x, a_p0.y - ${f(GRASS_ROOT_SINK)} + vv * H, horiz.y);
${GLSL_CARD_SWAY}  gl_Position = u_viewProj * vec4(pos, 1.0);
  v_fog = vertexFog(length(pos), gl_Position.w); v_fogRel = vec4(pos, 1.0);
  uint v_seed;
${GLSL_CARD_SEED}  v_layer = float(${short.first}u + (v_seed >> 3) % ${short.count}u); // one of the pictures of a short tuft, and half of them mirrored
  v_uv = vec2((v_seed & 1u) == 1u ? 1.0 - uu : uu, vv);
  v_light = a_p3.xyz;
  v_rel = pos;
  v_fade = min(1.0, a_p3.w * ${f(GRASS_FADE_SOLID)});
  v_col = vec3(unpackHalf2x16(a_p2.x), unpackHalf2x16(a_p2.y).x);
}
`;
}

/** One texture read a pixel. A texel holds its shares times PLANT_SHARE_SCALE times the coverage, and the coverage; a blade picture has only the plant's own colour (the red share). */
function coverDrawFragment(): string {
  return `${GLSL_CARD_FRAGMENT_HEAD}uniform mediump sampler2DArray u_plants;
${coverVaryings('in')}${GLSL_FRAGMENT_FOG}out vec4 o_color;
${GLSL_CARD_FRAGMENT_LIB}void main() {
  g_hazeRel = v_rel;
  float du = max(fwidth(v_uv.x), 1e-4), mag = clamp(du * ${f(PLANT_SIZE)}, 0.05, 1.0), mid = 0.5;
  float px = 1.0 / du, tiny = clamp(${f(COVER_TINY.belowPx)} - px, 0.0, 1.0); // the card's width on screen, pixels; 1 for a card a couple of pixels wide
  if (${COVER_MODE} > 0.5 && ${COVER_MODE} < 1.5 && px < ${f(COVER_SHARP.belowPx)}) { mag = max(px / ${f(COVER_SHARP.belowPx)}, ${f(COVER_SHARP.least)}); mid = ${f(COVER_SHARP.mid)}; }
  vec4 pic = texture(u_plants, vec3(v_uv, v_layer), -0.5 - ${f(COVER_TINY.bias)} * tiny);
  if (v_fade < 1.0 && bayer8(ivec2(gl_FragCoord.xy)) >= v_fade) discard;
  // Seen closer than its texels, an edge stays a pixel wide. A small card under alpha to coverage gets more contrast: a filtered mip spreads a thin blade's coverage over many pixels, where each one
  // is only partly covered and so dim (COVER_SHARP).
  float a = clamp((pic.a - mid) / mag + mid, 0.0, 1.0);
  a = a < ${f(COVER_TINY.cut)} * tiny ? 0.0 : min(a * (1.0 + ${f(COVER_TINY.gain)} * tiny), 1.0);
${GLSL_CARD_RESOLVE}  vec3 col = v_col * (pic.r / (max(pic.a, 0.01) * ${f(PLANT_SHARE_SCALE)})) * vec3(1.0, 1.0, 1.0 - 0.15 * v_uv.y) * (1.0 + ${f(COVER_TINY.light)} * tiny);
  o_color = vec4(retailColorCeil(col, v_light, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y), a);
}
`;
}

/** The draw program `grassCover`: the record read as per-instance attributes 0 to 3 (COVER_ATTRIBS), the pictures on `u_plants`. */
export function coverDrawSource(): ProgramSource {
  return { name: 'grassCover', vertex: coverDrawVertex(), fragment: coverDrawFragment() };
}
