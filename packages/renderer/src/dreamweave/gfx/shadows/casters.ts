/**
 * Enhanced Graphics Phase 4: which meshes cast sun shadows (gfx-wave-c-plan.md 3.1, "Casters").
 *
 * - The rule reads the material only: the retail kind is `object` or `cellobject`, and the surface is opaque or
 *   a clip-map (alpha test with depth write: foliage, fences). Additive, alpha-blended, sky, landscape,
 *   cell-wall and AC_CULL_NONE (particle, portal tunnel) surfaces never cast. A mesh with several materials casts only when every one qualifies (three's
 *   caster renderer draws every group).
 * - `flagCaster` is O(1) and runs from `surfaceMeshHooks.prepared` at creation, and from one scene traversal
 *   when shadows are first enabled. It sets `castShadow` (read only by three's shadow renderer), the
 *   material's `shadowSide` (DoubleSide: AC meshes are often open, and a single-sided roof facing the sun must
 *   still cast), and, on clip-map casters, an `onBeforeShadow` that honours the `shadowAlphaCasters` debug switch.
 */
import * as THREE from 'three';
import { CULL_NONE_DEFINE, retailLightingKindOf } from '../../../models/RetailLighting.js';
import { SH_FAR_MIN_CASTER_RADIUS_M, SH_MIN_CASTER_RADIUS_M } from './constants.js';

/** Debug switches (`__ac.gfxDebug.set('shadowAlphaCasters', on)`): off draws clip-map casters as solid quads (gfx-ab `fx:shadows-opaque`). */
export const casterSwitches = { alphaCasters: true };

export type CasterClass = 'opaque' | 'clip' | null;

/** How one material casts: 'opaque', 'clip' (alpha-tested with depth write), or null (never). */
export function casterClassOf(m: THREE.Material | null | undefined): CasterClass {
  if (!m) return null;
  const kind = retailLightingKindOf(m);
  if (kind !== 'object' && kind !== 'cellobject') return null;
  if (m.blending === THREE.AdditiveBlending) return null;
  // AC_CULL_NONE: particles (ParticleSystem) and the portal tunnel. Particles are object-kind instanced quads,
  // never built by the mesh factories; the retro-fit traversal would otherwise flag them, and a smoke emitter
  // high over a town blacked out the whole near map (GPU, 2026-12-01).
  if ((m as THREE.Material & { defines?: Record<string, unknown> }).defines?.[CULL_NONE_DEFINE] !== undefined) return null;
  if (!m.transparent) return 'opaque';
  if (m.alphaTest > 0 && m.depthWrite) return 'clip';
  return null;
}

/** How a mesh casts: null if any material never casts, 'clip' if any is a clip-map, else 'opaque'. */
export function meshCasterClass(mesh: THREE.Mesh): CasterClass {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  if (mats.length === 0) return null;
  let cls: CasterClass = 'opaque';
  for (const m of mats) {
    const c = casterClassOf(m);
    if (c === null) return null;
    if (c === 'clip') cls = 'clip';
  }
  return cls;
}

/**
 * The clip-map casters' onBeforeShadow: three's caster renderer hands it the depth material it is about to draw
 * with (a per-material clone carrying `map` and `alphaTest`, reassigned from the source material on every draw),
 * so with the switch off the clone draws this one caster as solid.
 */
function clipShadowHook(
  _renderer: THREE.WebGLRenderer, _object: THREE.Object3D, _camera: THREE.Camera, _shadowCamera: THREE.Camera,
  _geometry: THREE.BufferGeometry, depthMaterial: THREE.Material,
): void {
  if (casterSwitches.alphaCasters) return;
  depthMaterial.alphaTest = 0;
  (depthMaterial as THREE.MeshDepthMaterial).map = null;
}

/** Exported for tests: the hook a clip-map caster carries. */
export const CLIP_SHADOW_HOOK = clipShadowHook;

/**
 * Casters that cast in the near cascade only (radius below SH_FAR_MIN_CASTER_RADIUS_M, tuning lever b). The far
 * pass turns them off around its draw (`withoutNearOnly`); a detached mesh is dropped from the set there.
 */
export const nearOnlyCasters = new Set<THREE.Mesh>();

/** Run `draw` with every near-only caster's castShadow off, restoring it after (whatever throws). Prunes detached meshes. */
export function withoutNearOnly(draw: () => void): void {
  const off: THREE.Mesh[] = [];
  for (const m of nearOnlyCasters) {
    if (m.parent === null || !m.castShadow) { if (m.parent === null) nearOnlyCasters.delete(m); continue; }
    m.castShadow = false;
    off.push(m);
  }
  try { draw(); } finally { for (const m of off) m.castShadow = true; }
}

/** Apply the caster rule to one mesh. Returns its class. Never computes anything per vertex unless lever 2 is set. */
export function flagCaster(mesh: THREE.Mesh): CasterClass {
  let cls = meshCasterClass(mesh);
  let radius = Infinity;
  if (cls !== null && (SH_MIN_CASTER_RADIUS_M > 0 || SH_FAR_MIN_CASTER_RADIUS_M > 0)) {
    const g = mesh.geometry;
    if (g && !g.boundingSphere) g.computeBoundingSphere();
    const s = Math.max(Math.abs(mesh.scale.x), Math.abs(mesh.scale.y), Math.abs(mesh.scale.z));
    if (g?.boundingSphere) radius = g.boundingSphere.radius * s;
    if (radius < SH_MIN_CASTER_RADIUS_M) cls = null;
  }
  if (cls !== null && radius < SH_FAR_MIN_CASTER_RADIUS_M) nearOnlyCasters.add(mesh);
  else nearOnlyCasters.delete(mesh);
  mesh.castShadow = cls !== null;
  if (cls !== null) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) if (m.shadowSide !== THREE.DoubleSide) m.shadowSide = THREE.DoubleSide;
  }
  if (cls === 'clip') mesh.onBeforeShadow = clipShadowHook as THREE.Mesh['onBeforeShadow'];
  else if (mesh.onBeforeShadow === (clipShadowHook as unknown)) delete (mesh as Partial<THREE.Mesh>).onBeforeShadow;
  return cls;
}

/** One traversal flagging every mesh under `root` (meshes created before the hook was set). Returns how many cast. */
export function flagScene(root: THREE.Object3D): number {
  let n = 0;
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && flagCaster(o as THREE.Mesh) !== null) n++;
  });
  return n;
}
