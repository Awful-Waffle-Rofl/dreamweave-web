import type { AppearanceData } from '@ac/world-geom/appearance.js';
import { PLACEMENT_RESTING } from './SetupModelGroup.js';

/**
 * RECON.wielded-item-objdesc — the mesh of an item held at a wielder's
 * holding location, built from the item's OWN wire descs.
 *
 * Retail parents the item's own CPhysicsObj: SmartBox::DoParentEvent
 * @ 00452290 looks the child up in CObjectMaint (the object its
 * CreateObject built — PhysicsDesc setup + scale, ObjDesc palettes /
 * texture maps / part swaps applied by UpdateVisualDesc) and calls
 * set_parent + SetPlacementFrame on it. ACE sends that CreateObject for
 * every wielded item: the player's own at login (Player_Networking.cs:246),
 * on pick-up, and to observers of an NPC (WorldObject_Networking.cs
 * SerializeCreateObject writes the Setup DID and the full ObjDesc).
 *
 * Pre-fix our player path took the setup from a gitignored world-DB export
 * keyed by weenie class (nothing attached without that file) and both paths
 * dropped the ObjDesc, so a dyed or tinkered weapon rendered in its base
 * colours and a scaled item at scale 1.
 */
export interface ItemVisualDesc extends AppearanceData {
  /** PhysicsDesc CSetup DID (0x02xxxxxx). */
  setupId: number;
  /** PhysicsDesc ObjScale (1 when not sent). */
  objScale: number;
  /** PhysicsDesc Translucency (0 / absent when not sent) — the item's own translucencyOriginal. */
  translucency?: number;
  /** PhysicsDesc PhysicsState: LightingOn lights a held torch. Our own
   *  items have no ServerObject to read it from. */
  physicsState?: number;
  /** PhysicsDesc PhysicsScriptTable (0 when not sent): a PlayScript on our
   *  own held item (a buff on the sword in hand) plays through it. */
  peTableId?: number;
  /**
   * The placement the item's CreateObject left on its own CPhysicsObj before
   * any ParentEvent (createObjectPlacement): the PhysicsDesc AnimationFrame,
   * 0 when the desc carried neither it nor a Movement blob, undefined when it
   * carried Movement (the Resting frame stays). ACE writes AnimationFrame for
   * wielded items (Creature_Equipment.cs GetPlacementLocation); the AC1999
   * server omits it when the item's setup lacks the equip frame (every shield).
   */
  placement?: number;
}

/** The CreateObject slice an item's visual desc is read from. */
export interface ItemVisualSource extends Partial<AppearanceData> {
  setupId?: number;
  objScale?: number;
  translucency?: number;
  physicsState?: number;
  peTableId?: number;
  placement?: number;
  /** The CreateObject's Movement blob (set: the object poses from its motion, not a placement). */
  initialMotion?: unknown;
  /** The CreateObject carried a non-empty Movement buffer, parsed or not (CreateObjectData.hasMovement). */
  hasMovement?: boolean;
}

/** The CreateObject slice a placement is decided from. */
export interface PlacementSource { placement?: number; initialMotion?: unknown; hasMovement?: boolean }

/** set_description's branch: a Movement buffer of non-zero length (parsed or not). */
function movementPresent(data: PlacementSource): boolean {
  return !!data.hasMovement || !!data.initialMotion;
}

/**
 * The placement frame a CreateObject sets (webac#26). CPhysicsObj::set_description
 * (1999 @ 0x0043b510, EoL @ 0x00514f40) runs after makeObject's InitObjectEnd
 * (Resting, 0x65): with no Movement blob it calls SetPlacementFrame(animframe_id),
 * and PhysicsDesc's constructor zeroes animframe_id (1999 PhysicsDesc ctor), so a
 * desc without AnimationFrame poses at Default (0), not Resting. Only a desc with
 * Movement keeps Resting (undefined here).
 */
export function createObjectPlacement(data: PlacementSource): number | undefined {
  if (data.placement !== undefined) return data.placement;
  return movementPresent(data) ? undefined : 0;
}

/**
 * BUG.server-object-placement-default-vs-set-description — the placement frame
 * a new object's parts are built at from its CreateObject, for every object
 * (world objects, corpses, doors, portals, missiles, NPCs, the player, held
 * items): createObjectPlacement, else Resting (a desc with Movement keeps the
 * frame InitObjectEnd @ 0x0050ffe0 set). CPartArray::SetPlacementFrame
 * @ 0x005193d0 falls back to frame 0 when the Setup lacks the key, as
 * placementFrameOf does.
 */
export function serverObjectPlacement(data: PlacementSource): number {
  return createObjectPlacement(data) ?? PLACEMENT_RESTING;
}

/**
 * The placement a CreateObject for an object already held at the same
 * instance hands DoParentEvent / HandleReceivedPosition (SmartBox::
 * HandleCreateObject @ 0x00454c80 passes the PhysicsDesc animframe_id raw):
 * the AnimationFrame, else 0. PhysicsDesc::UnPack @ 0x0051ddd0 starts with
 * Destroy @ 0x0051d5d0 (animframe_id = 0) and reads it only without Movement.
 */
export function createObjectAnimFrame(data: PlacementSource): number {
  return movementPresent(data) ? 0 : (data.placement ?? 0);
}

/** The item's visual desc from its CreateObject, or undefined when it carried no setup. */
export function itemVisualDescOf(data: ItemVisualSource): ItemVisualDesc | undefined {
  if (!data.setupId) return undefined;
  return {
    setupId: data.setupId >>> 0,
    objScale: data.objScale || 1,
    translucency: data.translucency || 0,
    physicsState: data.physicsState ?? 0,
    peTableId: data.peTableId ?? 0,
    placement: createObjectPlacement(data),
    basePalette: data.basePalette ?? 0,
    subPalettes: data.subPalettes ?? [],
    textureChanges: data.textureChanges ?? [],
    animPartChanges: data.animPartChanges ?? [],
  };
}

/** A held item's placement: the ParentEvent's, else its CreateObject's (createObjectPlacement), else Resting (InitObjectEnd). */
export function heldItemPlacement(parentEventPlacement: number | undefined, visual: Pick<ItemVisualDesc, 'placement'>): number {
  return parentEventPlacement ?? visual.placement ?? PLACEMENT_RESTING;
}
