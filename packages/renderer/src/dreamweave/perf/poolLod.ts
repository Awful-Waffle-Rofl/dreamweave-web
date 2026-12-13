/**
 * DreamWeave perf (acgl2 M6): the per-frame degrade-level pass over the world's instanced pools.
 *
 * `SceneryInstancePool.updateLod` re-picks the degrade level of every pooled instance (the scenery and statics pools hold every tree, rock
 * and wall of the loaded blocks) and re-partitions the families whose levels changed. Its only consumers are three's instanced meshes (what
 * three draws) and the lod census debug readers. Under `threeOff` three draws nothing and acgl2 does its own degrade pick inside `World.cull`;
 * acgl2's pool feed (`teeObjectsSignal`, dreamweave/acgl2/feed.ts) only sees `addBlock`, `removeBlock` and `setVisible`, never a level. So
 * the scenery and statics passes are skipped there.
 *
 * The buildings pool keeps its pass: its pooled meshes are in the camera-collision raycast list (the pull-in behind walls,
 * `getCameraDistance`), and which InstancedMesh holds an instance depends on its level. When `threeOff` ends the next call re-picks every
 * instance from the viewer (the pass reads only the viewer and the instance's own state), so a pool that sat out some frames converges to
 * the same levels as one that ran every frame.
 */
import type * as THREE from 'three';

export interface LodPool { updateLod(viewerPos: THREE.Vector3): void }
export interface WorldLodPools { readonly scenery: LodPool; readonly statics: LodPool; readonly buildings: LodPool }

export function updateWorldPoolLods(pools: WorldLodPools, viewerPos: THREE.Vector3, threeOff: boolean): void {
  if (!threeOff) {
    pools.scenery.updateLod(viewerPos);
    pools.statics.updateLod(viewerPos);
  }
  pools.buildings.updateLod(viewerPos);
}

/**
 * The per-frame call `main.ts` makes, built once: `pools` are named as `main.ts` names the pools (shorthand properties there, so a swap cannot
 * hide in a rename), and `threeOff` is read at call time, not captured.
 */
export function createWorldPoolLodUpdate(
  pools: { readonly sceneryPool: LodPool; readonly staticsPool: LodPool; readonly buildingsPool: LodPool },
  threeOff: () => boolean,
): (viewerPos: THREE.Vector3) => void {
  const lodPools: WorldLodPools = { scenery: pools.sceneryPool, statics: pools.staticsPool, buildings: pools.buildingsPool };
  return (viewerPos) => updateWorldPoolLods(lodPools, viewerPos, threeOff());
}
