/**
 * DreamWeave fidelity (owner ruling 2026-12-03, "Clip server objects too"): a server object (a door, an NPC, a
 * prop) standing in a building's interior cell that is held to the doorway punch draws only inside that punch, like
 * the cell's own structure and its furniture (furnitureClip.ts), as retail draws it: `PView::DrawCells` @ 005a4840
 * draws each cell the portal view reached together with the objects in it (`DrawObjCell` @ 005a1a40), inside that
 * cell's clipped view (world/ServerObjectManager.ts:2609-2616, world/PortalPunch.ts:90-100).
 *
 * Membership follows the object's LIVE cell: ServerObjectManager.updateInteriorVisibility
 * (world/ServerObjectManager.ts:2627-2640, called at main.ts:22380) writes `mesh.userData.objCellId` every frame
 * from the object's physics cell (a walking NPC re-finds its cell as it moves) or the server's newest position;
 * syncObjectClip, run after it each frame, maps that id to the registered cell group and records it on the root
 * (OBJECT_CLIP_CELL_KEY), which every part hook reads at draw time. An object that walks out of the door stops being clipped on the next frame.
 *
 * Mechanism: the per-draw stencil hook of furnitureClip.ts (hookObjectPart), on each part mesh under the object's
 * root, sharing its leak-proof material save / restore and frame-start heal: materials are shared between objects.
 *
 * Left exactly as today, by construction:
 * - the player's own figure and anything attached to it: the player is not in the server-object map (createObject
 *   returns null for the player's guid, world/ServerObjectManager.ts:1255), and the sync also refuses the player
 *   guids and any object out of the world (held, picked up) or out of every cell;
 * - picking: the clip changes no visibility, and the doorway cull hides parts only between its update and
 *   afterRender (the world draw), while picking raycasts outside the draw;
 * - nametags and particles: not under the object's root (scene/Nametags.ts overlay; ParticleSystem's draw root);
 * - lights: the light carrier's owner is the root (effects/ObjectLights.ts:215) and its visibility walks the root
 *   upward (:104-106); the clip and the cull never touch the root;
 * - selection lighting (world/SelectionLighting.ts) swaps a part's material copy; the hook clips whatever draws;
 * - sun shadows (High): the shadow pass calls onBeforeShadow, not these hooks, and the cull keeps casters.
 */
import * as THREE from 'three';
import { cellStencilClipped } from '../../world/PortalPunch.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import { OBJECT_CLIP_CELL_KEY, hookObjectPart, restoreLeakedFurnitureStencil } from './furnitureClip.js';

/** The DreamWeave edition's default: on (owner ruling 2026-12-03). `?objectclip=0` turns it off. */
export const OBJECT_CLIP_DREAMWEAVE_DEFAULT = true;
/** `?objectclip=`: hold server objects in clipped cells to the doorway punch (off in the upstream edition). */
export const objectClipOn: () => boolean = pagePerfSwitch('objectclip', OBJECT_CLIP_DREAMWEAVE_DEFAULT);

/** Read by every object part hook at draw time; the frame sets it (main.ts: the switch and the acDebug toggle). */
export const objectClipState = { on: false };

/** What the sync reads of a server object (ServerObjectManager's ServerObject). */
export interface ObjectClipObject {
  guid: number;
  mesh: THREE.Object3D | null;
  outOfWorld?: boolean;
  lostCell?: boolean;
}

/** A registered block as the sync reads it (buildingCells.ts SurfaceCellBlock). */
export interface ObjectClipBlock { meshes: ReadonlyMap<number, THREE.Object3D> }

/** The roots held to the punch this frame (the doorway cull walks their parts). Rebuilt by every sync. */
export const objectClipRoots: THREE.Object3D[] = [];

/** The registered interior cell group an object cell id names (null: an outdoor land cell, or no such cell). */
export function objectCellGroup(registry: ReadonlyMap<number, ObjectClipBlock>, objCellId: number): THREE.Object3D | null {
  if (!objCellId || (objCellId & 0xffff) < 0x100) return null;
  return registry.get(objCellId >>> 16)?.meshes.get(objCellId & 0xffff) ?? null;
}

/** Whether `o` is a drawn part of the object: a mesh, not a particle draw (the light carrier is not under the root). */
function isPart(o: THREE.Object3D): boolean {
  return (o as THREE.Mesh).isMesh === true && !/^particle/.test(o.name);
}

const walk: THREE.Object3D[] = [];

/**
 * Once per frame before the draw, after ServerObjectManager.updateInteriorVisibility: set the state, record on each
 * object's root the clipped cell group it stands in now (or clear it), and hook every part of those objects.
 * Allocation-free once every part is hooked.
 */
export function syncObjectClip(on: boolean, objects: Iterable<ObjectClipObject>, registry: ReadonlyMap<number, ObjectClipBlock>,
  excludeGuids: readonly number[]): void {
  restoreLeakedFurnitureStencil();
  objectClipState.on = on;
  objectClipRoots.length = 0;
  for (const obj of objects) {
    const root = obj.mesh;
    if (!root) continue;
    let cell: THREE.Object3D | null = null;
    if (on && !obj.outOfWorld && !obj.lostCell && !excludeGuids.includes(obj.guid)) {
      cell = objectCellGroup(registry, (root.userData.objCellId as number | undefined) ?? 0);
      if (cell && (!cell.visible || !cellStencilClipped(cell))) cell = null;
    }
    if (cell === null) {
      if (root.userData[OBJECT_CLIP_CELL_KEY] !== undefined) delete root.userData[OBJECT_CLIP_CELL_KEY];
      continue;
    }
    root.userData[OBJECT_CLIP_CELL_KEY] = cell;
    objectClipRoots.push(root);
    walk.length = 0;
    walk.push(root);
    while (walk.length > 0) {
      const o = walk.pop()!;
      if (isPart(o)) hookObjectPart(o, root, objectClipState);
      for (const c of o.children) walk.push(c);
    }
  }
}

/** Whether safeSyncObjectClip has logged a failure (it logs once). */
let syncFailureLogged = false;

/**
 * syncObjectClip for the render loop: a throw must not stop the frame. It is logged once and the object clip is
 * released for this frame (objectClipState.on false: every object hook is a no-op, no root is listed for the cull),
 * so objects draw unclipped, as with the clip off. As GfxPipeline guards its hooks.
 */
export function safeSyncObjectClip(on: boolean, objects: Iterable<ObjectClipObject>, registry: ReadonlyMap<number, ObjectClipBlock>,
  excludeGuids: readonly number[]): void {
  try {
    syncObjectClip(on, objects, registry, excludeGuids);
  } catch (err) {
    objectClipState.on = false;
    objectClipRoots.length = 0;
    restoreLeakedFurnitureStencil();
    if (!syncFailureLogged) { syncFailureLogged = true; console.error('[dw] object clip sync failed; server objects drawn unclipped this frame (further failures not logged)', err); }
  }
}
