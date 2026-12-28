/**
 * GLSL ES 3.00 building blocks shared by the acgl2 programs.
 *
 * ---- Colour model: RETAIL's, not three.js's (owner ruling for acgl2) -------------------------------------------------------
 * Retail's D3D9 fixed-function pipeline does everything in gamma space: textures are plain 8-bit (no sRGB decode on read, mips
 * averaged in gamma space), the vertex light is a gamma-space colour, the stage-0 modulate is `texel * light`, and the result
 * goes straight to the back buffer. So here: textures are RGBA8, `c = texel * clamp(light + emissive)`, fog is mixed in the same
 * space, and the result is written as-is when the target stores display-encoded values (Frame.fogParams.z = 1): the canvas, or any scene
 * target three.js treats as sRGB whatever its storage format (GfxPipeline.ensureTargets tags the Enhanced scene target sRGB in both its 8-bit
 * and HalfFloat forms). Only a target three.js treats as LINEAR takes the finished colour decoded to linear ONCE at the end (z = 0). Sun, ambient and fog colours
 * in the Frame block are therefore retail's raw gamma-space values, not three's converted uniforms.
 *
 * What three.js does instead (for reference, NOT used; the capture tool retired with three). With sRGB output
 * its retail-lit Lambert fragment decodes an SRGB8_ALPHA8 sample to linear, re-encodes it (`sRGBTransferOETF`), multiplies by the
 * vertex light, decodes again (`acSRGBToLinear`), then encodes for the output, and mixes its fog per FRAGMENT with
 * `smoothstep(near, far, vFogDepth)` after that encode. That round trip is three-specific and is why acgl2 does not copy it.
 *
 * ---- Fog: retail's per-VERTEX LINEAR fog (FOGVERTEXMODE=LINEAR, FOGTABLEMODE=NONE; SetDefaultD3DStates @ 005a3800) -------------
 * The vertex stage computes the fog amount `(depth - near) / (far - near)` clamped to 0..1 from the eye-to-vertex DISTANCE (RANGEFOGENABLE = 1;
 * `length` of the camera-relative position, not the view depth) and the
 * fragment stage mixes it over the colour (colour * (1 - f) + fogColor * f). D3D interpolates that per-vertex factor linearly in
 * SCREEN space; GLSL ES 3.00 varyings are perspective-correct and `noperspective` does not exist, so the factor travels as
 * `vec2(f * w, w)`: perspective-correct interpolation of both and a divide recovers the screen-space linear value exactly.
 */

import { BLOCK_TEX_WIDTH } from '../gl/Capabilities.js';
import { GLOW_MAX, LIGHT_SET_OBJECT_BASE, MAX_LIGHTS, MAX_LIGHT_SETS } from '../gl/Lights.js';
import { PART_DETAIL_BUILDING } from '../gl/DataTextures.js';

export const GLSL_VERSION = '#version 300 es\n';

export const GLSL_PRECISION = `precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
`;

/** The Frame uniform block (layout documented in gl/Ubo.ts) and, in vertex shaders, `blockOffset(i)`: the block-offset texture fetch. */
export const GLSL_BLOCKS = `layout(std140) uniform Frame {
  mat4 u_viewProj;
  vec4 u_sunDir;
  vec4 u_sunColor;
  vec4 u_ambient;
  vec4 u_fogColor;
  vec4 u_fogParams;
  vec4 u_detailTiling;
  vec4 u_look;
  vec4 u_fogOrigin;
};
// The hemisphere ambient tint (Frame.look.x = 1 when on; docs/acgl2-dropped-enhanced.md section 4): the multiplier on the render ambient for a surface with world normal n,
// ground colour at n.y = -1, sky colour at n.y = +1, linear in between (n.y * 0.5 + 0.5). 1.0 exactly when off, so the ambient times it is bit-identical to the ambient.
// Colours: the pre-acgl2 build's HEMI_GROUND / HEMI_SKY (look/hemi.ts:16-17 at 95ea11c5).
vec3 hemiTint(vec3 n) {
  if (u_look.x < 0.5) return vec3(1.0);
  return mix(vec3(0.80, 0.68, 0.55), vec3(1.02, 1.08, 1.28), clamp(n.y * 0.5 + 0.5, 0.0, 1.0));
}
`;
/**
 * The Frame block as the VIVID grade variants declare it (W1): two more vec4s at the end (u_gradeA, u_gradeB: shaders/gradeMath.ts). Only the vivid twins use it, in BOTH their stages (a block must
 * match across the stages of one program); every other program keeps GLSL_BLOCKS, byte for byte. The buffer is larger than the plain programs' declaration, which GL allows.
 */
export const GLSL_BLOCKS_VIVID = GLSL_BLOCKS.replace('  vec4 u_fogOrigin;\n};', '  vec4 u_fogOrigin;\n  vec4 u_gradeA;\n  vec4 u_gradeB;\n};');


/**
 * The Lights uniform block (layout documented in gl/Lights.ts): point lights and light sets, for the programs that light per vertex from
 * them (`cell`) and for the readers of its glow region (`land`, `mesh`, the grass programs). Declared separately from Frame so a program that never reads it does not pay for the block.
 */
export const GLSL_LIGHTS_BLOCK = `struct Light {
  vec4 pos;
  vec4 col;
};
layout(std140) uniform Lights {
  ivec4 u_lightCount;
  Light u_lights[${MAX_LIGHTS}];
  ivec4 u_lightSets[${MAX_LIGHT_SETS * 2}];
  Light u_glow[${GLOW_MAX}];
};
`;

/**
 * The glow term (the DreamWeave outdoor lamp / torch light; gl/Lights.ts, "Glow lights"), per FRAGMENT in `land` and `mesh`, per VERTEX at the root in the grass programs (GLSL_GRASS_GLOW): for each live glow light,
 * `col * wrapped Lambert * (1 - d / range)^2` inside the range, nothing outside (a hard cutoff). The wrapped Lambert is `clamp((N.L + 0.35) / 1.35, 0, 1)`: a
 * surface facing away from the light still takes a little, which is what lets a torch pool read on flat ground. `rel` is the fragment's position minus the camera
 * and `n` the unit surface normal, both in render axes, the space the block's light positions are in. The sum is added to the vertex light before retail's clamp.
 * `glowTerm` is one light on its own (no loop), so a test can evaluate the shipped text numerically.
 */
export const GLSL_GLOW_TERM = `vec3 glowTerm(vec4 lp, vec3 lc, vec3 rel, vec3 n) {
  vec3 lv = lp.xyz - rel;
  float d = length(lv);
  if (d >= lp.w) return vec3(0.0);
  float w = 1.0 - d / lp.w;
  float nl = clamp((dot(n, lv / max(d, 0.0001)) + 0.35) / 1.35, 0.0, 1.0);
  return lc * (nl * w * w);
}
`;
export const GLSL_GLOW = `${GLSL_GLOW_TERM}vec3 glowLight(vec3 rel, vec3 n) {
  vec3 sum = vec3(0.0);
  int cnt = u_lightCount.z;
  for (int i = 0; i < ${GLOW_MAX}; i++) {
    if (i >= cnt) break;
    sum += glowTerm(u_glow[i].pos, u_glow[i].col.rgb, rel, n);
  }
  return sum;
}
`;

/** Vertex-stage block-offset fetch: xyz = block origin minus camera, w = the block's terrain cells per side. */
export const GLSL_BLOCK_OFFSETS = `uniform sampler2D u_blocks;
vec4 blockOffset(int i) { return texelFetch(u_blocks, ivec2(i & ${BLOCK_TEX_WIDTH - 1}, i >> ${Math.log2(BLOCK_TEX_WIDTH)}), 0); }
`;

/** Gamma -> linear, used once at the end when the target is three's linear render target (RetailLighting's acSRGBToLinear). */
export const GLSL_COLOR_FUNCS = `vec3 acSRGBToLinear( in vec3 c ) {
  return mix( c / 12.92, pow( ( c + 0.055 ) / 1.055, vec3( 2.4 ) ), step( 0.04045, c ) );
}
`;

/**
 * A4.0, per-part translucency and luminosity (fragment helpers shared by `mesh` and `cell`; world/PartFade.ts has the retail rules and addresses).
 * `partEmissive` is RenderMeshSubset @ 0059ca10: a surface with luminosity above 0 replaces the part material's emissive with its own, otherwise the
 * part's value (texel 3 w, -1 = none) is used. Mirrored by `emissiveOf` in PartFade.ts. The alpha factor (1 - part translucency, texel 3 z) is applied
 * where `alpha` is computed.
 */
export const GLSL_PART_EMISSIVE = `float partEmissive( float surfaceLum, float partLum ) {
  return surfaceLum > 0.0 ? surfaceLum : max( partLum, 0.0 );
}
`;
/** The part's alpha factor: CMaterial::SetTranslucencySimple stores 1 - t (the part material's alpha), which multiplies the texel alpha. */
export const GLSL_PART_ALPHA = `float partAlpha( float partT ) {
  return 1.0 - partT;
}
`;
export const GLSL_PART_FADE = GLSL_PART_EMISSIVE + GLSL_PART_ALPHA;

/**
 * V4, the detail-level dither fade (world/DetailFade.ts has the contract and the CPU twins): the surface slot a record hands in `u_draw.y` carries a fade code above bit 24. Only the FADE program variants (ShaderParams.fade) contain this code; the Executor binds them for records with a nonzero code, so every other record runs today's program text.
 * `drawSlot` is the real slot (vertex stage); `detailFadeDiscard` runs first in the fragment stage on the code the vertex stage forwarded in `v_slot`, and the variants only see coded records. `bayer8` is the same expression as DetailFade.ts's.
 */
export const GLSL_DETAIL_FADE = `float bayer8( ivec2 p ) {
  int a = ( p.x ^ p.y ) & 7, b = p.y & 7;
  int v = ( ( b & 1 ) << 5 ) | ( ( a & 1 ) << 4 ) | ( ( b & 2 ) << 2 ) | ( ( a & 2 ) << 1 ) | ( ( b & 4 ) >> 1 ) | ( ( a & 4 ) >> 2 );
  return ( float( v ) + 0.5 ) / 64.0;
}
bool detailFadeDiscard( int slotCode ) {
  int code = slotCode >> 24;
  if ( code == 0 ) return false;
  bool keepNew = bayer8( ivec2( gl_FragCoord.xy ) ) < ( float( ( code >> 2 ) & 31 ) + 0.5 ) / 32.0;
  return ( ( code & 2 ) == 0 ) != keepNew;
}
`;
export const GLSL_DRAW_SLOT = `int drawSlot() { return u_draw.y & 16777215; }
`;

/**
 * The `foliage` effect's clip variant (u_pass 3, `PASS_CLIP_A2C`): the coverage a cut-out edge texel gets under alpha-to-coverage, the old build's CENTRED ramp
 * (foliage/ramp.ts:31 `CENTERED_A2C_RAMP` at 95ea11c5): `clamp((a - ref) / max(fwidth(a), 1e-4) + 0.5, 0, 1)`, half coverage at the reference, so the antialiased edge sits where the
 * hard alpha test puts it (three's own ramp starts AT the reference and eats half a pixel of every edge). The caller discards where it is 0 and writes it as the fragment alpha, which GL
 * turns into the sample mask. The derivative is taken under a branch on the uniform `u_pass`, so it is never divergent.
 */
export const GLSL_A2C_COVERAGE = `float a2cRamp( float a, float ref, float w ) {
  return clamp( ( a - ref ) / max( w, 1e-4 ) + 0.5, 0.0, 1.0 );
}
float a2cCoverage( float a, float ref ) {
  return a2cRamp( a, ref, fwidth( a ) );
}
`;
/** u_pass of the A2C clip pipelines (draw/Pipelines.ts `makeA2cPipelines`): the clip pass (1) with the coverage ramp. */
export const PASS_CLIP_A2C = 3;
/** u_pass of the alpha list (texture alpha times the translucencies, no test): the `PIPE_MESH_ALPHA` pipelines, and the clip pipelines of the `multiPassAlpha` effect (draw/Pipelines.ts `makeMultiPassAlphaPipelines`). */
export const PASS_ALPHA = 2;

/** The sample of a colour array: gamma-space bytes as retail reads them. With `linearTex` the sampler has decoded them, so they are encoded again (three.js's sRGBTransferOETF). */
export function texelSample(p: ShaderParams, rgb: string): string {
  return p.linearTex ? `acLinearToSRGB( ${rgb} )` : rgb;
}
/** The encode function, declared only when the program samples SRGB8_ALPHA8 arrays: the default programs are byte-identical to before. */
export function encodeFunc(p: ShaderParams): string {
  return p.linearTex ? `vec3 acLinearToSRGB( in vec3 c ) {
  return mix( c * 12.92, 1.055 * pow( c, vec3( 1.0 / 2.4 ) ) - 0.055, step( 0.0031308, c ) );
}
` : '';
}
/** A statement re-encoding `v.rgb` after its sample (empty by default). */
export function reencode(p: ShaderParams, v: string): string {
  return p.linearTex ? `  ${v}.rgb = acLinearToSRGB( ${v}.rgb );\n` : '';
}

/**
 * Vertex-stage fog (see the header): the varying carries vec2(f * w, w). The factor is linear in `range`, the eye-to-vertex DISTANCE
 * (D3DRS_RANGEFOGENABLE = 1: retail and the pre-acgl2 client fog by the length of the view-space position, not the view depth), and `w` is the clip
 * w, which only makes the screen-space interpolation come out affine (the ratio of the two interpolated components is the interpolated factor).
 */
export const GLSL_VERTEX_FOG = `out vec4 v_fogRel;
vec2 vertexFog(float range, float w) {
  float f = u_fogColor.w > 0.5 ? clamp((range - u_fogParams.x) / max(u_fogParams.y - u_fogParams.x, 1e-6), 0.0, 1.0) : 0.0;
  return vec2(f * w, w);
}
`;

/**
 * Fragment-stage fog from the CHARACTER (the distance rule: fog is a distance decision, so it measures from the character, not from the camera that turns on its boom). The vertex stage
 * leaves `v_fogRel = vec4(rel, scale)` beside the per-vertex `v_fog`: the camera-relative position (a varying is linear in it, so the fragment gets the exact pixel position) and the range
 * scale (1; a particle that fogs four times as fast 4; one that does not fog 0, which keeps its fog factor at 0 whatever the origin). `Frame.fogOrigin` is the character minus the camera with
 * w = 1 while the frame fogs per pixel (Enhanced presets with an anchor); with w = 0 (Classic, Map View, before login, a second viewport) `fragFog` returns the vertex stage's `v_fog` untouched,
 * so those frames take today's per-vertex retail fog bit for bit. Same near, same far, same linear ramp as `vertexFog`; the result is the same `vec2(f * w, w)` shape (w = 1: f is exact per pixel).
 */
export const GLSL_FRAGMENT_FOG = `in vec4 v_fogRel;
vec2 fragFog(vec2 vertexFactor, vec4 r) {
  if (u_fogOrigin.w < 0.5) return vertexFactor;
  float f = u_fogColor.w > 0.5 ? clamp((length(r.xyz - u_fogOrigin.xyz) * r.w - u_fogParams.x) / max(u_fogParams.y - u_fogParams.x, 1e-6), 0.0, 1.0) : 0.0;
  return vec2(f, 1.0);
}
`;

export interface ShaderParams {
  /** Parts per row of the part-matrix texture (Capabilities.partsPerRow). */
  partsPerRow: number;
  /** Surface slots per row of the surface-record texture (Capabilities.surfacesPerRow). */
  surfacesPerRow: number;
  /** Compile the gl_DrawID variant (needs WEBGL_multi_draw). */
  multiDraw?: boolean;
  /** The foliage-sway variant (V5): `partToCameraRel` also leaves the vertex's height above its part origin in `g_partY`, and the mesh and shadow vertex programs add `partSway()`. Absent: today's text, byte for byte. The host binds the variant only while its `foliage` switch is on (`Acgl2`). */
  sway?: boolean;
  /** Compile the `landWater` variant of the `land` program (Enhanced water level 1, shaders/water.ts). Absent or false: the program text is exactly the plain `land` program's. */
  water?: boolean;
  /** With `water`: the level 2 variant (`landWater2`, Enhanced water Medium and High, shaders/water.ts `GLSL_WATER_FRAGMENT_L2`). Absent or false: the level 1 text, byte for byte. */
  waterLevel2?: boolean;
  /** The colour arrays are SRGB8_ALPHA8 (TextureArraysOptions.filterSpace 'linear'): every colour sample is encoded back to gamma space. A measurement mode, off by default. */
  linearTex?: boolean;
  /** The `particle` program also reads particle records on the card (shaders/particleGpu.ts): `u_draw.x` > 0 draws from the record store. Absent or false: the program text is exactly today's. */
  particleGpu?: boolean;
  /** The V4 detail-fade variant of the mesh and cell programs (shaders/index.ts `fadeProgramSources`): masks the surface slot and runs `detailFadeDiscard`. Unset: today's program text, exactly. */
  fade?: boolean;
}

/** Sub-draws one multi-draw run may hold (size of u_multiPart). */
export const MULTIDRAW_MAX_RUN = 64;

export function multiDrawHeader(p: ShaderParams): string {
  return p.multiDraw ? '#extension GL_ANGLE_multi_draw : require\n' : '';
}

/**
 * Vertex-stage part fetch: `u_draw.x` is the part index (plus gl_InstanceID when instanced; the multi-draw variant reads
 * u_multiPart[gl_DrawID] instead). Declares `worldRel(pos, normal, out normal)` = camera-relative position of the vertex.
 */
/** The sway variant's declaration of `g_partY`: the vertex's height above the part's origin along the world up axis (the part matrix's Y row dotted with the model position), which `partSway` reads. */
const SWAY_PARTY_DECL = '// The vertex\'s height above the part\'s origin along the world up axis (the part matrix\'s Y row dotted with the model position): the foliage sway reads it (partSwayFetch).\nfloat g_partY;\n';

export function partFetch(p: ShaderParams): string {
  const partExpr = p.multiDraw ? 'u_multiPart[gl_DrawID]' : 'u_draw.x + gl_InstanceID';
  return `${GLSL_BLOCK_OFFSETS}uniform sampler2D u_parts;
uniform ivec2 u_draw;
${p.multiDraw ? `uniform int u_multiPart[${MULTIDRAW_MAX_RUN}];\n` : ''}const int PARTS_PER_ROW = ${p.partsPerRow};
// Part texels: row0 (m00 m01 m02 tx), row1, row2, meta = (blockIndex, lightSet, translucency, luminosity); see gl/DataTextures.ts.
// Translation is relative to the part's block origin. The meta texel of the part last fetched is left in g_partMeta.
vec4 g_partMeta;
// A4.7: texel 3 x = blockIndex + 4096 * (dq + 256 * uvFlag); the part diffuse is 1 - dq / 255 (dq 0 = the material's own diffuse), which multiplies the part's vertex light.
float partDiffuse() { return 1.0 - float((int(g_partMeta.x + 0.5) >> 12) & 255) / 255.0; }
int g_part;
${p.sway ? SWAY_PARTY_DECL : ''}vec3 partToCameraRel(vec3 pos, vec3 nrm, out vec3 nrmWorld) {
  int part = ${partExpr};
  g_part = part;
  ivec2 t = ivec2((part % PARTS_PER_ROW) * 4, part / PARTS_PER_ROW);
  vec4 r0 = texelFetch(u_parts, t, 0);
  vec4 r1 = texelFetch(u_parts, t + ivec2(1, 0), 0);
  vec4 r2 = texelFetch(u_parts, t + ivec2(2, 0), 0);
  vec4 meta = texelFetch(u_parts, t + ivec2(3, 0), 0);
  g_partMeta = meta;
  vec4 p = vec4(pos, 1.0);
  vec3 w = vec3(dot(r0, p), dot(r1, p), dot(r2, p));
${p.sway ? '  g_partY = w.y - r1.w;\n' : ''}  // Normal through the inverse transpose of the linear part, renormalised: M = R S gives R S^-1 n = M (n / s^2) with s the column lengths
  // (what three.js does for an instance matrix). A Setup part may carry a non-uniform scale (29 of 1297 Holtburg parts do); for a uniform scale this
  // is the plain rotation after the normalise.
  vec3 sc2 = vec3(dot(vec3(r0.x, r1.x, r2.x), vec3(r0.x, r1.x, r2.x)), dot(vec3(r0.y, r1.y, r2.y), vec3(r0.y, r1.y, r2.y)), dot(vec3(r0.z, r1.z, r2.z), vec3(r0.z, r1.z, r2.z)));
  vec3 ns = nrm / max(sc2, vec3(1e-12));
  nrmWorld = normalize(vec3(dot(r0.xyz, ns), dot(r1.xyz, ns), dot(r2.xyz, ns)));
  return w + blockOffset(int(meta.x + 0.5) & 4095).xyz;
}
`;
}

/**
 * Part texture scroll (retail CPhysics::UpdateTexVelocity @ 00509820 advances an offset by velocity * dt and CGfxObj::TexVelocity @ 005341d0 adds it to the part's UVs): `partUvScroll()` is
 * the part's UV velocity (uv units per second), (0, 0) for a part whose texel-3 x flag (bit 20: x = blockIndex + 4096 * (dq + 256 * uvFlag)) is clear, which never touches the texture.
 * The program adds `partUvScroll() * u_fogParams.w` (the frame time; the host wraps it at a period every shipped velocity divides, so the sum stays seamless). Needs partFetch's
 * `g_part` / `g_partMeta` (read after partToCameraRel). Included by the programs that draw surfaces (`mesh`, `cell`); the texture has one texel per part index, partsPerRow * 4 per row.
 */
export function partUvFetch(p: ShaderParams): string {
  return `uniform sampler2D u_partUv;
vec2 partUvScroll() {
  if ((int(g_partMeta.x + 0.5) >> 20) == 0) return vec2(0.0);
  return texelFetch(u_partUv, ivec2(g_part % ${p.partsPerRow * 4}, g_part / ${p.partsPerRow * 4}), 0).xy;
}
`;
}

/**
 * Foliage wind sway (V5, docs/acgl2-dropped-enhanced.md): `partSway()` is the camera-relative offset to add to a vertex's position, (0, 0, 0) unless the host's `foliage` switch is on
 * (the program is the sway variant, which the host binds only while the switch is on) AND the part carries a sway record (texel-3 x bit 21: `PART_SWAY_FLAG`, set at load for the parts of a scenery object that has an alpha-tested leaf surface, see
 * ModelLib.isFoliage). The record is two floats in the part's UV texel (`PartMatrices.uv`): z = riseQ + 4096 * heightQ (the part origin's height above the object's base in 1/32 m offset by 64 m,
 * the object's height in 1/16 m), w = a phase in [0, 1). Needs partFetch's `g_part`, `g_partMeta` and `g_partY` (read after `partToCameraRel`).
 *
 * The bend is a cantilever: with `h` the vertex's height above the object's base (`g_partY` plus the part's rise) and `H` the object's height, `x = clamp((h / H - 0.1) / 0.9, 0, 1.2)` and
 * `bend = x * x`, so the lowest tenth of the object (roots, the trunk's foot) moves by exactly 0 and the crown moves the most. The tip's travel is `SWAY_TIP_K * H` capped at `SWAY_TIP_MAX`
 * metres. The direction is a steady lean downwind plus a gust: two sines of the frame clock (periods 5 s and 2 s) and a cross sway (4 s), each offset by the part's phase so a wood does
 * not move in step. Every period divides the clock's wrap (`TEXTURE_SCROLL_PERIOD_S`, 10000 s), so the wrap is invisible. The clock is `Frame.fogParams.w`, the frame input's `timeSec`.
 * Horizontal only: the offset is added to the camera-relative position in world axes, before the camera or the sun's light matrix, so the main pass and the shadow caster pass (which both
 * call this function) displace identically and a shadow cannot detach from its tree. `declareSampler` is false where `partUvFetch` already declared `u_partUv`.
 */
export const SWAY_TIP_K = 0.045;
export const SWAY_TIP_MAX = 0.45;
export const SWAY_ROOT_FRACTION = 0.1;
/** `swayCore` alone (no fetch, no bit twiddling): a test evaluates this text numerically (tests/_harness/glslEval.ts). `h` = the vertex's height above the object's base (m), `height` = the object's height (m), `phase` in [0, 1), `t` = the frame clock (s). */
export const GLSL_SWAY_CORE = `vec3 swayCore(float h, float height, float phase, float t) {
  float x = clamp((h / height - ${SWAY_ROOT_FRACTION.toFixed(2)}) / ${(1 - SWAY_ROOT_FRACTION).toFixed(2)}, 0.0, 1.2);
  float bend = x * x;
  float gust = 0.65 * sin(6.2831853 * (fract(t * 0.2) + phase)) + 0.35 * sin(6.2831853 * (fract(t * 0.5) + 2.3 * phase));
  float lateral = sin(6.2831853 * (fract(t * 0.25) + 1.7 * phase + 0.25));
  float tip = min(${SWAY_TIP_K.toFixed(3)} * height, ${SWAY_TIP_MAX.toFixed(2)}) * bend;
  vec2 wind = vec2(0.8, 0.6);
  vec2 d = wind * (0.30 + 0.70 * gust) + vec2(-wind.y, wind.x) * (0.35 * lateral);
  return vec3(d.x, 0.0, d.y) * tip;
}
`;
export function partSwayFetch(p: ShaderParams, declareSampler: boolean): string {
  return `${declareSampler ? 'uniform sampler2D u_partUv;\n' : ''}${GLSL_SWAY_CORE}vec3 partSway() {
  if (((int(g_partMeta.x + 0.5) >> 21) & 1) == 0) return vec3(0.0);
  vec4 s = texelFetch(u_partUv, ivec2(g_part % ${p.partsPerRow * 4}, g_part / ${p.partsPerRow * 4}), 0);
  int zi = int(s.z + 0.5);
  float rise = float(zi & 4095) / 32.0 - 64.0;
  float height = max(float(zi >> 12) / 16.0, 0.0625);
  float h = g_partY + rise;
  if (h < ${SWAY_ROOT_FRACTION.toFixed(2)} * height) return vec3(0.0); // the root band is exactly 0 (swayCore clamps to it): skip the sines
  return swayCore(h, height, s.w, u_fogParams.w);
}
`;
}

/** Surface-record fetch helpers (both stages may include it). */
export function surfaceFetch(p: ShaderParams): string {
  return `uniform sampler2D u_surfaces;
const int SURFACES_PER_ROW = ${p.surfacesPerRow};
ivec2 surfaceTexel(int slot) { return ivec2((slot % SURFACES_PER_ROW) * 2, slot / SURFACES_PER_ROW); }
`;
}

/**
 * Vertex light: the same sum as RetailLighting's GLSL_VERTEX_SUM, per vertex, clamped to [0,1] before interpolation:
 *   sum = ambient * ambientScale + sunColor * saturate(dot(N, toSun))
 * `ambientScale` is Frame.ambient.w for objects and 1.0 for the landscape. The luminosity (emissive) term is added per
 * fragment, after interpolation, then clamped (RetailLighting's RETAIL_LIGHT_LINE).
 * `hdr` (the land and mesh programs): the per-vertex clamp's upper bound is the frame's HDR light ceiling (Frame.look.y, the E5 HDR ceiling: 1.0 exactly when the effect is off, so the
 * result is then bit-identical to retail's clamp) instead of the literal 1.0. The pre-acgl2 build clamped the per-vertex raw light to its ceiling the same way (`shaderRegistry.ts:206`,
 * `RAW_VARYING = clamp(dwSum, 0.0, DW_CEIL)` at 95ea11c5). The horizon ring, particles and cells never pass it: they keep 1.0.
 */
export function vertexLight(ambientScale: string, hemi = true, hdr = false): string {
  // `vertexLightD` takes the part material's diffuse (A4.7): D3D's fixed-function sum is Emissive + MatAmbient * (render-state ambient + lights' ambient) +
  // MatDiffuse * sum(N.L * light diffuse). `CMaterial::SetDiffuseSimple @ 00539750` writes only Diffuse, the CMaterial constructor (@ 00539770) leaves Ambient at
  // (1, 1, 1), `SetCurrentMaterial @ 0059fee0` takes both colour sources from the material, and the world ambient is the render-state ambient
  // (`PrimD3DRender::UpdateLightsInternal @ 0059aed0` -> `SetFFAmbientColor32`), so the diffuse scales the sun / light term and NOT the ambient.
  return `vec3 vertexLightD(vec3 n, float diffuse) {
  vec3 sum = u_ambient.rgb * ${ambientScale}${hemi ? ' * hemiTint(n)' : ''} + u_sunColor.rgb * clamp(dot(n, u_sunDir.xyz), 0.0, 1.0) * diffuse;
  return clamp(sum, 0.0, ${hdr ? 'u_look.y' : '1.0'});
}
vec3 vertexLight(vec3 n) { return vertexLightD(n, 1.0); }
`;
}

/** The haze tint's luminance cap and direction band (old `haze/shader.ts:51` `HAZE_LUMA_CAP`, `:36` `HAZE_DIR_Y`; the same values `shaders/horizon.ts` carries). */
export const HAZE_LUMA_CAP = 1.15;
export const HAZE_DIR_Y = 0.05;

/**
 * The fog colour the fragment stage mixes toward, for a program with no haze (`particle`): `Frame.fogColor`, exactly. `GLSL_COLOR_PATH` and `GLSL_DETAIL_FRAGMENT` call `acFogColor()`.
 */
export const GLSL_FOG_COLOR_PLAIN = `vec3 acFogColor() { return u_fogColor.rgb; }
`;

/**
 * The fog colour with the haze colour tint (docs/acgl2-dropped-enhanced.md section 14), for `land`, `mesh` and `cell`: the old step's `DW_FOG_COLOR` define (`haze/shader.ts:113`, `HAZE_FOG_COLOR_DEFINE`).
 * `Frame.look.z` is the strength (`HAZE_K` 0.6 at `haze/shader.ts:41`, times the host's fade, 0 = off). Off (0): `acFogColor()` returns `u_fogColor.rgb`, the same value `GLSL_FOG_COLOR_PLAIN` returns,
 * and the cube is never sampled. On: `mix( fog, sky, k )` where `sky` is the probe cube (`u_hazeCube`, unit TEX_UNIT_HAZE) sampled along the fragment's world view ray flattened to the horizon band
 * (`normalize( vec3( w.x, HAZE_DIR_Y, w.z ) )`, `haze/shader.ts:97-99`), then scaled down so its luminance is at most `HAZE_LUMA_CAP` x the fog colour's (`dwHazeCap`, `:101-105`: never brightens the fog colour by
 * more than 15 percent). The cube holds display-encoded bytes, the space the fog mixes in. `g_hazeRel` is the fragment's position minus the camera in render axes (the program's `v_rel`; its
 * `main` sets it first), the world direction of acgl2's own frame, which is how the probe cube is sampled (`sky/SkyProbe.ts` header). Deviation: three's `vViewPosition` and `viewMatrix` give the same direction in the old build; here the world-space `rel` is already in the Frame's axes.
 */
export const GLSL_FOG_COLOR_HAZE = `precision highp samplerCube; // an ES 3.00 fragment shader defaults samplerCube to lowp; the horizon program says highp for the same cube
uniform samplerCube u_hazeCube;
vec3 g_hazeRel;
vec3 acFogColor() {
  vec3 fog = u_fogColor.rgb;
  if ( u_look.z <= 0.0 ) return fog;
  vec3 w = normalize( g_hazeRel );
  vec3 sky = textureLod( u_hazeCube, normalize( vec3( w.x, ${HAZE_DIR_Y.toFixed(2)}, w.z ) ), 0.0 ).rgb;
  vec3 m = mix( fog, sky, u_look.z );
  float lumaCap = dot( fog, vec3( 0.2126, 0.7152, 0.0722 ) ) * ${HAZE_LUMA_CAP.toFixed(2)};
  float luma = dot( m, vec3( 0.2126, 0.7152, 0.0722 ) );
  return luma > lumaCap ? m * ( lumaCap / luma ) : m;
}
`;

/**
 * Fragment colour path shared by `mesh` and `land` (see the header). `texel` is the plain RGBA8 sample (gamma space), `light` the
 * interpolated vertex light, `emissive` the surface luminosity, `vfog` the interpolated vertex-fog varying (vec2 f*w, w).
 * `retailColorCeil` takes the light ceiling (the E5 HDR ceiling, Frame.look.y, from the `land` and `mesh` programs): a LIT surface may reach `lightMax` before the clamp, a LUMINOUS one
 * (emissive above 0.001: a flame, a portal swirl, lamp glass) keeps retail's 1.0 whatever the ceiling is (the old build's `dwCeilE`, `shaderRegistry.ts:284` at 95ea11c5, `dwLumClassic` 1).
 * `retailColor` is the same with lightMax 1.0: the cell program and particles, which never lift it.
 */
export const GLSL_COLOR_PATH = `vec3 retailColorCeil(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive, float lightMax) {
  vec3 c = texel * clamp( light + vec3(emissive), 0.0, emissive > 0.001 ? 1.0 : lightMax );
  float f = vfog.x / vfog.y;
  if (!additive && f > 0.0) c = mix( c, acFogColor(), f ); // mix(c, X, 0.0) is c exactly: a fragment with no fog never samples the haze cube
  return u_fogParams.z > 0.5 ? c : acSRGBToLinear( c );
}
vec3 retailColor(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive) { return retailColorCeil(texel, light, emissive, vfog, additive, 1.0); }
`;

/**
 * Detail texturing (A4.6): retail's second draw of a building shell / env-cell subset, folded into the existing programs as one more texture sample.
 *
 * Retail (`D3DPolyRender::RenderMeshSubset` @ 0059ca10, `ACRender::SetDetailSurfaceInternal` @ 006b6280): after the base draw it binds the detail image
 * to stage 0 (WRAP, LINEAR), selects UV set 1 (= `detail tiling` x the surface UV: `SetDetailTiling` @ 0059c150), sets SRCBLEND = DESTCOLOR (9) and
 * DESTBLEND = INVSRCALPHA (6) with the depth test LESSEQUAL, and draws the subset again. Stage 0 keeps MODULATE(TEXTURE, DIFFUSE) for colour AND
 * alpha, and the lighting state is the base draw's, so per pixel, with L the clamped lit vertex colour (emissive included) and dst the framebuffer:
 *     src = detail.rgb * L, src.a = detail.a;  out = src * dst + dst * (1 - src.a)
 * The fixed-function fog is applied to the second draw's colour too (the fog state is untouched by SetDetailSurfaceInternal), so `src` is fogged toward
 * the fog colour exactly as `dst` was. A subset the base draw alpha-TESTED keeps the test on for the second draw (SetSurface's alpha-test state is
 * not touched), with the detail image's alpha as the tested value: a pixel the detail alpha fails (`detail.a < alphaRef`) draws no detail.
 *
 * Reachability, resolved statically from the decomp (11.4186; a review asked whether this second draw can run at all):
 *  - The second draw needs `MeshBuffer.detailTilingFactorSet` (+0xc) non-zero (`fcomp` against 0.0 at 0059ca23, the flag tested again at the second-draw
 *    gate). `D3DPolyRender::ConstructMesh @ 0059dfa0` zeroes the field at allocation but its LAST store (0059e982: `mov [eax+0xc], ecx`, ecx = its stack
 *    argument `param_6`, which Ghidra's body drops) writes the tiling it was called with: 1.0 from `CGfxObj::InitLoad @ 005346b0` via the wrapper
 *    @ 0059ea90 (push 0x3f800000) and 3.0 from `CEnvCell::UnPack @ 0052d470` (push 0x40400000). A positive value also selects FVF 0x252 (a second UV set),
 *    which `copyVert @ 0059c080` fills with the same factor x UV. So every built mesh starts with a non-zero factor and the gate passes; `SetDetailTiling
 *    @ 0059c150` only rescales UV set 1 to the current tiling when the two differ.
 *  - The single-pass branch of `RenderMeshSubset` reads `trysinglepass @ 008ed064`, a zero-initialised static in .bss with one reference in the whole
 *    executable (the read at 0059ca45), so it is always 0 and every detailed subset takes the two-pass (DESTCOLOR) route modelled here.
 *  - `use_built_mesh` is not a preference: `CGfxObj::InitLoad @ 005346b0` and `CEnvCell::UnPack @ 0052d470` set it to 1 whenever `DBCache::IsRunTime()`
 *    and `ConstructMesh` succeeded. The poly-list route of `DrawEnvCell` (`DrawPolyInternal`, whose single-pass BLENDCURRENTALPHA lerp is a different
 *    equation) is only the fallback for a failed build, and is not modelled.
 *  - Landscape is never re-enabled: every caller of `LScape::SetDetailTexturing @ 00506b40` passes landscape = 0 (`SmartBox::ResetDetailTexturing
 *    @ 00453070` and `LScape::ChangeRegion @ 00506cb0` as a literal 0, `SmartBox::SetDetailTexturing @ 00451df0` the forced-false preference).
 *  - Fog: the second draw changes only texture, sampler, blend and depth (`SetDetailSurfaceInternal @ 006b6280`; `SetBlendFunction @ 005a2b90` does not
 *    touch fog), so D3DRS_FOGENABLE keeps the value `SetSurface @ 0059c4d0` gave the base draw (`SetFFFogAlphaDisabled @ 005a2f30` = SetRenderState 28:
 *    on for a non-additive surface when the device fog is on) and the fog colour is the one global state. Fixed-function fog is applied to the pixel
 *    colour before the blend, so `src` is fogged exactly as the base colour is [drv from D3D9 fixed-function semantics; no retail frame compared].
 * Translucent / additive subsets (the alpha pass) are NOT folded: retail modulates the framebuffer AFTER their blend, which a per-fragment fold of one
 * draw cannot reproduce (a known difference, README "Detail textures").
 *
 * Which subsets: only the structure of a building (`DrawBuilding` @ 0059f2a0, parts marked PART_DETAIL_BUILDING) and of an env cell (`DrawEnvCell`
 * @ 0059f170, a cell part that is not a stab). Landscape and objects never (`Render::UpdateFromPreferences` @ 0054d850 forces landscape detail off and
 * passes object = 0 to `LScape::SetDetailTexturing`).
 *
 * The vertex stage picks the kind's tiling from Frame.detail (0 = off: option off, or no image): `v_dt` > 0 selects the detail path, `v_duv` is the
 * RAW surface UV times it (no UV scroll). The fragment stage takes the derivatives outside the branch and samples with `textureGrad`, so the branch is
 * safe at primitive edges.
 */
export const GLSL_DETAIL_FRAGMENT = `uniform sampler2D u_detail;
vec3 retailColorDetailCeil(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive, vec4 d, float alphaRef, int pass, float lightMax) {
  float cl = emissive > 0.001 ? 1.0 : lightMax;
  vec3 l = clamp( light + vec3(emissive), 0.0, cl );
  vec3 dst = texel * l;
  vec3 src = clamp( d.rgb * l, 0.0, cl );
  // the fog colour is computed once per fragment: dst and src fog toward the same colour
  float f = vfog.x / vfog.y;
  if (!additive && f > 0.0) {
    vec3 fogc = acFogColor();
    dst = mix( dst, fogc, f );
    src = mix( src, fogc, f );
  }
  vec3 c = ( ( pass != 1 && pass != 3 ) || d.a >= alphaRef ) ? clamp( src * dst + dst * ( 1.0 - d.a ), 0.0, cl ) : dst;
  return u_fogParams.z > 0.5 ? c : acSRGBToLinear( c );
}
vec3 retailColorDetail(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive, vec4 d, float alphaRef, int pass) { return retailColorDetailCeil(texel, light, emissive, vfog, additive, d, alphaRef, pass, 1.0); }
`;

/** Vertex-stage detail tiling for a `mesh` part: Frame.detail.x when the part carries the building mark, else 0. */
export const GLSL_DETAIL_TILING_MESH = `float detailTiling() { return abs( g_partMeta.y - ${PART_DETAIL_BUILDING}.0 ) < 0.5 ? u_detailTiling.x : 0.0; }
`;

/** Vertex-stage detail tiling for a `cell` part: Frame.detail.y for the cell's own structure (light set below the object range), 0 for a stab. */
export const GLSL_DETAIL_TILING_CELL = `float detailTiling() { return g_partMeta.y < ${LIGHT_SET_OBJECT_BASE - 1}.0 - 0.5 ? u_detailTiling.y : 0.0; }
`;

/**
 * ---- Hover highlight (the `mesh` and `cell` program families only) --------------------------------------------------------------------------------------------------
 * The `Highlight` block (layout: gl/Highlight.ts) holds up to four [first, end) part-row ranges, a colour with a strength and a style. The vertex stage tests the drawn part's row (`g_part`) against
 * the ranges and passes a flat flag (`v_hl`); the fragment stage tints from uniforms alone, so changing the look is a buffer write, never a shader rebuild. Style 0 (and the flag 0 that every part
 * gets when it is not hovered) takes none of the new code: `hlTint` returns its input and the colour path is `retailColorCeil` / `retailColorDetailCeil` and friends exactly as before.
 * The tint adds the colour to the lit term BEFORE retail's clamp, and `hlCeil` lifts the clamp's ceiling for a hovered fragment to at least 1 + strength * pulse (the most the tint can add to a channel), so a surface already at
 * retail's 1.0 (every lit surface in a sealed interior, where the HDR ceiling is 1) still shows the full tint and indoors looks like outdoors. A fragment that is not hovered keeps its ceiling exactly; a luminous one keeps retail's 1.0 in `retailColorCeil`.
 * Pulse: with pulseHz > 0 the added colour is scaled by 0.65 + 0.35 sin(2 pi hz t), t = Frame.fogParams.w (the frame clock the host wraps at 10000 s, so a rate that does not divide it steps once at the wrap).
 */
export const GLSL_HIGHLIGHT_BLOCK = `layout(std140) uniform Highlight {
  ivec4 u_hlRange[2];
  vec4 u_hlLook;
  vec4 u_hlParams;
};
`;

/** Vertex stage: 1 when part row `part` lies in one of the four ranges (an empty range [0, 0) matches nothing), 0 otherwise and whenever the style is off. The comparison is a float function (rows stay exact far below 2^24) so tests can evaluate the shipped text. */
export const GLSL_HIGHLIGHT_VERTEX = `float hlInRange(float part, float first, float end) { return ( part >= first && part < end ) ? 1.0 : 0.0; }
float hlHitF(float part, vec4 a, vec4 b) {
  if (u_hlParams.x < 0.5) return 0.0;
  return ( hlInRange(part, a.x, a.y) + hlInRange(part, a.z, a.w) + hlInRange(part, b.x, b.y) + hlInRange(part, b.z, b.w) > 0.5 ) ? 1.0 : 0.0;
}
int hlHit(int part) { return hlHitF(float(part), vec4(u_hlRange[0]), vec4(u_hlRange[1])) > 0.5 ? 1 : 0; }
`;

/** The pulse factor (1 when steady), the tint's lit term and the light ceiling for the colour path (`lightMax` untouched unless hovered). `on` is the flat flag as a float; the tint applies under any nonzero style (the packer writes 1). */
export const GLSL_HIGHLIGHT_FRAGMENT = `float hlPulse(float t) { return u_hlParams.y > 0.0 ? 0.65 + 0.35 * sin(6.2831853 * u_hlParams.y * t) : 1.0; }
vec3 hlTint(vec3 lit, float on, float t) {
  if (on > 0.5 && u_hlParams.x > 0.5) return lit + u_hlLook.xyz * ( u_hlLook.w * hlPulse(t) );
  return lit;
}
float hlCeil(float lightMax, float on, float t) {
  if (on > 0.5 && u_hlParams.x > 0.5) return max( lightMax, 1.0 + u_hlLook.w * hlPulse(t) );
  return lightMax;
}
`;
