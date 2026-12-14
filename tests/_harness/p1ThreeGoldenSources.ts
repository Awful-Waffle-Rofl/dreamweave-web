/**
 * The OLD three side of the P1 goldens (acgl2 cutover prep): what three.js and the three-built models say for the held-copy
 * matrices and the nametag height. ONLY the golden generators (tools/wg-held-golden-gen.ts, tools/wg-nametag-golden-gen.ts) import
 * this file; no test does. It is the one three importer the P1 goldens add (it replaces the three import of
 * tests/verify-world-geom-held-item.ts, so the tests bucket of the three ratchet does not grow), and it is deleted with the
 * held-copy tree (3d-3) and the nametag Box3 (3f-2/3f-5), when the goldens can no longer be regenerated.
 */
import * as THREE from 'three';
import type { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js';
import { DegradeLod } from '../../packages/renderer/src/models/DegradeLod.js';
import { MaterialFactory } from '../../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../../packages/renderer/src/models/TextureManager.js';
import { itemVisualDescOf } from '../../packages/renderer/src/models/WieldedItemVisual.js';
import { attachHeldChild, buildWieldedItemMesh } from '../../packages/renderer/src/dreamweave/frontdoor/preview/heldMesh.js'; // the three held-copy kit now lives with its one user, the front-door preview (C1b-3d-3)
import { PLACEMENT_RESTING, getPartPlacements } from '@ac/world-geom/SetupModelGroup.js';
import { oneProgOn, elidePartsOn } from '../../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { applyPartTransforms, collectPartObjects } from '../../packages/renderer/src/animation/AnimatedEntity.js';
import { ExamineFigurePoser } from '../../packages/renderer/src/ui/ExamineFigurePose.js';
import type { AcFrameVec3 } from '@ac/world-geom/acFrame.js';
import type { HeldHoldFrame, HeldPartFrame } from '@ac/world-geom/heldItem.js';
import { HOLDER_PARTS, ITEM_PARTS, SYNTH_HOLD_PART, scaleHolder, type PartSpec, type RealCase, type RootXform, type SynthCase } from './worldGeomHeldCases.js';

// ------------------------------------------------------------------ held copies (was tests/verify-world-geom-held-item.ts)

/** The root's world matrix, from three's compose. */
export const rootMatrixOf = (x: RootXform): number[] => Array.from(new THREE.Matrix4().compose(new THREE.Vector3(...x.pos), new THREE.Quaternion(...x.quat), new THREE.Vector3(...x.scale)).elements);

function applyRoot(g: THREE.Object3D, x: RootXform): void {
  g.position.set(...x.pos);
  g.quaternion.set(...x.quat);
  g.scale.set(...x.scale);
}

/** SetupModelRenderer's poseSetupPart and part scale swap (both private there), for hand-built nodes. */
function poseNode(node: THREE.Object3D, frame: HeldPartFrame, scale?: AcFrameVec3 | null): void {
  const o = frame.origin, q = frame.orientation;
  node.position.set(o.x, o.z, o.y);
  node.quaternion.set(-q.x, -q.z, -q.y, q.w);
  if (scale) node.scale.set(scale.x, scale.z, scale.y);
}

interface HeldRig { root: THREE.Object3D; holdPart: number; item: THREE.Object3D; itemParts: Array<{ partIndex: number }> }

/** One case's three world matrices: the holder part node's, the held item root's, and each item part's (in itemParts order). */
export interface HeldMeasure { partW: number[]; held: number[]; parts: number[][] }

function measure(rig: HeldRig): HeldMeasure {
  rig.root.updateMatrixWorld(true);
  return {
    partW: Array.from(rig.root.getObjectByName(`part_${rig.holdPart}`)!.matrixWorld.elements),
    held: Array.from(rig.item.matrixWorld.elements),
    parts: rig.itemParts.map((p) => Array.from(rig.item.getObjectByName(`part_${p.partIndex}`)!.matrixWorld.elements)),
  };
}

/** The hand-built holder and held copy, attached as main.ts attachWieldedToPlayer / attachWieldedToCreature do. */
export function measureSynthetic(c: SynthCase): HeldMeasure {
  const root = new THREE.Group();
  applyRoot(root, c.rx);
  HOLDER_PARTS.map((p, i): PartSpec => (i === SYNTH_HOLD_PART ? { ...p, scale: c.partScale } : p)).forEach((p, i) => {
    const g = new THREE.Group();
    g.name = `part_${i}`;
    poseNode(g, p.frame, p.scale);
    root.add(g);
  });
  const item = new THREE.Group();
  if (c.objScale !== 1) item.scale.setScalar(c.objScale);
  for (const p of ITEM_PARTS) {
    const g = new THREE.Group();
    g.name = `part_${p.partIndex}`;
    poseNode(g, p.frame, p.scale);
    item.add(g);
  }
  item.position.set(c.hold.origin.x, c.hold.origin.z, c.hold.origin.y);
  item.quaternion.set(-c.hold.orientation.x, -c.hold.orientation.z, -c.hold.orientation.y, c.hold.orientation.w);
  attachHeldChild(root, root.getObjectByName(`part_${SYNTH_HOLD_PART}`)!, item, 1, 7001);
  return measure({ root, holdPart: SYNTH_HOLD_PART, item, itemParts: ITEM_PARTS });
}

/**
 * C1b-3d-3: one case's three matrices AFTER a ScaleHook ramp wrote `value` to the held copy node: PhysicsScriptPlayer 'scale' runs `node.scale.setScalar(value)` on the copy node, which
 * hangs under the holder's part (attachHeldChild + cancelHolderScale). Used by tools/c1b3d3-ramp-golden-gen.ts, run at the commit that still had the node ramp (998e8f07).
 */
export function measureRamp(rx: RootXform, partScale: AcFrameVec3 | null, hold: HeldHoldFrame, value: number): HeldMeasure {
  const root = new THREE.Group();
  applyRoot(root, rx);
  HOLDER_PARTS.map((p, i): PartSpec => (i === SYNTH_HOLD_PART ? { ...p, scale: partScale } : p)).forEach((p, i) => {
    const g = new THREE.Group();
    g.name = `part_${i}`;
    poseNode(g, p.frame, p.scale);
    root.add(g);
  });
  // the wield step: the item at its own scale 1 at the holding frame, hung on the holder's part
  const item = new THREE.Group();
  for (const p of ITEM_PARTS) {
    const g = new THREE.Group();
    g.name = `part_${p.partIndex}`;
    poseNode(g, p.frame, p.scale);
    item.add(g);
  }
  item.position.set(hold.origin.x, hold.origin.z, hold.origin.y);
  item.quaternion.set(-hold.orientation.x, -hold.orientation.z, -hold.orientation.y, hold.orientation.w);
  attachHeldChild(root, root.getObjectByName(`part_${SYNTH_HOLD_PART}`)!, item, 1, 7001);
  item.scale.setScalar(value);
  return measure({ root, holdPart: SYNTH_HOLD_PART, item, itemParts: ITEM_PARTS });
}

/** A real-Setup renderer over a portal dat, as the old test built it (a stub ModelRenderer: parts are empty groups). */
export function heldRenderer(portal: DatDatabase): SetupModelRenderer {
  return new SetupModelRenderer(portal, { createMesh: () => new THREE.Group() } as unknown as ModelRenderer);
}

/** The real holder and item Setups, built and attached as the wield path does. One renderer per group-3 case set (it mutates the holder). */
export function measureReal(r: SetupModelRenderer, c: RealCase): HeldMeasure {
  const holder = r.loadSetupModel(c.holderId)!;
  if (c.scaledHolder) scaleHolder(holder);
  const loc = holder.holdingLocations.get(c.location)!;
  const root = r.createSetupMeshWithOverrides(c.holderId)!;
  applyRoot(root, c.rx);
  const partMesh = root.getObjectByName(`part_${loc.partId}`)!;
  const item = buildWieldedItemMesh(r, itemVisualDescOf({ setupId: c.itemId, objScale: c.objScale })!, c.placement, () => null)!;
  item.position.set(loc.frame.origin.x, loc.frame.origin.z, loc.frame.origin.y);
  item.quaternion.set(-loc.frame.orientation.x, -loc.frame.orientation.z, -loc.frame.orientation.y, loc.frame.orientation.w);
  attachHeldChild(root, partMesh, item, c.location, 9000 + c.location);
  const itemParts = getPartPlacements(r.loadSetupModel(c.itemId)!, c.placement);
  return measure({ root, holdPart: loc.partId, item, itemParts });
}

// ------------------------------------------------------------------ nametag height (main.ts nametagMeshHeight, :22170)

/**
 * placement: the frame the parts stand at (serverObjectPlacement; default Resting). held: a wielded item hung under the holder's holding-location part
 * (attachHeldChild, as main.ts does), the lowest holding location of the holder Setup.
 */
export interface NametagCase { setupId: number; objScale: number; partChanges: Array<[number, number]>; motionTableId: number | null; frames: boolean; placement?: number; held?: { itemSetupId: number; itemObjScale: number } }
export interface NametagMeasure { empty: boolean; minY: number; maxY: number; height: number }

export interface NametagRig { smr: SetupModelRenderer; poser: ExamineFigurePoser }

/** A world-mesh builder as main.ts wires it (a real ModelRenderer, a DegradeLod on the Setup renderer). */
export function nametagRig(portal: DatDatabase): NametagRig {
  const model = new ModelRenderer(portal, new MaterialFactory(portal, new TextureManager(portal)));
  const smr = new SetupModelRenderer(portal, model);
  smr.setDegradeLod(new DegradeLod(portal));
  return { smr, poser: new ExamineFigurePoser(portal) };
}

/** Where the measured object stands: nametagMeshHeight takes the box top minus the object's world y, so a nonzero y is exercised. */
export const NAMETAG_POS: [number, number, number] = [30, 7, -12];

/**
 * main.ts nametagMeshHeight on a fresh world mesh (SOM.buildMesh's createSetupMeshWithOverrides call with the DreamWeave edition elide and
 * one-program defaults, root scale = ObjScale, standing in its motion table's default-state rest frame like the examine figure):
 * `Box3.setFromObject`, empty = 0, else `max(0.3, box.max.y - worldY)`.
 *
 * This is a REST-FRAME height, not the live value: the live nametagMeshHeight caches the first non-empty box per guid on the live mesh, in whatever
 * pose, serverObjectPlacement and held children it has at that moment. The `placement` and `held` cases measure those inputs.
 */
export function measureNametag(rig: NametagRig, c: NametagCase): NametagMeasure {
  const mesh = rig.smr.createSetupMeshWithOverrides(
    c.setupId, c.placement ?? PLACEMENT_RESTING, c.partChanges.length > 0 ? new Map(c.partChanges) : undefined, undefined, undefined, false, oneProgOn(), elidePartsOn(),
  );
  if (!mesh) throw new Error(`no mesh for setup 0x${c.setupId.toString(16)}`);
  mesh.scale.setScalar(c.objScale);
  if (c.held) {
    const holder = rig.smr.loadSetupModel(c.setupId)!;
    const location = Math.min(...holder.holdingLocations.keys());
    const loc = holder.holdingLocations.get(location)!;
    const item = buildWieldedItemMesh(rig.smr, itemVisualDescOf({ setupId: c.held.itemSetupId, objScale: c.held.itemObjScale })!, PLACEMENT_RESTING, () => null)!;
    item.position.set(loc.frame.origin.x, loc.frame.origin.z, loc.frame.origin.y);
    item.quaternion.set(-loc.frame.orientation.x, -loc.frame.orientation.z, -loc.frame.orientation.y, loc.frame.orientation.w);
    attachHeldChild(mesh, mesh.getObjectByName(`part_${loc.partId}`)!, item, location, 9100);
  }
  if (c.frames && c.motionTableId) {
    // The old ExamineFigurePoser.pose (removed in C1b-2b): the motion table's default-state rest frame written onto the part nodes.
    const frames = rig.poser.restFrames(c.motionTableId);
    if (frames) applyPartTransforms(collectPartObjects(mesh), frames);
  }
  mesh.position.set(...NAMETAG_POS);
  mesh.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(mesh);
  const empty = box.isEmpty();
  return { empty, minY: box.min.y, maxY: box.max.y, height: empty ? 0 : Math.max(0.3, box.max.y - NAMETAG_POS[1]) };
}
