/**
 * `particle` program (A4.4): one GfxObj surface batch drawn once per live particle, instanced.
 *
 * Retail draws every particle as a CPhysicsPart of the emitter's particle object, through the ordinary part path (CPhysicsPart::Draw @ 0050d7a0 ->
 * D3DPolyRender::RenderMeshSubset @ 0059ca10), so the surface, lighting and fog code is the `mesh` program's. What differs is where the placement
 * comes from: not a row of the part-matrix texture but three per-instance attributes (the same arena VAO supplies the geometry):
 *   location 4  vec4  xyz = particle position relative to the camera (f64 on the CPU, f32 here), w = gfxobj_scale (Particle::Update's lerped scale)
 *   location 5  vec4  the draw rotation as a quaternion x y z w (render axes): the part frame Particle::Update wrote (identity, or the spun parent frame
 *                     for the GR types), re-oriented by the degrade level's mode (CPhysicsPart::calc_draw_frame @ 0050dfa0: billboard, about an axis)
 *   location 6  float 1 - the part's translucency (CPhysicsPart::SetTranslucency; the particle fade)
 * Per-draw input is `ivec2 u_draw` = (0, surface slot) and `u_pass` as in `mesh`: 0 opaque, 1 clip, 2 alpha list.
 *
 * Lighting is the object kind of `mesh`: sun + ambient * the object ambient scale per vertex, the surface luminosity added per fragment. An env cell's
 * light set (retail lights a particle in a cell with the cell's pool) is not fed yet: README "Particles" lists it.
 *
 * Under `ShaderParams.particleGpu` the same program also draws from the record store (shaders/particleGpu.ts): `u_draw.x` > 0 is a header index + 1.
 */
import { GLSL_PARTICLE_RECORD, GLSL_PARTICLE_RECORD_MAIN } from './particleGpu.js';
import { GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_FOG_COLOR_PLAIN, GLSL_PRECISION, GLSL_VERSION, GLSL_VERTEX_FOG, GLSL_FRAGMENT_FOG, encodeFunc, reencode, surfaceFetch, vertexLight, type ShaderParams } from './common.js';

export function particleVertex(p: ShaderParams): string {
  // With particle records on the card the placement is a local of `main`, filled from the attributes or from the record; else it is the attributes themselves.
  const gpu = p.particleGpu === true;
  const posScale = gpu ? 'posScale' : 'i_posScale', quat = gpu ? 'quat' : 'i_quat';
  return `${GLSL_VERSION}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
layout(location = 4) in vec4 i_posScale;
layout(location = 5) in vec4 i_quat;
layout(location = 6) in float i_alpha;
${GLSL_BLOCKS}${surfaceFetch(p)}${GLSL_VERTEX_FOG}${vertexLight('u_ambient.w', false)}uniform ivec2 u_draw;
// 0 = the world's fog (the world layer); 1 = a sky layer, fog off; 2 = a sky layer under the Environs override (the sky objects' rule: GameSky::Draw @ 00506ff0 sets
// SetFFFogEnable(LScape::m_override_enabled); the geometry is 1/4 size about the camera, so the fog depth is scaled back by 4).
uniform vec4 u_partFog;
out vec2 v_uv;
out vec3 v_light;
out vec2 v_fog;
out float v_alpha;
flat out int v_slot;
vec3 qrot(vec4 q, vec3 v) {
  vec3 t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
${gpu ? GLSL_PARTICLE_RECORD : ''}void main() {
${gpu ? GLSL_PARTICLE_RECORD_MAIN : ''}  vec3 rel = qrot(${quat}, a_pos * ${posScale}.w) + ${posScale}.xyz;
  vec3 n = normalize(qrot(${quat}, a_normal));
  gl_Position = u_viewProj * vec4(rel, 1.0);
  if (u_partFog.x < 0.5) { v_fog = vertexFog(length(rel), gl_Position.w); v_fogRel = vec4(rel, 1.0); }
  else if (u_partFog.x < 1.5) { v_fog = vec2(0.0, gl_Position.w); v_fogRel = vec4(rel, 0.0); } // no fog: scale 0 keeps the per-pixel factor 0
  else { v_fog = vertexFog(length(rel) * 4.0, gl_Position.w); v_fogRel = vec4(rel, 4.0); }
  v_light = vertexLight(n);
  vec4 s1 = texelFetch(u_surfaces, surfaceTexel(u_draw.y) + ivec2(1, 0), 0);
  v_uv = a_uv + s1.yz * u_fogParams.w;
  v_slot = u_draw.y;
  v_alpha = ${gpu ? 'alpha' : 'i_alpha'};
}
`;
}

export function particleFragment(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}precision highp sampler2DArray;
${GLSL_BLOCKS}${surfaceFetch(p)}uniform sampler2DArray u_tex;
uniform int u_pass;
in vec2 v_uv;
in vec3 v_light;
in vec2 v_fog;
${GLSL_FRAGMENT_FOG}in float v_alpha;
flat in int v_slot;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${encodeFunc(p)}${GLSL_FOG_COLOR_PLAIN}${GLSL_COLOR_PATH}void main() {
  ivec2 st = surfaceTexel(v_slot);
  vec4 s0 = texelFetch(u_surfaces, st, 0);
  vec4 s1 = texelFetch(u_surfaces, st + ivec2(1, 0), 0);
  // The sampler LOD bias like every colour sample of the mesh program: retail sets it once per scene on all 16 sampler stages (RenderDeviceD3D::BeginScene @ 0059fc80),
  // and a particle is an ordinary part drawn through the same stages, with no sampler of its own.
  vec4 texel = texture(u_tex, vec3(v_uv, s0.y), u_sunColor.w);
${reencode(p, 'texel')}  float alpha = u_pass == 0 ? 1.0 : texel.a * (1.0 - s1.x) * v_alpha;
  if (u_pass == 1 && texel.a < s0.z) discard;
  bool additive = mod(s1.w, 2.0) >= 1.0;
  o_color = vec4(retailColor(texel.rgb, v_light, s0.w, fragFog(v_fog, v_fogRel), additive), alpha);
}
`;
}
