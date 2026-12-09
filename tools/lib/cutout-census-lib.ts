/**
 * cutout-census-lib: the classifier behind tools/cutout-census.ts. Pure: reads three.js meshes, never a world.
 *
 * A "cut-out batch" candidate is a creature part a BatchedMesh could draw for a whole class of parts: a SHARED (factory-cache)
 * object-kind Lambert material in retail's clip list (renderOrder exactly CLIP_LIST_RENDER_ORDER, alphaTest > 0, depth write on, not
 * AC_CULL_NONE, no script material), over indexed position/normal/uv geometry. The class key is the material's identity (the cache
 * hands out one material per surface + palette, so identity carries the texture) plus the geometry signature.
 */
import * as THREE from 'three';
import { CLIP_LIST_RENDER_ORDER } from '../../packages/renderer/src/models/MaterialFactory.js';
import { CLIP_LIST_KEY, CULL_NONE_DEFINE, SCRIPT_MATERIAL_KEY, retailLightingKindOf } from '../../packages/renderer/src/models/RetailLighting.js';
import { isSharedMaterial } from '../../packages/renderer/src/models/MaterialOwnership.js';
import { geometryVerdict, materialVerdict, meshReason, textureVerdict } from '../../packages/renderer/src/dreamweave/perf/objectBatch/eligibility.js';

export type Category = 'cutout-candidate' | 'cutout-refused' | 'opaque-no-map' | 'other-transparent' | 'object-batch-eligible' | 'other';

export interface MeshClass {
  category: Category;
  /** Why a clip-list mesh is not a candidate (cutout-refused), or why a mesh fell in 'other'. */
  reason: string | null;
  /** Candidate class key (cutout-candidate) or the opaque no-map material key (opaque-no-map); '' otherwise. */
  classKey: string;
}

/** Stable per-process ids for material identity (a Material's own `id` is process-unique but not obvious in output). */
export function geometrySig(g: THREE.BufferGeometry): string | null {
  const v = geometryVerdict(g);
  return v.reason ? null : v.sig;
}

export function classifyMesh(mesh: THREE.Mesh, groupOrderOk = true): MeshClass {
  const mat = mesh.material;
  if (Array.isArray(mat) || !mat) return { category: 'other', reason: 'material-array', classKey: '' };
  const m = mat as THREE.MeshLambertMaterial & { defines?: Record<string, unknown> };
  const clipList = m.userData?.[CLIP_LIST_KEY] === true;
  if (clipList) {
    const refuse = (reason: string): MeshClass => ({ category: 'cutout-refused', reason, classKey: '' });
    if (!m.isMeshLambertMaterial) return refuse('material-type');
    if (!isSharedMaterial(m)) return refuse('unshared-material');
    if (mesh.renderOrder !== CLIP_LIST_RENDER_ORDER) return refuse('render-order');
    if (!(m.alphaTest > 0)) return refuse('alpha-test');
    if (!m.depthWrite) return refuse('depth-write-off');
    if (m.defines?.[CULL_NONE_DEFINE] !== undefined) return refuse('cull-none');
    if (m.userData?.[SCRIPT_MATERIAL_KEY]) return refuse('script-material');
    if (retailLightingKindOf(m) !== 'object') return refuse('lighting-kind');
    const gs = geometrySig(mesh.geometry);
    if (gs === null) return refuse(geometryVerdict(mesh.geometry).reason ?? 'geometry');
    return { category: 'cutout-candidate', reason: null, classKey: `mat#${m.id}|${gs}` };
  }
  if (m.transparent) return { category: 'other-transparent', reason: null, classKey: '' };
  // Whole-mesh object-batch verdict, as the registry would give it (a mesh not in a doorway clip root, every Group above at order 0).
  const mv = materialVerdict(m);
  if (mv.reason === null) {
    const tv = textureVerdict(mv.map as THREE.Texture);
    const gv = geometryVerdict(mesh.geometry);
    const mr = meshReason(mesh, { clipped: false, groupOrderOk });
    if (tv.reason === null && gv.reason === null && mr === null) return { category: 'object-batch-eligible', reason: null, classKey: '' };
    return { category: 'other', reason: tv.reason ?? gv.reason ?? mr, classKey: '' };
  }
  if (mv.reason === 'no-map' && isSharedMaterial(m) && m.isMeshLambertMaterial && !m.transparent && m.alphaTest === 0) {
    const gs = geometrySig(mesh.geometry);
    if (gs !== null && mesh.renderOrder === 0) return { category: 'opaque-no-map', reason: null, classKey: `mat#${m.id}|${gs}` };
    return { category: 'other', reason: gs === null ? 'geometry' : 'render-order', classKey: '' };
  }
  return { category: 'other', reason: mv.reason, classKey: '' };
}

export interface CensusTotals {
  meshes: number;
  byCategory: Record<string, number>;
  refusals: Record<string, number>;
  /** classKey -> instance count, candidates only. */
  candidateClasses: Map<string, number>;
  noMapClasses: Map<string, number>;
}

export function newTotals(): CensusTotals {
  return { meshes: 0, byCategory: {}, refusals: {}, candidateClasses: new Map(), noMapClasses: new Map() };
}

export function tally(t: CensusTotals, c: MeshClass): void {
  t.meshes++;
  t.byCategory[c.category] = (t.byCategory[c.category] ?? 0) + 1;
  if (c.reason) { const k = `${c.category}:${c.reason}`; t.refusals[k] = (t.refusals[k] ?? 0) + 1; }
  if (c.category === 'cutout-candidate') t.candidateClasses.set(c.classKey, (t.candidateClasses.get(c.classKey) ?? 0) + 1);
  if (c.category === 'opaque-no-map') t.noMapClasses.set(c.classKey, (t.noMapClasses.get(c.classKey) ?? 0) + 1);
}

/** Classes, instances, and draws removed (instances - classes: each class still costs one batch draw). */
export function summarize(classes: Map<string, number>): { classes: number; instances: number; drawsRemoved: number; singletons: number; top: number[] } {
  const counts = [...classes.values()].sort((a, b) => b - a);
  const instances = counts.reduce((a, b) => a + b, 0);
  return { classes: counts.length, instances, drawsRemoved: instances - counts.length, singletons: counts.filter((c) => c === 1).length, top: counts.slice(0, 10) };
}
