import type { Frame } from '@ac/dat-parser/file-types/Frame.js';

/**
 * Posing a setup group's `part_N` NODES from part Frames. Server objects and the local player no longer have posed nodes (their pose is the record's, written from
 * `AnimatedEntity.posedFrames()`); the two users left are the DAT statics' script anchors (`StaticAnimationDriver`, whose `StaticAnchorRecords` read the posed nodes
 * into the anchor's record) and the legacy character-creation preview, which is deprecated. Both go with their three trees. This module imports no three: the
 * node is structural (the slice of an Object3D these functions touch).
 */

/** The slice of an Object3D the part pose reads and writes. */
export interface PartNodeLike {
  readonly name: string;
  readonly position: { set(x: number, y: number, z: number): unknown };
  readonly quaternion: { set(x: number, y: number, z: number, w: number): unknown };
}

/**
 * Collect a setup group's DIRECT `part_N` children, indexed by N (holes are null). SetupModelRenderer adds every part straight to the root group
 * (placement frames are model-local absolute, not nested), while wielded-item meshes attached UNDER a part carry their own `part_N`-named sub-parts:
 * a deep traverse would let an item's `part_0` shadow the owner's `part_0` (BUG.own-objdescevent-dropped).
 */
export function collectPartObjects<N extends PartNodeLike>(group: { readonly children: ArrayLike<N> }): (N | null)[] {
  const partMap = new Map<number, N>();
  let maxIndex = -1;
  const kids = group.children;
  for (let k = 0; k < kids.length; k++) {
    const child = kids[k];
    const match = child.name.match(/^part_(\d+)$/);
    if (match) {
      const idx = parseInt(match[1], 10);
      partMap.set(idx, child);
      if (idx > maxIndex) maxIndex = idx;
    }
  }
  const parts: (N | null)[] = [];
  for (let i = 0; i <= maxIndex; i++) parts.push(partMap.get(i) ?? null);
  return parts;
}

/**
 * Apply per-part Frame transforms (AC axes, model-local: what CPartArray::SetFrame writes into each CPhysicsPart) to the collected part nodes,
 * converting AC Z-up to Y-up (swap Y and Z).
 */
export function applyPartTransforms(partObjects: readonly (PartNodeLike | null)[], transforms: readonly Frame[]): void {
  const count = Math.min(transforms.length, partObjects.length);
  for (let i = 0; i < count; i++) {
    const obj = partObjects[i];
    const frame = transforms[i];
    if (!obj || !frame) continue;
    obj.position.set(frame.origin.x, frame.origin.z, frame.origin.y);
    obj.quaternion.set(
      -frame.orientation.x,
      -frame.orientation.z,
      -frame.orientation.y,
      frame.orientation.w,
    );
  }
}
