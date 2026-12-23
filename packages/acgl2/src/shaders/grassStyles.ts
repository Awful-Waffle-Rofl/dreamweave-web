/**
 * The DEV look family of the passive grass (grass/contract.ts GRASS_STYLES, `?acgl2grassstyle=N`): three programs next to today's `grass` program, which is left exactly as it was (style 0).
 * NOT retail, NOT a decision: these exist so the owner can compare looks before one is built for real. Compiled lazily, in the grass ProgramSet, only when a frame carries `GrassInput.style`.
 *
 *   grassBlade   styles 1 thin blades, 2 tufts, 3 wispy, 4 patches. One lattice point = one clump of `tuftMin..tuftMax` blades (1 = a single blade). A blade is a TRIANGLE_STRIP of 2 * pairs + 1
 *                vertices (pairs of left / right vertices and one tip); blades of a clump are joined by two repeated vertices (degenerate triangles), `GRASS_BLADE_STRIDE`. The blade curves
 *                (quadratic bend along its facing), and its normal is bent across the width (a vertex on the left edge lights as if it faced left, the right edge right, the middle straight up) so a
 *                blade does not light as a flat slab. Colour = the ground tone of the nearest terrain vertex with a per-blade value / hue jitter, darker and cooler at the root, lighter and yellower at the tip.
 *   grassCard    style 5. One lattice point = `cardQuads` vertical quads crossed at equal angles; the FRAGMENT shader draws `cardBlades` thin blades per quad analytically (no texture: all 16 units are
 *                taken), alpha tested.
 *   grassShell   styles 6 and 7. `shells` copies of the terrain, shell k lifted k * shellStepM over the ground. One instance = one shell, the vertex id walks a world-snapped grid of quads (24 / gridM
 *                per terrain cell, so every quad lies inside one cell and its diagonal is the cell's own), heights from the same exact triangle function as the blades. A hashed per-pixel strand mask
 *                thins with shell height; the shells fade out earlier with height and distance.
 *
 * Soft edges (wispy tips, card edges): `u_gS[0].x` = 0 hard alpha test, 1 alpha-to-coverage (the pass chose it because the target is multisampled; the pipeline has SAMPLE_ALPHA_TO_COVERAGE on and a
 * ONE / ZERO colour blend, like the foliage clip draw), 2 bayer dither (no multisample). There is NO real blending: 100k blades cannot be sorted.
 *
 * Uniforms (set per draw by GrassPass; the window block `Grass` is the same one the `grass` program reads):
 *   u_gI  ivec4  tileX, tileZ, side, half     as in the `grass` program (a shell draw's lattice is its grid: side x side quads)
 *   u_gW  ivec4  window origin vertex (world cell x, z), 0, 0   (the integer the strand hash and the patch noise key on)
 *   u_g[4] vec4  as in the `grass` program (GRASS_U), the radius and spacing of THIS draw
 *   u_gS[4] vec4 GRASS_S below
 */
import {
  GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_DETAIL_FADE, GLSL_FOG_COLOR_HAZE, GLSL_PRECISION, GLSL_SWAY_CORE, GLSL_VERTEX_FOG, GLSL_FRAGMENT_FOG, GLSL_VERSION, vertexLight,
} from './common.js';
import { GRASS_CELL_M, GRASS_CELL_VEC4, GRASS_GROUND_TONES, GRASS_GROUND_TONE_DEFAULT, GRASS_ROAD_CUTOFF, GRASS_VTX_VEC4, GRASS_WIN_CELLS, GRASS_WIN_VERTS, type GrassStyleDef } from '../grass/contract.js';
import { GLSL_SHADOW_RECEIVE_GRASS } from './shadow.js';
import { GLSL_GRASS_GROUND } from './grassGround.js';
import { COMP, GLSL_GRASS_GROW, GLSL_GRASS_HASH, GLSL_GRASS_HEIGHT, GLSL_GRASS_SLOPE, GRASS_FADE_SOLID, GRASS_ROOT_SINK, GRASS_SWAY_SCALE, GRASS_U, f, grassSlot, grassSlot2 } from './grass.js';

/** The float slots of `uniform vec4 u_gS[4]` (slot = 4 * vec4 index + component): GrassPass writes by this table and the shader reads by it. */
export const GRASS_S = {
  alphaMode: 0, pairs: 1, tuftMin: 2, tuftMax: 3,
  curve: 4, tipFade: 5, heightVar: 6, jitter: 7,
  patchPeriod: 8, patchLow: 9, patchHigh: 10, edgeSpare: 11,
  /** cards: quads, width m, blades per quad; shells: shell count, lift per shell m, strand edge m. */
  k0: 12, k1: 13, k2: 14, k3: 15,
} as const;
/** The components of `uniform ivec4 u_gW`. */
export const GRASS_W = { originVx: 0, originVz: 1 } as const;

/** The share of strand cells that grow a strand at full grass density (the rest show the ground). */
export const GRASS_SHELL_PRESENCE = 0.65;

/** Per-instance vertices of a clump: `tuftMax` blades of `2 * pairs + 1` vertices plus two joining vertices each (one blade needs no join). */
export function grassBladeVerts(d: Pick<GrassStyleDef, 'pairs' | 'tuftMax'>): number {
  const v = 2 * d.pairs + 1;
  return d.tuftMax <= 1 ? v : d.tuftMax * (v + 2);
}
/** Per-instance vertices of a card: `cardQuads` quads of 4 vertices plus two joining vertices each. */
export function grassCardVerts(d: Pick<GrassStyleDef, 'cardQuads'>): number { return d.cardQuads * 6; }
/** Per-instance vertices of a shell: the grid's `side` x `side` quads of 6 vertices (two triangles). */
export function grassShellVerts(side: number): number { return side * side * 6; }

const gs = (slot: number): string => `u_gS[${slot >> 2}].${COMP[slot & 3]}`;
const gu = grassSlot;

/** The ground tone chain, generated from GRASS_GROUND_TONES so the shader and the table cannot drift apart. */
function toneFunction(): string {
  const lines = Object.entries(GRASS_GROUND_TONES).map(([t, c]) => `  if (ty == ${t}) return vec3(${f(c[0])}, ${f(c[1])}, ${f(c[2])});`);
  const d = GRASS_GROUND_TONE_DEFAULT;
  return `vec3 groundTone(int ty) {
${lines.join('\n')}
  return vec3(${f(d[0])}, ${f(d[1])}, ${f(d[2])});
}
`;
}

/** Value noise on the hash lattice, the patch field and the per-blade colour jitter. */
export const GLSL_STYLE_HELPERS = `float vnoise(vec2 p) {
  vec2 i = floor(p), fr = fract(p);
  fr = fr * fr * (3.0 - 2.0 * fr);
  ivec2 c = ivec2(i);
  return mix(mix(u01(gHash2(c)), u01(gHash2(c + ivec2(1, 0))), fr.x), mix(u01(gHash2(c + ivec2(0, 1))), u01(gHash2(c + ivec2(1, 1))), fr.x), fr.y);
}
float patchField(vec2 w, float period) { return 0.65 * vnoise(w / period) + 0.35 * vnoise(w / (period * 0.37) + vec2(17.3, 9.1)); }
vec3 colorJitter(vec3 base, uint h, float jit) {
  float v = u01(h) - 0.5, hs = u01(gHash(h ^ 0x51ed270bu)) - 0.5;
  return base * (1.0 + jit * 2.0 * v) * vec3(1.0 + 0.6 * jit * hs, 1.0, 1.0 - 0.9 * jit * hs);
}
`;

/** The vertex header; `receive` adds the shadow receiver (one tap at the instance's root, shaders/shadow.ts GLSL_SHADOW_RECEIVE_GRASS). Without it the text is what it was before the receiver existed. */
const headerVs = (receive: boolean, ground = true): string => `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}layout(std140) uniform Grass {
  vec4 g_vtx[${GRASS_VTX_VEC4}];
  vec4 g_cell[${GRASS_CELL_VEC4}];
};
uniform ivec4 u_gI;
uniform ivec4 u_gW;
uniform vec4 u_g[4];
uniform vec4 u_gS[4];
${GLSL_VERTEX_FOG}${vertexLight('1.0', true, true)}${receive ? GLSL_SHADOW_RECEIVE_GRASS : ''}${GLSL_SWAY_CORE}${GLSL_GRASS_HEIGHT}${GLSL_GRASS_SLOPE}${GLSL_GRASS_HASH}${GLSL_STYLE_HELPERS}${toneFunction()}${ground ? GLSL_GRASS_GROW + GLSL_GRASS_GROUND : ''}`;

const EMIT_NOTHING = `// A point that draws nothing: a position outside the clip volume (every vertex of the instance is the same point, so no triangle survives clipping).
void emitNothing() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  v_col = vec3(0.0); v_light = vec3(0.0); v_rel = vec3(0.0); v_fog = vec2(0.0, 1.0); v_fade = 0.0;
}
`;

/** The window read of a point `rel` (metres relative to the lattice centre, the window offset's own origin): the cell, the fraction in it and the four corner vertices. Rejects (returns from main) outside the window or on a building cell. */
const WINDOW_READ = `  vec2 wl = rel - ${grassSlot2(GRASS_U.winX)};
  if (wl.x < 0.0 || wl.y < 0.0 || wl.x >= ${f(GRASS_CELL_M * GRASS_WIN_CELLS)} || wl.y >= ${f(GRASS_CELL_M * GRASS_WIN_CELLS)}) { emitNothing(); return; }
  vec2 cf = wl / ${f(GRASS_CELL_M)};
  ivec2 cc = ivec2(cf);
  vec2 fr = cf - vec2(cc);
  vec4 cell = g_cell[cc.x + cc.y * ${GRASS_WIN_CELLS}];
  if (cell.y > 0.5) { emitNothing(); return; }
  int vi = cc.x + cc.y * ${GRASS_WIN_VERTS};
  vec4 vSW = g_vtx[vi], vSE = g_vtx[vi + 1], vNW = g_vtx[vi + ${GRASS_WIN_VERTS}], vNE = g_vtx[vi + ${GRASS_WIN_VERTS + 1}];
`;

/** The lattice point of a blade / card instance: jittered position, window, ground, density and road gates. Declares h0, jit, wt, rel, dist, cc, fr, cell, v** corners, road, patch. */
function placement(patchOn: boolean): string {
  return `  int side = u_gI.z;
  int di = gl_InstanceID % side - u_gI.w;
  int dj = gl_InstanceID / side - u_gI.w;
  float spacing = ${gu(GRASS_U.spacing)}, radius = ${gu(GRASS_U.radius)};
  ivec2 wt = u_gI.xy + ivec2(di, dj);
  uint h0 = gHash2(wt);
  vec2 jit = vec2(u01(h0), u01(gHash(h0 ^ 0x68bc21ebu)));
  vec2 rel = (vec2(float(di), float(dj)) + jit - u_g[0].xy) * spacing;
  float dist = length(rel);
  if (dist >= radius) { emitNothing(); return; }
  vec2 relCam = rel + ${grassSlot2(GRASS_U.anchorX)}; // relative to the camera, where the geometry is drawn
${WINDOW_READ}  float road = mix(mix(vSW.z, vSE.z, fr.x), mix(vNW.z, vNE.z, fr.x), fr.y);
  vec2 wpos = (vec2(wt) + jit) * spacing; // stable world metres (camera independent; float32 is plenty for a noise of metres)
  float patchW = 1.0;
${patchOn ? `  float period = ${gs(GRASS_S.patchPeriod)};
  if (period > 0.0) patchW = smoothstep(${gs(GRASS_S.patchLow)}, ${gs(GRASS_S.patchHigh)}, patchField(wpos, period));` : ''}
  float rnd = u01(gHash(h0 ^ 0xa511e9b3u));
  float farD = ${gu(GRASS_U.farDensity)}, band = ${gu(GRASS_U.band)};
  if (road > ${f(GRASS_ROAD_CUTOFF)} || dist >= grassEndDist(rnd, max(max(vSW.y, vSE.y), max(vNW.y, vNE.y)) * patchW, farD, radius, band)) { emitNothing(); return; }
  float endD = grassEndDist(rnd, grassGroundKeep(vSW, vSE, vNW, vNE, cell, fr) * patchW, farD, radius, band);
  if (dist >= endD) { emitNothing(); return; }
  float grow = grassGrow(dist, endD, band);
  float gy = grassTerrainHeight(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, fr);
  vec2 slope = grassTerrainSlope(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, fr) / ${f(GRASS_CELL_M)};
  vec3 nrm = normalize(vec3(-slope.x, 1.0, -slope.y));
  vec4 vNear = fr.y < 0.5 ? (fr.x < 0.5 ? vSW : vSE) : (fr.x < 0.5 ? vNW : vNE);
`;
}

// ---- grassBlade -----------------------------------------------------------------------------------------------------------------------------------------------------------

export function grassBladeVertex(receive = false): string {
  return `${headerVs(receive)}out vec3 v_col;
out vec3 v_light;
out vec3 v_rel;
out vec2 v_fog;
flat out float v_fade;
out float v_t;
${EMIT_NOTHING.replace('v_fade = 0.0;', 'v_fade = 0.0; v_t = 0.0;')}void main() {
${placement(true)}  // The clump: which blade of how many this vertex belongs to (blades are joined by two repeated vertices; a vertex past the last blade repeats its tip).
  int pairs = int(${gs(GRASS_S.pairs)} + 0.5);
  int V = 2 * pairs + 1;
  int tmin = int(${gs(GRASS_S.tuftMin)} + 0.5), tmax = int(${gs(GRASS_S.tuftMax)} + 0.5);
  float uN = u01(gHash(h0 ^ 0x3c6ef372u));
  if (${gs(GRASS_S.patchPeriod)} > 0.0) uN = mix(uN, 1.0, 0.7 * patchW); // inside a patch the clumps are fuller
  int n = min(tmax, tmin + int(uN * float(tmax - tmin + 1)));
  int stride = V + 2;
  int b = gl_VertexID / stride;
  int lv = gl_VertexID % stride;
  if (lv == V + 1) { b += 1; lv = 0; } else if (lv == V) { lv = V - 1; }
  if (b >= n) { b = n - 1; lv = V - 1; }
  uint hc = gHash(h0 ^ 0x1b873593u);
  uint hb = gHash(h0 ^ (0x9e3779b9u * uint(b + 1)));
  float hv = ${gs(GRASS_S.heightVar)};
  float clumpH = ${gu(GRASS_U.height)} * (1.0 - hv + 2.0 * hv * u01(hc));
  float clumpYaw = 6.2831853 * u01(gHash(h0 ^ 0x2c1b3c6du));
  float mid = 0.5 * float(n - 1);
  float outward = n > 1 ? abs(float(b) - mid) / mid : 0.0;
  float ang = clumpYaw + (float(b) - mid) * 0.5 + (u01(hb) - 0.5) * 0.3;
  vec2 bendDir = vec2(cos(ang), sin(ang));
  vec2 right = vec2(-bendDir.y, bendDir.x);
  float bladeH = clumpH * (0.78 + 0.4 * u01(gHash(hb ^ 0x85ebca6bu))) * grow;
  float bladeW = ${gu(GRASS_U.width)} * (0.85 + 0.3 * u01(gHash(hb ^ 0x297a2d39u)));
  float bend = bladeH * ${gs(GRASS_S.curve)} * (0.75 + 0.5 * outward + 0.3 * u01(gHash(hb ^ 0xc2b2ae35u)));
  vec2 rootOff = n > 1 ? bendDir * (0.02 * u01(gHash(hb ^ 0x7f4a7c15u))) : vec2(0.0);
  float phase = u01(gHash(hc ^ 0x9e3779b9u));
  // This vertex: pair (lv >> 1) at t = p / pairs of the height; left or right by the low bit; the width tapers to nothing at t = 1.
  float t = float(lv >> 1) / float(pairs);
  float sideSign = (lv & 1) == 0 ? -1.0 : 1.0;
  float widthAt = bladeW * (1.0 - t * t);
  vec2 horiz = relCam + rootOff + right * (sideSign * 0.5 * widthAt) + bendDir * (bend * t * t);
  vec3 pos = vec3(horiz.x, gy - ${gu(GRASS_U.camY)} - ${f(GRASS_ROOT_SINK)} + t * bladeH, horiz.y);
  pos += swayCore(t * bladeH, bladeH, phase, ${gu(GRASS_U.time)}) * (${f(GRASS_SWAY_SCALE)} * ${gu(GRASS_U.wind)});
  gl_Position = u_viewProj * vec4(pos, 1.0);
  v_fog = vertexFog(length(pos), gl_Position.w); v_fogRel = vec4(pos, 1.0);
  // Rounded normal: tilted along the facing by the blade's bend, then across the width (left edge faces left, right edge right, the middle none), so the strip lights like a half cylinder.
  vec3 nCurve = normalize(nrm + vec3(bendDir.x, 0.0, bendDir.y) * 0.45);
  vec3 nRound = normalize(nCurve + vec3(right.x, 0.0, right.y) * (sideSign * 0.75 * (1.0 - t)));
  v_light = ${receive ? `grassShadowLight(vertexLight(nRound), nRound, grassShadowVis(vec3(relCam.x, gy - ${gu(GRASS_U.camY)}, relCam.y), nrm))` : 'vertexLight(nRound)'};
  v_rel = pos;
  v_t = t;
  v_fade = min(1.0, grow * ${f(GRASS_FADE_SOLID)});
  vec3 base = colorJitter(groundTone(int(vNear.w + 0.5)), hb, ${gs(GRASS_S.jitter)});
  if (${gs(GRASS_S.patchPeriod)} > 0.0) { // per-patch colour: a drier / greener cast chosen by the patch cell
    float pc = u01(gHash2(ivec2(floor(wpos / ${gs(GRASS_S.patchPeriod)})) + ivec2(31, 57))) - 0.5;
    base *= vec3(1.0 + 0.5 * pc, 1.0 + 0.1 * pc, 1.0 - 0.7 * pc);
  }
  v_col = base * mix(vec3(0.64, 0.7, 0.56), vec3(1.22, 1.16, 0.88), t);
}
`;
}

/** The fragment stage's soft-edge resolve, shared: `a` is the coverage this pixel wants. */
const RESOLVE_ALPHA = `  float mode = ${gs(GRASS_S.alphaMode)};
  if (mode > 1.5) { if (a <= bayer8(ivec2(gl_FragCoord.xy))) discard; a = 1.0; }
  else if (mode < 0.5) { if (a < 0.5) discard; a = 1.0; }
  else if (a <= 0.0) discard;
`;

const FRAG_HEADER = `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}uniform vec4 u_gS[4];
`;
const FRAG_LIB = `${GLSL_COLOR_FUNCS}${GLSL_FOG_COLOR_HAZE}${GLSL_COLOR_PATH}${GLSL_DETAIL_FADE}`;

export function grassBladeFragment(): string {
  return `${FRAG_HEADER}in vec3 v_col;
in vec3 v_light;
in vec3 v_rel;
in vec2 v_fog;
${GLSL_FRAGMENT_FOG}flat in float v_fade;
in float v_t;
out vec4 o_color;
${FRAG_LIB}void main() {
  g_hazeRel = v_rel; // the haze tint's view ray (GLSL_FOG_COLOR_HAZE)
  if (v_fade < 1.0 && bayer8(ivec2(gl_FragCoord.xy)) >= v_fade) discard;
  float a = 1.0;
  float tf = ${gs(GRASS_S.tipFade)};
  if (tf > 0.0) {
    a = 1.0 - smoothstep(1.0 - tf, 1.0, v_t);
${RESOLVE_ALPHA}  }
  o_color = vec4(retailColorCeil(v_col, v_light, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y), a);
}
`;
}

// ---- grassCard -------------------------------------------------------------------------------------------------------------------------------------------------------------

export function grassCardVertex(receive = false): string {
  return `${headerVs(receive)}out vec3 v_col;
out vec3 v_light;
out vec3 v_rel;
out vec2 v_fog;
flat out float v_fade;
out vec2 v_uv;
flat out uint v_seed;
${EMIT_NOTHING.replace('v_fade = 0.0;', 'v_fade = 0.0; v_uv = vec2(0.0); v_seed = 0u;')}void main() {
${placement(false)}  int quads = int(${gs(GRASS_S.k0)} + 0.5);
  int stride = 6;
  int q = gl_VertexID / stride;
  int lv = gl_VertexID % stride;
  if (lv == 5) { q += 1; lv = 0; } else if (lv == 4) { lv = 3; }
  if (q >= quads) { q = quads - 1; lv = 3; }
  float yaw = 6.2831853 * u01(gHash(h0 ^ 0x2c1b3c6du)) + float(q) * 3.14159265 / float(quads);
  vec2 right = vec2(cos(yaw), sin(yaw));
  float H = ${gu(GRASS_U.height)} * (0.8 + 0.4 * u01(gHash(h0 ^ 0x1b873593u))) * grow;
  float W = ${gs(GRASS_S.k1)};
  float uu = float(lv & 1), vv = float(lv >> 1);
  vec2 horiz = relCam + right * ((uu - 0.5) * W);
  vec3 pos = vec3(horiz.x, gy - ${gu(GRASS_U.camY)} - ${f(GRASS_ROOT_SINK)} + vv * H, horiz.y);
  pos += swayCore(vv * H, H, u01(gHash(h0 ^ 0x9e3779b9u)), ${gu(GRASS_U.time)}) * (${f(GRASS_SWAY_SCALE)} * ${gu(GRASS_U.wind)});
  gl_Position = u_viewProj * vec4(pos, 1.0);
  v_fog = vertexFog(length(pos), gl_Position.w); v_fogRel = vec4(pos, 1.0);
  ${receive ? `vec3 nCard = normalize(nrm + vec3(0.0, 0.7, 0.0)); // a card is not a slab: light it from the ground's side, tilted up
  v_light = grassShadowLight(vertexLight(nCard), nCard, grassShadowVis(vec3(relCam.x, gy - ${gu(GRASS_U.camY)}, relCam.y), nrm));` : `v_light = vertexLight(normalize(nrm + vec3(0.0, 0.7, 0.0))); // a card is not a slab: light it from the ground's side, tilted up`}
  v_rel = pos;
  v_uv = vec2(uu, vv);
  v_seed = gHash(h0 ^ (0x7f4a7c15u * uint(q + 1)));
  v_fade = min(1.0, grow * ${f(GRASS_FADE_SOLID)});
  v_col = colorJitter(groundTone(int(vNear.w + 0.5)), h0, ${gs(GRASS_S.jitter)});
}
`;
}

export function grassCardFragment(): string {
  return `${FRAG_HEADER}in vec3 v_col;
in vec3 v_light;
in vec3 v_rel;
in vec2 v_fog;
${GLSL_FRAGMENT_FOG}flat in float v_fade;
in vec2 v_uv;
flat in uint v_seed;
out vec4 o_color;
${FRAG_LIB}${GLSL_GRASS_HASH}void main() {
  g_hazeRel = v_rel;
  if (v_fade < 1.0 && bayer8(ivec2(gl_FragCoord.xy)) >= v_fade) discard;
  float u = v_uv.x, v = v_uv.y;
  float fw = max(fwidth(u), 1e-4); // one pixel in card-width units
  float cov = 0.0, shade = 1.0, tone = 0.5;
  int nb = int(${gs(GRASS_S.k2)} + 0.5);
  for (int i = 0; i < 12; i++) {
    if (i >= nb) break;
    uint h = gHash(v_seed + uint(i) * 0x9e3779b1u);
    float x0 = 0.1 + 0.8 * u01(h);
    float hh = 0.5 + 0.5 * u01(gHash(h ^ 0x1u));
    float lean = (u01(gHash(h ^ 0x2u)) - 0.5) * ${gs(GRASS_S.curve)} * 1.6;
    float wr = 0.05 + 0.04 * u01(gHash(h ^ 0x3u));
    float cx = x0 + lean * v * v;
    float hw = max(0.5 * wr * (1.0 - v / hh), 0.5 * fw);
    float c = v < hh ? clamp((hw - abs(u - cx)) / fw + 0.5, 0.0, 1.0) : 0.0;
    if (c > cov) { cov = c; shade = mix(0.5, 1.15, v / hh); tone = u01(gHash(h ^ 0x4u)); }
  }
  float a = cov;
${RESOLVE_ALPHA}  vec3 col = v_col * shade * (0.85 + 0.3 * tone) * vec3(1.0, 1.0, 1.0 - 0.15 * v);
  o_color = vec4(retailColorCeil(col, v_light, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y), a);
}
`;
}

// ---- grassShell ------------------------------------------------------------------------------------------------------------------------------------------------------------

export function grassShellVertex(receive = false): string {
  return `${headerVs(receive, false)}out vec3 v_col;
out vec3 v_light;
out vec3 v_rel;
out vec2 v_fog;
out float v_fade;
out vec2 v_loc;
out float v_dens;
out float v_road;
flat out ivec2 v_cell;
flat out float v_k;
${EMIT_NOTHING.replace('v_fade = 0.0;', 'v_fade = 0.0; v_loc = vec2(0.0); v_dens = 0.0; v_road = 0.0; v_cell = ivec2(0); v_k = 0.0;')}void main() {
  int side = u_gI.z;
  int qid = gl_VertexID / 6;
  int cv = gl_VertexID % 6;
  int qi = qid % side, qj = qid / side;
  if (qj >= side) { emitNothing(); return; }
  float gridM = ${gu(GRASS_U.spacing)}, radius = ${gu(GRASS_U.radius)};
  vec2 cen = (vec2(float(qi - u_gI.w), float(qj - u_gI.w)) + 0.5 - u_g[0].xy) * gridM;
  if (length(cen) >= radius) { emitNothing(); return; }
  vec2 rel = cen;
  vec2 aRel = ${grassSlot2(GRASS_U.anchorX)}; // the centre minus the camera: a position relative to the camera is p + aRel
${WINDOW_READ}  float densC = mix(mix(vSW.y, vSE.y, fr.x), mix(vNW.y, vNE.y, fr.x), fr.y);
  if (densC < 0.02) { emitNothing(); return; }
  // The quad's two triangles follow the cell's own diagonal (NW-SE: sw-nw-se, se-nw-ne; SW-NE: sw-nw-ne, sw-ne-se): the corner order per vertex.
  int cor = cell.x > 0.5 ? (cv == 0 ? 0 : cv == 1 ? 1 : cv == 2 ? 2 : cv == 3 ? 2 : cv == 4 ? 1 : 3) : (cv == 0 ? 0 : cv == 1 ? 1 : cv == 2 ? 3 : cv == 3 ? 0 : cv == 4 ? 3 : 2);
  vec2 p = cen + (vec2(float(cor >> 1), float(cor & 1)) - 0.5) * gridM;
  vec2 frp = clamp((p - ${grassSlot2(GRASS_U.winX)}) / ${f(GRASS_CELL_M)} - vec2(cc), 0.0, 1.0);
  float gy = grassTerrainHeight(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, frp);
  float shell = float(gl_InstanceID + 1);
  float nShells = ${gs(GRASS_S.k0)};
  float kf = shell / nShells;
  vec3 pos = vec3(p.x + aRel.x, gy - ${gu(GRASS_U.camY)} + shell * ${gs(GRASS_S.k1)}, p.y + aRel.y);
  gl_Position = u_viewProj * vec4(pos, 1.0);
  v_fog = vertexFog(length(pos), gl_Position.w); v_fogRel = vec4(pos, 1.0);
  vec2 slope = grassTerrainSlope(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, fr) / ${f(GRASS_CELL_M)};
  ${receive ? `vec3 nShell = normalize(vec3(-slope.x, 1.0, -slope.y));
  v_light = grassShadowLight(vertexLight(nShell), nShell, grassShadowVis(vec3(p.x + aRel.x, gy - ${gu(GRASS_U.camY)}, p.y + aRel.y), nShell));` : `v_light = vertexLight(normalize(vec3(-slope.x, 1.0, -slope.y)));`}
  v_rel = pos;
  v_loc = frp * ${f(GRASS_CELL_M)};
  v_cell = u_gW.xy + cc;
  v_k = kf;
  v_dens = mix(mix(vSW.y, vSE.y, frp.x), mix(vNW.y, vNE.y, frp.x), frp.y);
  v_road = mix(mix(vSW.z, vSE.z, frp.x), mix(vNW.z, vNE.z, frp.x), frp.y);
  float rk = radius * (1.0 - 0.45 * kf);
  v_fade = clamp((rk - length(p)) / max(rk * ${gu(GRASS_U.fade)}, 0.0001), 0.0, 1.0);
  vec4 vNear = fr.y < 0.5 ? (fr.x < 0.5 ? vSW : vSE) : (fr.x < 0.5 ? vNW : vNE);
  v_col = groundTone(int(vNear.w + 0.5));
}
`;
}

export function grassShellFragment(): string {
  return `${FRAG_HEADER}in vec3 v_col;
in vec3 v_light;
in vec3 v_rel;
in vec2 v_fog;
${GLSL_FRAGMENT_FOG}in float v_fade;
in vec2 v_loc;
in float v_dens;
in float v_road;
flat in ivec2 v_cell;
flat in float v_k;
out vec4 o_color;
${FRAG_LIB}${GLSL_GRASS_HASH}${GLSL_STYLE_HELPERS}void main() {
  g_hazeRel = v_rel;
  if (v_road > ${f(GRASS_ROAD_CUTOFF)}) discard;
  if (v_fade < 1.0 && bayer8(ivec2(gl_FragCoord.xy)) >= v_fade) discard;
  float strand = ${gs(GRASS_S.k2)};
  vec2 sc = v_loc / strand;
  ivec2 id = ivec2(floor(sc));
  vec2 lp = fract(sc) - 0.5;
  uint h = gHash2(v_cell * 1024 + id); // 24 m / 0.028 m = 857 strands a cell side: 1024 keeps every strand of the world distinct
  if (u01(gHash(h ^ 0x68bc21ebu)) >= v_dens * ${f(GRASS_SHELL_PRESENCE)}) discard; // sparse: the ground shows between strands, and a regular grid of discs does not
  float len = mix(0.3, 1.0, u01(h));
  if (v_k > len) discard;
  float la = 6.2831853 * u01(gHash(h ^ 0x4u));
  // the strand's centre: jittered inside its cell, and leaning with height (a shell stack of straight discs reads as a polka-dot grid from above)
  vec2 off = (vec2(u01(gHash(h ^ 0x1u)), u01(gHash(h ^ 0x2u))) - 0.5) * 0.3 + vec2(cos(la), sin(la)) * (0.2 * v_k);
  float rad = 0.3 * (1.0 - 0.7 * v_k / len);
  if (length(lp - off) > rad) discard;
  vec3 col = colorJitter(v_col, gHash(h ^ 0x3u), ${gs(GRASS_S.jitter)}) * mix(0.75, 1.3, v_k);
  o_color = vec4(retailColorCeil(col, v_light, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y), 1.0);
}
`;
}
