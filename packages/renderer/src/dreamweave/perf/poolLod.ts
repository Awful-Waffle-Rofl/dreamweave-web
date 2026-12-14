/**
 * DreamWeave perf (acgl2 M6): the per-frame degrade-level pass over the world's instanced pools.
 *
 * `SceneryInstancePool.updateLod` re-picks the degrade level of every pooled instance (the scenery and statics pools hold every tree, rock
 * and wall of the loaded blocks) and re-partitions the families whose levels changed. Its only consumers besides three's instanced meshes
 * (which draw nothing, acgl2 owns the world draw) are the lod census debug readers. acgl2 does its own degrade pick inside `World.cull`; its pool feed
 * (`teeObjectsSignal`, dreamweave/acgl2/feed.ts) only sees `addBlock`, `removeBlock` and `setVisible`, never a level. So the scenery and statics passes
 * do not run.
 *
 * The buildings pool keeps its pass: its pooled meshes are in the camera-collision raycast list (the pull-in behind walls,
 * `getCameraDistance`), and which InstancedMesh holds an instance depends on its level.
 */
import type * as THREE from 'three';

export interface LodPool { updateLod(viewerPos: THREE.Vector3): void }

/**
 * The per-frame call `main.ts` makes, built once. `pools` are named as `main.ts` names the pools (shorthand properties there, so a swap cannot
 * hide in a rename); the scenery and statics pools are taken so a swap is a type error, and are never run.
 */
export function createWorldPoolLodUpdate(
  pools: { readonly sceneryPool: LodPool; readonly staticsPool: LodPool; readonly buildingsPool: LodPool },
): (viewerPos: THREE.Vector3) => void {
  const buildings = pools.buildingsPool;
  return (viewerPos) => buildings.updateLod(viewerPos);
}
