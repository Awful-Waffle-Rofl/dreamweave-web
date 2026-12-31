/**
 * Far scenery (Enhanced, NOT retail): trees and large bushes past the object ring, drawn as upright camera-facing cards that show pictures of the real model baked on the card at run time
 * (far/FarScenery.ts). Two programs: `farBake` draws one model's meshes into the bake target (colour + object-space normal), `farResolve` averages it down into a layer of the picture arrays
 * (premultiplied, so mip averages carry no dark fringe), and `far` draws the instances with the frame's own light, haze and grade.
 *
 * One convention joins bake and draw, and no handedness enters it: for a horizontal unit direction `d` from the object to the camera, picture u grows along R = (d.z, 0, -d.x).
 */
import {
  GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_FOG_COLOR_HAZE, GLSL_FRAGMENT_FOG, GLSL_PRECISION, GLSL_VERSION, GLSL_VERTEX_FOG, surfaceFetch, vertexLight, type ShaderParams,
} from './common.js';
import type { ProgramSource } from './index.js';

/** Views around the object, side by side in one picture layer. */
export const FAR_VIEWS = 8;
/** Texels of one view. */
export const FAR_VIEW_W = 64;
export const FAR_VIEW_H = 128;
/** Bake supersampling per axis. */
export const FAR_SS = 4;
/** Most models one world can show far (the `u_model` table and the picture layers). */
export const FAR_MAX_MODELS = 96;

export function farBakeVertex(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
uniform mat4 u_partM;
uniform vec4 u_dir; // R.x, R.z, d.x, d.z
uniform vec4 u_box; // half width, y min, y max, half depth
out vec2 v_uv;
out vec3 v_n;
void main() {
  vec3 q = (u_partM * vec4(a_pos, 1.0)).xyz;
  v_n = mat3(u_partM) * a_normal;
  v_uv = a_uv;
  gl_Position = vec4(dot(q.xz, u_dir.xy) / u_box.x, (q.y - u_box.y) / (u_box.z - u_box.y) * 2.0 - 1.0, -dot(q.xz, u_dir.zw) / u_box.w, 1.0);
}
`;
}
export function farBakeFragment(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${surfaceFetch(p)}uniform sampler2DArray u_tex;
uniform int u_slot;
uniform int u_cut;
in vec2 v_uv;
in vec3 v_n;
layout(location = 0) out vec4 o_color;
layout(location = 1) out vec4 o_nrm;
void main() {
  vec4 s0 = texelFetch(u_surfaces, surfaceTexel(u_slot), 0);
  vec4 t = texture(u_tex, vec3(v_uv, s0.y));
  if (u_cut == 1 && t.a < max(s0.z, 0.3)) discard;
  o_color = vec4(t.rgb, 1.0);
  o_nrm = vec4(normalize(v_n) * 0.5 + 0.5, 1.0);
}
`;
}

export const FAR_RESOLVE_VERTEX = `${GLSL_VERSION}${GLSL_PRECISION}void main() {
  vec2 q = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(q * 2.0 - 1.0, 0.0, 1.0);
}
`;
export const FAR_RESOLVE_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_bakeC;
uniform sampler2D u_bakeN;
layout(location = 0) out vec4 o_color;
layout(location = 1) out vec4 o_nrm;
void main() {
  ivec2 b = ivec2(gl_FragCoord.xy) * ${FAR_SS};
  vec4 c = vec4(0.0), n = vec4(0.0);
  for (int y = 0; y < ${FAR_SS}; y++) for (int x = 0; x < ${FAR_SS}; x++) {
    vec4 t = texelFetch(u_bakeC, b + ivec2(x, y), 0);
    c += vec4(t.rgb * t.a, t.a);
    vec4 m = texelFetch(u_bakeN, b + ivec2(x, y), 0);
    n += vec4(m.rgb * m.a, m.a);
  }
  float k = 1.0 / ${(FAR_SS * FAR_SS).toFixed(1)};
  o_color = c * k;
  o_nrm = n * k;
}
`;

export function farVertex(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}layout(location = 0) in vec4 i_pos; // relative to the sector origin; w = scale
layout(location = 1) in vec4 i_dat; // model, yaw (0..255 of a turn), tint (0..255), the block's place in the sector * 2 + (1 = its real objects are shown)
${GLSL_BLOCKS}uniform vec3 u_secRel;
uniform vec4 u_far; // pixels per metre at 1 m, smallest height in pixels, 1 = blend two views, alpha mode
uniform vec4 u_char; // the character minus the camera (x, z), 0, 0
uniform vec4 u_born[4]; // per block of the sector, how far it has dissolved in (0..1)
uniform vec4 u_model[${FAR_MAX_MODELS}]; // half width, y min, y max, distance past which the real model is not drawn (at scale 1)
${GLSL_VERTEX_FOG}out vec2 v_uv;
out vec2 v_fog;
out vec3 v_rel;
flat out vec4 v_view; // layer, view a, view b, blend
flat out vec3 v_rot; // sin yaw, cos yaw, fade
flat out float v_tint;
void main() {
  vec4 m = u_model[int(i_dat.x + 0.5)];
  vec3 base = i_pos.xyz + u_secRel;
  float dist = length(base);
  float px = (m.z - m.y) * i_pos.w * u_far.x / dist;
  float fade = clamp((px - u_far.y) / max(u_far.y * 0.6, 0.01), 0.0, 1.0);
  // A block that shows its real objects: retail stops drawing a tree past its last degrade level, by the character's horizontal distance to the tree's 24 m land cell (degrade.ts); the card takes over there.
  int flags = int(i_dat.w + 0.5), at = flags >> 1;
  fade *= u_born[at >> 2][at & 3];
  if ((flags & 1) == 1) {
    vec2 cc = (floor(i_pos.xz / 24.0) + 0.5) * 24.0 + u_secRel.xz - u_char.xy;
    if (length(cc) / i_pos.w < m.w * 0.98) fade = 0.0;
  }
  if (fade <= 0.0 || m.x <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); v_uv = vec2(0.0); v_fog = vec2(0.0, 1.0); v_fogRel = vec4(0.0); v_rel = vec3(0.0); v_view = vec4(0.0); v_rot = vec3(0.0); v_tint = 1.0; return; }
  vec2 d = -base.xz / max(length(base.xz), 0.001);
  vec3 R = vec3(d.y, 0.0, -d.x);
  vec2 q = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec3 rel = base + R * ((q.x * 2.0 - 1.0) * m.x * i_pos.w);
  rel.y += mix(m.y, m.z, q.y) * i_pos.w;
  gl_Position = u_viewProj * vec4(rel, 1.0);
  v_fog = vertexFog(length(rel), gl_Position.w); v_fogRel = vec4(rel, 1.0);
  v_rel = rel;
  v_uv = q;
  float yaw = i_dat.y * (6.2831853 / 256.0);
  float t = fract((atan(d.x, d.y) - yaw) / 6.2831853 + 1.0) * ${FAR_VIEWS.toFixed(1)};
  float a = u_far.z > 0.5 ? floor(t) : floor(t + 0.5);
  v_view = vec4(i_dat.x, mod(a, ${FAR_VIEWS.toFixed(1)}), mod(a + 1.0, ${FAR_VIEWS.toFixed(1)}), u_far.z > 0.5 ? smoothstep(0.25, 0.75, t - a) : 0.0);
  v_rot = vec3(sin(yaw), cos(yaw), fade);
  v_tint = 0.88 + 0.24 * i_dat.z / 255.0;
}
`;
}
export function farFragment(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}uniform sampler2DArray u_farC;
uniform sampler2DArray u_farN;
uniform vec4 u_far;
in vec2 v_uv;
in vec2 v_fog;
in vec3 v_rel;
flat in vec4 v_view;
flat in vec3 v_rot;
flat in float v_tint;
${GLSL_FRAGMENT_FOG}out vec4 o_color;
${GLSL_COLOR_FUNCS}${GLSL_FOG_COLOR_HAZE}${GLSL_COLOR_PATH}${vertexLight('u_ambient.w', true, true)}float bayer4(ivec2 p) {
  int a = (p.x ^ p.y) & 3, b = p.y & 3;
  int v = ((b & 1) << 3) | ((a & 1) << 2) | (b & 2) | ((a & 2) >> 1);
  return (float(v) + 0.5) / 16.0;
}
void main() {
  g_hazeRel = v_rel;
  float u = clamp(v_uv.x, ${(0.5 / FAR_VIEW_W).toFixed(6)}, ${(1 - 0.5 / FAR_VIEW_W).toFixed(6)});
  vec2 dx = dFdx(v_uv) * vec2(${(1 / FAR_VIEWS).toFixed(6)}, 1.0), dy = dFdy(v_uv) * vec2(${(1 / FAR_VIEWS).toFixed(6)}, 1.0);
  vec3 ua = vec3((v_view.y + u) * ${(1 / FAR_VIEWS).toFixed(6)}, v_uv.y, v_view.x), ub = vec3((v_view.z + u) * ${(1 / FAR_VIEWS).toFixed(6)}, v_uv.y, v_view.x);
  vec4 c = textureGrad(u_farC, ua, dx, dy);
  if (v_view.w > 0.0) c = mix(c, textureGrad(u_farC, ub, dx, dy), v_view.w);
  float w = fwidth(c.a);
  // a magnified picture gets a crisp edge, a minified one keeps its average coverage
  float cov = clamp((c.a - 0.45) / max(w, 0.35) + 0.5, 0.0, 1.0) * v_rot.z;
  if (u_far.w < 0.5) { if (cov <= bayer4(ivec2(gl_FragCoord.xy))) discard; }
  else if (cov < 0.02) discard;
  vec4 nn = textureGrad(u_farN, ua, dx, dy);
  if (v_view.w > 0.0) nn = mix(nn, textureGrad(u_farN, ub, dx, dy), v_view.w);
  vec3 no = nn.rgb / max(nn.a, 0.004) * 2.0 - 1.0;
  float ln = length(no);
  no = ln > 0.05 ? no / ln : vec3(0.0, 1.0, 0.0);
  vec3 n = vec3(v_rot.y * no.x + v_rot.x * no.z, no.y, -v_rot.x * no.x + v_rot.y * no.z);
  vec3 lit = vertexLight(n);
  vec3 rgb = c.rgb / max(c.a, 0.004) * v_tint;
  o_color = vec4(retailColorCeil(rgb, lit, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y), u_far.w < 0.5 ? 1.0 : cov);
}
`;
}

/** The far scenery programs: a ProgramSet of their own, compiled the first frame that asks. */
export function farProgramSources(p: ShaderParams): ProgramSource[] {
  const b: ShaderParams = { ...p, multiDraw: false };
  return [
    { name: 'far', vertex: farVertex(), fragment: farFragment() },
    { name: 'farBake', vertex: farBakeVertex(b), fragment: farBakeFragment(b) },
    { name: 'farResolve', vertex: FAR_RESOLVE_VERTEX, fragment: FAR_RESOLVE_FRAGMENT },
  ];
}
