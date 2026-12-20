/**
 * F1a, per-pixel lighting (the Ultra-only `pixelLight` effect; Ultra tier design F1). The `land`, `mesh` and `cell` programs evaluate the ambient, hemisphere and sun terms, the sun-shadow
 * coordinate and (cell) the dynamic point lights PER FRAGMENT, from a normalised interpolated normal, instead of per vertex from the vertex normal.
 *
 * ---- How it is switched --------------------------------------------------------------------------------------------------------------------------------------------------
 * A COMPILE-TIME variant (`ShaderParams.pixelLight`), the program-variant rule the inline grade follows (shaders/gradeInline.ts): with the flag absent every program's source is byte for byte what it was
 * before this file existed (tests/verify-acgl2-pixel-light.ts pins the sha256 of every scene program against hashes taken from origin/main before the change), so Classic..High cannot change by a pixel
 * and pay nothing. `Acgl2.beginFrame` rebuilds the program sets when `FrameInput.pixelLight` changes (the Ultra preset on or off); the variant is one code path per surface: the vertex stage passes the normal (and, for
 * `mesh` and `cell`, the part diffuse, and for `cell` the baked colour and light set) and the fragment stage does the sum.
 *
 * ---- What stays per vertex -----------------------------------------------------------------------------------------------------------------------------------------------
 * Fog, the cell's baked static vertex colour (an attribute, interpolated as before), the part's translucency and luminosity. The 8 glow lights were already per fragment: they now read the same normalised normal.
 *
 * ---- Colour space ---------------------------------------------------------------------------------------------------------------------------------------------------------
 * None. Every function here is space-agnostic: it adds and multiplies the Frame block's colours and never encodes, decodes or tonemaps, so it runs unchanged in today's gamma space and in the linear
 * path of the `linearLight` effect (U1). The ceiling clamp is ONE step, `pxClampLight`, called once per surface with the ceiling it is given (`u_look.y` for land and mesh, 1.0 for the cell); lifting the
 * clamp under linear light means changing that call's argument, not the sum.
 *
 * ---- Room for F1b (bump from albedo, specular) ---------------------------------------------------------------------------------------------------------------------------
 * The fragment lighting runs on `n = pxShadingNormal(gn)`, today the geometric normal itself. F1b replaces that function's body with the perturbed normal (it needs the fragment's `v_rel`, uv and albedo, all
 * in scope at the call) and adds its specular term to the lit sum after `pxSurfaceLight`. Nothing of either is implemented here. The shadow's normal offset keeps the geometric normal `gn`.
 */

/** The sun term for a unit normal `n`: the same expression as `vertexLightD`'s and `sunShareD`'s sun product, `diffuse` the part material's (1 for land). Not clamped, not shadowed. */
export const GLSL_PX_SUN = `vec3 pxSun(vec3 n, float diffuse) {
  return u_sunColor.rgb * clamp(dot(n, u_sunDir.xyz), 0.0, 1.0) * diffuse;
}
`;

/** The ambient term with the hemisphere tint: `vertexLightD`'s ambient product, evaluated at the fragment's normal. `ambientScale` is Frame.ambient.w for objects, 1.0 for land. */
export const GLSL_PX_AMBIENT = `vec3 pxAmbient(vec3 n, float ambientScale) {
  return u_ambient.rgb * ambientScale * hemiTint(n);
}
`;

/** The ceiling clamp, kept as its own step (see the header): `ceilMax` is the light ceiling of the surface. */
export const GLSL_PX_CLAMP = `vec3 pxClampLight(vec3 sum, float ceilMax) {
  return clamp(sum, 0.0, ceilMax);
}
`;

/** The F1b slot: the normal the fragment lighting is evaluated with. Today the geometric normal, unchanged. */
export const GLSL_PX_SHADING_NORMAL = `vec3 pxShadingNormal(vec3 gn) {
  return gn;
}
`;

/**
 * The sun-shadow receiver of the pixel variants: the same normal-offset coordinate, depth bias, range test and one hardware compare tap as `shadowCoord` + `shadedLight` (shaders/shadow.ts), but the map
 * coordinate is computed here per fragment from the fragment's position and the geometric normal, not interpolated from the vertices. `u_shA` = (on, strength, normal offset m, depth bias); `on` 0 returns the
 * light untouched. The shadow scales only the SUN share, `max(light - share * (1 - f), 0)`, exactly as the per-vertex path does.
 */
export const GLSL_PX_SHADOW = `precision highp sampler2DShadow;
uniform vec4 u_shA;
uniform sampler2DShadow u_shMap;
uniform mat4 u_shMat;
uniform vec3 u_shSun;
vec3 pxShadowCoord(vec3 rel, vec3 n) {
  vec3 nn = dot(n, u_shSun) >= 0.0 ? n : -n;
  return (u_shMat * vec4(rel + nn * u_shA.z, 1.0)).xyz;
}
vec3 pxShadowed(vec3 light, vec3 sunShare, vec3 rel, vec3 gn) {
  if (u_shA.x < 0.5) return light;
  vec3 c = pxShadowCoord(rel, gn);
  c.z -= u_shA.w;
  if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return light;
  float f = mix(1.0, texture(u_shMap, c), u_shA.y);
  return max(light - sunShare * (1.0 - f), vec3(0.0));
}
`;

/**
 * One lit surface of `land` or `mesh`: ambient (hemisphere-tinted) plus sun at the shading normal `n`, clamped to `ceilMax`, then the sun share shadowed at `rel` (the fragment's camera-relative position) with
 * the geometric normal `gn`. At a vertex, with `gn = n` = the vertex normal, this is `shadedLight(vertexLightD(n, diffuse))` of the per-vertex path.
 */
export const GLSL_PX_SURFACE_LIGHT = `vec3 pxSurfaceLight(vec3 gn, vec3 n, float ambientScale, float diffuse, float ceilMax, vec3 rel) {
  vec3 sun = pxSun(n, diffuse);
  return pxShadowed(pxClampLight(pxAmbient(n, ambientScale) + sun, ceilMax), sun, rel, gn);
}
`;

/** Everything `land` and `mesh` need in the fragment stage under `pixelLight`, in dependency order. */
export const GLSL_PX_FRAGMENT = `${GLSL_PX_SUN}${GLSL_PX_AMBIENT}${GLSL_PX_CLAMP}${GLSL_PX_SHADING_NORMAL}${GLSL_PX_SHADOW}${GLSL_PX_SURFACE_LIGHT}`;
