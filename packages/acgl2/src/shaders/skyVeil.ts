/**
 * `veil` and `veilstars` programs (M6): DreamWeave's Veil night sky (the `sky` Enhanced layer), the sky sphere and the star points. NOT retail features: three.js builds
 * them (`gfx/sky/veil.ts`: a unit sphere with a ShaderMaterial, and `THREE.Points`), stands them in for the retail star dome, and acgl2 draws the same two shaders at the
 * dome's place in the sky pass while the host adopts them (dreamweave/acgl2/skyVeilAdopter.ts).
 *
 * Both programs are the three.js ShaderMaterials' own lines in GLSL ES 3.00 (`varying` becomes `in`/`out`, `texture2D` becomes `texture`, `gl_FragColor` becomes `o_color`),
 * with the three-side tone constants copied here (a test pins each copy against the host's). The view is rotation only: acgl2's `u_viewProj` is camera-relative, so
 * `u_viewProj * vec4(dir, 1)` is three's `projectionMatrix * vec4(mat3(viewMatrix) * dir, 1)`, and z is forced to 0 (the Veil never reads or writes depth). The output is
 * DISPLAY-encoded (the reference tone map applied here, no colour-space conversion), as three's: it is written raw.
 *
 * Inputs: `u_veilCube` (the baked 6-face cube, RGBA8, indexed by REF direction), `u_veilRot` (REF to world, the one matrix `veilMatrix` builds), `u_veilOpacity` (the dome's
 * opacity), and for the stars `u_veilPix` (x pixel ratio, y largest point size).
 */
import { GLSL_BLOCKS, GLSL_PRECISION, GLSL_VERSION } from './common.js';

export const SKY_VEIL_TONE_GAIN = 1.6;
export const SKY_VEIL_TONE_GAMMA = 1.15;
export const SKY_VEIL_STAR_PEAK = 0.88;
export const SKY_VEIL_GLOW_ENCODE_MAX = 0.3;
export const SKY_VEIL_GLOW_ENCODE_GAMMA = 2.2;
export const SKY_VEIL_HORIZON: readonly [number, number, number] = [0.028, 0.038, 0.072];
export const SKY_VEIL_ZENITH: readonly [number, number, number] = [0.003, 0.004, 0.011];
export const SKY_VEIL_ALT_SPAN = 60;
export const SKY_VEIL_POWER = 0.6;
export const SKY_VEIL_HALO_MUL = 2.4;
export const SKY_VEIL_HALO_WEIGHT = 0.035;
export const SKY_VEIL_RADIUS_MUL = 3;
export const SKY_VEIL_MIN_SIGMA_DEV = 0.5;
export const SKY_VEIL_CORE_RADIUS_MUL = 4;
export const SKY_VEIL_DISCARD_BELOW = 0.5 / 255;
export const SKY_VEIL_CULL_ALT_DEG = -1;

const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);
const v3 = (v: readonly number[]): string => `vec3(${f(v[0])}, ${f(v[1])}, ${f(v[2])})`;

const COMMON = `
vec3 dwVeilTone(vec3 v) { return pow(min(vec3(1.0), 1.0 - exp(-v * ${f(SKY_VEIL_TONE_GAIN)})), vec3(1.0 / ${f(SKY_VEIL_TONE_GAMMA)})); }
vec3 dwVeilBase(float altDeg) {
  float t = clamp(altDeg / ${f(SKY_VEIL_ALT_SPAN)}, 0.0, 1.0);
  vec3 hor = ${v3(SKY_VEIL_HORIZON)};
  return hor + (${v3(SKY_VEIL_ZENITH)} - hor) * pow(t, ${f(SKY_VEIL_POWER)});
}
vec3 dwVeilDecode(vec3 e) { return pow(e, vec3(${f(SKY_VEIL_GLOW_ENCODE_GAMMA)})) * ${f(SKY_VEIL_GLOW_ENCODE_MAX)}; }
float dwVeilAltDeg(vec3 worldDir) { return degrees(asin(clamp(worldDir.y, -1.0, 1.0))); }
`;

export function skyVeilVertex(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
${GLSL_BLOCKS}out vec3 v_dir;
void main() {
  v_dir = a_pos;
  vec4 clip = u_viewProj * vec4(a_pos, 1.0);
  gl_Position = vec4(clip.xy, 0.0, clip.w);
}
`;
}

export function skyVeilFragment(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}uniform samplerCube u_veilCube;
uniform mat3 u_veilRot;
uniform float u_veilOpacity;
in vec3 v_dir;
out vec4 o_color;
${COMMON}
void main() {
  vec3 w = normalize(v_dir);
  vec3 ref = w * u_veilRot;
  vec3 c = dwVeilBase(dwVeilAltDeg(w)) + dwVeilDecode(texture(u_veilCube, ref).rgb);
  o_color = vec4(acGradeRgb(dwVeilTone(c)), u_veilOpacity);
}
`;
}

export function skyVeilStarsVertex(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_color;
layout(location = 2) in float a_sigma;
layout(location = 3) in float a_halo;
invariant gl_Position;
${GLSL_BLOCKS}uniform samplerCube u_veilCube;
uniform mat3 u_veilRot;
uniform vec2 u_veilPix;
out vec3 v_color;
out vec3 v_g;
out vec3 v_base;
out float v_size;
out float v_sig2;
out float v_halo2;
out float v_haloOn;
${COMMON}
void main() {
  vec3 w = u_veilRot * a_pos;
  float alt = dwVeilAltDeg(w);
  float ref = a_sigma * u_veilPix.x;
  float sig = max(${f(SKY_VEIL_MIN_SIGMA_DEV)}, ref);
  float amp = (ref / sig) * (ref / sig);
  float halo = ${f(SKY_VEIL_HALO_MUL)} * sig;
  float radius = a_halo > 0.5 ? ceil(halo * ${f(SKY_VEIL_RADIUS_MUL)}) : ceil(sig * ${f(SKY_VEIL_CORE_RADIUS_MUL)});
  v_size = min(2.0 * radius + 1.0, u_veilPix.y);
  v_sig2 = 2.0 * sig * sig;
  v_halo2 = 2.0 * halo * halo;
  v_haloOn = a_halo;
  v_color = a_color * amp;
  v_g = dwVeilBase(alt) + dwVeilDecode(textureLod(u_veilCube, a_pos, 0.0).rgb);
  v_base = dwVeilTone(v_g);
  vec4 clip = u_viewProj * vec4(w, 1.0);
  gl_Position = alt < ${f(SKY_VEIL_CULL_ALT_DEG)} ? vec4(2.0, 2.0, 2.0, 1.0) : vec4(clip.xy, 0.0, clip.w);
  gl_PointSize = alt < ${f(SKY_VEIL_CULL_ALT_DEG)} ? 0.0 : v_size;
}
`;
}

export function skyVeilStarsFragment(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}uniform float u_veilOpacity;
in vec3 v_color;
in vec3 v_g;
in vec3 v_base;
in float v_size;
in float v_sig2;
in float v_halo2;
in float v_haloOn;
out vec4 o_color;
${COMMON}
void main() {
  vec2 off = (gl_PointCoord - 0.5) * v_size;
  float r2 = dot(off, off);
  float v = exp(-r2 / v_sig2) + v_haloOn * ${f(SKY_VEIL_HALO_WEIGHT)} * exp(-r2 / v_halo2);
  vec3 d = max(min(dwVeilTone(v_g + v_color * v), vec3(${f(SKY_VEIL_STAR_PEAK)})) - v_base, vec3(0.0));
  if (max(d.r, max(d.g, d.b)) < ${f(SKY_VEIL_DISCARD_BELOW)}) discard;
  o_color = vec4(d * u_veilOpacity, 0.0);
}
`;
}
