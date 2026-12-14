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

/** One part object per mesh node, refreshed on every read: the own-body find runs on each mouse-hover find, so it allocates nothing once a node was seen. */
const PART_OF = new WeakMap<object, PickPart & { box: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } } | null }>();

function collect(n: PickNode, idOf: (node: PickNode) => number, out: PickPart[]): void {
  if (n.isMesh && !n.isInstancedMesh && !n.isSkinnedMesh && n.geometry && n.matrixWorld && !Array.isArray(n.material) && ((n.layers?.mask ?? 1) & DEFAULT_LAYER_MASK) !== 0) {
    const g = n.geometry;
    if (g.drawRange.start === 0 && g.drawRange.count === Infinity) {
      let part = PART_OF.get(n);
      if (!part) {
        part = { id: 0, world: n.matrixWorld.elements, positions: g.attributes.position.array, indices: null, side: 0, box: null };
        PART_OF.set(n, part);
      }
      part.id = idOf(n);
      part.world = n.matrixWorld.elements;
      part.positions = g.attributes.position.array;
      part.indices = g.index ? g.index.array : null;
      part.side = (n.material as { side: number }).side;
      const bb = g.boundingBox;
      if (!bb) part.box = null;
      else if (part.box) { part.box.min = bb.min; part.box.max = bb.max; }
      else part.box = { min: bb.min, max: bb.max };
      out.push(part);
    }
  }
  for (let i = 0; i < n.children.length; i++) collect(n.children[i], idOf, out);
}

/**
 * `root`'s meshes as pick parts, in the raycast's preorder, into `out` (cleared first). `idOf(node)` is what a hit on the mesh resolves to (a held copy's item
 * guid, else 0). The part objects are cached per mesh node and refreshed here (the matrices stay the nodes' own arrays, by reference).
 */
export function ownBodyParts(root: PickNode, idOf: (node: PickNode) => number, out: PickPart[] = []): PickPart[] {
  out.length = 0;
  collect(root, idOf, out);
  return out;
}

const scratchRay: PickRay = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, near: 0, far: Infinity };

/** A three.js Raycaster's ray as a pick ray (its own origin and direction vectors by reference; near / far copied), one scratch object. */
export function pickRayOf(rc: { ray: { origin: { x: number; y: number; z: number }; direction: { x: number; y: number; z: number } }; near: number; far: number }): PickRay {
  scratchRay.origin = rc.ray.origin; scratchRay.direction = rc.ray.direction; scratchRay.near = rc.near; scratchRay.far = rc.far;
  return scratchRay;
}
