import * as THREE from 'three';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';

/**
 * Elided parts (DreamWeave perf, `?elideparts=`): a server object's never-drawn placeholder parts (a human's 17
 * parts of GfxObj 0x010001EC: DegradeLod.neverDrawn) are not built into the object's scene graph. three's
 * `updateMatrixWorld` walks every node under a visible root, and DegradeLod.updateParts visits every registered
 * part, so a part that can never draw still cost both, every frame.
 *
 * A placeholder is not only geometry, though. Retail keeps the CPhysicsPart whatever it draws, and the dat uses
 * the human's 17-33 as particle anchors (CreateParticle hooks name them: PhysicsScriptPlayer.emitterParentNode).
 * So the part is not dropped, it is dormant: SetupModelRenderer records its placement here instead of building a
 * `part_N` node, and the first consumer that needs the node (an emitter that rides it) gets it from
 * {@link materializePart}: an empty `part_N` group on the object root, posed from the animator's current frame
 * (PartHost.frameOf), exactly the node the old build made minus a mesh nothing could draw. The materialized part
 * stays for the life of that object mesh; an appearance rebuild makes a new mesh whose parts are dormant again, and
 * an emitter that rode a part re-resolves it on the new mesh through emitterParentNode (partOrMaterialize).
 * Only server-object meshes are built with elision: the own player's in-place transplant (main.ts
 * transplantPartChildren + PhysicsScriptPlayer.transferParts) does not carry dormant records, so that build must
 * keep `elideNeverDrawn` false.
 *
 * The same dormant-part records serve a second user that is NOT gated by `?elideparts=`: a transform-only static-script
 * anchor (a batched cell stab, landblock static or scenery piece that plays its Setup's DefaultScript) has no mesh and
 * no `part_N` nodes at all, so `recordAnchorParts` (SetupModelRenderer) records its off-origin parts' Resting placement
 * and an emitter that names a part materializes the node it rides, exactly as on a server object. That is a
 * correctness path (the emitter must sit on the part, not the object origin), so the perf switch does not touch it.
 *
 * The records live in module WeakMaps, not on `userData`: three's `Object3D.clone` serializes userData through JSON,
 * which would turn a Map into `{}` (the examine portrait clones a live mesh). A clone simply has no dormant parts.
 */

/** One dormant part: what SetupModelRenderer would have posed `part_N` with. */
export interface ElidedPart {
  gfxObjId: number;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  /** The part's default scale (three axes: AC Y and Z swapped), or null for unscaled. */
  scale: THREE.Vector3 | null;
}

/** What drives a mesh's part nodes each frame: the animator that keeps the pose, and the part array it caches. */
export interface PartHost {
  /** The animator's current frame for part `index` (AC axes, model-local), or null when it has none. */
  frameOf(index: number): Frame | null | undefined;
  /** A dormant part just became a node: add it to the animator's cached part array (it poses it from now on). */
  partAdded(index: number, node: THREE.Object3D): void;
}

const dormant = new WeakMap<THREE.Object3D, Map<number, ElidedPart>>();
const hosts = new WeakMap<THREE.Object3D, PartHost>();

// AC Z-up to three.js Y-up in materializePart repeats AnimatedEntity.applyPartTransforms (importing it would make a
// cycle: AnimatedEntity registers part hosts here); the host-pose tests compare the two.
const PART_NAME = (index: number): string => `part_${index >>> 0}`;

let materialized: ((part: THREE.Object3D) => void) | null = null;

/**
 * Register what files a part node into its object's record (ObjectTranslucency's recordPart, which registers itself):
 * a part that becomes a node later must get its record slot, so the record's live slots stay the object's part nodes.
 */
export function setPartMaterializedHook(fn: ((part: THREE.Object3D) => void) | null): void { materialized = fn; }

/** Record a dormant part of `root` (SetupModelRenderer.buildSetupMesh). */
export function elidePart(root: THREE.Object3D, index: number, part: ElidedPart): void {
  let map = dormant.get(root);
  if (!map) { map = new Map(); dormant.set(root, map); }
  map.set(index, part);
}

/** Whether `root` still holds dormant parts. */
export function hasElidedParts(root: THREE.Object3D): boolean {
  const map = dormant.get(root);
  return map !== undefined && map.size > 0;
}

/** The part indices still dormant on `root`, ascending (tests, probes). */
export function elidedPartIndices(root: THREE.Object3D): number[] {
  const map = dormant.get(root);
  return map ? [...map.keys()].sort((a, b) => a - b) : [];
}

/** The dormant part's record, or undefined (tests, probes). */
export function elidedPartOf(root: THREE.Object3D, index: number): ElidedPart | undefined {
  return dormant.get(root)?.get(index);
}

/**
 * Register what poses `root`'s parts (AnimatedEntity, the setup DefaultAnimation loop); null unregisters. A root
 * has one host: the animator that drives its parts now.
 */
export function setPartHost(root: THREE.Object3D, host: PartHost | null): void {
  if (host) hosts.set(root, host); else hosts.delete(root);
}

/**
 * The `part_<index>` node of a dormant part: built now (an empty group, the posed frame of the object's animation,
 * or the placement it was recorded with), added to `root`, handed to the root's host. Null when the part is not dormant.
 */
export function materializePart(root: THREE.Object3D, index: number): THREE.Object3D | null {
  const map = dormant.get(root);
  const rec = map?.get(index);
  if (!map || !rec) return null;
  map.delete(index);
  const node = new THREE.Group();
  node.name = PART_NAME(index);
  // The same key SetupModelRenderer stamps on a built part (PhysicsScriptPlayer's PART_GFXOBJ_KEY).
  node.userData.gfxObjId = rec.gfxObjId;
  node.position.copy(rec.position);
  node.quaternion.copy(rec.quaternion);
  if (rec.scale) node.scale.copy(rec.scale);
  const host = hosts.get(root);
  const frame = host?.frameOf(index);
  if (frame) {
    // AnimatedEntity's applyPartTransforms: AC Z-up to three.js Y-up (swap Y and Z).
    node.position.set(frame.origin.x, frame.origin.z, frame.origin.y);
    node.quaternion.set(-frame.orientation.x, -frame.orientation.z, -frame.orientation.y, frame.orientation.w);
  }
  root.add(node);
  materialized?.(node);
  host?.partAdded(index, node);
  return node;
}

/**
 * The object's part `index` as a node: its direct `part_N` child, else the dormant part made real. For a consumer
 * that hangs something drawn on the part (a particle emitter). A consumer that only writes state onto a part no
 * mesh draws (a part's translucency, luminosity, texture velocity) keeps the pure lookup (`objectPart`): a dormant
 * part has nothing to write to.
 */
export function partOrMaterialize(root: THREE.Object3D, index: number): THREE.Object3D | null {
  const name = PART_NAME(index);
  for (const c of root.children) if (c.name === name) return c;
  return materializePart(root, index);
}
