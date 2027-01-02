/**
 * Ground cover (docs/superpowers/specs/2027-01-01-ground-cover-design.md): the shipped cards (style 8) with each plant worked out ONCE per frame instead of once per corner of its cards, and with more than
 * grass: flowers, clover, ferns and weeds on green ground, gravel and loose stones on roads and bare rock, dry brush on sand. NOT retail.
 *
 * `grassPlace` is a capture-only program: one POINT per lattice point (`gl_VertexID`), the rasteriser off, and the plant written into a buffer by transform feedback (grass/CoverCapture.ts). Its plant is
 * the card program's own text (shaders/grassStyles.ts `grassCoverPlace` and the constants beside it), so today's tufts stand where style 8 stands them. What the land draws at the point is read from the
 * land's own layers (shaders/grassGround.ts `drawnGround`), and the rule and the planting table (shaders/coverPlants.ts) say what stands there. It needs what the card program needs, and the terrain
 * array `u_terr` (the darkest spot near a road point, the rock's tone).
 *
 * `grassCover` draws the buffer: one instance a record, 18 vertices. Upright plants are the card's crossed quads (its corner walk, facing, sway and seed, GLSL_CARD_*) coloured from a plant picture
 * (shaders/plantPictures.ts) with one texture read a pixel; gravel is one flat quad on the ground; a loose stone is a five sided block and pebbles are three splinters, both flat shaded from the ground's
 * texture or plain grey. A vertex a shape does not use leaves at once: index N repeats the last corner and the ones after it go outside the view, so no triangle of the strip survives there.
 *
 * ---- The record: COVER_POINT_BYTES (64) bytes a point, four interleaved varyings ----------------------------------------------------------------
 *   o_a0  vec4   xyz = the ground under the plant relative to the camera, metres; w = the plant's height, metres. 0 = nothing grows at this point (every other word is 0 too).
 *   o_a1  uvec4  x = the point's hash (yaw, sway phase and blade seeds follow from it); y = half2 lean (x, z) of the top per metre of height; z = half2 ground slope (dh/dx, dh/dz);
 *                w = half2 size: the style's height and the width, metres (a stone's or pebble's radius).
 *   o_a2  uvec4  x = half2 plant colour r, g; y = half2 (plant colour b, accent r); z = half2 accent g, b; w = kind | head << 8 | (layer + 1) << 16 (COVER_META).
 *   o_a3  vec4   xyz = the plant's light (shadow and lamps in); w = grow 0..1 (the rise at the edge of its reach; the dither coverage follows it).
 * For a plant drawn from pictures, `head` is the number of variants and the layer the first of them. For a stone or pebbles, `head` is 0 and the layer the ground's texture in the terrain array (0 = grey).
 */
import { GLSL_BLOCKS, GLSL_FRAGMENT_FOG, GLSL_PRECISION, GLSL_SWAY_CORE, GLSL_VERSION, GLSL_VERTEX_FOG } from './common.js';
import {
  GLSL_CARD_ACROSS, GLSL_CARD_CORNER, GLSL_CARD_FRAGMENT_HEAD, GLSL_CARD_FRAGMENT_LIB, GLSL_CARD_HEIGHT, GLSL_CARD_JITTER, GLSL_CARD_LEAN_ANGLE, GLSL_CARD_LEAN_SHARE, GLSL_CARD_NEAR,
  GLSL_CARD_RESOLVE, GLSL_CARD_ROOT, GLSL_CARD_SEED, GLSL_CARD_SLOPE, GLSL_CARD_SWAY, GLSL_CARD_TINT, GLSL_CARD_VARY_FACTOR, GLSL_CARD_WIDTH, GLSL_CARD_YAW, GLSL_GRASS_OFFSCREEN, GLSL_GRASS_VARY,
  GRASS_S, grassCardColour, grassCardHeader, grassCardLight, grassCoverPlace,
} from './grassStyles.js';
import { GRASS_CELL_M, GRASS_ROAD_CUTOFF, GRASS_WIN_CELLS } from '../grass/contract.js';
import { GLSL_COVER_HEIGHT, GLSL_COVER_PLANT, coverMixedSource, coverRuleSource, GLSL_COVER_NOISE_AT } from './coverPlants.js';
import { GLSL_DRAWN_GROUND, GLSL_GRASS_BILINEAR, GLSL_GRASS_PLAIN, grassGatedDensity } from './grassGround.js';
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
/** What stands at a point. 0 to 6 are crossed cards, gravel lies flat, stones and pebbles are solid. The planting table (shaders/coverPlants.ts) reads them as K_BLADES ... K_PEBBLES. */
export const COVER_KIND = Object.freeze({ blades: 0, flower: 1, clover: 2, broad: 3, fern: 4, twig: 5, brush: 6, gravel: 7, stone: 8, pebbles: 9 });
/** The meta word `o_a2.w`: the bit each field starts at. Kind (from bit 0) and head are 8 bits each; the layer is bits 16 to 31, stored plus 1 (0 = none), read as `w >> 16u`. */
export const COVER_META = Object.freeze({ headShift: 8, layerShift: 16 });

/** How far a road point moves to its darkest place, metres: at least `min`, at most `min + span`. */
export const COVER_MOVE_M = Object.freeze({ min: 0.18, span: 0.5 });

const KIND_CONSTANTS = Object.entries(COVER_KIND).map(([name, k]) => `const float K_${name.toUpperCase()} = ${f(k)};\n`).join('');

/** The capture's fragment stage: the rasteriser is off while it runs, so it draws nothing. */
const COVER_PLACE_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}void main() {}
`;

function coverPlaceVertex(receive: boolean): string {
  return `${grassCardHeader(receive)}uniform highp sampler2DArray u_terr;
out vec4 o_a0;
flat out uvec4 o_a1;
flat out uvec4 o_a2;
out vec4 o_a3;
// A point where nothing grows: a record of zeros (height 0).
void emitNothing() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  o_a0 = vec4(0.0); o_a1 = uvec4(0u); o_a2 = uvec4(0u); o_a3 = vec4(0.0);
}
${GLSL_GRASS_VARY}${GLSL_GRASS_OFFSCREEN}${GLSL_DRAWN_GROUND}${KIND_CONSTANTS}${coverRuleSource()}${coverMixedSource()}${GLSL_COVER_HEIGHT}${GLSL_COVER_NOISE_AT}${GLSL_COVER_PLANT}void main() {
${grassCoverPlace()}  // Cells that can show only today's grass leave here by today's gate (the road weight, then the best corner density), before anything is read.
  bool mixed = extra && coverMixed(vSW, vSE, vNW, vNE);
  if (!mixed && (road > ${f(GRASS_ROAD_CUTOFF)} || dist >= grassEndDist(rnd, max(max(vSW.y, vSE.y), max(vNW.y, vNE.y)), farD, radius, band))) { emitNothing(); return; }
${GLSL_CARD_ROOT}${GLSL_CARD_NEAR.replace(/\bfr\./g, 'sf.')}  // What the land draws here, and today's density. The road cutoff holds for green plants only, never for gravel and stones.
  float ty = vNear.w, ro = 0.0, layer = -1.0, keep = 0.0;
  // Every cell that is not one type all over asks what the land draws at the point: a green corner next door must not plant green things on dirt, marsh or snow. A blend without road, rock or sand costs
  // the same cell read as today's density, which it replaces.
  bool plain = ${GLSL_GRASS_PLAIN};
  if (mixed || !plain) {
    vec2 dc;
    drawnGround(cell.z, cell.w, sf, u01(gHash(h0 ^ 0x2f6b1c9du)), vNear.w, ty, layer, ro, dc);
    if (!mixed) ro = 0.0; // a road comes with road vertices: a cell without them keeps today's grass whatever its layers hold
    if (road <= ${f(GRASS_ROAD_CUTOFF)}) keep = plain ? vSW.y : dc.x >= 0.0 ? ${grassGatedDensity('dc')} : ${GLSL_GRASS_BILINEAR.replace(/\bfr\./g, 'sf.')};
  } else keep = vSW.y;
  float a = u01(gHash(h0 ^ 0x1f83d9abu)), b = u01(gHash(h0 ^ 0x5be0cd19u)), c = u01(gHash(h0 ^ 0x9b05688cu));
  float rule = coverRule(ty, ro, rnd, keep, a);
  if (rule < 0.5) { emitNothing(); return; }
  vec3 tone = vec3(0.4);
  if (rule == 3.0 && layer >= 0.0) tone = textureLod(u_terr, vec3(sf.x * 2.0, (1.0 - sf.y) * 2.0, layer), 5.0).rgb;
  float kind, dens;
  vec2 size, pics;
  vec3 pcol, accent;
  coverPlant(rule, ty, coverNoiseAt(vec2(u_gW.xy + cc), sf * ${f(GRASS_CELL_M)}), ro, a, b, c, tone, kind, dens, size, pcol, accent, pics);
  // today's grass is thinned by its own number, everything the new rules plant by the second one
  float endD = grassEndDist(rule == 1.0 ? rnd : rr, rule == 1.0 ? keep : dens, farD, radius, band);
  if (dist >= endD) { emitNothing(); return; }
  float grow = grassGrow(dist, endD, band);
  if (rule == 2.0 && ro > 0.8 && layer >= 0.0) { // on the road a point goes to the darkest of eight places round it: the joint between two stones
    float k = abs(u_sunDir.w), best = 9.0;
    vec2 shove = vec2(0.0);
    for (int i = 0; i < 8; i++) {
      float an = float(i) * 0.7853982 + 6.28 * jit.x, d = ${f(COVER_MOVE_M.min)} + ${f(COVER_MOVE_M.span)} * u01(gHash(h0 ^ uint(i + 901)));
      vec2 o = vec2(cos(an), sin(an)) * d;
      vec2 q = sf + o / ${f(GRASS_CELL_M)}; // read at the stable place: a hard choice of eight must not turn on the frame's last bits
      float l = dot(textureLod(u_terr, vec3(vec2(q.x, 1.0 - q.y) * k, layer), 1.0).rgb, vec3(0.34));
      if (l < best) { best = l; shove = o; }
    }
    shove = (clamp(fr + shove / ${f(GRASS_CELL_M)}, 0.0005, 0.9995) - fr) * ${f(GRASS_CELL_M)}; // never onto or past the cell's edge: height and slope are this cell's, and no gravel on a house's wall line
    relCam += shove; // still in its own cell, which is no house's
    fr += shove / ${f(GRASS_CELL_M)};
    sf = clamp(sf + shove / ${f(GRASS_CELL_M)}, 0.0005, 0.9995);
    gy = grassTerrainHeight(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, fr);
  }
${GLSL_CARD_SLOPE.replace('cell.x, fr)', 'cell.x, sf)')}${GLSL_CARD_HEIGHT}${GLSL_CARD_WIDTH}  bool tuft = kind == K_TUFT;
  if (tuft) { H = coverHeight(H, 1.0); kind = K_BLADES; } // today's tuft: its own height and width
  else {
    float vary = hv > 0.0 && (kind == K_BLADES || kind == K_FLOWER) ? ${GLSL_CARD_VARY_FACTOR} : 1.0;
    H = coverHeight(size.x, vary) * grow;
    W = size.y;
  }
  bool stony = kind == K_STONE || kind == K_PEBBLES;
  vec2 lean = vec2(0.0);
  if (hv > 0.0 && !stony && kind != K_GRAVEL) { // a clump leans one way
    float la = ${GLSL_CARD_LEAN_ANGLE};
    lean = vec2(cos(la), sin(la)) * (${GLSL_CARD_LEAN_SHARE});
  }
  vec3 light;
${grassCardLight(receive, 'light')}  vec3 col = pcol; // a stone's colour is ready
  if (tuft) {
${grassCardColour('col')}  } else if (!stony) {
    col = colorJitter(pcol, h0, ${GLSL_CARD_JITTER});
    if (hv > 0.0 && kind <= K_CLOVER) col *= ${GLSL_CARD_TINT};
  }
  uint head = stony ? 0u : uint(pics.y);
  uint layerPlus1 = stony ? (rule >= 3.0 && layer >= 0.0 ? uint(layer + 1.5) : 0u) : uint(pics.x + 1.5); // stones on rock and sand wear the ground's texture, the others are grey
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  o_a0 = vec4(relCam.x, gy - ${grassSlot(GRASS_U.camY)}, relCam.y, H);
  o_a1 = uvec4(h0, packHalf2x16(lean), packHalf2x16(slope), packHalf2x16(vec2(${grassSlot(GRASS_U.height)}, W)));
  o_a2 = uvec4(packHalf2x16(col.rg), packHalf2x16(vec2(col.b, accent.r)), packHalf2x16(accent.gb), uint(kind + 0.5) | (head << ${COVER_META.headShift}u) | (layerPlus1 << ${COVER_META.layerShift}u));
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

/** The varyings of the draw program, vertex `out` and fragment `in`. `v_mat`: 1 = a solid stone; how much the blade yellows toward its tip; 1 = a dense blade picture (the small-card corrections). */
const coverVaryings = (dir: 'in' | 'out'): string => `${dir} vec3 v_col;
flat ${dir} vec3 v_acc;
${dir} vec3 v_light;
${dir} vec3 v_rel;
${dir} vec2 v_fog;
flat ${dir} float v_fade;
${dir} vec2 v_uv;
flat ${dir} float v_layer;
flat ${dir} vec3 v_mat;
${dir} float v_top;
`;

const K = COVER_KIND;

function coverDrawVertex(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}layout(location = 0) in vec4 a_p0;
layout(location = 1) in uvec4 a_p1;
layout(location = 2) in uvec4 a_p2;
layout(location = 3) in vec4 a_p3;
uniform vec4 u_g[4];
uniform vec4 u_gS[4];
${GLSL_VERTEX_FOG}${GLSL_SWAY_CORE}${GLSL_GRASS_HASH}${coverVaryings('out')}// Nothing here: a position outside the clip volume (the corners of one quad all take this together, so no triangle survives clipping).
void emitNothing() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  v_col = vec3(0.0); v_acc = vec3(0.0); v_light = vec3(0.0); v_rel = vec3(0.0); v_fog = vec2(0.0, 1.0); v_fade = 0.0; v_uv = vec2(0.0); v_layer = 0.0; v_mat = vec3(0.0); v_top = 0.0;
}
${GLSL_COVER_NARROW}void main() {
  float H = a_p0.w;
  if (H <= 0.0) { emitNothing(); return; }
  uint h0 = a_p1.x;
  vec2 relCam = a_p0.xz;
  uint meta = a_p2.w, kind = meta & 255u;
  float W = unpackHalf2x16(a_p1.w).y, grow = a_p3.w;
  float layer0 = float(meta >> ${COVER_META.layerShift}u) - 1.0;
  vec3 pos;
  v_top = 0.0;
  if (kind >= ${K.stone}u) { // solid: a five sided block (17 vertices: the sides as a strip, then the lid) or three splinters of 5 vertices, the strip running on between them under the ground
    int last = kind == ${K.stone}u ? 16 : 14;
    if (gl_VertexID > last + 1) { emitNothing(); return; }
    int lv = min(gl_VertexID, last), q = 0;
    uint v_seed;
${GLSL_CARD_SEED}    float yaw = ${GLSL_CARD_YAW};
    vec2 slope = unpackHalf2x16(a_p1.z);
    vec2 uv;
    if (kind == ${K.stone}u) {
      int corner; bool top;
      if (lv < 12) { corner = (lv >> 1) % 5; top = (lv & 1) == 1; }
      else { top = true; corner = lv == 12 ? 0 : lv == 13 ? 1 : lv == 14 ? 4 : lv == 15 ? 2 : 3; }
      uint hc = gHash(h0 ^ (0x9e3779b9u * uint(corner + 1)));
      float R = W * (0.7 + 0.6 * u01(hc)) * grow;
      float an = yaw + (float(corner) + 0.55 * (u01(gHash(hc ^ 0x11u)) - 0.5)) * 1.2566371;
      vec2 off = vec2(cos(an), sin(an) * (0.55 + 0.4 * u01(gHash(h0 ^ 0x33u)))) * R * (top ? 0.34 + 0.4 * u01(gHash(hc ^ 0x44u)) : 1.0) + (top ? vec2(0.12, -0.08) * W : vec2(0.0));
      float ca = cos(yaw * 1.7), sa = sin(yaw * 1.7);
      off = vec2(ca * off.x - sa * off.y, sa * off.x + ca * off.y);
      float up = top ? H * (0.5 + 0.8 * u01(gHash(hc ^ 0x22u))) : -0.05;
      pos = vec3(relCam.x + off.x, a_p0.y + dot(slope, off) + up, relCam.y + off.y);
      uv = lv < 12 ? vec2(float(lv >> 1) * W * 1.2, up) : off;
      v_top = top ? 1.0 : 0.0;
    } else {
      int s = lv / 5, e = lv % 5;
      uint hs = gHash(h0 ^ (0x3c6ef372u + 0x9e3779b9u * uint(s)));
      float big = s == 0 ? 1.0 : 0.45 + 0.4 * u01(hs), tall = H * big, R = W * big;
      float sa = yaw + float(s) * 2.1 + u01(gHash(hs ^ 0x5u));
      vec2 at = s == 0 ? vec2(0.0) : vec2(cos(sa), sin(sa)) * (0.12 + 0.35 * u01(gHash(hs ^ 0x6u)));
      vec3 p;
      if (e == 2) { // the tip
        float ta = sa + 2.6 * (u01(gHash(hs ^ 0x9u)) - 0.5);
        vec2 tip = at + vec2(cos(ta), sin(ta)) * tall * 0.3;
        p = vec3(tip.x, tall, tip.y);
        v_top = 1.0;
      } else {
        int k = e == 4 ? 0 : e == 3 ? 2 : e;
        float an = yaw * 2.3 + float(s) + float(k) * 2.0943951;
        vec2 o = at + vec2(cos(an), sin(an)) * R;
        p = vec3(o.x, -0.05, o.y);
      }
      pos = vec3(relCam.x + p.x, a_p0.y + dot(slope, p.xz) + p.y, relCam.y + p.z);
      uv = p.xz + vec2(0.0, p.y);
    }
    // the stone's piece of the ground texture, fixed to the stone
    v_uv = uv * 0.42 + vec2(float(v_seed & 255u), float((v_seed >> 8) & 255u)) * 0.11;
    v_layer = layer0;
    v_mat = vec3(1.0, 0.0, 0.0);
  } else if (kind == ${K.gravel}u) { // a flat patch on the ground, pulled a little toward the eye so it never fights the land for depth
    if (gl_VertexID > 4) { emitNothing(); return; }
    int lv = min(gl_VertexID, 3), q = 0;
    uint v_seed;
${GLSL_CARD_SEED}    vec2 c2 = vec2(float(lv & 1), float(lv >> 1)), o = (c2 - 0.5) * W * grow;
    pos = vec3(relCam.x + o.x, a_p0.y + dot(unpackHalf2x16(a_p1.z), o) + 0.015, relCam.y + o.y) * 0.994;
    v_uv = vec2((v_seed & 1u) == 1u ? 1.0 - c2.x : c2.x, c2.y);
    v_layer = layer0 + float((v_seed >> 3) % ((meta >> ${COVER_META.headShift}u) & 255u));
    v_mat = vec3(0.0);
  } else { // crossed cards
${GLSL_CARD_CORNER}    float farM = ${COVER_FAR};
    if (q > 0 && farM > 0.0) { // far plants: one card, the others narrow away
      W = coverNarrow(W, length(relCam - ${grassSlot2(GRASS_U.anchorX)}), farM);
      if (W <= 0.001) { emitNothing(); return; }
    }
${GLSL_CARD_ACROSS}    vec2 horiz = relCam + right * ((uu - 0.5) * W) + unpackHalf2x16(a_p1.y) * (vv * H); // the clump's lean, per metre of height
    pos = vec3(horiz.x, a_p0.y - ${f(GRASS_ROOT_SINK)} + vv * H, horiz.y);
    // Every plant but today's tuft stands along the ground's slope, as in the approved look (a fern is a metre wide). Today's tuft keeps the card program's flat base.
    if (kind != ${K.blades}u || layer0 != ${f(PLANT_PICTURES.short.first)}) pos.y += dot(unpackHalf2x16(a_p1.z), right * ((uu - 0.5) * W));
    vec3 still = pos;
${GLSL_CARD_SWAY}    pos = mix(still, pos, kind == ${K.twig}u || kind == ${K.brush}u ? 0.25 : 1.0); // dry wood barely moves
    uint v_seed;
${GLSL_CARD_SEED}    v_layer = layer0 + float((v_seed >> 3) % ((meta >> ${COVER_META.headShift}u) & 255u)); // one of the plant's pictures, and half of them mirrored
    v_uv = vec2((v_seed & 1u) == 1u ? 1.0 - uu : uu, vv);
    bool blades = kind <= ${K.flower}u;
    v_mat = vec3(0.0, blades ? 0.15 : 0.0, blades ? 1.0 : 0.0);
  }
  gl_Position = u_viewProj * vec4(pos, 1.0);
  v_fog = vertexFog(length(pos), gl_Position.w); v_fogRel = vec4(pos, 1.0);
  v_light = a_p3.xyz;
  v_rel = pos;
  v_fade = min(1.0, grow * ${f(GRASS_FADE_SOLID)});
  vec2 cb = unpackHalf2x16(a_p2.y);
  v_col = vec3(unpackHalf2x16(a_p2.x), cb.x);
  v_acc = vec3(cb.y, unpackHalf2x16(a_p2.z));
}
`;
}

/**
 * The plant picture's read of one pixel: `pic`, the coverage `a` and `lift`, the colour's factor. A texel holds its shares times PLANT_SHARE_SCALE times the coverage, and the coverage. The two small-card
 * corrections are fitted to dense blade pictures and hold for those only (v_mat.z): they would erase a sparse picture (gravel, dry brush, a twig) at a distance. The GL smoke swaps this text for a
 * reference that reads the sharpest mip.
 */
export const GLSL_COVER_LOOKUP = `  float du = max(fwidth(v_uv.x), 1e-4), mag = clamp(du * ${f(PLANT_SIZE)}, 0.05, 1.0), mid = 0.5;
  float px = 1.0 / du, tiny = clamp(${f(COVER_TINY.belowPx)} - px, 0.0, 1.0) * v_mat.z; // the card's width on screen, pixels; 1 for a blade card a couple of pixels wide
  if (v_mat.z > 0.5 && ${COVER_MODE} > 0.5 && ${COVER_MODE} < 1.5 && px < ${f(COVER_SHARP.belowPx)}) { mag = max(px / ${f(COVER_SHARP.belowPx)}, ${f(COVER_SHARP.least)}); mid = ${f(COVER_SHARP.mid)}; }
  vec4 pic = texture(u_plants, vec3(v_uv, v_layer), -0.5 - ${f(COVER_TINY.bias)} * tiny);
  if (v_fade < 1.0 && bayer8(ivec2(gl_FragCoord.xy)) >= v_fade) discard;
  // Seen closer than its texels, an edge stays a pixel wide. A small blade card under alpha to coverage gets more contrast: a filtered mip spreads a thin blade's coverage over many pixels, where each
  // one is only partly covered and so dim (COVER_SHARP).
  float a = clamp((pic.a - mid) / mag + mid, 0.0, 1.0);
  a = a < ${f(COVER_TINY.cut)} * tiny ? 0.0 : min(a * (1.0 + ${f(COVER_TINY.gain)} * tiny), 1.0);
  float lift = 1.0 + ${f(COVER_TINY.light)} * tiny;
`;

/** One texture read a pixel: a plant reads its picture, a stone on rock or sand the ground's texture. Only a blade picture has no accent and no flower centre. */
function coverDrawFragment(): string {
  return `${GLSL_CARD_FRAGMENT_HEAD}uniform mediump sampler2DArray u_plants;
uniform mediump sampler2DArray u_terr;
${coverVaryings('in')}${GLSL_FRAGMENT_FOG}out vec4 o_color;
${GLSL_CARD_FRAGMENT_LIB}void main() {
  g_hazeRel = v_rel;
  if (v_mat.x > 0.5) { // a stone or pebbles: flat faces, lit by the side they turn to the sun
    if (v_fade < 1.0 && bayer8(ivec2(gl_FragCoord.xy)) >= v_fade) discard;
    vec3 N = normalize(cross(dFdx(v_rel), dFdy(v_rel)));
    if (dot(N, v_rel) > 0.0) N = -N;
    float facet = clamp(dot(N, u_sunDir.xyz), 0.0, 1.0), up = clamp(N.y, 0.0, 1.0);
    vec3 stone = v_layer >= 0.0 ? texture(u_terr, vec3(v_uv, v_layer)).rgb : vec3(0.45);
    stone = mix(vec3(dot(stone, vec3(0.34))), stone, 0.72) * v_col * (0.5 + 0.55 * facet + 0.24 * up) * mix(0.5, 1.0, smoothstep(0.0, 0.7, v_top));
    o_color = vec4(retailColorCeil(stone, v_light, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y), 1.0);
    return;
  }
${GLSL_COVER_LOOKUP}${GLSL_CARD_RESOLVE}  vec3 share = pic.rgb / (max(pic.a, 0.01) * ${f(PLANT_SHARE_SCALE)}); // of the plant's colour, its accent and a flower's centre
  vec3 col = (v_col * share.r * vec3(1.0, 1.0, 1.0 - v_mat.y * v_uv.y) + v_acc * share.g + vec3(0.72, 0.56, 0.16) * share.b) * lift;
  o_color = vec4(retailColorCeil(col, v_light, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y), a);
}
`;
}

/** The draw program `grassCover`: the record read as per-instance attributes 0 to 3 (COVER_ATTRIBS), the pictures on `u_plants`. */
export function coverDrawSource(): ProgramSource {
  return { name: 'grassCover', vertex: coverDrawVertex(), fragment: coverDrawFragment() };
}
