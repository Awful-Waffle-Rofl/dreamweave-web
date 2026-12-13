/**
 * Plain part records from a three.js scene for the @ac/world-geom pick (tests/verify-world-geom-pick.ts): what an acgl2
 * renderer would hand `pickParts`, read off the SAME meshes the three.js pick raycasts. The traversal, layer test and held-copy
 * resolution mirror ServerObjectManager.pickAtScreenPos; the answer line mirrors worldGeomPickScene.oldAnswerLine, so one
 * golden covers the three path and the pure path.
 */
import * as THREE from 'three';
import { occluderNearer, nearestPartHit, pickParts, selfWinsPick, type PickPart, type PickRay } from '@ac/world-geom/pickGeom.js';
import { heldCopyGuidAt } from '../../packages/renderer/src/models/WieldedItemVisual.js';
import { canon } from './worldGeomGolden.js';
import { raycasterOf, type PickScene, type RayCase } from './worldGeomPickScene.js';

const MESH_RAYCAST = THREE.Mesh.prototype.raycast;

export interface TestPart extends PickPart {
  /** The server object whose tree holds the part. */
  owner: number;
  /** The object's root is visible (a hidden root is skipped by the pick, but still raycast as an occlusion target). */
  rootVisible: boolean;
  mesh: THREE.Mesh;
}

/**
 * The meshes the pick tests, in its order (DrawnPick.intersectDrawn: preorder, layer-tested, a hidden node skipped with its subtree).
 * `rootExempt`: do not read the root's own `visible` (the player's model, whose visibility the caller applies).
 */
function meshesOf(root: THREE.Object3D, layers: THREE.Layers, rootExempt = false): THREE.Mesh[] {
  const out: THREE.Mesh[] = [];
  const walk = (o: THREE.Object3D, isRoot: boolean): void => {
    if (!o.visible && !(isRoot && rootExempt)) return;
    const m = o as THREE.Mesh;
    if (m.raycast === MESH_RAYCAST && layers.test(m.layers)) out.push(m);
    for (const c of o.children) walk(c, false);
  };
  walk(root, true);
  return out;
}

function recordOf(m: THREE.Mesh, id: number, uiHidden: boolean): PickPart {
  const g = m.geometry;
  const mat = m.material as THREE.Material;
  // Geometry groups only matter with a material array (Mesh.raycast ignores them for one material).
  if (Array.isArray(m.material) || g.drawRange.start !== 0 || g.drawRange.count !== Infinity) throw new Error('unsupported mesh for the pure pick (material array or draw range)');
  const pos = g.attributes.position.array as ArrayLike<number>;
  return {
    id,
    world: m.matrixWorld.elements,
    positions: pos,
    indices: g.index ? (g.index.array as ArrayLike<number>) : null,
    side: mat.side,
    box: g.boundingBox ? { min: g.boundingBox.min, max: g.boundingBox.max } : null,
    uiHidden,
  };
}

export interface SceneParts {
  /** Every object's parts, each with its resolved pick id (a known held item, else the holder). */
  objects: TestPart[];
  /** The player's model parts, id = the held item's guid under it or 0. */
  self: TestPart[];
}

export function partsOfScene(scene: PickScene, layers = new THREE.Raycaster().layers): SceneParts {
  const objects: TestPart[] = [];
  for (const o of scene.objects) {
    const root = scene.som.getObject(o.guid)!.mesh!;
    for (const m of meshesOf(root, layers)) {
      const held = heldCopyGuidAt(m, root);
      const id = (held && scene.som.getObject(held) ? held : 0) || o.guid;
      const rec = recordOf(m, id, !!scene.som.getObject(id)!.uiHidden) as TestPart;
      rec.owner = o.guid; rec.rootVisible = root.visible; rec.mesh = m;
      objects.push(rec);
    }
  }
  const self: TestPart[] = [];
  for (const m of meshesOf(scene.self, layers, true)) {
    const rec = recordOf(m, heldCopyGuidAt(m, scene.self), false) as TestPart;
    rec.owner = 0; rec.rootVisible = true; rec.mesh = m;
    self.push(rec);
  }
  return { objects, self };
}

export const pickRayOf = (c: RayCase): PickRay => {
  const rc = raycasterOf(c);
  return { origin: { x: rc.ray.origin.x, y: rc.ray.origin.y, z: rc.ray.origin.z }, direction: { x: rc.ray.direction.x, y: rc.ray.direction.y, z: rc.ray.direction.z }, near: rc.near, far: rc.far };
};

/** worldGeomPickScene.oldAnswerLine, answered by the pure functions. */
export function pureAnswerLine(parts: SceneParts, c: RayCase, selfVisible: boolean): string {
  const ray = pickRayOf(c);
  const drawn = parts.objects.filter((p) => p.rootVisible);
  const pick = pickParts(ray, drawn);
  const a = pick ? `${pick.id}@${canon(pick.distance)}` : 'none';
  const selfParts = selfVisible ? parts.self : [];
  const selfHit = nearestPartHit(ray, selfParts);
  const selfUnder = selfHit && selfWinsPick(selfHit.distance, pick?.distance) ? selfHit : null;
  const selfAlone = selfHit;
  const heldOnSelf = selfAlone ? selfParts[selfAlone.part].id : 0;
  // The target: the picked object's own mesh tree (a held item resolved by the pick has none of its own parts).
  const targetExists = !!pick;
  const targetHit = pick ? nearestPartHit(ray, parts.objects.filter((p) => p.owner === pick.id)) : null;
  const occ = selfVisible && targetExists && !!selfHit && occluderNearer(selfHit.distance, targetHit?.distance);
  const finds = !!selfHit && selfWinsPick(selfHit.distance, targetHit?.distance);
  return [
    a,
    `self:${selfUnder ? canon(selfUnder.distance) : 'none'}`,
    `alone:${selfAlone ? `${canon(selfAlone.distance)}/${heldOnSelf}` : 'none'}`,
    `occ:${occ ? 1 : 0}${finds ? 1 : 0}`,
  ].join(' ');
}
