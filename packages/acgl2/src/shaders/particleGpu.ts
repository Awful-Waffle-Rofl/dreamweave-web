/**
 * Particle records on the card (docs/superpowers/specs/2026-12-28-gpu-particles-design.md 4.1 to 4.3): the GLSL of the three programs that touch them.
 *   - `GLSL_PARTICLE_RECORD`: the vertex-stage fetch and evaluation the `particle` program takes under `ShaderParams.particleGpu`. It is `evaluateRecord`
 *     (particles/GpuRecords.ts) line by line, in the same order of operations; change one and change the other. Needs `qrot` declared before it.
 *   - the scatter program that writes new records into the record texture (particles/GpuStore.ts), one point a texel;
 *   - the store's one-time self-check program, which fetches a record and a header in the vertex stage.
 * Every offset, flag, shape number and limit comes from GpuRecords.ts.
 */
import { DegradeMode } from '@ac/world-geom';
import {
  AXIS_EPS_SQ, BILLBOARD_EPS_SQ, FLAG_BAND, FLAG_LIVE_QUAT, FLAG_MODE_MASK, FLAG_MODE_SHIFT, FLAG_SHAPE_MASK, FLAG_SPIN, GPU_BAND_GAP_M, HDR_ANCHOR, HDR_BASE,
  HDR_CAP, HDR_CLOCK, HDR_CUT, HDR_DECIDE, HDR_DEGRADE_DIST, HDR_FLAGS, HDR_GEN, HDR_HEADING, HDR_QUAT, HDR_SHARED, HDR_SORT, HEADERS_PER_ROW, HEADER_TEXELS,
  REC_BIRTH, REC_GEN, REC_LIFE, REC_P0, REC_QUAT, REC_SCALE0, REC_SCALE1, REC_TRANS0, REC_TRANS1, REC_V1, REC_V2, REC_V3, RECORD_TEXELS, SHAPE_IMPLODE,
  SHAPE_SWARM, SLOTS_PER_ROW, SPIN_MIN_ANGLE, WORDS_PER_TEXEL,
} from '../particles/GpuRecords.js';

/** A GLSL float literal. */
function num(x: number): string { const s = String(x); return /[.e]/.test(s) ? s : `${s}.0`; }
const texelOf = (word: number): number => Math.floor(word / WORDS_PER_TEXEL);
/** Word `word` of a fetched item (`v0`, `v1`, ... its texels), as the uint it is. */
function raw(v: string, word: number): string { return `${v}${texelOf(word)}.${'xyzw'[word % WORDS_PER_TEXEL]}`; }
/** ... as the float it holds. */
function flt(v: string, word: number): string { return `uintBitsToFloat(${raw(v, word)})`; }
/** The float vector that starts at word `word` (the first word of its texel). */
function vec(v: string, word: number, n: 3 | 4 = 3): string {
  if (word % WORDS_PER_TEXEL !== 0) throw new Error(`particleGpu: word ${word} does not start a texel`);
  return `uintBitsToFloat(${v}${texelOf(word)}.${'xyzw'.slice(0, n)})`;
}
function fetches(v: string, tex: string, at: string, texels: number): string {
  let s = '';
  for (let i = 0; i < texels; i++) s += `  uvec4 ${v}${i} = texelFetch(${tex}, ${at} + ivec2(${i}, 0), 0);\n`;
  return s;
}

export const GLSL_PARTICLE_RECORD = `uniform highp usampler2D u_particleRec;
uniform highp usampler2D u_particleHead;
bool particleInCut(float dist, float scale, float degradeDistance, float cut) { return max(dist / scale - degradeDistance, 0.0) < cut; }
// basisToQuat (world-geom billboard.ts): the rotation whose columns are c0, c1, c2
vec4 particleBasis(vec3 c0, vec3 c1, vec3 c2) {
  float m11 = c0.x, m21 = c0.y, m31 = c0.z, m12 = c1.x, m22 = c1.y, m32 = c1.z, m13 = c2.x, m23 = c2.y, m33 = c2.z;
  float trace = m11 + m22 + m33;
  if (trace > 0.0) {
    float s = 0.5 / sqrt(trace + 1.0);
    return vec4((m32 - m23) * s, (m13 - m31) * s, (m21 - m12) * s, 0.25 / s);
  } else if (m11 > m22 && m11 > m33) {
    float s = 2.0 * sqrt(1.0 + m11 - m22 - m33);
    return vec4(0.25 * s, (m12 + m21) / s, (m13 + m31) / s, (m32 - m23) / s);
  } else if (m22 > m33) {
    float s = 2.0 * sqrt(1.0 + m22 - m11 - m33);
    return vec4((m12 + m21) / s, 0.25 * s, (m23 + m32) / s, (m13 - m31) / s);
  }
  float s = 2.0 * sqrt(1.0 + m33 - m11 - m22);
  return vec4((m13 + m31) / s, (m23 + m32) / s, 0.25 * s, (m21 - m12) / s);
}
// The particle of header \`head\`, instance \`instance\`: camera-relative position and scale, draw rotation, opacity. False: its slot draws nothing.
bool particleRecord(int head, int instance, out vec4 posScale, out vec4 quat, out float alpha) {
  posScale = vec4(0.0); quat = vec4(0.0, 0.0, 0.0, 1.0); alpha = 0.0;
  ivec2 ht = ivec2((head % ${HEADERS_PER_ROW}) * ${HEADER_TEXELS}, head / ${HEADERS_PER_ROW});
${fetches('h', 'u_particleHead', 'ht', HEADER_TEXELS)}  int slot = int(${raw('h', HDR_BASE)}) + instance;
  ivec2 rt = ivec2((slot % ${SLOTS_PER_ROW}) * ${RECORD_TEXELS}, slot / ${SLOTS_PER_ROW});
${fetches('r', 'u_particleRec', 'rt', RECORD_TEXELS)}
  if (${raw('r', REC_GEN)} != ${raw('h', HDR_GEN)}) return false;
  float t = ${flt('h', HDR_CLOCK)} - ${flt('r', REC_BIRTH)};
  float life = ${flt('r', REC_LIFE)};
  if (!(t < life)) return false;
  uint flags = ${raw('h', HDR_FLAGS)};

  float k = min(t / life, 1.0);
  float s0 = ${flt('r', REC_SCALE0)};
  float scale = s0 + (${flt('r', REC_SCALE1)} - s0) * k;
  float t0 = ${flt('r', REC_TRANS0)};
  float al = clamp(1.0 - (t0 + (${flt('r', REC_TRANS1)} - t0) * k), 0.0, 1.0);
  if (al <= 0.0) return false;

  // position, AC axes, from the anchor
  vec3 v1 = ${vec('r', REC_V1)};
  vec3 v2 = ${vec('r', REC_V2)};
  vec3 v3 = ${vec('r', REC_V3)};
  vec3 p0 = ${vec('r', REC_P0)};
  uint shape = flags & ${FLAG_SHAPE_MASK}u;
  vec3 p;
  if (shape == ${SHAPE_SWARM}u) {
    p = v1 * t + vec3(cos(v2.x * t), sin(v2.y * t), cos(v2.z * t)) * v3 + p0;
  } else if (shape == ${SHAPE_IMPLODE}u) {
    float c = cos(v2.x * t), tt = t * t;
    p = v3 * c + v1 * tt + p0;
  } else {
    float s = t * t * 0.5;
    p = v2 * s + v1 * t + p0;
  }
  vec3 rel = ${vec('h', HDR_ANCHOR)} + p.xzy;

  // the part's frame
  vec4 q = vec4(0.0, 0.0, 0.0, 1.0);
  if ((flags & ${FLAG_SPIN}u) != 0u) {
    vec4 b = (flags & ${FLAG_LIVE_QUAT}u) != 0u ? ${vec('h', HDR_QUAT, 4)} : ${vec('r', REC_QUAT, 4)};
    q = b;
    // the AC -> render swap is a reflection: about (C.x, C.z, C.y) by -|C| t
    vec3 axis = v3.xzy;
    float rate = sqrt(dot(axis, axis));
    if (rate * t >= ${num(SPIN_MIN_ANGLE)}) {
      float halfAngle = -rate * t / 2.0, sn = sin(halfAngle);
      vec3 s = axis / rate * sn;
      float sw = cos(halfAngle);
      q = vec4(
        b.x * sw + b.w * s.x + (b.y * s.z - b.z * s.y),
        b.y * sw + b.w * s.y + (b.z * s.x - b.x * s.z),
        b.z * sw + b.w * s.z + (b.x * s.y - b.y * s.x),
        b.w * sw - b.x * s.x - (b.y * s.y + b.z * s.z));
    }
  }

  // the distance: the emitter's shared one, or from the decision origin to the particle's sort centre
  vec3 src;
  float dist = ${flt('h', HDR_SHARED)};
  if (dist >= 0.0) {
    src = ${vec('h', HDR_HEADING)};
  } else {
    src = rel + qrot(q, ${vec('h', HDR_SORT)} * scale);
    vec3 l = src - ${vec('h', HDR_DECIDE)};
    dist = sqrt(dot(l, l));
  }
  dist = min(dist, ${flt('h', HDR_CAP)});

  // the cut, with the stateless band: with a character anchor the held rule always
  float cut = ${flt('h', HDR_CUT)}, dd = ${flt('h', HDR_DEGRADE_DIST)};
  if (!particleInCut((flags & ${FLAG_BAND}u) != 0u ? max(dist - ${num(GPU_BAND_GAP_M)}, 0.0) : dist, scale, dd, cut)) return false;

  posScale = vec4(rel, scale);
  alpha = al;
  quat = q;

  // billboarding (billboard.ts): the viewer is the camera, the origin of these coordinates
  int mode = int((flags >> ${FLAG_MODE_SHIFT}u) & ${FLAG_MODE_MASK}u);
  if (mode != ${DegradeMode.Billboard} && mode != ${DegradeMode.AroundZ}) return true;
  vec3 d = src;
  float d2 = dot(d, d);
  if (d2 < ${num(BILLBOARD_EPS_SQ)}) return true;
  d /= sqrt(d2);
  if (mode == ${DegradeMode.Billboard}) {
    // x = up cross d, up = (0, 1, 0); y = d cross x
    float xx = d.z, xz = -d.x;
    float n2 = xx * xx + xz * xz;
    if (n2 < ${num(BILLBOARD_EPS_SQ)}) return true;
    float n = sqrt(n2);
    xx /= n; xz /= n;
    quat = particleBasis(vec3(xx, 0.0, xz), vec3(d.y * xz, d.z * xx - d.x * xz, -(d.y * xx)), d);
    return true;
  }
  // AroundZ: a = the part's local AC z (render y); x = d with its part along a removed; y = a cross x; columns (y, a, x)
  vec3 a = qrot(q, vec3(0.0, 1.0, 0.0));
  vec3 x = d - a * dot(a, d);
  float m2 = dot(x, x);
  if (m2 < ${num(AXIS_EPS_SQ)}) return true;
  x /= sqrt(m2);
  quat = particleBasis(cross(a, x), a, x);
  return true;
}
`;

/**
 * The statements `particleVertex` adds at the head of `main` under `particleGpu`: `posScale`, `quat` and `alpha` come from the instance attributes, or,
 * with `u_draw.x` > 0 (header index + 1; slot = the header's base + gl_InstanceID), from the record store. A slot that draws nothing puts every corner
 * of its mesh on one point outside the clip volume.
 */
export const GLSL_PARTICLE_RECORD_MAIN = `  vec4 posScale = i_posScale;
  vec4 quat = i_quat;
  float alpha = i_alpha;
  if (u_draw.x > 0 && !particleRecord(u_draw.x - 1, gl_InstanceID, posScale, quat, alpha)) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    v_fog = vec2(0.0, 1.0); v_fogRel = vec4(0.0); v_light = vec3(0.0); v_uv = vec2(0.0); v_slot = u_draw.y; v_alpha = 0.0;
    return;
  }
`;

// ------------------------------------------------------------------------------------------------------------------ the scatter pass and the self-check

/** Attribute locations of the scatter program: 0 the destination slot, 1 .. RECORD_TEXELS the record's texels. */
export const SCATTER_LOC_SLOT = 0;
export const SCATTER_LOC_TEXEL = 1;

const HEAD = `#version 300 es
precision highp float;
precision highp int;
`;

/** One instance a record, one point a texel: `drawArraysInstanced(POINTS, 0, RECORD_TEXELS, records)` into the record texture. */
export const SCATTER_VERTEX = `${HEAD}layout(location = ${SCATTER_LOC_SLOT}) in uint i_slot;
${Array.from({ length: RECORD_TEXELS }, (_, i) => `layout(location = ${SCATTER_LOC_TEXEL + i}) in uvec4 i_r${i};\n`).join('')}uniform vec2 u_size;
flat out uvec4 v_data;
void main() {
  int t = gl_VertexID;
  v_data = ${Array.from({ length: RECORD_TEXELS - 1 }, (_, i) => `t == ${i} ? i_r${i} : `).join('')}i_r${RECORD_TEXELS - 1};
  int slot = int(i_slot);
  vec2 at = vec2((slot % ${SLOTS_PER_ROW}) * ${RECORD_TEXELS} + t, slot / ${SLOTS_PER_ROW});
  gl_Position = vec4((at + 0.5) / u_size * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}
`;
export const SCATTER_FRAGMENT = `${HEAD}flat in uvec4 v_data;
out uvec4 o_data;
void main() { o_data = v_data; }
`;

/**
 * The self-check: one point, white when the record at `u_slot` and the header 0, both fetched in the vertex stage, hold the words `checkWord(i)` (record)
 * and `checkWord(i + 100)` (header); black otherwise. `checkWord` is the same expression on the CPU side.
 */
export const checkWord = (i: number): number => (0x3f800000 + Math.imul(i, 0x00010203)) >>> 0;
export const CHECK_VERTEX = `${HEAD}uniform highp usampler2D u_particleRec;
uniform highp usampler2D u_particleHead;
uniform int u_slot;
flat out vec4 v_ok;
uint word(int i) { return ${checkWord(0)}u + uint(i) * ${0x00010203}u; }
uvec4 words(int i) { return uvec4(word(i), word(i + 1), word(i + 2), word(i + 3)); }
void main() {
  ivec2 rt = ivec2((u_slot % ${SLOTS_PER_ROW}) * ${RECORD_TEXELS}, u_slot / ${SLOTS_PER_ROW});
  bool ok = true;
  for (int i = 0; i < ${RECORD_TEXELS}; i++) ok = ok && texelFetch(u_particleRec, rt + ivec2(i, 0), 0) == words(i * ${WORDS_PER_TEXEL});
  for (int i = 0; i < ${HEADER_TEXELS}; i++) ok = ok && texelFetch(u_particleHead, ivec2(i, 0), 0) == words(100 + i * ${WORDS_PER_TEXEL});
  v_ok = ok ? vec4(1.0) : vec4(0.0);
  gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}
`;
export const CHECK_FRAGMENT = `${HEAD}flat in vec4 v_ok;
out vec4 o_color;
void main() { o_color = v_ok; }
`;
