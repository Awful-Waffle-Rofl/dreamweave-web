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
 *   u_skyCloud   x = 1 draws this object as a DreamWeave cloud layer with the cloud detail on (M6, the DreamWeave `clouds` effect's state in the `skyClouds` record: smooth
 *                B-spline sampling, noise-eroded edges, a faint forward scatter toward the sun); y = the sun's strength (0..1); zw = the noise drift (noise-texture units)
 *   u_skyBlendAdd 1 when the draw blends additively (SkyPass's ADD pipeline): the fragment's alpha takes colour-derived coverage (GLSL_SKY_OUT_ALPHA)
 *   u_skyDome    1 draws the base sky box with the sky detail (M6, the `skydetail` effect, decided by dreamweave/gfx/skydetail and copied by the host adopter: B-spline sampling and an output dither)
 *   u_skyCloudSun  xyz = the sun's world direction (the Frame's `u_sunDir`, the three.js light's position minus its target); the sun term of the scatter lobe
 *
 * The geometry is 1/4 size about the camera, so the fog depth is scaled back by 4 (retail draws the sky at its own size, zfar x 4).
 */
import {
  GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_PRECISION, GLSL_VERSION, encodeFunc, reencode, surfaceFetch, type ShaderParams,
} from './common.js';

/** The cloud detail's constants (the retired three.js `clouds` effect's values; tests/verify-acgl2-sky-clouds.ts pins each as a golden value). */
export const SKY_CLOUD_NOISE_FREQ = 8;
export const SKY_CLOUD_EROSION = 0.8;
export const SKY_CLOUD_EROSION_BIAS = 0.97;
export const SKY_CLOUD_SCATTER_GAIN = 0.12;
export const SKY_CLOUD_SCATTER_POWER = 12;
const CLOUD_NOISE_FREQ = SKY_CLOUD_NOISE_FREQ, CLOUD_EROSION = SKY_CLOUD_EROSION, CLOUD_EROSION_BIAS = SKY_CLOUD_EROSION_BIAS;
const CLOUD_SCATTER_GAIN = SKY_CLOUD_SCATTER_GAIN, CLOUD_SCATTER_POWER = SKY_CLOUD_SCATTER_POWER;
const f = (n: number): string => (Number.isInteger(n) ? `${n}.0` : String(n));

/**
 * The texel value (largest channel, display code 0..1) at and above which an ADDITIVE surface's texel counts as fully covering (see GLSL_SKY_OUT_ALPHA); below it the coverage ramps to 0 at black.
 * 2 of 255: the faint tail of a glow keeps its colour, a black texel covers nothing.
 */
export const SKY_ADD_COVER_FULL = 2 / 255;

/**
 * The alpha a sky fragment leaves the blend with. The sky blends every arc object SRC_ALPHA, ONE (and an alpha layer SRC_ALPHA, ONE_MINUS_SRC_ALPHA), so this alpha is how much of the fragment
 * reaches the target, colour and alpha channel both:
 *   - the base sky is opaque (1);
 *   - a surface whose texture carries coverage (a clip map, an alpha texture: Moon A, Moon B's disc) gives its texel's alpha, so a corner texel of alpha 0 adds nothing at all, whatever colour
 *     the fragment stage computed for it (a grade lift, a precision residue);
 *   - a fragment the sky BLENDS ADDITIVELY adds light, and light has no coverage of its own: its coverage is also derived from its colour, so a black texel covers nothing and the ramp
 *     reaches full coverage at SKY_ADD_COVER_FULL. This is decided by the draw's blend (`u_skyBlendAdd`, set by SkyPass from the pipeline it applied), not by the surface's additive bit:
 *     SkyPass draws every arc object additively whatever its surface says. A colour-only texture (Moon B's halo, the sun quad: no alpha channel, decoded alpha 255, black corners) would
 *     otherwise reach the target with alpha 1 at every corner fragment, and anything the fragment stage adds to black there shows as the quad's square (the moon box; PR #849 removed one
 *     such addition, the vivid lift, on the drivers it measured). A clip map drawn additively (both moon discs) keeps alpha 0 at its corners either way.
 * `additive` = u_skyBlendAdd (1 = the draw's blend is SRC_ALPHA, ONE), `opacity` = u_skyParams.z, `base` = u_skyBase. Run as shipped by tests/verify-acgl2-sky-add-coverage.ts.
 */
export const GLSL_SKY_OUT_ALPHA = `float skyOutAlpha( vec4 texel, float additive, float opacity, float base ) {
  if ( base > 0.5 ) return 1.0;
  float cover = additive > 0.5 ? clamp( max( texel.r, max( texel.g, texel.b ) ) * ${f(1 / SKY_ADD_COVER_FULL)}, 0.0, 1.0 ) : 1.0;
  return texel.a * cover * opacity;
}
`;

/**
 * The cubic B-spline sampler of the cloud detail: four bilinear taps (the GPU-Gems-2 trick), a line-for-line copy of the host's former `bicubicGlsl('dwCloudBicubic', 'dwCloudTexel', true)` (the cloud and sky detail patches that carried it were deleted in C4-cl and C4-sd)
 * with the layer of the array texture in place of the map, the layer's own size (`textureSize`) in place of `dwCloudTexel`, and the mip bias `u_sunColor.w` in place of `acMipBias`.
 * Explicit gradients from the original uv keep the tap offsets out of the mip choice; the bias scales them by 2^bias.
 */
function skyBicubicGlsl(): string {
  return `float skyRand(vec2 uv) {
  const highp float a = 12.9898, b = 78.233, c = 43758.5453;
  highp float dt = dot(uv.xy, vec2(a, b)), sn = mod(dt, 3.141592653589793);
  return fract(sin(sn) * c);
}
vec3 skyDither(vec3 color) {
  float gridPosition = skyRand(gl_FragCoord.xy);
  vec3 shift = vec3(0.25 / 255.0, -0.25 / 255.0, 0.25 / 255.0);
  shift = mix(2.0 * shift, -2.0 * shift, gridPosition);
  return color + shift;
}
vec3 skyToSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
vec4 skyBicubic(vec2 uv, float layer, bool edge) {
  vec2 gx = dFdx(v_uv) * exp2(u_sunColor.w);
  vec2 gy = dFdy(v_uv) * exp2(u_sunColor.w);
  vec2 size = vec2(textureSize(u_tex, 0).xy);
  vec2 st = uv * size - 0.5;
  vec2 i = floor(st);
  vec2 fr = st - i;
  vec2 f2 = fr * fr;
  vec2 f3 = f2 * fr;
  vec2 w0 = (-f3 + 3.0 * f2 - 3.0 * fr + 1.0) / 6.0;
  vec2 w1 = (3.0 * f3 - 6.0 * f2 + 4.0) / 6.0;
  vec2 w2 = (-3.0 * f3 + 3.0 * f2 + 3.0 * fr + 1.0) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 g0 = w0 + w1;
  vec2 g1 = w2 + w3;
  vec2 p0 = (i - 0.5 + w1 / g0) / size;
  vec2 p1 = (i + 1.5 + w3 / g1) / size;
  if (edge) { vec2 hp = 0.5 / size; p0 = clamp(p0, hp, 1.0 - hp); p1 = clamp(p1, hp, 1.0 - hp); } // a clamp-to-edge map: the taps past the border read the edge texel
  vec4 t00 = textureGrad(u_tex, vec3(p0.x, p0.y, layer), gx, gy);
  vec4 t10 = textureGrad(u_tex, vec3(p1.x, p0.y, layer), gx, gy);
  vec4 t01 = textureGrad(u_tex, vec3(p0.x, p1.y, layer), gx, gy);
  vec4 t11 = textureGrad(u_tex, vec3(p1.x, p1.y, layer), gx, gy);
  return g0.y * (g0.x * t00 + g1.x * t10) + g1.y * (g0.x * t01 + g1.x * t11);
}
`;
}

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
out vec3 v_rel;
out vec3 v_light;
out vec2 v_fog;
flat out int v_slot;
void main() {
  vec3 rel = (u_skyModel * vec4(a_pos, 1.0)).xyz;
  vec3 n = normalize(mat3(u_skyModel) * a_normal);
  gl_Position = u_viewProj * vec4(rel, 1.0);
  v_rel = rel;
  float range = length(rel) * 4.0; // the eye distance (RANGEFOGENABLE), the geometry being 1/4 size about the camera
  float f = (u_skyParams.w > 0.5 && u_fogColor.w > 0.5) ? clamp((range - u_fogParams.x) / max(u_fogParams.y - u_fogParams.x, 1e-6), 0.0, 1.0) : 0.0;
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
uniform vec4 u_skyCloud;
uniform vec4 u_skyCloudSun;
uniform float u_skyDome;
uniform float u_skyBlendAdd;
uniform sampler2D u_skyNoise;
in vec2 v_uv;
in vec3 v_rel;
in vec3 v_light;
in vec2 v_fog;
flat in int v_slot;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${encodeFunc(p)}${skyBicubicGlsl()}${GLSL_SKY_OUT_ALPHA}void main() {
  ivec2 st = surfaceTexel(v_slot);
  vec4 s0 = texelFetch(u_surfaces, st, 0);
  vec4 s1 = texelFetch(u_surfaces, st + ivec2(1, 0), 0);
  vec2 uv = v_uv;
  if (u_skyUv.z > 0.5) {
    vec2 half_px = 0.5 / vec2(textureSize(u_tex, 0).xy);
    uv = clamp(uv, half_px, 1.0 - half_px);
  }
  vec4 texel;
  float thin = 0.0;
  if (u_skyCloud.x > 0.5) {
    texel = skyBicubic(uv, s0.y, false);
    float n = texture(u_skyNoise, v_uv * ${f(CLOUD_NOISE_FREQ)} + u_skyCloud.zw).r;
    texel.a = clamp(texel.a - ${f(CLOUD_EROSION)} * texel.a * (1.0 - texel.a) * (2.0 * n - ${f(CLOUD_EROSION_BIAS)}), 0.0, 1.0);
    thin = 4.0 * texel.a * (1.0 - texel.a);
    // The forward scatter scales the LINEAR texel before the re-encode below, as three scales its linear diffuse colour (a factor applied after the encode would act about 2.2 times as hard).
    float mu = max(dot(normalize(v_rel), u_skyCloudSun.xyz), 0.0);
    float k = 1.0 + ${f(CLOUD_SCATTER_GAIN)} * u_skyCloud.y * thin * pow(mu, ${f(CLOUD_SCATTER_POWER)});
${p.linearTex ? '    texel.rgb *= k;' : '    texel.rgb = skyToSrgb(acSRGBToLinear(texel.rgb) * k); // raw texels hold the sRGB code: scale the colour they stand for'}
  } else if (u_skyDome > 0.5 && u_skyBase > 0.5) {
    texel = skyBicubic(uv, s0.y, true); // the sky detail's dome (three's skydetail effect): B-spline sampling of the base sky box
  } else {
    texel = texture(u_tex, vec3(uv, s0.y), u_sunColor.w);
  }
  if (u_skyUv.w > 0.5) {
    float edgeT = clamp((length(v_uv - vec2(0.5)) * 2.0 - 0.7) / 0.3, 0.0, 1.0);
    texel.rgb *= 1.0 - edgeT * edgeT * (3.0 - 2.0 * edgeT);
  }
${reencode(p, 'texel')}  float emissive = u_skyParams.x >= 0.0 ? u_skyParams.x : s0.w;
  bool additive = mod(s1.w, 2.0) >= 1.0;
  vec3 c = texel.rgb * clamp(v_light + vec3(emissive), 0.0, 1.0);
  if (!additive) c = mix(c, u_fogColor.rgb, v_fog.x / v_fog.y);
  vec3 outc = u_fogParams.z > 0.5 ? c : acSRGBToLinear(c);
  if (u_skyDome > 0.5 && u_skyBase > 0.5) outc = skyDither(outc); // three's output dither (material.dithering), on the value the target stores
  o_color = vec4(outc, skyOutAlpha(texel, u_skyBlendAdd, u_skyParams.z, u_skyBase));
}
`;
}
