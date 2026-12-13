/**
 * `sky` program (A4.5): the retail sky objects, drawn by `sky/SkyPass.ts` one batch at a time.
 *
 * Retail draws a sky object through the ordinary mesh path (`CPhysicsObj::DrawRecursive`, `D3DPolyRender::RenderMeshSubset` @ 0059ca10) with three states
 * `GameSky::Draw` @ 00506ff0 changes: depth test ALWAYS with no depth write (`SetDepthBufferMode(DEPTHTEST_ALWAYS, false)`), `zfar x 4`, fixed-function
 * fog off unless the server's environs override is active (`SetFFFogEnable(LScape::m_override_enabled)`), and the sky-draw flag that forces
 * `SetFFLighting(true)`. So a sky object is lit like any object: the world ambient plus the sun, with its OWN material (Ambient 1, Diffuse =
 * `SetDiffusion`, Emissive = `SetLuminosity`), none of it from the part rows.
 *
 * Per-object input, all uniforms (a sky pass draws a handful of objects, so there is no part row and no draw list):
 *   u_skyModel   camera-relative model matrix, the object's rotation, the 1/4 sky scale and its position (the host's world axes, the same as a static part)
 *   u_skyParams  x = Emissive of the object (the last SetLuminosity), -1 = the Surface's own; y = Diffuse (scales the sun term only); z = opacity (1 - the
 *                last SetTranslucency); w = fog on (the override is active)
 *   u_skyUv      xy = the texture offset (a cloud layer's or the rain sheet's scroll); z = 1 clamps the sample inside the texture (the base sky box: its
 *                faces span exactly one tile, and a wrapped bilinear tap at a seam would show a bright hairline)
 *                w = 1 fades the texture to black over the outer 30% of the quad's inscribed radius (the DreamWeave edition's additive-arc halo, BUG.moon-halo-square;
 *                `skyEdgeWindow` in world-geom: 1 inside 0.7 of the radius, smoothstep to 0 at the circle and beyond)
 *   u_skyBase    1 = the base sky: opaque output (alpha 1)
 * Per-draw input is `u_draw` = (0, surface slot), as the mesh program.
 *
 * The geometry is 1/4 size about the camera, so the fog depth is scaled back by 4 (retail draws the sky at its own size, zfar x 4).
 */
import {
  GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_PRECISION, GLSL_VERSION, encodeFunc, reencode, surfaceFetch, type ShaderParams,
} from './common.js';

export function skyVertex(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
${GLSL_BLOCKS}${surfaceFetch(p)}uniform mat4 u_skyModel;
uniform vec4 u_skyParams;
uniform vec4 u_skyUv;
uniform ivec2 u_draw;
out vec2 v_uv;
out vec3 v_light;
out vec2 v_fog;
flat out int v_slot;
void main() {
  vec3 rel = (u_skyModel * vec4(a_pos, 1.0)).xyz;
  vec3 n = normalize(mat3(u_skyModel) * a_normal);
  gl_Position = u_viewProj * vec4(rel, 1.0);
  float depth = gl_Position.w * 4.0;
  float f = (u_skyParams.w > 0.5 && u_fogColor.w > 0.5) ? clamp((depth - u_fogParams.x) / max(u_fogParams.y - u_fogParams.x, 1e-6), 0.0, 1.0) : 0.0;
  v_fog = vec2(f * gl_Position.w, gl_Position.w);
  // The material's Ambient is 1; Diffuse scales the sun term only (SetDiffuseSimple).
  v_light = clamp(u_ambient.rgb * u_ambient.w + u_skyParams.y * u_sunColor.rgb * clamp(dot(n, u_sunDir.xyz), 0.0, 1.0), 0.0, 1.0);
  v_uv = a_uv + u_skyUv.xy;
  v_slot = u_draw.y;
}
`;
}

export function skyFragment(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}precision highp sampler2DArray;
${GLSL_BLOCKS}${surfaceFetch(p)}uniform sampler2DArray u_tex;
uniform vec4 u_skyParams;
uniform vec4 u_skyUv;
uniform float u_skyBase;
in vec2 v_uv;
in vec3 v_light;
in vec2 v_fog;
flat in int v_slot;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${encodeFunc(p)}void main() {
  ivec2 st = surfaceTexel(v_slot);
  vec4 s0 = texelFetch(u_surfaces, st, 0);
  vec4 s1 = texelFetch(u_surfaces, st + ivec2(1, 0), 0);
  vec2 uv = v_uv;
  if (u_skyUv.z > 0.5) {
    vec2 half_px = 0.5 / vec2(textureSize(u_tex, 0).xy);
    uv = clamp(uv, half_px, 1.0 - half_px);
  }
  vec4 texel = texture(u_tex, vec3(uv, s0.y), u_sunColor.w);
  if (u_skyUv.w > 0.5) {
    float edgeT = clamp((length(v_uv - vec2(0.5)) * 2.0 - 0.7) / 0.3, 0.0, 1.0);
    texel.rgb *= 1.0 - edgeT * edgeT * (3.0 - 2.0 * edgeT);
  }
${reencode(p, 'texel')}  float emissive = u_skyParams.x >= 0.0 ? u_skyParams.x : s0.w;
  bool additive = mod(s1.w, 2.0) >= 1.0;
  vec3 c = texel.rgb * clamp(v_light + vec3(emissive), 0.0, 1.0);
  if (!additive) c = mix(c, u_fogColor.rgb, v_fog.x / v_fog.y);
  o_color = vec4(u_fogParams.z > 0.5 ? c : acSRGBToLinear(c), u_skyBase > 0.5 ? 1.0 : texel.a * u_skyParams.z);
}
`;
}
