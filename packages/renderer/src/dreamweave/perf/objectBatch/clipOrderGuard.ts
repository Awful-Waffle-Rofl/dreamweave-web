/**
 * Cut-out batch (perf/cutoutBatch.ts): the guard for order-dependent clip-band draws OUTSIDE the server objects.
 *
 * A clip batch draws at the head of the clip band. That is exact only while every other draw in the band is order-independent too;
 * an order-dependent one (a Translucent clip-map surface: SRCALPHA / INVSRCALPHA, no alpha test, no depth write; 27 of the 667
 * clip-list surfaces in the EoR portal.dat, on 85 GfxObjs) composites with whatever was drawn before it, so moving a creature part
 * ahead of it changes a pixel wherever its sort position used to come first. The registry walk sees such draws on server objects
 * itself; this guard sees the rest (statics, scenery, cells): MaterialFactory.prepareSurfaceMesh hands it every mesh it puts in the
 * clip band (clipBandMeshHooks), it keeps the order-dependent ones, and each frame answers whether one of them would be in this
 * frame's draw: attached to the world scene with every ancestor visible, on a layer the camera renders, and inside the camera frustum
 * by three's own test (Frustum.intersectsObject, as projectObject culls). The clip classes are then suspended for the frame.
 *
 * Meshes prepared before the guard was installed (the terrain, scenery and static pools are built before the object batch) are taken
 * in by one `backfill` walk of the world scene at install.
 *
 * Not seen: a mesh built outside prepareSurfaceMesh, including a clone made after the install of a template prepared before it
 * (Object3D.clone copies renderOrder and materials but never passes the hook; no such clone path for non-server meshes was found,
 * the model, cell and instancer factories prepare each mesh); a mesh prepared before the install and out of the scene at that moment
 * (a cached template added later); and a mesh whose material became order-dependent after it was prepared (a fade on a non-server
 * object). All are noted in the PR as residual risks.
 */
import * as THREE from 'three';
import { CLIP_LIST_RENDER_ORDER, clipBandMeshHooks } from '../../../models/MaterialFactory.js';
import { CLIP_LIST_KEY } from '../../../models/RetailLighting.js';
import { clipBandOrderFreeSlot } from './eligibility.js';

export class ClipOrderGuard {
  private refs: Array<WeakRef<THREE.Mesh>> = [];
  private readonly seen = new WeakSet<THREE.Mesh>();
  private readonly frustum = new THREE.Frustum();
  private readonly projScreen = new THREE.Matrix4();
  /** How many meshes are tracked (tests, the debug report). */
  get tracked(): number { return this.refs.length; }

  /** A mesh just put in the clip band (prepareSurfaceMesh): kept when one of its materials draws order-dependently. */
  note(mesh: THREE.Mesh): void {
    // The render order is read per frame (conflict): a pool may set it after preparing the mesh (SceneryInstancePool).
    if (this.seen.has(mesh) || clipBandOrderFreeSlot(mesh.material)) return;
    this.seen.add(mesh);
    this.refs.push(new WeakRef(mesh));
  }

  /** Note every clip-band mesh already under `root` (prepareSurfaceMesh's test: a clip-list material), for those prepared before the install. */
  backfill(root: THREE.Object3D): void {
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const list = Array.isArray(m.material) ? m.material : [m.material];
      if (list.some((x) => x?.userData?.[CLIP_LIST_KEY] === true)) this.note(m);
    });
  }

  /** Whether a tracked order-dependent clip-band mesh would be drawn by `camera` in `scene` now. Prunes collected meshes. */
  conflict(scene: THREE.Object3D, camera: THREE.Camera | null | undefined): boolean {
    return this.conflicting(scene, camera, null) > 0;
  }

  /** As `conflict`, but counts every such mesh (stopping at the first when `out` is null) and collects them into `out` (diagnostics). */
  conflicting(scene: THREE.Object3D, camera: THREE.Camera | null | undefined, out: THREE.Mesh[] | null): number {
    if (this.refs.length === 0) return 0;
    let frustum: THREE.Frustum | null = null;
    let w = 0;
    let hits = 0;
    for (let i = 0; i < this.refs.length; i++) {
      const m = this.refs[i].deref();
      if (!m) continue;
      this.refs[w++] = this.refs[i];
      if ((hits > 0 && !out) || m.renderOrder !== CLIP_LIST_RENDER_ORDER || clipBandOrderFreeSlot(m.material)) continue;
      if (!shownUnder(m, scene)) continue;
      if (camera) {
        if (!m.layers.test(camera.layers)) continue;
        if ((m as THREE.InstancedMesh).isInstancedMesh && (m as THREE.InstancedMesh).count <= 0) continue;
        if (m.frustumCulled) {
          if (!frustum) frustum = this.frustumOf(camera);
          if (!frustum.intersectsObject(m)) continue;
        }
      }
      hits++;
      out?.push(m);
    }
    this.refs.length = w;
    return hits;
  }

  private frustumOf(camera: THREE.Camera): THREE.Frustum {
    // This frame's camera (render() updates it again, to the same values): the pre-draw hook runs after the camera has moved.
    camera.updateWorldMatrix(true, false);
    this.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    return this.frustum.setFromProjectionMatrix(this.projScreen, camera.coordinateSystem);
  }
}

/** `o` is under `root` with every node on the way visible (three draws nothing below a hidden node). */
function shownUnder(o: THREE.Object3D, root: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p !== null; p = p.parent) {
    if (!p.visible) return false;
    if (p === root) return true;
  }
  return false;
}

/** Route MaterialFactory's clip-band hook to `guard` (one guard per page; a later install replaces it). Returns the uninstall. */
export function installClipOrderGuard(guard: ClipOrderGuard): () => void {
  const fn = (mesh: THREE.Mesh): void => guard.note(mesh);
  clipBandMeshHooks.noted = fn;
  return () => { if (clipBandMeshHooks.noted === fn) clipBandMeshHooks.noted = null; };
}
