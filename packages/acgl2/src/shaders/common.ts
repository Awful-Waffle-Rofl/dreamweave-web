/**
 * GLSL ES 3.00 building blocks shared by the acgl2 programs.
 *
 * The colour functions below are copied from what three.js generates, as printed by tools/acgl2-capture-three-programs.ts
 * (run it to re-verify; `--json` for the machine form). Captured with the renderer's default sRGB output and no tone mapping,
 * dithering or premultiplied alpha (defines present in three's program: OPAQUE USE_FOG), the retail-lit Lambert fragment ends:
 *
 *   vec3 acLight = clamp( AC_VERTEX_LIGHT + totalEmissiveRadiance, 0.0, 1.0 );
 *   vec3 acTexel = sRGBTransferOETF( vec4( diffuseColor.rgb, 1.0 ) ).rgb;
 *   vec3 outgoingLight = acSRGBToLinear( acTexel * acLight );
 *   ... gl_FragColor = vec4( outgoingLight, diffuseColor.a );          // diffuseColor.a = 1.0 under OPAQUE
 *   gl_FragColor = linearToOutputTexel( gl_FragColor );                // sRGB output: sRGBTransferOETF(rgb * identity3x3); linear output: LinearTransferOETF
 *   #ifdef USE_FOG
 *     float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );      // vFogDepth = - mvPosition.z (vertex stage); FOG_EXP2 not defined
 *     gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor ); // AFTER the output encode
 *   #endif
 *   // clip-list parts add: if ( diffuseColor.a < alphaTest ) discard;
 *
 * So three's fog is smoothstep(near, far, view depth) evaluated PER FRAGMENT on an interpolated depth varying, not linear and
 * not per vertex; the programs here do exactly that (`v_fogDepth` = clip w = -view z for a perspective projection).
 */

export const GLSL_VERSION = '#version 300 es\n';

export const GLSL_PRECISION = `precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
`;

/** Frame and Blocks uniform blocks; layouts documented in gl/Ubo.ts. */
export const GLSL_BLOCKS = `layout(std140) uniform Frame {
  mat4 u_viewProj;
  vec4 u_sunDir;
  vec4 u_sunColor;
  vec4 u_ambient;
  vec4 u_fogColor;
  vec4 u_fogParams;
};
layout(std140) uniform Blocks {
  vec4 u_blockOffset[64];
};
`;

/** three's sRGBTransferOETF and RetailLighting's acSRGBToLinear, verbatim from the capture. */
export const GLSL_COLOR_FUNCS = `vec4 sRGBTransferOETF( in vec4 value ) {
  return vec4( mix( pow( value.rgb, vec3( 0.41666 ) ) * 1.055 - vec3( 0.055 ), value.rgb * 12.92, vec3( lessThanEqual( value.rgb, vec3( 0.0031308 ) ) ) ), value.a );
}
vec3 acSRGBToLinear( in vec3 c ) {
  return mix( c / 12.92, pow( ( c + 0.055 ) / 1.055, vec3( 2.4 ) ), step( 0.04045, c ) );
}
`;

export interface ShaderParams {
  /** Parts per row of the part-matrix texture (Capabilities.partsPerRow). */
  partsPerRow: number;
  /** Surface slots per row of the surface-record texture (Capabilities.surfacesPerRow). */
  surfacesPerRow: number;
  /** Compile the gl_DrawID variant (needs WEBGL_multi_draw). */
  multiDraw?: boolean;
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
export function partFetch(p: ShaderParams): string {
  const partExpr = p.multiDraw ? 'u_multiPart[gl_DrawID]' : 'u_draw.x + gl_InstanceID';
  return `uniform sampler2D u_parts;
uniform ivec2 u_draw;
${p.multiDraw ? `uniform int u_multiPart[${MULTIDRAW_MAX_RUN}];\n` : ''}const int PARTS_PER_ROW = ${p.partsPerRow};
// Part texels: row0 (m00 m01 m02 tx), row1, row2, meta (blockIndex). Translation is relative to the part's block origin.
vec3 partToCameraRel(vec3 pos, vec3 nrm, out vec3 nrmWorld) {
  int part = ${partExpr};
  ivec2 t = ivec2((part % PARTS_PER_ROW) * 4, part / PARTS_PER_ROW);
  vec4 r0 = texelFetch(u_parts, t, 0);
  vec4 r1 = texelFetch(u_parts, t + ivec2(1, 0), 0);
  vec4 r2 = texelFetch(u_parts, t + ivec2(2, 0), 0);
  vec4 meta = texelFetch(u_parts, t + ivec2(3, 0), 0);
  vec4 p = vec4(pos, 1.0);
  vec3 w = vec3(dot(r0, p), dot(r1, p), dot(r2, p));
  // Normal through the rotation/uniform-scale part of the affine, renormalised (parts carry rotation and uniform scale only).
  nrmWorld = normalize(vec3(dot(r0.xyz, nrm), dot(r1.xyz, nrm), dot(r2.xyz, nrm)));
  return w + u_blockOffset[int(meta.x + 0.5)].xyz;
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
 */
export function vertexLight(ambientScale: string): string {
  return `vec3 vertexLight(vec3 n) {
  vec3 sum = u_ambient.rgb * ${ambientScale} + u_sunColor.rgb * clamp(dot(n, u_sunDir.xyz), 0.0, 1.0);
  return clamp(sum, 0.0, 1.0);
}
`;
}

/**
 * Fragment colour path shared by `mesh` and `land` (see the capture comment at the top of this file).
 * `texel` is the SRGB8_ALPHA8 sample (already decoded to linear by the sampler, as three's sRGB map is), `light` the
 * interpolated vertex light, `emissive` the surface luminosity.
 */
export const GLSL_COLOR_PATH = `vec3 retailColor(vec3 texelLinear, vec3 light, float emissive, float depth, bool additive) {
  vec3 acLight = clamp( light + vec3(emissive), 0.0, 1.0 );
  vec3 acTexel = sRGBTransferOETF( vec4( texelLinear, 1.0 ) ).rgb;
  vec3 outgoingLight = acSRGBToLinear( acTexel * acLight );
  vec3 c = u_fogParams.z > 0.5 ? sRGBTransferOETF( vec4( outgoingLight, 1.0 ) ).rgb : outgoingLight;
  if (u_fogColor.w > 0.5 && !additive) {
    float fogFactor = smoothstep( u_fogParams.x, u_fogParams.y, depth );
    c = mix( c, u_fogColor.rgb, fogFactor );
  }
  return c;
}
`;
