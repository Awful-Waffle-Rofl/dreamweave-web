/**
 * `grass` program (Enhanced passive grass PoC, grass/contract.ts): short wind-swayed blades on grassy terrain around the character (the camera with no anchor), ONE instanced attribute-less draw. NOT retail.
 *
 * Nothing is read from a vertex buffer. `gl_InstanceID` names a point of a world-snapped square lattice of spacing `1 / sqrt(density)` metres, centred on the lattice centre's tile (the character's; the camera's with no anchor) and
 * covering the draw radius; `gl_VertexID` (0..GRASS_VERTS_PER_BLADE - 1) names a vertex of the blade drawn as a TRIANGLE_STRIP: three left/right pairs at 0, 1/3 and 2/3 of the height and one
 * tip vertex (the fourth pair collapses to a point because the width tapers to 0 at the top).
 *
 * ---- Stability: the integer tile index --------------------------------------------------------------------------------------------------------
 * The per-point random numbers come from an integer hash of the point's WORLD lattice tile index (`u_gI.xy + (di, dj)`), so a blade keeps its jitter, height, lean and phase as the centre
 * moves, and no world coordinate ever reaches float32: the host (GrassPass) splits the lattice centre into its lattice tile (an integer pair) and the fraction of a tile past it (computed in doubles),
 * and every position here is relative to the centre (the geometry is then made camera-relative by the anchor offset).
 *
 * ---- Uniforms (all set per frame by GrassPass; the window block is uploaded only when the field repacks) ----------------------------------------
 *   uniform ivec4 u_gI      x, y = the lattice centre's tile (world index: floor(world / spacing)); z = lattice side N (the instance count is N * N); w = (N - 1) / 2.
 *   uniform vec4  u_g[4]    [0] = (centre fraction in tiles x, z, spacing m, radius m)
 *                           [1] = (window SW vertex minus the lattice centre x, z in metres, camera height m, clock s)
 *                           [2] = (blade height m, blade width m, far density 0..1, wind gain)
 *                           [3] = (edge fade fraction of the radius, read by the shell styles only; lattice centre minus camera x, z in metres; the rise band in metres)
 *                           The lattice CENTRE is the character (FrameInput.anchorChar), or the camera with no anchor: radius, thinning, fade and window are measured from it, so turning the camera on its boom changes none of them.
 *   block Grass (binding UBO_BINDING_GRASS, std140)   g_vtx[100], g_cell[81]: see grass/contract.ts for the layout.
 *
 * ---- What a point does -----------------------------------------------------------------------------------------------------------------------------
 * jitter inside its tile; reject when outside the radius circle or the 9 x 9 cell window; reject on a building landcell (g_cell.y) or a high road weight (bilinear g_vtx.z); keep with probability
 * `ground keep (shaders/grassGround.ts: the density of the ground the land shader draws at this point, gated by its grass share) * linear thinning from 1 at the lattice centre to farDensity at the radius`. The gates run cheapest first: the road weight, then the best corner density (the drawn ground never has more: its types are the corners' types), then the ground read. A rejected point emits a degenerate position (clipped away: no fragments, no rasteriser work).
 * Ground height is the exact terrain triangle (`grassTerrainHeight`: the four corner heights and the split bit, LandblockMesh.buildGeometry's two triangles), so a blade stands on the drawn surface.
 *
 * Wind: V5's `swayCore` with a per-blade hash phase and the frame clock, times GRASS_SWAY_SCALE and the `wind` gain (swayCore's tip travel is 4.5 percent of the height, which is a few
 * centimetres on a 0.4 m blade: the scale makes it read as grass). The blade also carries a fixed lean and a curve (offset grows with the square of the height fraction).
 *
 * Edge: a blade rises over `fadeBandM` metres up to its own end distance, at the latest the radius (GLSL_GRASS_GROW), and V4's `bayer8` dithers the start of the rise (a flat per-blade fade, `v_fade`). Lighting and fog are the `land` program's: `vertexLight` (hdr ceiling, hemisphere
 * tint) with the terrain triangle's normal, `vertexFog`, `retailColorCeil` and the haze fog colour, so a blade matches the ground at noon and at dusk. The colour is a per-terrain-type tint
 * darkened toward the root. Sun shadows (`receive`, GrassInput.receiveShadow): ONE tap of the shadow map at the blade's root in the vertex stage (shaders/shadow.ts GLSL_SHADOW_RECEIVE_GRASS), applied to the whole blade's
 * light the way the `land` fragment applies it, so a blade in shade matches the shadowed ground. Lamp, torch and weapon light: the `land` program's glow term at the same root (GLSL_GRASS_GLOW). The receiver is compiled out when the frame does not ask: the source then carries no shadow text. The pipeline is opaque: depth test and write, no cull, no blend.
 */
import {
  GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_DETAIL_FADE, GLSL_FOG_COLOR_HAZE, GLSL_GLOW, GLSL_LIGHTS_BLOCK, GLSL_PRECISION, GLSL_SWAY_CORE, GLSL_VERTEX_FOG, GLSL_FRAGMENT_FOG, GLSL_VERSION, vertexLight,
} from './common.js';
import { GLSL_SHADOW_RECEIVE_GRASS } from './shadow.js';
import { GLSL_GRASS_GROUND } from './grassGround.js';
import { GRASS_CELL_M, GRASS_CELL_VEC4, GRASS_ROAD_CUTOFF, GRASS_VTX_VEC4, GRASS_WIN_CELLS, GRASS_WIN_VERTS } from '../grass/contract.js';

/** Vertices of one blade (TRIANGLE_STRIP: three left/right pairs and the tip). */
export const GRASS_VERTS_PER_BLADE = 7;
/** The most lattice points one draw submits (side 511 at most); a larger request is thinned by widening the spacing (GrassPass). */
export const GRASS_MAX_INSTANCES = 1 << 18;
/** Multiplier on `swayCore`'s offset (its tip travel is tuned for trees). */
export const GRASS_SWAY_SCALE = 5;
/** A blade's root is sunk this far below the terrain surface (m) so a gap never shows between the blade and a sloping triangle. */
export const GRASS_ROOT_SINK = 0.02;
/** Road weight (bilinear of g_vtx.z) above which a point is rejected. */
/** The blade's lean at the tip as a fraction of its height (a hash scales it from 0 to this), and its height and width variation (a hash scales each from `1 - v` to `1 + v`). */
export const GRASS_LEAN_MAX = 0.35;
export const GRASS_HEIGHT_VAR = 0.45;
export const GRASS_WIDTH_VAR = 0.2;

/**
 * Blade colour by terrain type (gamma-space texel values like the terrain textures; a stand-in for sampling the cell's base layer, which is the finished version's job). Types per the region's
 * TerrainDesc order [?] (grass/contract.ts GRASS_DENSITY_BY_TYPE): 1 Grassland, 3 LushGrass, 4 MarshSparseSwamp, 8 PatchyDirt, 9 PatchyGrassland,
 * 14 SemiBarrenRock, 21 forestfloor, 28 Moss.
 */
export const GRASS_TINTS: Readonly<Record<number, readonly [number, number, number]>> = Object.freeze({
  1: [0.34, 0.5, 0.18], 3: [0.2, 0.4, 0.13], 4: [0.36, 0.4, 0.2], 8: [0.46, 0.46, 0.22], 9: [0.4, 0.5, 0.2], 21: [0.34, 0.5, 0.17], 28: [0.4, 0.5, 0.2], 14: [0.27, 0.38, 0.17],
});
export const GRASS_TINT_DEFAULT: readonly [number, number, number] = [0.34, 0.48, 0.18];

export const f = (n: number): string => { const s = String(n); return /[.e]/.test(s) ? s : `${s}.0`; };

/**
 * The exact terrain height at the fractional position `f` = (east, north) in a cell, from the four corner heights and the split flag (1 = the NW-SE diagonal: triangles sw-nw-se and se-nw-ne;
 * 0 = the SW-NE diagonal: sw-nw-ne and sw-ne-se, LandblockMesh.buildGeometry). Written in the subset tests/_harness/glslEval.ts runs, so a test evaluates this very text against `grassTerrainHeight`.
 */
export const GLSL_GRASS_HEIGHT = `float grassTerrainHeight(float hSW, float hNW, float hSE, float hNE, float split, vec2 f) {
  float diagNWSE = f.x + f.y <= 1.0 ? hSW + f.x * (hSE - hSW) + f.y * (hNW - hSW) : hNE + (1.0 - f.x) * (hNW - hNE) + (1.0 - f.y) * (hSE - hNE);
  float diagSWNE = f.y >= f.x ? hSW + f.y * (hNW - hSW) + f.x * (hNE - hNW) : hSW + f.x * (hSE - hSW) + f.y * (hNE - hSE);
  return split > 0.5 ? diagNWSE : diagSWNE;
}
`;

/** The slope (dh/dx, dh/dz) of the same triangle, per cell (divide by the cell edge for metres): the blade's light normal is (-sx, 1, -sz) normalised. */
export const GLSL_GRASS_SLOPE = `vec2 grassTerrainSlope(float hSW, float hNW, float hSE, float hNE, float split, vec2 f) {
  vec2 aNWSE = f.x + f.y <= 1.0 ? vec2(hSE - hSW, hNW - hSW) : vec2(hNE - hNW, hNE - hSE);
  vec2 aSWNE = f.y >= f.x ? vec2(hNE - hNW, hNW - hSW) : vec2(hSE - hSW, hNE - hSE);
  return split > 0.5 ? aNWSE : aSWNE;
}
`;

/** The JS twin of `grassTerrainHeight` (same triangles, same arithmetic order): hSW etc. are the corner heights, (fx, fz) the fractional position east and north in the cell. */
export function grassTerrainHeight(hSW: number, hNW: number, hSE: number, hNE: number, split: number, fx: number, fz: number): number {
  if (split > 0.5) {
    return fx + fz <= 1 ? hSW + fx * (hSE - hSW) + fz * (hNW - hSW) : hNE + (1 - fx) * (hNW - hNE) + (1 - fz) * (hSE - hNE);
  }
  return fz >= fx ? hSW + fz * (hNW - hSW) + fx * (hNE - hNW) : hSW + fx * (hSE - hSW) + fz * (hNE - hSE);
}

/** The JS twin of `grassTerrainSlope`: [dh/dx, dh/dz] per cell. */
export function grassTerrainSlope(hSW: number, hNW: number, hSE: number, hNE: number, split: number, fx: number, fz: number): [number, number] {
  if (split > 0.5) return fx + fz <= 1 ? [hSE - hSW, hNW - hSW] : [hNE - hNW, hNE - hSE];
  return fz >= fx ? [hNE - hNW, hNW - hSW] : [hSE - hSW, hNE - hSE];
}

/**
 * The float slots of `uniform vec4 u_g[4]` as flat indices (slot = 4 * vec4 index + component): the ONE table `GrassPass.stage` writes by and the shader text reads by, so the two cannot
 * drift apart; tests/verify-acgl2-grass-shader.ts pins the numbers themselves (a swap of two slots on one side only would otherwise go unnoticed).
 */
export const GRASS_U = {
  fracX: 0, fracZ: 1, spacing: 2, radius: 3,
  winX: 4, winZ: 5, camY: 6, time: 7,
  height: 8, width: 9, farDensity: 10, wind: 11,
  fade: 12, anchorX: 13, anchorZ: 14, band: 15,
} as const;
/** The components of `uniform ivec4 u_gI`. */
export const GRASS_I = { tileX: 0, tileZ: 1, side: 2, half: 3 } as const;
export const COMP = 'xyzw';
/** GLSL for one float slot of `u_g`, e.g. `u_g[2].z`. */
export function grassSlot(slot: number): string { return `u_g[${slot >> 2}].${COMP[slot & 3]}`; }
/** GLSL for the two slots (slot, slot + 1) of `u_g` as swizzle, e.g. `u_g[0].xy`; they must share a vec4. */
export function grassSlot2(slot: number): string { return `u_g[${slot >> 2}].${COMP[slot & 3]}${COMP[(slot & 3) + 1]}`; }
const gu = grassSlot;

/**
 * A blade has no on / off distance: it rises out of the ground over `band` metres of the character's approach. The thinning keep test `rnd < keep * mix(1, farDensity, dist / radius)` is solved for
 * the point's own distance, pushed out by GRASS_FADE_SHIFT of the band (so height times coverage per ring stays about what the hard switch gave; the outermost band is shorter and more solid) and held at the radius, and the blade's height and dither coverage follow a smoothstep that
 * reaches 0 there. One rule for the mid range and the outer edge. It depends on the point and on the character's distance only: nothing changes when the camera turns or nothing moves.
 */
export const GRASS_FADE_SHIFT = 0.625;
/** The dither coverage is `grow` times this, held at 1: a blade is solid by the middle of its rise, so the rise itself is what the eye follows. */
export const GRASS_FADE_SOLID = 2;
export const GLSL_GRASS_GROW = `float grassEndDist(float rnd, float keep, float farDensity, float radius, float band) {
  if (rnd >= keep) return 0.0;
  float solved = radius * (1.0 - rnd / keep) / max(1.0 - farDensity, 0.0001);
  return min(radius, solved + ${f(GRASS_FADE_SHIFT)} * band);
}
float grassGrow(float dist, float end, float band) {
  return smoothstep(0.0, 1.0, (end - dist) / max(band, 0.0001));
}
`;

export const GLSL_GRASS_HASH = `// A 32-bit integer hash (a "lowbias32" finaliser) and its [0, 1) float: the per-tile random numbers.
uint gHash(uint x) {
  x ^= x >> 16u; x *= 0x7feb352du; x ^= x >> 15u; x *= 0x846ca68bu; x ^= x >> 16u;
  return x;
}
uint gHash2(ivec2 t) { return gHash(uint(t.x) * 0x9e3779b1u + gHash(uint(t.y) ^ 0x85ebca6bu)); }
float u01(uint h) { return float(h >> 8) * (1.0 / 16777216.0); }
`;

/**
 * The lamp, torch and weapon light on the grass (gl/Lights.ts "Glow lights"): the `land` fragment's own term (`glowLight`, the same 8 slots, wrap and falloff), taken in the VERTEX stage at the instance's root
 * on the ground with the ground's normal, and added to the light after the shadow, as `land` adds it. So a tuft takes the light of the ground it stands on: every vertex of a blade, clump or card works out
 * the same value (a shell has no root: it takes the term at each corner of its ground quads and interpolates). The fragment stage is unchanged and clamps the sum to the same ceiling. A vertex that is
 * drawn runs at most GLOW_MAX lights; a frame with no glow light pays one compare.
 */
export const GLSL_GRASS_GLOW = `${GLSL_LIGHTS_BLOCK}${GLSL_GLOW}vec3 grassGlow(vec3 rel, vec3 n) {
  if (u_lightCount.z == 0) return vec3(0.0);
  return glowLight(rel, n);
}
`;

/** The tint chain, generated from GRASS_TINTS so the shader and the table cannot drift apart. */
function tintFunction(): string {
  const lines = Object.entries(GRASS_TINTS).map(([t, c]) => `  if (ty == ${t}) return vec3(${f(c[0])}, ${f(c[1])}, ${f(c[2])});`);
  const d = GRASS_TINT_DEFAULT;
  return `vec3 grassTint(int ty) {
${lines.join('\n')}
  return vec3(${f(d[0])}, ${f(d[1])}, ${f(d[2])});
}
`;
}

/** `receive`: the shadow-receiving variant (one root tap, see the header); false is the program without the receiver. */
export function grassVertex(receive = false): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}layout(std140) uniform Grass {
  vec4 g_vtx[${GRASS_VTX_VEC4}];
  vec4 g_cell[${GRASS_CELL_VEC4}];
};
uniform ivec4 u_gI;
uniform vec4 u_g[4];
${GLSL_VERTEX_FOG}${vertexLight('1.0', true, true)}${receive ? GLSL_SHADOW_RECEIVE_GRASS : ''}${GLSL_GRASS_GLOW}${GLSL_SWAY_CORE}${GLSL_GRASS_HEIGHT}${GLSL_GRASS_SLOPE}${GLSL_GRASS_HASH}${tintFunction()}${GLSL_GRASS_GROW}${GLSL_GRASS_GROUND}out vec3 v_col;
out vec3 v_light;
out vec3 v_rel;
out vec2 v_fog;
flat out float v_fade;
// A point that draws nothing: a position outside the clip volume (every vertex of the blade is the same point, so no triangle survives clipping).
void emitNothing() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  v_col = vec3(0.0); v_light = vec3(0.0); v_rel = vec3(0.0); v_fog = vec2(0.0, 1.0); v_fade = 0.0;
}
void main() {
  int side = u_gI.${COMP[GRASS_I.side]};
  int di = gl_InstanceID % side - u_gI.${COMP[GRASS_I.half]};
  int dj = gl_InstanceID / side - u_gI.${COMP[GRASS_I.half]};
  float spacing = ${gu(GRASS_U.spacing)}, radius = ${gu(GRASS_U.radius)};
  uint h0 = gHash2(u_gI.${COMP[GRASS_I.tileX]}${COMP[GRASS_I.tileZ]} + ivec2(di, dj));
  // The point: its tile's lower corner plus a jitter inside the tile, relative to the lattice centre (the character; the camera with no anchor), metres (east, north).
  vec2 rel = (vec2(float(di), float(dj)) + vec2(u01(h0), u01(gHash(h0 ^ 0x68bc21ebu))) - ${grassSlot2(GRASS_U.fracX)}) * spacing;
  float dist = length(rel);
  if (dist >= radius) { emitNothing(); return; }
  vec2 relCam = rel + ${grassSlot2(GRASS_U.anchorX)}; // relative to the camera, where the geometry is drawn
  // The window: the block of terrain data around the lattice centre.
  vec2 wl = rel - ${grassSlot2(GRASS_U.winX)};
  if (wl.x < 0.0 || wl.y < 0.0 || wl.x >= ${f(GRASS_CELL_M * GRASS_WIN_CELLS)} || wl.y >= ${f(GRASS_CELL_M * GRASS_WIN_CELLS)}) { emitNothing(); return; }
  vec2 cf = wl / ${f(GRASS_CELL_M)};
  ivec2 cc = ivec2(cf);
  vec2 fr = cf - vec2(cc);
  vec4 cell = g_cell[cc.x + cc.y * ${GRASS_WIN_CELLS}];
  if (cell.y > 0.5) { emitNothing(); return; }
  int vi = cc.x + cc.y * ${GRASS_WIN_VERTS};
  vec4 vSW = g_vtx[vi], vSE = g_vtx[vi + 1], vNW = g_vtx[vi + ${GRASS_WIN_VERTS}], vNE = g_vtx[vi + ${GRASS_WIN_VERTS + 1}];
  float road = mix(mix(vSW.z, vSE.z, fr.x), mix(vNW.z, vNE.z, fr.x), fr.y);
  float rnd = u01(gHash(h0 ^ 0xa511e9b3u));
  float farD = ${gu(GRASS_U.farDensity)}, band = ${gu(GRASS_U.band)};
  if (road > ${f(GRASS_ROAD_CUTOFF)} || dist >= grassEndDist(rnd, max(max(vSW.y, vSE.y), max(vNW.y, vNE.y)), farD, radius, band)) { emitNothing(); return; }
  float endD = grassEndDist(rnd, grassGroundKeep(vSW, vSE, vNW, vNE, cell, fr), farD, radius, band);
  if (dist >= endD) { emitNothing(); return; }
  float grow = grassGrow(dist, endD, band);
  // The terrain under the point: exact height and the triangle's slope.
  float gy = grassTerrainHeight(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, fr);
  vec2 slope = grassTerrainSlope(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, fr) / ${f(GRASS_CELL_M)};
  vec3 nrm = normalize(vec3(-slope.x, 1.0, -slope.y));
  // The blade's own numbers.
  uint h1 = gHash(h0 ^ 0x1b873593u), h2 = gHash(h0 ^ 0x2c1b3c6du), h3 = gHash(h0 ^ 0x297a2d39u);
  float bladeH = ${gu(GRASS_U.height)} * (${f(1 - GRASS_HEIGHT_VAR)} + ${f(2 * GRASS_HEIGHT_VAR)} * u01(h1)) * grow;
  float bladeW = ${gu(GRASS_U.width)} * (${f(1 - GRASS_WIDTH_VAR)} + ${f(2 * GRASS_WIDTH_VAR)} * u01(h2));
  float yaw = 6.2831853 * u01(h3);
  float leanYaw = 6.2831853 * u01(gHash(h1 ^ 0x9e3779b9u));
  float lean = bladeH * ${f(GRASS_LEAN_MAX)} * u01(gHash(h2 ^ 0x85ebca6bu));
  float phase = u01(gHash(h3 ^ 0xc2b2ae35u));
  float tone = u01(gHash(h0 ^ 0x7f4a7c15u));
  // This vertex: pair (gl_VertexID >> 1) at t = 0, 1/3, 2/3, 1 of the height, left or right by the low bit; the width tapers to nothing at t = 1.
  int k = gl_VertexID;
  float t = float(k >> 1) / 3.0;
  float sideSign = (k & 1) == 0 ? -1.0 : 1.0;
  vec2 right = vec2(cos(yaw), sin(yaw));
  vec2 leanDir = vec2(cos(leanYaw), sin(leanYaw));
  vec2 horiz = relCam + right * (sideSign * 0.5 * bladeW * (1.0 - t)) + leanDir * (lean * t * t);
  vec3 pos = vec3(horiz.x, gy - ${gu(GRASS_U.camY)} - ${f(GRASS_ROOT_SINK)} + t * bladeH, horiz.y);
  pos += swayCore(t * bladeH, bladeH, phase, ${gu(GRASS_U.time)}) * (${f(GRASS_SWAY_SCALE)} * ${gu(GRASS_U.wind)});
  gl_Position = u_viewProj * vec4(pos, 1.0);
  v_fog = vertexFog(length(pos), gl_Position.w); v_fogRel = vec4(pos, 1.0);
  v_light = ${receive ? 'grassShadowLight(vertexLight(nrm), nrm, grassShadowVis(vec3(relCam.x, gy - ' + gu(GRASS_U.camY) + ', relCam.y), nrm))' : 'vertexLight(nrm)'};
  v_light += grassGlow(vec3(relCam.x, gy - ${gu(GRASS_U.camY)}, relCam.y), nrm);
  v_rel = pos;
  // Appearance: the dither coverage follows the blade's own rise (GLSL_GRASS_GROW).
  v_fade = min(1.0, grow * ${f(GRASS_FADE_SOLID)});
  vec4 vNear = fr.y < 0.5 ? (fr.x < 0.5 ? vSW : vSE) : (fr.x < 0.5 ? vNW : vNE);
  v_col = grassTint(int(vNear.w + 0.5)) * mix(0.45, 1.0, t) * (0.85 + 0.3 * tone);
}
`;
}

export function grassFragment(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}in vec3 v_col;
in vec3 v_light;
in vec3 v_rel;
in vec2 v_fog;
${GLSL_FRAGMENT_FOG}flat in float v_fade;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${GLSL_FOG_COLOR_HAZE}${GLSL_COLOR_PATH}${GLSL_DETAIL_FADE}void main() {
  g_hazeRel = v_rel; // the haze tint's view ray (GLSL_FOG_COLOR_HAZE)
  if (v_fade < 1.0 && bayer8(ivec2(gl_FragCoord.xy)) >= v_fade) discard;
  o_color = vec4(retailColorCeil(v_col, v_light, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y), 1.0);
}
`;
}

/** The JS twin of `gHash` (GLSL uint arithmetic is mod 2^32: Math.imul and `>>> 0`). */
export function grassHash(x: number): number {
  x = (x >>> 0) ^ ((x >>> 0) >>> 16); x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15; x = Math.imul(x >>> 0, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}
/** The JS twin of `gHash2`: the hash of a world lattice tile. */
export function grassHash2(tx: number, tz: number): number {
  return grassHash((Math.imul(tx | 0, 0x9e3779b1) + grassHash(((tz | 0) ^ 0x85ebca6b) >>> 0)) >>> 0);
}
/** The JS twin of `u01`: the top 24 bits of a hash as a float in [0, 1). */
export function grassU01(h: number): number { return (h >>> 8) / 16777216; }

/**
 * The JS twin of the shader's placement step, in doubles: the position relative to the lattice CENTRE (metres east, north; add the anchor offset `uni[GRASS_U.anchorX/Z]` for a camera-relative one) of lattice point (di, dj) of the frame whose uniforms are `ints` (u_gI) and
 * `uni` (u_g, flattened): `(tile offset + jitter - centre fraction) * spacing`, the jitter taken from the hash of the point's WORLD tile (`ints` tile + (di, dj)). Writes into `out`.
 */
export function grassPlacement(ints: ArrayLike<number>, uni: ArrayLike<number>, di: number, dj: number, out: [number, number]): [number, number] {
  const h0 = grassHash2(ints[GRASS_I.tileX] + di, ints[GRASS_I.tileZ] + dj);
  const sp = uni[GRASS_U.spacing];
  out[0] = (di + grassU01(h0) - uni[GRASS_U.fracX]) * sp;
  out[1] = (dj + grassU01(grassHash((h0 ^ 0x68bc21eb) >>> 0)) - uni[GRASS_U.fracZ]) * sp;
  return out;
}

/**
 * The JS twin of the shader's bilinear read of one component of the window block (`mix(mix(vSW, vSE, fr.x), mix(vNW, vNE, fr.x), fr.y)`): `data` is GrassField.data (vec4 per vertex),
 * (col, row) the cell, (fx, fz) the fraction in it, `comp` 1 for the density, 2 for the road weight.
 */
export function grassBilinear(data: ArrayLike<number>, col: number, row: number, fx: number, fz: number, comp: number): number {
  const vi = col + row * GRASS_WIN_VERTS;
  const sw = data[vi * 4 + comp], se = data[(vi + 1) * 4 + comp], nw = data[(vi + GRASS_WIN_VERTS) * 4 + comp], ne = data[(vi + GRASS_WIN_VERTS + 1) * 4 + comp];
  const s = sw + (se - sw) * fx, n = nw + (ne - nw) * fx;
  return s + (n - s) * fz;
}
/** The JS twin of the shader's road reject: true where a blade is not drawn because the road weight is above GRASS_ROAD_CUTOFF. */
export function grassRoadBare(roadWeight: number): boolean { return roadWeight > GRASS_ROAD_CUTOFF; }
