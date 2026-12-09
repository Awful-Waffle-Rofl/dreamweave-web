/**
 * Object census (acDebug.objectCensus, the perf-lab tool tools/perf-object-census.ts): for every server object root, which of its visible,
 * in-frustum meshes the object batch draws, which the cut-out batch draws, and which draw themselves (with the registry's refusal reason).
 * A read of the scene as the last frame left it; it changes nothing. Dev / override only: reachable through acDebug, never called by the game.
 */
import * as THREE from 'three';
import { isOffscreenSuppressed } from './offscreenObjects.js';
import type { ObjectBatchRegistry } from './objectBatch/ObjectBatchRegistry.js';

export interface CensusObject { guid: number; weenieClassId: number; name: string; setupId: number; mesh: THREE.Object3D | null }
export interface CensusReasonCount { meshes: number; draws: number }
export interface CensusRootRow {
  guid: number; wcid: number; name: string; setupId: number;
  /** Visible, in-frustum meshes under the root. */
  meshes: number;
  /** Meshes drawn by the object batch (texture-array class) / the cut-out batch's clip and plain classes. */
  object: number; clip: number; plain: number;
  /** Meshes that draw themselves, by reason (the registry's refusal reason, or a census-side label), with their estimated GL draws (one per mesh, one per geometry group for a material array). */
  unbatched: Record<string, CensusReasonCount>;
}
export interface ObjectCensus {
  /** Roots with at least one visible, in-frustum mesh. */
  roots: CensusRootRow[];
  totalRoots: number;
  /** Roots hidden by the off-screen suppression, and roots hidden otherwise (own flag or a hidden ancestor). */
  suppressedRoots: number;
  hiddenRoots: number;
  /** Roots whose visible meshes are all outside the frustum. */
  outsideFrustumRoots: number;
  registry: { frame: number; active: boolean } | null;
}

const ORIGIN_LABEL = { noRegistry: 'no-registry', notYetClassified: 'not-yet-classified', classOff: 'class-off-or-suspended' } as const;

/** One mesh's estimated GL draw count when it draws itself. */
export function ownDraws(mesh: THREE.Mesh): number {
  const m = mesh.material;
  if (!Array.isArray(m)) return 1;
  const g = mesh.geometry?.groups?.length ?? 0;
  return g > 0 ? g : m.length;
}

export function collectObjectCensus(objects: Iterable<CensusObject>, registry: ObjectBatchRegistry | null, camera: THREE.Camera): ObjectCensus {
  camera.updateMatrixWorld(true);
  const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  const out: ObjectCensus = { roots: [], totalRoots: 0, suppressedRoots: 0, hiddenRoots: 0, outsideFrustumRoots: 0, registry: null };
  if (registry) { const s = registry.stats(); out.registry = { frame: s.frame, active: s.active }; }
  for (const o of objects) {
    const root = o.mesh;
    if (!root) continue;
    out.totalRoots++;
    if (isOffscreenSuppressed(root)) { out.suppressedRoots++; continue; }
    let shown = true;
    for (let p: THREE.Object3D | null = root; p; p = p.parent) if (!p.visible) { shown = false; break; }
    if (!shown) { out.hiddenRoots++; continue; }
    const row: CensusRootRow = { guid: o.guid >>> 0, wcid: o.weenieClassId, name: o.name, setupId: o.setupId, meshes: 0, object: 0, clip: 0, plain: 0, unbatched: {} };
    root.traverseVisible((n) => {
      const mesh = n as THREE.Mesh;
      if (!mesh.isMesh || /^particle/.test(mesh.name)) return;
      if ((mesh as THREE.InstancedMesh).isInstancedMesh && (mesh as THREE.InstancedMesh).count === 0) return;
      if (mesh.frustumCulled && !frustum.intersectsObject(mesh)) return;
      row.meshes++;
      const kind = registry ? registry.classKindOf(mesh) : null;
      if (kind !== null && registry!.isBatched(mesh)) { if (kind === 'array') row.object++; else if (kind === 'clip') row.clip++; else row.plain++; return; }
      const reason = registry === null ? ORIGIN_LABEL.noRegistry
        : kind !== null ? ORIGIN_LABEL.classOff
          : registry.reasonOf(mesh) ?? ORIGIN_LABEL.notYetClassified;
      const r = row.unbatched[reason] ?? (row.unbatched[reason] = { meshes: 0, draws: 0 });
      r.meshes++; r.draws += ownDraws(mesh);
    });
    if (row.meshes === 0) { out.outsideFrustumRoots++; continue; }
    out.roots.push(row);
  }
  return out;
}
