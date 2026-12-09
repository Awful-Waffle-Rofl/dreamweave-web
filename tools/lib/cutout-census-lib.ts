/**
 * cutout-census-lib: the classifier behind tools/cutout-census.ts. Pure: reads three.js meshes, never a world.
 *
 * A "cut-out batch" candidate is a creature part a BatchedMesh could draw for a whole class of parts: a SHARED (factory-cache)
 * object-kind Lambert material in retail's clip list (renderOrder exactly CLIP_LIST_RENDER_ORDER, alphaTest > 0, depth write on, not
 * AC_CULL_NONE, no script material), over indexed position/normal/uv geometry. The class key is the material's identity (the cache
 * hands out one material per surface + palette, so identity carries the texture) plus the geometry signature.
 *
 * The predicate IS the runtime's: the clip and opaque-no-map categories come from the cut-out batch's own admission
 * (dreamweave/perf/objectBatch/eligibility.ts materialClassVerdict + meshReason + geometryVerdict, the calls
 * ObjectBatchRegistry.classifyByMaterial makes), and the class key is the runtime class key, so this census and the registry agree
 * by construction. Only the per-frame gate (Enhanced cut-out edges in force) and the order guards are not modeled here.
 */
import * as THREE from 'three';
import { CLIP_LIST_KEY } from '../../packages/renderer/src/models/RetailLighting.js';
import {
  geometryVerdict, materialClassVerdict, materialVerdict, meshReason, textureVerdict,
} from '../../packages/renderer/src/dreamweave/perf/objectBatch/eligibility.js';

export type Category = 'cutout-candidate' | 'cutout-refused' | 'opaque-no-map' | 'other-transparent' | 'object-batch-eligible' | 'other';

export interface MeshClass {
  category: Category;
  /** Why a clip-list mesh is not a candidate (cutout-refused), or why a mesh fell in 'other'. */
  reason: string | null;
  /** Candidate class key (cutout-candidate) or the opaque no-map material key (opaque-no-map); '' otherwise. */
  classKey: string;
}

/** The geometry signature of a part (null when the batch cannot hold it). */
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
    const r = materialClassReason(mesh, groupOrderOk);
    if (r.reason !== null) return { category: 'cutout-refused', reason: r.reason, classKey: '' };
    return { category: 'cutout-candidate', reason: null, classKey: r.key };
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
  if (mv.reason === 'no-map') {
    const r = materialClassReason(mesh, groupOrderOk);
    if (r.reason === null) return { category: 'opaque-no-map', reason: null, classKey: r.key };
    return { category: 'other', reason: r.reason, classKey: '' };
  }
  return { category: 'other', reason: mv.reason, classKey: '' };
}

/** The runtime's material-keyed admission for one part (ObjectBatchRegistry.classifyByMaterial without the frame gate): reason or class key. */
export function materialClassReason(mesh: THREE.Mesh, groupOrderOk = true): { reason: string | null; key: string } {
  const cv = materialClassVerdict(mesh.material);
  const reason = cv.reason ?? meshReason(mesh, { clipped: false, groupOrderOk }, cv.renderOrder) ?? geometryVerdict(mesh.geometry).reason;
  if (reason !== null) return { reason, key: '' };
  return { reason: null, key: `${cv.sig}#${geometryVerdict(mesh.geometry).sig}` };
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
