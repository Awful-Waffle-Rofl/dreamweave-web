import type { PickPart, PickRay } from '@ac/world-geom/pickGeom.js';

/**
 * The player's own model as plain pick parts (acgl2 C8a): what `selfHitUnderRay` casts the mouse ray against, in place of three's Raycaster over the model.
 *
 * The model is still a scene-graph object here (the player's root, its part nodes and the held copies hung on them), so this reads it structurally: every
 * triangle mesh the old recursive raycast visited (a plain Mesh on the default layer), its geometry arrays and its current world matrix, with the id a hit on
 * it resolves to. The matrices are the nodes' own `matrixWorld.elements` by reference, so the parts follow the model as it animates. This goes away with the
 * model's scene nodes (C1a / C1b read the object record and held-copy frames instead).
 */

/** The slice of a three.js object this reads (an Object3D / Mesh satisfies it). */
export interface PickNode {
  children: readonly PickNode[];
  isMesh?: boolean;
  isInstancedMesh?: boolean;
  isSkinnedMesh?: boolean;
  geometry?: { attributes: { position: { array: ArrayLike<number> } }; index: { array: ArrayLike<number> } | null; drawRange: { start: number; count: number }; boundingBox: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } } | null };
  material?: { side: number } | readonly { side: number }[];
  matrixWorld?: { elements: ArrayLike<number> };
  layers?: { mask: number };
}

/** Raycaster's default layer set (layer 0): a mesh off it is not visited. */
const DEFAULT_LAYER_MASK = 1;

/**
 * `root`'s meshes as pick parts, in the raycast's preorder, into `out` (cleared first). `idOf(node)` is what a hit on the mesh resolves to (a held copy's item
 * guid, else 0). Parts are built per call from the nodes' arrays; nothing is cached across calls.
 */
export function ownBodyParts(root: PickNode, idOf: (node: PickNode) => number, out: PickPart[] = []): PickPart[] {
  out.length = 0;
  const visit = (n: PickNode): void => {
    if (n.isMesh && !n.isInstancedMesh && !n.isSkinnedMesh && n.geometry && n.matrixWorld && !Array.isArray(n.material) && ((n.layers?.mask ?? 1) & DEFAULT_LAYER_MASK) !== 0) {
      const g = n.geometry;
      if (g.drawRange.start === 0 && g.drawRange.count === Infinity) {
        out.push({
          id: idOf(n), world: n.matrixWorld.elements, positions: g.attributes.position.array, indices: g.index ? g.index.array : null,
          side: (n.material as { side: number }).side, box: g.boundingBox ? { min: g.boundingBox.min, max: g.boundingBox.max } : null,
        });
      }
    }
    for (const c of n.children) visit(c);
  };
  visit(root);
  return out;
}

const scratchRay: PickRay = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, near: 0, far: Infinity };

/** A three.js Raycaster's ray as a pick ray (its own origin and direction vectors by reference; near / far copied), one scratch object. */
export function pickRayOf(rc: { ray: { origin: { x: number; y: number; z: number }; direction: { x: number; y: number; z: number } }; near: number; far: number }): PickRay {
  scratchRay.origin = rc.ray.origin; scratchRay.direction = rc.ray.direction; scratchRay.near = rc.near; scratchRay.far = rc.far;
  return scratchRay;
}
