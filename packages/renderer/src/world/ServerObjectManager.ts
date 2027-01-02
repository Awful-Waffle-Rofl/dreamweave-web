/**
 * ServerObjectManager — tracks all objects created by the ACE server.
 *
 * Manages the lifecycle: create, update position, update appearance, delete.
 * Each server object has a 3D representation in the scene.
 */

import type { PoseEnds } from '@ac/world-geom';
import { addCreatureObstacles, creatureBlockRadius, blocksLocalPlayer, partArrayCylinder, setupPhysicsSpheres, type CreatureBlocker, type PhysicsSphere } from './CreatureCollision.js';
import { objectModelReach, type ObjectPhysicsModel } from './ObjectCollision.js';
import { DungeonCollision } from './DungeonCollision.js';
import { beyondMove, CrowdShapeLender, floorListAdd, floorListOf, type FloorList, type StandingShapes } from '../dreamweave/world/standingCollision.js';
import { MoveToManager, performServerMovement, type MoveToHost } from '../controllers/MoveToManager.js';
import { landCellAt, MAX_PHYSICS_DISTANCE, RemotePhysicsObject, type PhysPosition, type RemotePhysicsEnv, type SequenceStepInfo, type RemoteTransitionResult } from './RemotePhysics.js';
import {
  remoteBodyShape, remoteCollider, remoteTransition, remoteLandingFloorZ, moverBlockedBy, type CollisionParty, REMOTE_FLOOR_RANGE_MARGIN, REMOTE_TRANSITION_RANGE,
  type RemoteBodyShape, type RemoteTransitionWorld,
} from './RemoteTransition.js';
import { floorObjectRegistrar } from './outdoorGround.js';
import type { MovementCreatureObstacles, SlideState } from '../player/OutdoorMovement.js';
import {
  readyMotion, adjustMotion, applyInterpretedMotion, removeInterpretedMotion, resolveMotion,
  sequencePhysicsFor, adjustedMaxSpeed, maxSpeed, HoldKey, type InterpretedMotion,
  appliedMotion, contactAllowsMove, leaveGroundVelocity,
} from './RemoteMotion.js';
import { identityFrame, type SeqV3 } from '../animation/SequenceFrame.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { ObjectRecordStore, RECORD_NONE, type ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { buildAppearanceOverrides } from '@ac/world-geom/appearance.js';
import type { DoorGeometry, DoorProbe } from '@ac/world-geom/closedDoorGates.js';
import { createObjectAnimFrame, serverObjectPlacement } from '../models/WieldedItemVisual.js';
import {
  createMissileBody, advanceMissile, acQuatToThree, sweepCylinders, sweepSpheres, nearestContact,
  classifyMissileObstacle, applyObstacleKind,
  type MissileBody, type MissileSweep, type MissileContact, type MissileObstacleKind, type V3,
} from './MissilePhysics.js';
import { courseOf, type EnvironmentSweep } from '../dreamweave/world/missileCourse.js';
import type { CreateObjectData, ACPosition, ParsedMovementData, ParsedMoveTo, ParsedTurnTo } from '@ac/network';
import { parseMovementData, PhysicsTimestamp } from '@ac/network';
import { CreatureCorrectionLog } from './CreatureCorrectionLog.js';
import { DW_DIAG_BUILD } from '../dreamweave/diagBuild.js';
import { physicsActive } from '../dreamweave/perf/activityGate.js';
import { missileReachBound } from '../dreamweave/perf/missileReach.js';
import { MissileTargets } from '../dreamweave/perf/missileTargets.js';
import { isSpent, missileStillShows, SpentMissiles } from '../dreamweave/world/spentMissiles.js';
import { animLodDistance, animLodDisplaced, animLodEngaged, animLodMoving, newMoveAnchor, type MoveAnchor, type EngagedSignals, animLodFrozen, animLodStats, ANIM_LOD_ENGAGED_HOLD_S } from '../dreamweave/perf/animLod.js';
import { objectFloodCell } from '../dreamweave/perf/dungeonCellFlood.js';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { SetupModelRenderer } from '../models/SetupModelRenderer.js';
import type { AppearanceManager } from '../models/AppearanceManager.js';
import type { SceneManager } from '../scene/SceneManager.js';
import type { UpdatePositionData, AutonomousPositionData, ObjDescEventData, MovementEventData } from '../network/ServerMessageHandler.js';
import { wavePrefetch } from '../audio/WavePrefetch.js';
import type { TerrainCollision } from '@ac/shared';
import { showableOnRadar } from '../ui/RadarBlips.js';
import { recorderMarks, REC_MARK } from '../dreamweave/perf/frameRecorder.js';
import { PhysicsState, ItemType, MovementType, ObjectDescriptionFlag, isInteriorCellIndex, landblockX, landblockY, PropertyInt, HUGE_QUANTUM, type PlayScript, missileArc, missileArcPoint, DEFAULT_PROJECTILE_RADIUS, boltLaunch } from '@ac/shared';
import { hiddenEdgeScript, PHYSICS_STATE_CTOR_DEFAULT } from '../effects/HiddenStateScripts.js';
import type { LightingLevels } from './SelectionLighting.js';
import type { ObjectLightTint } from '../dreamweave/gfx/lights/spellLightTint.js';
import { PLACEMENT_RESTING, getPartPlacements } from '../models/SetupModelGroup.js';
import { setRecordServerTranslucency, setCopyObjectTranslucency } from '../models/HeldCopyState.js';
import { elidePartsOn } from '../dreamweave/perf/perfSwitch.js';
import { setPartFramePublisher } from '../models/PartRecordLink.js';
import { dropHeldRecordsOf, findHeldCopy, setHeldCopyScale } from '../models/HeldRecords.js';
import { writePartFrames } from './PartFrameWriter.js';
import { HeldCopyPoses, type HeldBase } from './HeldCopyPose.js';
import { RateLimitedWarn } from '../utils/RateLimitedWarn.js';
import { NONVISIBLE_OBJECT_DESTRUCTION_TIME } from './ObjectMaint.js';
import { AnimatedEntity } from '../animation/AnimatedEntity.js';
import { AnimationPlayer } from '../animation/AnimationPlayer.js';
import { Animation } from '@ac/dat-parser/file-types/Animation.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { readDidMapper } from '@ac/dat-parser/file-types/DidMapper.js';
import { AnimationHookType, type AnimationHook, type EtherealHookData } from '@ac/dat-parser/file-types/AnimationHook.js';
import { RemoteSequenceTable } from './RemoteSequenceTable.js';
import { MotionManager } from '../animation/MotionManager.js';
import { MotionCommand, MotionStance, motionCommandFromWireIndex, isSubstateCommand, isActionCommand } from '../animation/MotionCommands.js';

/**
 * Wire index for MotionCommand.Dead. ACE sends and the client receives the
 * low 16 bits of the full motion-command ID; the high bits are the command
 * mask (which the wire format strips). 0x40000011 & 0xFFFF = 0x0011.
 */
const MOTION_DEAD_WIRE_INDEX = MotionCommand.Dead & 0xFFFF;

/**
 * A monster: its death is final (the corpse is a new object), so a movement after its Dead is a leftover and is dropped. ACE sends
 * them: an archer killed while it aims still gets the Reload and Ready its shot had queued (Monster_Missile.cs LaunchMissile). Retail does
 * stand it up; we do not. A player, and an NPC that only plays dead (not attackable), do get up.
 */
function diesForGood(obj: ServerObject | undefined): boolean {
  return !!obj && (obj.itemType & ItemType.Creature) !== 0
    && (obj.objectDescFlags & (ObjectDescriptionFlag.Attackable | ObjectDescriptionFlag.Player)) === ObjectDescriptionFlag.Attackable;
}
/**
 * BUG.remote-creature-obstacle-collision — slack (m) on a remote move's reach when picking the objects
 * that could stop it: an object farther than the move's length + the mover's radius + its own radius
 * + this cannot touch the mover's spheres in this transition (radii are each Setup's bounding radius,
 * which holds every sphere and cylsphere).
 */
const MOVER_OBSTACLE_SLACK = 0.5;
/** objectsNear's grid cell (m). */
const OBJECT_GRID_CELL = 4;
/** BUG.remote-player-slab-fall-through - floorBlockersFor widens the grid query by this (m) for objects wider than the grid's own widening. */
const FLOOR_CANDIDATE_REACH = 8;
/** BUG.remote-player-slab-fall-through - how far above the body's feet (m) a floor object can still matter to its ground query (getBodyFloorHeight reads up to 2 m above the search height, which is the feet plus the step up). */
const FLOOR_ABOVE_FEET = 3;
/**
 * How far an object may have moved since objectsNear's grid was taken this frame and still be found: this much
 * (m), plus OBJECT_GRID_SPEED m/s over the frame. 30 m/s covers an interpolating body, which closes at twice its
 * adjusted max speed (InterpolationManager::adjust_offset @ 00555d30); a placement relists the object.
 */
const OBJECT_GRID_SLACK = 0.5;
const OBJECT_GRID_SPEED = 30;
/** An object wider than this (m) is not binned: objectsNear returns it from every query, so one big object does not widen them all. */
const OBJECT_GRID_LARGE = 4;
/**
 * Below this many objects objectsNear returns them all rather than build its grid. Bench (a frame of moving
 * creatures): under 32 the two are within 0.02 ms; from 64 the grid is ahead once a quarter or more move.
 */
const OBJECT_GRID_MIN_OBJECTS = 32;
/** How long (s) a blip placement that found no valid position stands for the same server spot while nothing was created, deleted or placed. */
const PLACEMENT_MISS_HOLD = 0.1;
/** A world change this far (m) past MAX_PHYSICS_DISTANCE can still touch a blip search (its reach is 4 m). */
const PLACEMENT_CHANGE_SLACK = 8;

/**
 * Wire index for MotionCommand.Ready. ACE's InterpretedMotionState keeps
 * ForwardCommand at Ready (not absent) while a creature is only
 * side-stepping or turning in place — see BUG.sidestep-turn-in-place-never-animates.
 */
const MOTION_READY_WIRE_INDEX = MotionCommand.Ready & 0xFFFF;
/**
 * Forward commands the local CharacterAnimController drives itself from
 * input (and the server merely echoes): Ready, the walk/run/turn/sidestep
 * cycles, falling, and the held poses. Every other non-autonomous forward
 * command the server sends for the player is a one-shot it performed.
 */
const LOCAL_CONTROLLER_OWNED_WIRE_INDICES: ReadonlySet<number> = new Set([
  MotionCommand.Ready, MotionCommand.WalkForward, MotionCommand.WalkBackwards, MotionCommand.RunForward,
  MotionCommand.TurnRight, MotionCommand.TurnLeft, MotionCommand.SideStepRight, MotionCommand.SideStepLeft,
  MotionCommand.Falling, MotionCommand.Crouch, MotionCommand.Sitting, MotionCommand.Sleeping, MotionCommand.Dead,
].map((m) => m & 0xFFFF));

/**
 * Reconstruct a full MotionStance ID from its wire-encoded low-16-bit
 * index. The wire format strips the 0x80000000 stance bit; this helper
 * restores it. E.g. `motionStanceFromIndex(0x3d)` → `0x8000003d` (NonCombat).
 *
 * This mirrors the ACE comment on the MovementEvent wire format:
 *   "Stances reconstruct as 0x80000000 | index."
 */
function motionStanceFromIndex(wireIndex: number): number {
  return (0x80000000 | wireIndex) >>> 0;
}

/** objectsNear's grid: every object by OBJECT_GRID_CELL cell, the wide ones apart; `floor` is derived on demand. */
interface ObstacleGrid {
  cells: Map<number, ServerObject[]>; large: ServerObject[]; frame: number; maxRadius: number; relisted: boolean;
  floor: FloorList | null;
}

/** `large`, then the cells within `r` of (x, z), column by column, written into `out` by index. */
function collectNear(
  cells: ReadonlyMap<number, ServerObject[]>, large: readonly ServerObject[], x: number, z: number, r: number, out: ServerObject[],
): ServerObject[] {
  let n = 0;
  for (const obj of large) out[n++] = obj;
  for (let cx = Math.floor((x - r) / OBJECT_GRID_CELL); cx <= Math.floor((x + r) / OBJECT_GRID_CELL); cx++) {
    for (let cz = Math.floor((z - r) / OBJECT_GRID_CELL); cz <= Math.floor((z + r) / OBJECT_GRID_CELL); cz++) {
      const cell = cells.get(cx * 65536 + cz);
      if (cell) for (const obj of cell) out[n++] = obj;
    }
  }
  if (out.length !== n) out.length = n;
  return out;
}

/**
 * A non-autonomous server forward command for OUR character (the local
 * branch of applyParsedMotion; also replayed by the movement golden tests):
 * a SUBSTATE-class command (a cast gesture, Eat / Drink, Aim / Reload) is
 * held through the player's motion-table state; any other one-shot plays as
 * an action; the server's Ready ends a server substate. Commands the
 * CharacterAnimController owns (Ready / walk / run / turn / sidestep / falling
 * / postures) stay its own.
 */
/** `partFrameEndsOf` for an object with nothing playing. */
const NO_POSE: readonly Frame[] = [];

export function applyServerForwardToLocalPlayer(mm: MotionManager, forwardCmd: number, forwardSpeed: number, fullStanceId: number, sidestepCmd = 0, turnCmd = 0, onActionDone?: () => void): void {
  // CMotionInterp::move_to_interpreted_state @ 005289c0 applies the server's
  // whole interpreted state before its actions: a sidestep or turn the player
  // was doing and the server's state lacks stops first, so the server's swing
  // plays from Ready. With the strafe still the substate there is no link to
  // the action and it was dropped (MOVE.combination-sweep sweep-melee-charge-C:
  // C held through the attack, the swing never played and UseTime took
  // control back at once).
  const ts = mm.motionTableState;
  if (ts) {
    if (!sidestepCmd) ts.stopMotion(MotionCommand.SideStepRight);
    if (!turnCmd) ts.stopMotion(MotionCommand.TurnRight);
  }
  if (forwardCmd > 0 && !LOCAL_CONTROLLER_OWNED_WIRE_INDICES.has(forwardCmd)) {
    const full = motionCommandFromWireIndex(forwardCmd);
    const key = MotionManager.compositeKey(fullStanceId, forwardCmd);
    if (full !== undefined && isSubstateCommand(full)) {
      // Through the player's motion-table state when it has one, so the
      // substate it records (and its sequence velocity) is the server's.
      if (mm.motionTableState) mm.motionTableState.doMotion(full >>> 0, forwardSpeed);
      else mm.setForwardMotion(key, forwardSpeed);
    } else {
      const alreadyPlaying = mm.isPlayingAction && (mm.motion & 0xFFFF) === forwardCmd;
      if (!alreadyPlaying) mm.queueAction(key, forwardSpeed, full !== undefined && isActionCommand(full) ? onActionDone : undefined);
    }
  }
  // The server's Ready that ends such a substate (FinishCast's return to
  // the magic Ready stance, a use motion's Ready) plays its return link.
  // A Ready while the character is in the controller's own substates
  // (Ready / walk / run / turn …) stays the controller's. An absent forward
  // command is Ready (InterpretedMotionState::UnPack @ 0051f400): ACE writes
  // Ready out, but the AC1999 and GDL servers pack it only when it is not
  // Ready, so their reload's Ready left a 1999 bow stuck in Reload.
  if (forwardCmd === MOTION_READY_WIRE_INDEX || forwardCmd === 0) {
    const target = typeof mm.targetSubstate === 'number' ? mm.targetSubstate & 0xFFFF : MOTION_READY_WIRE_INDEX;
    if (!LOCAL_CONTROLLER_OWNED_WIRE_INDICES.has(target)) {
      if (mm.motionTableState) mm.motionTableState.doMotion(MotionCommand.Ready, forwardSpeed, true);
      else mm.setForwardMotion(MotionManager.compositeKey(fullStanceId, forwardCmd), forwardSpeed);
    }
  }
}

/** One creature's animation-LOD state (dreamweave/perf/animLod.ts). */
export interface AnimLodRecord {
  /** Held at its pose: the sequence is not stepped and the part frames are not rewritten. */
  frozen: boolean;
  /** animationTime (s) until which the object counts as engaged. */
  engagedUntil: number;
  /** Where the body stood when it was last seen standing still (animLodDisplaced). */
  anchor: MoveAnchor;
  /** The creature was dead on the last frame it was tested (the death itself is one engaged moment: justDied). */
  deathSeen: boolean;
}

export interface ServerObject {
  guid: number;
  /** The object's Setup has at least one LightInfo (noted at create and on a mesh rebuild; the feed reads it with PhysicsState LightingOn to keep a lit object that is not drawn in its cell, `keepLit`). */
  setupHasLights?: boolean;
  name: string;
  /** CORE.10.e — WeenieHeaderFlag.PluralName from the wire (''/undefined =
   *  not sent). Stack labels (toolbar strip, tooltips) of >=2 use this per
   *  retail GetObjectName(NAME_APPROPRIATE) @ 0058e6e0. */
  pluralName?: string;
  /** WeenieHeaderFlag.MaterialType (absent = none): GetObjectName puts it before the name. */
  materialType?: number;
  weenieClassId: number;
  setupId: number;
  /** PhysicsScriptTable DID from the wire (GAP.13) — PScript resolution root. */
  peTableId?: number;
  iconId: number;
  itemType: number;
  physicsState: number;
  position: ACPosition | null;
  worldX: number;
  worldY: number;
  worldZ: number;
  radarColor: number;
  radarBehavior: number;
  usable: number;        // ItemUseable bits (ACE Usable.cs) — kept for ObjDesc re-dress rebuilds
  /** PublicWeenieDesc._combatUse (WeenieHeaderFlag.CombatUse sbyte; 0 = COMBAT_USE_NONE / not sent).
   *  gmToolbarUI::HandleSelectionChanged @ 004bf380 reads it for the Use button state. */
  combatUse?: number;
  /**
   * BUG.weenie-targettype-discarded — WeenieHeaderFlag.TargetType uint
   * (ACE PropertyInt.TargetType = 94): ItemType bitmask of legal use-with
   * targets when THIS object is the source of a targeted use. Mirrored so
   * ground items (a dropped healing kit examined pre-pickup) keep the gate
   * input across re-dress rebuilds. 0 = no restriction.
   */
  targetType: number;
  /**
   * BUG.distant-use-silent-noop — use-range gate radius from the wire
   * (WeenieHeaderFlag.UseRadius), 0.6 when absent per ACE's universal
   * `UseRadius ?? 0.6f` fallback (Player_Move.cs:59). The approach-then-use
   * walk stops once the player's cylinder distance is inside this.
   */
  useRadius: number;
  /**
   * CORE.10.a — WeenieHeaderFlag.StackSize from the wire (0 = not sent /
   * not a stack). Selecting a world stack of >=2 drives the toolbar's
   * stack-split UI, so the count must survive on the persisted object and
   * track SetStackSize updates.
   */
  stackSize: number;
  /** GAP.world-drag-drop — PublicWeenieDesc._maxStackSize (IsMergeAttemptLegal on a 3D drop). */
  maxStackSize?: number;
  // Appearance data for rebuilding models
  basePalette: number;
  subPalettes: CreateObjectData['subPalettes'];
  textureChanges: CreateObjectData['textureChanges'];
  animPartChanges: CreateObjectData['animPartChanges'];
  // Motion table for animation
  motionTableId: number;
  // Sound table for object-specific sounds (0x20xxxxxx)
  soundTableId: number;
  // ObjectDescriptionFlag bits — per ACE ObjectDescriptionFlag.cs. Carries
  // server-authoritative category bits (Vendor/Door/Corpse/Healer/Portal/
  // LifeStone/Attackable/Openable/Book/Lockpick/...). Preferred over
  // radarColor/name heuristics for context-menu and cursor dispatch.
  objectDescFlags: number;
  /** RECON.object-is-attackable-port — PublicWeenieDesc._pet_owner (0 = no owner). */
  petOwner?: number;
  /**
   * CORE.17.o.b — PublicWeenieDesc._itemsCapacity from the CreateObject
   * wire (WeenieHeaderFlag.ItemsCapacity, a SIGNED byte; 0 when absent).
   * The external-container panel's list is sized from it through retail's
   * ItemList_UpdateContainerListSize rule (see OpenContainerTracker
   * itemListCapacity): >= 0 fixed cells, -1 visible-area padding.
   * Optional only so hand-built ServerObject fixtures stay valid; every
   * createObject() sets it.
   */
  itemsCapacity?: number;
  /**
   * CORE.18.c — PublicWeenieDesc._containersCapacity (WeenieHeaderFlag
   * 0x4, a SIGNED byte; 0 when absent): sizes the open-container strip's
   * nested-container list (m_containerList) by the same rule.
   */
  containersCapacity?: number;
  // Child-of-creature relationship — set when this object is wielded
  // by another creature (e.g. an NPC's sword). 0 = not a child.
  // ACE wire format: WeenieHeaderFlag.Wielder + currentWieldedLocation
  // bits in CreateObjectData. Used by the equipped-item visualization
  // path to attach the item's mesh to the wielder's holdingLocation.
  // wieldedLocation is the EquipMask (e.g. 0x1000000 = Held); the
  // ParentLocation enum mapping is done at attach time.
  wielderId: number;
  wieldedLocation: number;
  /**
   * BUG.clothingpriority-never-lands (supersedes the FAITHFUL.599 stamp) —
   * ClothingPriority from the per-object CreateObject wire field
   * (WeenieHeaderFlag.Priority, ACE WorldObject_Networking.cs:141-142).
   * Drives the retail paperdoll layer-blend order for overlapping equipped
   * surfaces (cloak under armor, etc.). The old FAITHFUL.599 login stamp
   * from PlayerDescription's equipped-item list never landed: equipped-item
   * CreateObjects arrive after PlayerDescription (UIQueue flushes before
   * SmartboxQueue), and the player's own equipment routes to
   * playerState.inventory, not here — so this field is populated by
   * createObject() from CreateObjectData (NPC-wielded items), and the
   * player's own copy lives on InventoryItem.clothingPriority.
   * ClothingTables/CharacterModelBuilder don't yet sort by it
   * (gap-audit equipment-paperdoll item). undefined = flag not sent.
   */
  clothingPriority?: number;
  /** WeenieHeaderFlag.AmmoType (the appraisal's ammunition line). */
  ammoType?: number;
  /**
   * STREAM.rebuild-resets-placement — the placement frame the parts stand at
   * (CPartArray::SetPlacementFrame). Set at create by serverObjectPlacement
   * (BUG.server-object-placement-default-vs-set-description: the AnimationFrame,
   * Default 0 when the desc had neither it nor Movement, Resting with Movement),
   * then by a position's / ParentEvent's placement. The parts keep it across
   * an ObjDesc / streamed rebuild.
   */
  placement?: number;
  /**
   * STREAM.meshless-translucency-lost — the server's Translucency
   * (CPhysicsObj::translucencyOriginal: the CreateObject PhysicsDesc value,
   * then PublicUpdatePropertyFloat Translucency). Kept on the record so parts
   * built later (a streamed Setup that was not resident) take the current
   * value; the live fade on top of it is the record's (liveTranslucency).
   */
  translucency?: number;
  /**
   * FAITHFUL.574 — server-authoritative visual attachment point from
   * `PhysicsDescriptionFlag.Parent` block (see CreateObjectData docs).
   * 0 = none / not present in the CreateObject payload. Stored here
   * so the case-(b) "creature arrives after its wielded item" path
   * in main.ts onObjectCreate can prefer the wire-supplied value
   * over the EquipMask-derived fallback.
   */
  parentLocation: number;
  /**
   * DECOMP.position-interpolation / DECOMP.remote-motion-no-displacement —
   * the object's CPhysicsObj (world/RemotePhysics.ts): where it is (AC
   * axes), its velocity / omega, interpolation and sticky managers, and the
   * update timestamps received positions are gated on. worldX/Y/Z and the
   * mesh follow it every frame. Undefined for an object never placed in the
   * world (a carried / contained / wielded item) and for missiles
   * (MissilePhysics flies those).
   */
  physics?: RemotePhysicsObject;
  /** The motion interpreter's interpreted state (world/RemoteMotion.ts) — full MotionCommand ids. */
  motionState?: InterpretedMotion;
  /**
   * MOVE.observer-strafe-turn - the object's own motion table state, kept between its movement messages
   * (world/RemoteSequenceTable.ts): what its sequence's velocity / omega and substate come from.
   */
  seqTable?: RemoteSequenceTable;
  /** `CMotionInterp::my_run_rate` — set by a MoveTo's RunRate. */
  myRunRate?: number;
  /** The object's MoveToManager (controllers/MoveToManager.ts), made on its first MoveTo / TurnTo. */
  moveTo?: MoveToManager;
  /** dreamweave/perf/animLod.ts: the distance freeze of a creature's animation (absent until its first test). */
  animLod?: AnimLodRecord;
  collisionRadius: number; // from SetupModel.radius (0 = no collision)
  /** The radius the object BLOCKS our character with — its Setup cylspheres/spheres × scale (world/CreatureCollision.ts); 0 = walk-through. */
  blockRadius: number;
  /**
   * BUG.melee-cylinder-distance-ignores-height — from SetupModel.height (0 =
   * unresolved, matching ACE PhysicsObj.GetHeight()'s own 0.0f default when
   * PartArray/Setup hasn't loaded). Feeds the height-aware diffZ term of
   * Physics/Common/Position.cs CylinderDistance via main.ts's
   * getMeleeCylinderDistance call sites.
   */
  collisionHeight: number;
  /**
   * BUG.gdle-walkin-portal-silent — the Setup's Spheres × scale
   * (world/CreatureCollision.ts setupPhysicsSpheres): the shape a server
   * transition collides with for an object with no cylspheres / BSP (a
   * portal), and our own body's shape. The portal telemetry's walk-in test
   * reads it; unset until the Setup loads.
   */
  physicsSpheres?: PhysicsSphere[];
  /**
   * BUG.remote-creature-obstacle-collision — the shape its transitions run with (Setup radius,
   * height, step heights, first two spheres × scale; world/RemoteTransition.ts); null = no spheres
   * (never transitioned), unset until the Setup loads.
   */
  transitionShape?: RemoteBodyShape | null;
  /** dreamweave/world/standingCollision.ts: this object's shapes in world space, kept from move to move (crowdShapes). */
  standing?: StandingShapes;
  /** CPhysicsObj::sliding_normal between its transitions. */
  transitionSlide?: SlideState;
  /**
   * CORE.17.k.b.b.a.g.b - the levels `setLighting` last applied (SelectionLighting's LIGHT_HIGH / LIGHT_LOW constants themselves, compared by reference), undefined = none:
   * the selection override `CPhysicsObj::SetLighting` puts on the object. It is the whole state: acgl2's object feed reads it and draws the object with these as the part
   * luminosity and diffuse (no material is copied or written, C1b-3f-3).
   */
  lightLevels?: LightingLevels;
  /**
   * Cell ID in the low 16 bits of position.landblock. Values 0x0100..0xFFFE
   * are interior EnvCells; 0xFFFF is the outdoor landblock. Tracked so we can
   * cull indoor objects from the outdoor view (fixes NPC-through-walls).
   */
  cellId: number;
  /**
   * BUG.teleport-leaves-stale-objects — the full cell id (0xXXYYcccc) of
   * the object's last server position; 0 / absent = not placed in the world
   * (a carried, contained or wielded item).
   */
  objCellId?: number;
  /**
   * The object's record (world-geom records/objectRecord.ts): pose, scale, cell, drawn and viewer-fade state as acgl2 reads them. Made when the object's Setup id is known
   * (`buildObjectParts`: the object has a model) and given back with the object, whether or not the three mesh was built: `record !== undefined` is what "this object has a model"
   * means, `record.geometry` what "its build produced parts" means (every reader that asked "is there a mesh" asks it: collision, missiles, body sync, melee reach) and `record.drawn`
   * what "it is drawable now" means (a record with no mesh is neither). Written in place by the manager; the acgl2 object feed reads it.
   */
  record?: ObjectRecord;
  /**
   * BUG.teleport-leaves-stale-objects — the object's cell is not loaded
   * (CPhysicsObj::leave_visibility): not drawn, no lights, frozen, queued
   * for destruction (see world/ObjectMaint.ts).
   */
  lostCell?: boolean;
  /**
   * AGENT — where the server last placed the object: its cell and global
   * metres in render axes (worldX/Y/Z's frame), set by every position the
   * object accepted (CreateObject, UpdatePosition, AutonomousPosition,
   * PublicUpdatePosition). The agent's observations read it when the physics
   * body is not being stepped (agent/livePlace.ts).
   */
  serverPlace?: { cell: number; worldX: number; worldY: number; worldZ: number };
  /** AGENT — performance.now() ms when the server last set serverPlace (the agent's "still being placed" test). */
  serverPlaceAt?: number;
  /**
   * The CreateObject this record was made from, and the last position the
   * server sent for it (wire frame + stamps): what {@link ServerObjectManager.takeReleasedRecord}
   * re-makes an object from when the server speaks of it again after
   * ObjectMaint let it go.
   */
  createData?: CreateObjectData;
  lastServerPosition?: { position: ACPosition; positionTs?: number; teleportTs?: number };
  /** AGENT — performance.now() ms when the physics body last moved worldX/Y/Z (syncBodyToMesh). */
  bodySyncedAt?: number;
  /**
   * DECOMP.pickup-event-ignored — the object left the world
   * (`CPhysicsObj::leave_world` @ 005155a0, run by `SmartBox::DoPickupEvent`
   * @ 00452240): it is in no cell, so it is not drawn and does not update.
   * The record stays; a position (CreateObject / UpdatePosition) puts it
   * back, a ParentEvent draws it on its new holder.
   */
  outOfWorld?: boolean;
  /**
   * DECOMP.recreate-teardown — `CPhysicsObj::update_times[INSTANCE_TS]`: the
   * ObjectInstance sequence of the CreateObject that built this object.
   * Undefined when the create carried no timestamps.
   */
  instanceSequence?: number;
  /** `update_times[POSITION_TS]` as DoPickupEvent / DoParentEvent gate it. */
  positionSequence?: number;
  /**
   * DECOMP.interior-objects-culled — the object stands in an env cell that
   * is not drawn this frame (set by updateInteriorVisibility). Retail draws
   * an env cell's objects with the cell (`PView::DrawCells` @ 005a4840 →
   * `DrawObjCell` @ 005a1a40), so an undrawn cell's objects are not drawn.
   */
  _culledByCell?: boolean;
  /**
   * FAITHFUL.581 — Public vital state from `GameMessagePublicUpdateVital`
   * (0x02E8). Tracks Health/Stamina/Mana current + max for any visible
   * object the server actively broadcasts to us (NPCs in combat range,
   * fellowship members, summoned pets). Pre-fix this state was only
   * available via PlayerDescription (self) or the bulk FellowshipFullUpdate
   * (allies, refreshed every few seconds). Now drives target-HP overlays
   * and live fellow vital bars between bulk refreshes.
   *
   * 0 = unknown / not yet broadcast. UI should fall back to the cached
   * percentage from the most recent broadcast in that case.
   */
  healthCurrent: number;
  healthMax: number;
  staminaCurrent: number;
  staminaMax: number;
  manaCurrent: number;
  manaMax: number;
  /** PropertyInt.PlayerKillerStatus mirror — ACE Player_Death.cs:966,971,1018
   *  emits PublicUpdatePropertyInt with this key on PK transitions. Stored
   *  here so observers see the radar/target-frame color flip live, instead
   *  of staying frozen at the value the object had at CreateObject time.
   *  FAITHFUL.344. */
  playerKillerStatus?: number;
  /** FAITHFUL.384 — server-broadcast level for nearby players/creatures.
   *  ACE broadcasts PropertyInt.Level (25) on every level-up, fellowship
   *  member join, and observer-visible recalc. Pre-fix the HUD target
   *  level stayed 0 (selectTarget defaults) for the whole session. */
  level?: number;
  /** FAITHFUL.376 / SWEEP.8 — wire-format DefaultScript override from
   *  PhysicsDesc (PhysicsDescFlag.DefaultScript). This is a PlayScript enum
   *  key (ACE PhysicsDesc.cs:31 `PlayScript DefaultScript`), NOT a raw
   *  PhysicsScript DID — it must be resolved through the object's
   *  PhysicsScriptTable (peTableId, falling back to the SetupModel's
   *  DefaultScriptTable) via selectPhysicsScriptByIntensity, same as ACE
   *  PhysicsObj.cs:3058's `PhysicsScriptTable.GetScript(DefaultScript,
   *  DefaultScriptIntensity)`. 0 = no override (use setup.defaultScript). */
  defaultScriptOverride?: number;
  /** FAITHFUL.376 / SWEEP.8 — intensity threshold used to pick a script
   *  variant out of defaultScriptOverride's PhysicsScriptTable entry list;
   *  see selectPhysicsScriptByIntensity. */
  defaultScriptIntensity?: number;
  /** PropertyInt.UiEffects mirror — ACE ManaStone.cs:56, RecipeManager.cs:737
   *  broadcast this on the magical-glow effect (corpse loot, ground items,
   *  charge-status indicators). FAITHFUL.344. */
  uiEffects?: number;
  /** DreamWeave Enhanced Graphics: UiEffects as CreateObject sent it (elemental weapon lights). */
  wireUiEffects?: number;
  /** PropertyBool.Locked mirror — ACE Chest.cs:251, Door.cs:220,
   *  Lock.cs:275,310 broadcast this on lock-state changes. Used by the
   *  cursor + interaction logic to distinguish a locked door (lock icon)
   *  from an open one (door icon). FAITHFUL.364. */
  isLocked?: boolean;
  /** UiHidden mirror — seeded from CreateObject's ObjectDescriptionFlag
   *  0x80 (ACE WorldObject_Networking.cs:867), live-updated by
   *  PropertyBool.UiHidden broadcasts (ACE Hook.cs:259, house-display-hook
   *  visibility toggles). Retail BF_UI_HIDDEN gates the whole mouse-over
   *  pipeline (RecvNotice_SmartBoxObjectFound @ 004e5ad0 treats the object
   *  as not found) and the radar (gmRadarUI::AddObject @ 004d9a00 refuses
   *  it; GetBlipColor/GetBlipShape bail). FAITHFUL.364 +
   *  BUG.uihidden-never-read. */
  uiHidden?: boolean;
  /** PropertyInt.Value mirror — shipped on CreateObject via
   *  WeenieHeaderFlag.Value (ACE WorldObject_Networking.cs:99-100). 0 when
   *  the flag is not set on the wire. FAITHFUL.541 — without this on
   *  ServerObject, the trade panel's partner-side item rows always
   *  displayed value=0 because the AddToTrade handler fell back to 0
   *  whenever lookup hit ServerObject (vs inventory for own items). */
  value?: number;
  /** EncumbranceVal mirror — shipped on CreateObject via
   *  WeenieHeaderFlag.Burden (ACE WorldObject_Networking.cs:156-157, as
   *  ushort). Per-item weight used for trade-window burden totals + the
   *  inventory burden bar. Same FAITHFUL.541 propagation gap. */
  burden?: number;
  /** BUG.icon-overlay-underlay-dropped — see CreateObjectData.iconOverlayId
   *  doc (packages/network/src/MessageSerializer.ts). 0 = no overlay. */
  iconOverlayId?: number;
  /** BUG.icon-overlay-underlay-dropped — see CreateObjectData.iconUnderlayId
   *  doc. 0 = no underlay. */
  iconUnderlayId?: number;
  /** CORE.17.d — allegiance monarch IID off the CreateObject wire
   *  (WeenieHeaderFlag.Monarch), kept current by PublicUpdateInstanceId
   *  Monarch. Retail radar: ACCWeenieObject::IsAllegianceMember @ 0058c630
   *  draws same-monarch players as the hollow-box blip. 0 = none. */
  monarchGuid?: number;
  /** PublicWeenieDesc hook fields (CreateObjectData.hookType / hookItemTypes /
   *  houseOwnerId): a housing hook's store gate, ItemHolder::CheckHookStatus. */
  hookType?: number;
  hookItemTypes?: number;
  houseOwnerId?: number;
  /** BUG.cooldown-id-duration-discarded — see CreateObjectData.cooldownId
   *  doc. 0 = no use cooldown. */
  cooldownId?: number;
  /** BUG.cooldown-id-duration-discarded — see
   *  CreateObjectData.cooldownDuration doc. 0 = not sent. */
  cooldownDuration?: number;
  /** BUG.structure-maxstructure-discarded — see CreateObjectData.structure
   *  doc. Uses remaining on a limited-use item; kept live by
   *  PublicUpdatePropertyInt Structure broadcasts (ACE Healer.cs:191,
   *  Lock.cs:94, PetDevice.cs:94). */
  structure?: number;
  /** BUG.structure-maxstructure-discarded — see
   *  CreateObjectData.maxStructure doc. 0 = no uses meter. */
  maxStructure?: number;
  /**
   * BUG.setstate-sequence-guard-not-enforced — last-applied SetState
   * `stateSequence` (ushort, FAITHFUL.338), used by setPhysicsState to drop
   * out-of-order SetState packets the same way the retail client's
   * SmartBox::DoSetState (@0x004520d0) does. -1 = unset (no SetState
   * applied yet — the first one is always accepted).
   */
  lastStateSequence: number;
  /**
   * BUG.objdescevent-sequence-not-enforced — last-applied ObjDescEvent
   * `visualDescSequence` (ushort, ACE SequenceManager.cs registers
   * ObjectVisualDesc as a UShortSequence alongside ObjectState), used by
   * updateAppearance to drop out-of-order appearance updates the same way
   * setPhysicsState drops out-of-order SetState packets. -1 = unset (no
   * ObjDescEvent applied yet — the first one is always accepted).
   */
  lastVisualDescSeq: number;
  /**
   * BUG.door-collision-static-pose-no-hold — transient state 0x100
   * CHECK_ETHEREAL: set_ethereal(0) @ 00511c40 found something overlapping
   * the object, so it stayed Ethereal; CPhysicsObj::UpdateObjectInternal
   * @ 005156b0 calls set_ethereal(0) again every frame until it is clear.
   */
  checkEthereal?: boolean;
}

/**
 * Wraparound-aware ushort "is newer" comparison for FAITHFUL.338-style
 * sequence-numbered messages (SetState.stateSequence and similar). Treats
 * the 16-bit sequence space as circular via a half-range gate, so a small
 * forward step across the 0xFFFF→0 wrap still counts as newer, while an
 * equal sequence (a retransmit, not a new update) does not. Matches the
 * decompiled retail client's abs-diff comparison in e.g.
 * SmartBox::DoSetState (@0x004520d0), which resolves to `diff = (newSeq -
 * lastSeq) & 0xFFFF; return diff > 0 && diff < 0x8000` for its
 * `uVar1 < param_3` / `param_3 < uVar1` branch pair.
 */
export function isSequenceNewer(newSeq: number, lastSeq: number): boolean {
  const diff = (newSeq - lastSeq) & 0xffff;
  return diff > 0 && diff < 0x8000;
}

/**
 * The PhysicsState bit that stops an object's OWN parts from being drawn.
 *
 * BUG.physicsstate-nodraw-ignored — NoDraw (0x20) hides the object like the
 * retail client does (CPhysicsObj::set_nodraw @ 0050fca0 ->
 * CPartArray::SetNoDrawInternal @ 00518300). ACE relies on it for empty house
 * hooks with hooks hidden (Hook.cs UpdateHookVisibility -> NoDraw=true +
 * EnqueueBroadcastPhysicsState) and @cloak'd admins (Player_Tracking.cs
 * HandleCloak); both stay alive server-side, so the client must keep the
 * object but stop drawing it.
 *
 * Hidden (0x4000) is NOT in this mask: a Hidden-only object is drawn, frozen
 * (UpdatePositionInternal @ 00512c30 skips its part update and physics step),
 * and only the items it holds are no-drawn (CPhysicsObj::set_hidden @
 * 00514c60): `heldCopyShown` and the object feed's `hiddenHolder`.
 */
export const PHYSICS_NODRAW_MASK = PhysicsState.NoDraw;

/** Why an object left the table (the removal journal, ServerObjectManager.onBulkRemoval). */
export type ObjectRemovalReason =
  | 'server' | 'recreate' | 'maint' | 'clear'
  | 'own-inventory' | 'pickup' | 'wield'
  /** A spent projectile we dropped ahead of the server's delete (dreamweave/world/spentMissiles.ts): not journalled. */
  | 'spent';
/** Removals in one maintenance pass at or above this are reported. */
export const BULK_REMOVAL_REPORT = 5;

/** PositionPack flag IsGrounded (ACE PositionFlags 0x4, retail has_contact). */
const POSITION_FLAG_IS_GROUNDED = 0x4;

/**
 * PropertyDataId (ACE.Entity.Enum.Properties.PropertyDataId) → ServerObject
 * field mapping for live PublicUpdatePropertyDataID broadcasts. Pulled out
 * of the onPublicUpdatePropertyDataID switch in main.ts so it's a plain
 * function the wire handler can delegate to instead of an inline switch.
 */
export function applyPropertyDataIdUpdate(obj: ServerObject, key: number, val: number): void {
  switch (key) {
    case 1: /* PropertyDataId.Setup */
      obj.setupId = val;
      break;
    case 2: /* PropertyDataId.MotionTable */
      obj.motionTableId = val;
      break;
    case 3: /* PropertyDataId.SoundTable */
      obj.soundTableId = val;
      // BUG.remote-anim-sound-hooks — the hook anchor plays from it (the host reads `obj.soundTableId`, no node carries it).
      break;
    case 8: /* PropertyDataId.Icon */
      obj.iconId = val;
      break;
    case 50: /* PropertyDataId.IconOverlay */
      obj.iconOverlayId = val;
      break;
    case 52: /* PropertyDataId.IconUnderlay */
      obj.iconUnderlayId = val;
      break;
  }
}

/** Convert AC landblock position to world coordinates. */
/**
 * ACCWeenieObject::IsStorage @ 0058cbe0's wcid: DBObj::GetDIDByEnum with
 * enum 12 / 0x10000001 through the DAT header's master map (master[12] →
 * a DidMapper, its [0x10000001]). 0 when the DAT has no master map (AC1999).
 */
export function storageWcidOf(db: { masterMapId: number; getFileData(id: number): ArrayBuffer | null | undefined }): number {
  const read = (id: number | undefined) => {
    if (!id) return null;
    try { const d = db.getFileData(id); return d ? readDidMapper(new DatReader(d)) : null; } catch { return null; }
  };
  return read(read(db.masterMapId)?.client.enumToId.get(12))?.client.enumToId.get(0x10000001) ?? 0;
}

function acPositionToWorld(pos: ACPosition): { x: number; y: number; z: number } {
  const lbX = landblockX(pos.landblock);
  const lbY = landblockY(pos.landblock);
  return {
    x: lbX * 192 + pos.x,
    y: pos.z, // AC Z → Three.js Y (height)
    z: lbY * 192 + pos.y, // AC Y → Three.js Z
  };
}

/**
 * FAITHFUL.344 — Route a PublicUpdatePropertyInt broadcast to the mirrored
 * ServerObject fields it affects, so nearby observers see the change live
 * instead of it staying frozen at CreateObject-time values.
 *
 * ACE emit sites for the keys handled here:
 *   PropertyInt.RadarBlipColor     — AdvocateItem.cs:35,44 (admin advocate-item
 *     activate/deactivate flips the radar-dot color).
 *   PropertyInt.PlayerKillerStatus — Player_Death.cs:966,971,1018 (PK
 *     transitions). GAP.64: feeds the examine/assess PK-status row; does NOT
 *     drive radar color (radarColorToTargetType keys off obj.radarColor).
 *   PropertyInt.UiEffects          — ManaStone.cs:56, RecipeManager.cs:737
 *     (magical-glow visual state on items).
 *
 * Extracted out of main.ts's inline onPublicUpdatePropertyInt closure so the
 * routing table is independently testable (was previously covered only by a
 * source-text-regex pin over main.ts).
 */
export function applyPublicUpdatePropertyInt(obj: ServerObject, key: number, value: number): void {
  switch (key) {
    case PropertyInt.RadarBlipColor:
      obj.radarColor = value;
      break;
    case PropertyInt.PlayerKillerStatus:
      obj.playerKillerStatus = value;
      break;
    case PropertyInt.UiEffects:
      obj.uiEffects = value;
      break;
    case PropertyInt.Level:
      obj.level = value;
      break;
    // BUG.structure-maxstructure-discarded — world-visible uses-remaining
    // updates. ACE emit sites: Lock.cs:94 (unlocker), Healer.cs:191
    // (healing kit), PetDevice.cs:94/576 (pet device drain + refill).
    case PropertyInt.Structure:
      obj.structure = value;
      break;
    case PropertyInt.MaxStructure:
      obj.maxStructure = value;
      break;
  }
}

/**
 * FAITHFUL.384 — When a PublicUpdatePropertyInt Level broadcast is for the
 * player's currently-selected target, mirror it into the live HUD target
 * panel too (not just the ServerObject). Pre-fix the HUD target panel
 * captured level=0 at selectTarget time and never refreshed on later
 * level-up broadcasts.
 *
 * Takes only the minimal HUD-target shape (not the full GameUI instance)
 * so this is testable without constructing GameUI's heavy dependency graph.
 */
export function applyPublicUpdatePropertyIntToHudTarget(
  hudTarget: { level: number } | null | undefined,
  currentTargetGuid: number | null,
  guid: number,
  key: number,
  value: number,
): void {
  if (key === PropertyInt.Level && currentTargetGuid === guid && hudTarget) {
    hudTarget.level = value;
  }
}

export class ServerObjectManager {
  private objects = new Map<number, ServerObject>();
  private setupModelRenderer: SetupModelRenderer;
  private appearanceManager: AppearanceManager;
  private playerGuid: number = 0;
  /** Our own character's ObjectDescriptionFlags (PK / PK-Lite bits) from its CreateObject. */
  private localDescFlags = 0;
  /** The local player's own ObjectDescriptionFlag bits (its CreateObject), for ObjectIsAttackable's PK pairing. */
  get playerDescFlags(): number { return this.localDescFlags; }
  /** The player's own CreateObject / UpdateObject flags (main.ts routes 'self' away before createObject). */
  setPlayerDescFlags(flags: number): void { this.localDescFlags = flags >>> 0; }
  /** The player's own PublicWeenieDesc use fields (its CreateObject) — the
   *  toolbar Use button's state when the player selects themself. */
  private localUseDesc = { itemType: 0, usable: 0, combatUse: 0 };
  get playerUseDesc(): { itemType: number; usable: number; combatUse: number } { return this.localUseDesc; }
  setPlayerUseDesc(d: { itemType?: number; usable?: number; combatUse?: number }): void {
    this.localUseDesc = { itemType: d.itemType ?? 0, usable: d.usable ?? 0, combatUse: d.combatUse ?? 0 };
  }
  private portalDb: DatDatabase | null = null;
  private terrainCollision: TerrainCollision | null = null;
  /**
   * BUG.gravity-item-placed-midair — where a Gravity object entering the
   * world comes to rest (outdoorGround.objectLandingZ). Null = no
   * collision world wired (objects stay at the server's frame).
   */
  private objectLandingQuery: NonNullable<RemotePhysicsEnv['landingZ']> | null = null;
  /** The landscape's env cells as remote physics reads them (setSurfaceCells); null = not wired. */
  private surfaceCells: Required<Pick<RemotePhysicsEnv, 'surfaceCellAt' | 'holdsSurfaceCell' | 'surfaceFloorZ'>> | null = null;
  /** Every server object's record by guid (the local player's is the store's `self`). */
  records = new ObjectRecordStore();
  /** AnimatedEntity instances for objects with motion tables (idle animations). */
  private animatedObjects = new Map<number, AnimatedEntity>();
  /** The guids of the objects with ObjectDescriptionFlag.Door (closed-door gate rule): kept so the per-frame door read never walks every object. */
  private readonly doorGuids = new Set<number>();
  /** CMotionInterp::server_action_stamp per object (0 on a new object — the ctor's). */
  private serverActionStamps = new Map<number, number>();
  /** The era's action-stamp test: end of retail's wrap window, or the 1999 client's plain compare (main.ts, eraClientRules). */
  actionStampIsNewer: (stamp: number, last: number) => boolean = isServerActionNewer;
  /**
   * BUG.setup-default-animation-never-played — CPartArray::InitDefaults
   * @ 00518980 (from SetSetupID, for every object): a Setup with a
   * default_anim_id gets a sequence looping it (frames 0..-1 at 30 fps).
   * A motion table, when there is one, replaces it. Missiles included:
   * frost / lightning / force bolts, whirling blades, house signs, flags.
   */
  private defaultAnims = new Map<number, { player: AnimationPlayer; hooked?: boolean }>();
  /**
   * STREAM.cold-creature-never-animates — the latest interpreted motion state
   * (CreateObject Movement blob or MovementEvent) of an object that has no
   * sequence yet because its streamed motion table / animation was not
   * resident. Retail's CMotionInterp holds the state whatever the parts can
   * show; ours is applied when the streamed rebuild brings the sequence up
   * (partsArrived → initStreamedAnimation).
   */
  private pendingMotion = new Map<number, ParsedMovementData>();

  /** The local player's GUID — movement events for this entity skip stance/forward
   *  changes since CharacterAnimController handles those locally. Attack actions
   *  from the server still get processed. */
  private localPlayerGuid: number = 0;
  /**
   * The local player's sequence is advanced by its physics step
   * (CameraController.sequenceStep → player/LocalSequenceStep, retail's
   * UpdatePositionInternal), so updateAnimations must not advance it again.
   */
  localPlayerSequenceStepped = false;
  /**
   * Our character's position (THREE axes: x, z horizontal, y = feet), radius
   * and height — a creature's MoveTo / TurnTo target is usually us.
   */
  localPlayerPosition: (() => {
    x: number; z: number; radius: number; y?: number; height?: number;
    /** The body spheres (radius, centre heights above the feet); absent = the Human default. */
    bodySpheres?: { radius: number; heights: readonly number[] };
  } | null) | null = null;
  /**
   * An object's physics model by Setup / GfxObj id (main.ts objectPhysics) —
   * what set_ethereal(0)'s overlap test (ethereal_check_for_collisions)
   * reads. Null: no test, Ethereal clears at once.
   */
  objectPhysics: ((setupId: number) => ObjectPhysicsModel | null) | null = null;
  /** The scratch collider ethereal_check_for_collisions poses one object in (made on first use). */
  private etherealCheckCollider: DungeonCollision | null = null;
  /**
   * A non-autonomous server MoveTo / TurnTo (MovementType 6–9) for our own
   * character: main.ts runs it on the player's MoveToManager.
   */
  onLocalPlayerMovement: ((movementType: number, move: { moveTo?: ParsedMoveTo; turnTo?: ParsedTurnTo }) => void) | null = null;
  /**
   * Any live non-autonomous movement for our own character (a windup, a
   * gesture, a swing, a server Ready, a MoveTo / TurnTo, a stance change):
   * CPhysics::SetObjectMovement @ 00509690 applies it, and its caller
   * (ACSmartBox::DispatchSmartBoxEvent 0xF74C) then calls cmdinterp
   * LoseControlToServer — main.ts → CameraController.loseControlToServer.
   */
  onLocalPlayerServerMotion: (() => void) | null = null;
  /**
   * MovementManager::unpack_movement @ 00524440 for our own character: every non-autonomous movement first
   * unsticks it (CPhysicsObj::unstick_from_object), and CMotionInterp::MotionDone @ 00527ec0 unsticks it when an
   * Action-class motion (a swing) completes. main.ts: player/LocalSticky.ts.
   */
  onLocalPlayerUnstick: (() => void) | null = null;
  /** unpack_movement case 0: the movement sticks our character to this object (CPhysicsObj::stick_to_object @ 005127e0). */
  onLocalPlayerStick: ((targetGuid: number) => void) | null = null;
  /**
   * Remote objects stick to their swing's target (stickObjectTo). Off unless the edition turns it on: DreamWeave
   * does (main.ts, owner ruling 2026-12-03, PR #166); the upstream edition keeps its old behaviour.
   */
  stickySwings = false;
  /**
   * The style of a non-autonomous movement for our own character
   * (CPhysics::SetObjectMovement @ 00509690 applies it to the player like
   * any object's): the server's stance wins over the one the client guessed
   * from the wielded weapon.
   */
  onLocalPlayerStyle: ((stanceId: number) => void) | null = null;

  /**
   * An animation-frame hook fired on a server object's animation (its
   * CSequence) — main.ts executes the particle hooks on `anchor`, the object's record (C1b-3b: the script player's anchor is the record).
   */
  onAnimationHook: ((guid: number, hook: AnimationHook, anchor: ObjectRecord) => void) | null = null;

  /**
   * CSequence::execute_hooks → CAnimHook::Execute on one object. The physics
   * hooks act on the object's own state here; the rest go to onAnimationHook.
   * EtherealHook::Execute @ 00526bc0 → CPhysicsObj::set_ethereal @ 00511c40:
   * 1 sets ETHEREAL_PS (0x4) in the state, 0 clears it. That is how a door
   * opens for collision when its server only plays the On / Off motion: the
   * AC1999 server (CBaseDoor::OpenDoor) sends no SetState, so the client
   * kept the door solid while the server walked the player through it, then
   * snapped them on (BUG.ac1999-forced-position-snap). ACE also sends
   * SetState, which replaces the whole state as before.
   * BUG.door-collision-static-pose-no-hold: set_ethereal(0) keeps an object
   * that overlaps something Ethereal until it is clear (setEthereal).
   */
  private runObjectHook(guid: number, hook: AnimationHook): void {
    // The record the hook runs on: the local player's own, or the object's (no record = no mesh built: nothing to run the hook on).
    const anchor = guid === this.localPlayerGuid ? this.records.self : this.objects.get(guid)?.record;
    if (anchor === undefined) return;
    if (hook.hookType === AnimationHookType.Ethereal) {
      const obj = this.objects.get(guid);
      if (obj) this.setEthereal(obj, (hook as EtherealHookData).ethereal !== 0);
    }
    this.onAnimationHook?.(guid, hook, anchor);
  }

  /**
   * BUG.door-collision-static-pose-no-hold — CPhysicsObj::set_ethereal
   * @ 00511c40. On: set ETHEREAL_PS (0x4). Off: clear it, then, for an
   * unparented object in a cell, ethereal_check_for_collisions @ 00510a40:
   * if anything overlaps it as it stands it stays Ethereal and sets
   * CHECK_ETHEREAL (0x100), which UpdateObjectInternal @ 005156b0 retries
   * every frame (updateAnimations) — a player standing in a closing door
   * holds it open and can walk out (ACE allow_door_hold, Door.cs:182-207,
   * PhysicsObj.cs:3605). Either way the state reaches the object's physics
   * and its mesh, as setPhysicsState does. Returns false when held.
   */
  private setEthereal(obj: ServerObject, ethereal: boolean): boolean {
    let held = false;
    if (ethereal) {
      obj.physicsState |= PhysicsState.Ethereal;
    } else {
      obj.physicsState &= ~PhysicsState.Ethereal;
      if (!obj.wielderId && obj.physics?.inCell && !obj.lostCell && !obj.outOfWorld && this.etherealCheckForCollisions(obj)) {
        obj.physicsState |= PhysicsState.Ethereal;
        held = true;
      }
    }
    obj.checkEthereal = held;
    obj.physics?.setState(obj.physicsState);
    return !held;
  }

  /**
   * CPhysicsObj::ethereal_check_for_collisions @ 00510a40 → CObjCell::
   * check_collisions @ 0052b7b0 → CPhysicsObj::check_collision @ 00512ed0:
   * does any other unparented, non-Static object around this one overlap it
   * at rest — its body spheres (CPartArray::GetSphere, at most two, × its
   * scale) against this object's shape at its current pose
   * (FindObjCollisions: part BSPs for HasPhysicsBSP, else CylSpheres, else
   * Spheres)? The others are our character (localPlayerPosition) and the
   * creatures within reach.
   */
  private etherealCheckForCollisions(obj: ServerObject): boolean {
    if (!this.objectPhysics || !obj.record?.geometry) return false;
    const collider = (this.etherealCheckCollider ??= new DungeonCollision());
    const keys = addCreatureObstacles(collider, [this.blockerOf(obj)], this.objectPhysics);
    if (keys.length === 0) return false;
    try {
      const reach = 10;
      const me = this.localPlayerPosition?.();
      if (me && Math.hypot(me.x - obj.worldX, me.z - obj.worldZ) < reach) {
        const body = me.bodySpheres ?? {
          radius: DungeonCollision.BODY_SPHERE_RADIUS,
          heights: [DungeonCollision.LOWER_SPHERE_HEIGHT, DungeonCollision.UPPER_SPHERE_HEIGHT],
        };
        const feet = me.y ?? obj.worldY;
        if (collider.spheresOverlap(body.heights.map((h) => ({ x: me.x, y: me.z, z: feet + h, radius: body.radius })))) return true;
      }
      for (const other of this.objects.values()) {
        if (other === obj || !(other.itemType & ItemType.Creature) || other.guid === this.localPlayerGuid) continue;
        if (other.wielderId || !other.physics?.inCell || other.outOfWorld || !other.record?.geometry) continue;
        if (other.physicsState & PhysicsState.Static) continue;
        if (Math.hypot(other.worldX - obj.worldX, other.worldZ - obj.worldZ) >= reach) continue;
        const model = this.objectPhysics(other.setupId);
        if (!model || model.spheres.length === 0) continue;
        const q = other.record!.quat;
        const quat = { w: q[3], x: -q[0], y: -q[2], z: -q[1] };
        const scale = other.record!.objScale || 1;
        const spheres = model.spheres.slice(0, 2).map((sp) => {
          const c = DungeonCollision.composeFrames({ x: other.worldX, y: other.worldZ, z: other.worldY }, quat,
            { x: sp.origin.x * scale, y: sp.origin.y * scale, z: sp.origin.z * scale }, { w: 1, x: 0, y: 0, z: 0 }).origin;
          return { ...c, radius: sp.radius * scale };
        });
        if (collider.spheresOverlap(spheres)) return true;
      }
      return false;
    } finally {
      for (const k of keys) collider.removeKey(k);
    }
  }

  /** The local player's own character, or an object it wields (a worn weapon, shield or held item): the objects that keep the every-frame pose. */
  private isOwnCharacterOrBelongsToIt(obj: Pick<ServerObject, 'guid' | 'wielderId'>): boolean {
    const own = (g: number) => g !== 0 && (g === this.localPlayerGuid || g === this.playerGuid);
    return own(obj.guid) || own(obj.wielderId);
  }

  /** Register an externally-created AnimatedEntity (e.g. the player character). */
  registerAnimatedEntity(guid: number, animated: AnimatedEntity, isLocalPlayer = false): void {
    this.animatedObjects.set(guid, animated);
    // BUG.relog-drops-server-actions: a new sequence is a new object, and its CMotionInterp starts at server_action_stamp 0.
    // Our own guid is never in `objects`, so clear() leaves its stamp, and ACE counts from the start again at every login:
    // after a relog in this page the kept stamp dropped every recall and windup until the new count passed it.
    this.serverActionStamps.delete(guid);
    // The own character poses every frame; anyone else's entity is handed to the 30 Hz path (AnimatedEntity.update).
    animated.everyFrame = isLocalPlayer || this.isOwnCharacterOrBelongsToIt({ guid, wielderId: this.objects.get(guid)?.wielderId ?? 0 });
    if (isLocalPlayer) {
      this.localPlayerGuid = guid;
      // The player's CreateObject came before its sequence existed: its
      // style (a login already in combat mode) is the stance to start in.
      const initial = this.pendingMotion.get(guid);
      if (initial && initial.movementType === 0 && initial.styleIndex > 0) this.onLocalPlayerStyle?.(motionStanceFromIndex(initial.styleIndex));
    }
  }

  /** Look up the AnimatedEntity for a server-tracked object (null if not animated). */
  getAnimated(guid: number): AnimatedEntity | undefined {
    return this.animatedObjects.get(guid);
  }
  /**
   * The object's palette and texture changes in the shape acgl2's `appearance.set` takes (the same conversion three's mesh build uses), or null for none.
   * Called once per acgl2 create, not per frame.
   */
  appearanceOf(obj: Pick<ServerObject, 'basePalette' | 'subPalettes' | 'textureChanges' | 'animPartChanges'>): { perPartTextureOverrides?: Map<number, Map<number, number>>; paletteColors?: number[] } | null {
    const ov = buildAppearanceOverrides(obj, (id) => this.appearanceManager.loadPaletteColors(id));
    if (!ov.perPartTextureOverrides && !ov.paletteColors) return null;
    return { perPartTextureOverrides: ov.perPartTextureOverrides, paletteColors: ov.paletteColors };
  }

  /**
   * The part frames the object's animation player holds now (AC axes, model-local; what `applyPartTransforms` writes onto the part nodes), indexed by Setup
   * part index: the motion table's sequence, else the Setup's DefaultAnimation loop, else null (the parts stand at their placement). The array is the
   * player's own cache, rewritten in place by its next step (or by three's own read): read it, keep it only until the next pose. The acgl2 object feed poses its parts from this instead of re-playing the animation.
   */
  partFramesOf(guid: number): readonly Frame[] | null {
    const a = this.animatedObjects.get(guid);
    if (a) return a.posedFrames();
    const d = this.defaultAnims.get(guid);
    return d ? d.player.getPartTransforms() : null;
  }
  /** DreamWeave perf: the frame arrays `partFramesOf(guid)` lies between, without blending them; both empty for an object drawn at rest. */
  partFrameEndsOf(guid: number, out: PoseEnds): void {
    const a = this.animatedObjects.get(guid);
    if (a) { a.poseEnds(out); return; }
    const d = this.defaultAnims.get(guid);
    if (d) d.player.poseEnds(out);
    else { out.from = NO_POSE; out.to = NO_POSE; }
  }
  /** Objects playing death animation — don't return to idle. */
  private dyingObjects = new Set<number>();
  /**
   * BUG.spell-projectile-physics — every server Missile object, flown
   * locally like retail's CPhysicsObj (MissilePhysics.ts): server velocity
   * and omega, gravity only with the Gravity state bit, AlignPath heading,
   * collision with the world and creatures. AC world axes.
   */
  private projectiles = new Map<number, MissileBody>();
  /** dreamweave/world/spentMissiles.ts: drop a hit projectile that has nothing left to show, ahead of the server's delete. */
  spentMissiles = false;
  /** …the guids dropped and the ones being watched. */
  readonly droppedMissiles = new SpentMissiles(isSequenceNewer);
  /** …wired by main.ts: no script, emitter or queued message of `obj` has anything left. Null: nothing is ever dropped. */
  missileEffectsDone: ((obj: ServerObject, moving: boolean) => boolean) | null = null;
  /**
   * The world a missile collides with (terrain, building/static/cell BSPs,
   * scenery CylSpheres/Spheres), wired by main.ts — AC world axes. Creatures
   * are swept here from the objects map. Null → missiles fly unobstructed.
   */
  missileEnvironmentSweep: EnvironmentSweep | null = null;
  /** dreamweave/world/missileCourse.ts: each flying missile lists what it can meet once, and its sweeps test only that. */
  missileCourse = false;
  /**
   * Sweep a missile's sphere against one non-creature server object's own
   * collision (its Setup's part BSPs / CylSpheres / Spheres at the object's
   * frame and scale) — wired by main.ts. AC world axes. Which objects count,
   * and whether a hit is an object or an environment collision, is decided
   * here (classifyMissileObstacle).
   */
  missileObjectSweep: ((obj: ServerObject, from: V3, to: V3, radius: number) => MissileContact | null) | null = null;
  /**
   * Our character's collision cylinder for missile sweeps — base centre in
   * AC world axes (x east, y north, z = feet), per-heritage Setup radius /
   * height — wired by main.ts (our own CreateObject never reaches the
   * objects map). Null → missiles pass through us until the server says.
   * `physicsRadius`: the first collision sphere's radius (ACE GetPhysicsRadius, 0.48 for a human), which places the
   * server's projectile spawn points; the Setup radius when not given.
   */
  missileLocalPlayer: (() => { x: number; y: number; z: number; radius: number; height: number; physicsRadius?: number } | null) | null = null;
  /**
   * `ACCWeenieObject::DoCollision(AtkCollisionProfile)` @ 0058c3a0 — a
   * ScriptedCollision missile that hits an object plays its PhysicsDesc
   * default script (ACE: PlayScript.ProjectileCollision). main.ts resolves
   * it through the object's PhysicsScriptTable.
   */
  onMissileDefaultScript: ((obj: ServerObject) => void) | null = null;

  constructor(
    setupModelRenderer: SetupModelRenderer,
    appearanceManager: AppearanceManager,
  ) {
    this.setupModelRenderer = setupModelRenderer;
    this.appearanceManager = appearanceManager;
    setPartFramePublisher(this.publishFor);
  }

  /** Set the portal DAT database for animation loading. */
  setPortalDb(db: DatDatabase): void {
    this.portalDb = db;
    this.storageWcid = null;
  }

  /** Set terrain collision for ground-clamping objects. */
  setTerrainCollision(tc: TerrainCollision): void {
    this.terrainCollision = tc;
  }

  /** The house storage chest's wcid (resolved once from the portal DAT; 0 = none / unknown). */
  private storageWcid: number | null = null;

  /**
   * BUG.gravity-item-placed-midair — CPhysicsObj::SetPositionInternal
   * @ 00515bd0 puts a hook, the house storage chest or a corpse in its cell
   * with ForceIntoCell @ 00515660 (weenie vtable +0x74 / +0x78 / +0x7c =
   * ACCWeenieObject::IsHook @ 0058c660 / IsStorage @ 0058cbe0 / IsCorpse
   * @ 0058c8e0), which never runs calc_acceleration: their acceleration
   * stays zero and they never fall, Gravity or not. IsHook: hook type and
   * hook item types both set; IsCorpse: PublicWeenieDesc bit 0x2000;
   * IsStorage: the wcid GetDIDByEnum(0x10000001, 12) names — master map
   * [12] → DidMapper 0x25000015 [0x10000001] = 9687 in the end-of-retail
   * and Dark Majesty DATs (the 400 house storage chests ACE places 0.326 m
   * up, their mesh hanging under the origin).
   */
  private forcedIntoCell(data: CreateObjectData): boolean {
    if ((data.hookType ?? 0) !== 0 && (data.hookItemTypes ?? 0) !== 0) return true;
    if (((data.objectDescFlags ?? 0) & ObjectDescriptionFlag.Corpse) !== 0) return true;
    if (this.storageWcid === null && this.portalDb) this.storageWcid = storageWcidOf(this.portalDb);
    return !!this.storageWcid && data.weenieClassId === this.storageWcid;
  }

  /** Wire the landing query (AC landblock-global x / y / z) a placed Gravity object falls by. */
  setObjectLandingQuery(q: NonNullable<RemotePhysicsEnv['landingZ']> | null): void {
    this.objectLandingQuery = q;
  }

  /** Wire the landscape's env cells (AC landblock-global): a self-moved creature re-finds its cell by them (RemotePhysics.update). */
  setSurfaceCells(q: Required<Pick<RemotePhysicsEnv, 'surfaceCellAt' | 'holdsSurfaceCell' | 'surfaceFloorZ'>> | null): void {
    this.surfaceCells = q;
  }

  setPlayerGuid(guid: number): void {
    this.playerGuid = guid;
  }

  /** The player's own guids (CreateObject's and the animated figure's): never clipped or culled (objectClip.ts). */
  ownGuids(): readonly number[] {
    const a = this.ownGuidList;
    a.length = 0;
    if (this.playerGuid !== 0) a.push(this.playerGuid);
    if (this.localPlayerGuid !== 0) a.push(this.localPlayerGuid);
    return a;
  }
  private readonly ownGuidList: number[] = [];

  /**
   * Optional callback invoked after a ServerObject's mesh is created and
   * added to the scene. Used by the PhysicsScript runtime (FAITHFUL.177) to
   * fire DAT-resident defaultScript playback on world objects (ambient
   * creature/object visual effects). Callback receives the populated
   * ServerObject so it can introspect setupId / position / etc.
   */
  onObjectCreated: ((obj: ServerObject) => void) | null = null;

  /** An object's sequence was built (tryInitAnimation): the edition may configure it (DreamWeave: dreamweave/world/actionRootMotion.ts). */
  onAnimatedObjectReady: ((obj: ServerObject, mm: MotionManager) => void) | null = null;

  /** The colour a white object light takes, per object (DreamWeave: dreamweave/gfx/lights/spellLightTint.ts). null: the dat's. */
  objectLightTint: ((obj: ServerObject) => ObjectLightTint) | null = null;

  /**
   * Optional callback invoked just before a ServerObject's mesh is removed
   * from the scene and disposed (deleteObject/forceDelete). Mirrors
   * onObjectCreated so the PhysicsScript runtime can stop any scripts still
   * running against the about-to-be-disposed mesh (ACE PhysicsObj.cs
   * Destroy() nulls MovementManager/ScriptManager so nothing pending fires
   * against a dead object).
   */
  onObjectDeleted: ((obj: ServerObject) => void) | null = null;

  /**
   * BUG.invented-portal-burst-and-spell-effects — CPhysicsObj::set_hidden @
   * 00514c60: an edge of PhysicsState Hidden (a SetState, or a CreateObject
   * arriving Hidden against the ctor default) plays the object's Hidden /
   * UnHide script (effects/HiddenStateScripts). The owner resolves it through
   * the object's PhysicsScriptTable like any PlayScript.
   */
  onHiddenStateScript: ((guid: number, script: PlayScript.Hidden | PlayScript.UnHide) => void) | null = null;

  /**
   * REND.appearance-rebuild-orphans-emitters - invoked after an appearance update (ObjDescEvent) of an object with parts. Nothing is rebuilt (C1b-3f-5): the object keeps its record, so its
   * scripts and emitters carry on; the owner redraws what shows the old look (an open examination).
   */
  onAppearanceChanged: ((obj: ServerObject) => void) | null = null;

  /**
   * FX.relog-leak - a held copy is about to go back to the pool (its holder was deleted, or its rebuild gave no model): the owner stops the scripts and emitters the copy runs
   * (PhysicsScriptPlayer.stopForAnchor) while the record is still the copy's own.
   */
  onHeldCopyReleased: ((copy: ObjectRecord) => void) | null = null;

  get objectCount(): number {
    return this.objects.size;
  }

  /**
   * DreamWeave perf (closed-door gate rule, world-geom closedDoorGates.ts): every door in the world (ObjectDescriptionFlag.Door, with drawable geometry) as the raw state the door
   * tracker classifies: Ethereal (the bit, or a collision check holding it open), whether its motion table is loaded, whether a motion state is still waiting for the animation,
   * whether a motion is playing or queued or a node is held for a streaming animation, its current substate, and the root's pose (the record's own arrays, no copy). `geometryOf`
   * answers a Setup's box and see-through flag (null: not resident). `out` is refilled in place; its probes are reused, so nothing is allocated per frame once the pool is warm.
   */
  collectDoors(out: DoorProbe[], geometryOf: (setupId: number) => DoorGeometry | null): void {
    let n = 0;
    for (const guid of this.doorGuids) {
      const obj = this.objects.get(guid);
      const rec = obj?.record;
      if (!obj || !rec?.geometry || obj.outOfWorld) continue;
      const mm = this.animatedObjects.get(guid)?.motionManager;
      let live = rec.liveTranslucency > 0; // NaN (none written) is false
      for (let i = 0; i < rec.partCount && !live; i++) if (rec.translucencyQ[i] > 0 || rec.partHidden[i] !== 0) live = true;
      const p = out[n] ?? (out[n] = { guid: 0, ethereal: false, motionKnown: false, pending: false, moving: false, substate: 0, pos: rec.pos, quat: rec.quat, scale: 1, geometry: null, liveSeeThrough: false });
      n++;
      p.guid = guid;
      p.ethereal = (obj.physicsState & PhysicsState.Ethereal) !== 0 || obj.checkEthereal === true;
      p.motionKnown = !!mm && mm.activeMotionTable !== null;
      p.pending = this.pendingMotion.has(guid);
      p.moving = !mm || mm.motionsPending || mm.isHoldingForAnimation || mm.animationMissed;
      p.substate = mm ? mm.stance & 0xffff : 0;
      p.pos = rec.pos; p.quat = rec.quat; p.scale = rec.objScale;
      p.geometry = geometryOf(obj.setupId);
      p.liveSeeThrough = live;
    }
    out.length = n;
  }

  getObject(guid: number): ServerObject | undefined {
    return this.objects.get(guid);
  }

  /**
   * The object's part-array cylinder (CPartArray::GetRadius/GetHeight @
   * 005180a0/005180b0: Setup radius/height × scale) and, for a creature, its
   * cylsphere blocking radius × scale. 0 when the Setup can't load.
   */
  private applyPartArrayCylinder(obj: ServerObject, setupId: number, scale: number): void {
    let setup: ReturnType<SetupModelRenderer['loadSetupModel']> | null = null;
    try { setup = this.setupModelRenderer.loadSetupModel(setupId); } catch { setup = null; }
    const cyl = partArrayCylinder(setup, scale);
    obj.collisionRadius = cyl.radius;
    obj.collisionHeight = cyl.height;
    obj.physicsSpheres = setupPhysicsSpheres(setup, scale);
    obj.transitionShape = remoteBodyShape(setup, scale);
    obj.blockRadius = (obj.itemType & ItemType.Creature) !== 0 ? creatureBlockRadius(setup, scale) : 0;
  }

  /**
   * A live ObjScale change (PublicUpdatePropertyFloat DefaultScale):
   * CPhysicsObj::SetScaleInternal @ 00511bb0 feeds the part array's scale,
   * which GetRadius / GetHeight read — so the cylinder rescales with the mesh.
   */
  setObjectScale(guid: number, scale: number): void {
    const obj = this.objects.get(guid);
    if (!obj || !Number.isFinite(scale) || scale <= 0) return;
    // SetScaleInternal sets the object's m_scale whether or not it has parts
    // yet (STREAM.meshless-translucency-lost: a streamed build takes it).
    if (obj.physics) obj.physics.scale = scale;
    if (!obj.record?.geometry) { if (obj.record !== undefined) obj.record.objScale = scale; return; } // a record with no parts yet takes the scale too: the streamed build starts from it
    // Held items keep their own scale (CPhysicsObj::UpdateChild: frames carry none): their copies are records composed from the holder's pose each frame (HeldCopyPose), so a holder's rescale needs nothing here.
    this.scaleRoot(obj, scale);
    if (!this.projectiles.has(guid)) this.applyPartArrayCylinder(obj, obj.setupId, scale);
  }

  /**
   * FAITHFUL.375 — a live Translucency (PublicUpdatePropertyFloat 76): the
   * server's value becomes the object's translucencyOriginal and its
   * translucency (models/ObjectTranslucency setServerTranslucency). Kept on
   * the record for an object with no parts yet (STREAM.meshless-translucency-
   * lost). Out-of-range values are ignored.
   */
  setServerTranslucency(guid: number, value: number): void {
    const obj = this.objects.get(guid);
    if (!obj || !Number.isFinite(value) || value < 0 || value > 1) return;
    obj.translucency = value;
    if (obj.record?.geometry) setRecordServerTranslucency(obj.record, value, this.isCloaked(obj)); // FAITHFUL.375 / DECOMP.transparent-tween-clobbers: the floor and the live value, then every part, in the record (models/HeldCopyState)
  }

  /** True if this object is playing its death animation or is a corpse — the local
   *  equivalent of ACE's Creature.IsAlive going false (Player_Melee.cs:127). */
  isDying(guid: number): boolean {
    return this.dyingObjects.has(guid);
  }

  getAllObjects(): Map<number, ServerObject> {
    return this.objects;
  }

  /**
   * The objects that may block our character near (wx, wz) — FindObjCollisions'
   * rules (world/CreatureCollision.ts blocksLocalPlayer): ethereal objects
   * don't block, nor do players unless both are PK, both PK-Lite, or either
   * is impenetrable (Free-PK); a HasPhysicsBSP object collides by its part BSPs, any other
   * by its Setup's cylspheres/spheres × scale. RECON.closed-doors-walkthrough:
   * every object in a cell, not only creatures — a closed door or gate is a
   * BSP-only object. Missiles, held/wielded items and contained items (never
   * placed in a cell) are not in the player's way. A dying creature still
   * is (BUG.dying-creature-loses-collision): CPhysicsObj::FindObjCollisions
   * @ 0050f050 has no motion or death test, so it collides until its
   * DeleteObject (ACE Creature_Death.cs sets no Ethereal).
   */
  getBlockersNear(wx: number, wz: number, range: number): CreatureBlocker[] {
    const result: CreatureBlocker[] = [];
    for (const obj of this.objects.values()) if (this.blocksPlayerNear(obj, wx, wz, range)) result.push(this.blockerOf(obj));
    return result;
  }

  /** One object as {@link getBlockersNear} gives it, or null when that would leave it out: the object a landing stands on. */
  getBlocker(guid: number, wx: number, wz: number, range: number): CreatureBlocker | null {
    const obj = this.objects.get(guid);
    return obj && this.blocksPlayerNear(obj, wx, wz, range) ? this.blockerOf(obj) : null;
  }

  /** getBlockersNear's filters, for one object. */
  private blocksPlayerNear(obj: ServerObject, wx: number, wz: number, range: number): boolean {
    if (!obj.record?.geometry || obj.outOfWorld || obj.wielderId || !obj.physics?.inCell) return false;
    if (this.projectiles.has(obj.guid)) return false;
    if ((obj.itemType & ItemType.Creature) && obj.blockRadius <= 0) return false;
    if (!blocksLocalPlayer(obj, this.localDescFlags)) return false;
    const dx = obj.worldX - wx, dz = obj.worldZ - wz;
    return dx * dx + dz * dz <= range * range;
  }

  /**
   * BUG.skyward-summit-fall-through - {@link getBlockersNear} for the floor follow, which keeps only the objects
   * whose PhysicsState carries HasPhysicsBSP (floorObjectRegistrar): a slab, a closed door, a plate. The state is
   * tested before anything else and before the blocker (a quaternion, animation frames) is built, and the
   * candidates come from objectsNear's per-frame grid rather than every object, because the floor follow runs per
   * frame and, for the agent's probe and flight planner, per sub-step of a walk. The same filters and distance test
   * as getBlockersNear otherwise, so the two agree on which objects count.
   */
  getFloorBlockersNear(wx: number, wz: number, range: number): CreatureBlocker[] {
    return this.floorBlockers(wx, wz, range, (obj) => blocksLocalPlayer(obj, this.localDescFlags));
  }

  /**
   * BUG.remote-player-slab-fall-through - {@link getFloorBlockersNear} from a remote mover's side: the objects
   * that can be a floor to `mover` are those that stop it (moverBlockedBy, FindObjCollisions @ 0050f050 from the
   * mover's PhysicsState and description flags, as moverObstacles tests), never the mover itself. blocksLocalPlayer
   * is our character's view of the object and says nothing of another player's (an Ethereal mover passes a
   * slab that is not Static; a player passes a player).
   */
  floorBlockersFor(mover: ServerObject, wx: number, wz: number, range: number, aboveY = Infinity): CreatureBlocker[] {
    const party = { physicsState: mover.physics?.state ?? mover.physicsState, objectDescFlags: mover.objectDescFlags };
    const physics = this.objectPhysics;
    // A remote asks with a tight range (REMOTE_FLOOR_RANGE_MARGIN), so an object counts by its own extent as well:
    // a 6 m slab whose centre is 4 m away is under the body. The extent is the larger of its Setup radius and its
    // part BSPs' reach (objectModelReach) x scale, as getViewerBlockersNear reads it.
    const extent = (obj: ServerObject): number => {
      const model = physics?.(obj.setupId);
      return Math.max(obj.blockRadius, obj.collisionRadius, model ? objectModelReach(model) * (obj.record?.objScale || 1) : 0);
    };
    // `aboveY`: the highest a floor can be to the query (the ground search reads at most a couple of metres above the
    // feet, the landing nothing above where the fall began). An object whose lowest point (its origin less its
    // extent) is above that supplies none, however near: the slabs floating over a walker's head.
    const reachable = (obj: ServerObject): boolean => obj.worldY - extent(obj) <= aboveY;
    return this.floorBlockers(wx, wz, range, (obj) => obj !== mover && moverBlockedBy(party, obj), extent, FLOOR_CANDIDATE_REACH, reachable, this.crowdShapes);
  }

  /**
   * The HasPhysicsBSP objects within `range` (plus `extent(obj)`) of render (x, z) that `accepts`
   * (getFloorBlockersNear, floorBlockersFor). `candidateReach` widens the grid query for objects whose extent
   * exceeds what the grid's own widening covers.
   */
  private floorBlockers(
    wx: number, wz: number, range: number, accepts: (obj: ServerObject) => boolean,
    extent?: (obj: ServerObject) => number, candidateReach = 0, reachable?: (obj: ServerObject) => boolean,
    /** Search only the objects that can supply a floor (crowdShapes). */
    floorOnly = false,
  ): CreatureBlocker[] {
    const result: CreatureBlocker[] = [];
    const near = floorOnly ? this.floorObjectsNear(wx, wz, range + candidateReach) : this.objectsNear(wx, wz, range + candidateReach);
    for (const obj of near) {
      if ((obj.physicsState & PhysicsState.HasPhysicsBSP) === 0) continue;
      if (!obj.record?.geometry || obj.outOfWorld || obj.wielderId || !obj.physics?.inCell) continue;
      if (this.projectiles.has(obj.guid)) continue;
      if ((obj.itemType & ItemType.Creature) && obj.blockRadius <= 0) continue;
      if (!accepts(obj)) continue;
      const dx = obj.worldX - wx, dz = obj.worldZ - wz;
      const r = range + (extent ? extent(obj) : 0);
      if (dx * dx + dz * dz > r * r) continue;
      if (reachable && !reachable(obj)) continue;
      result.push(this.blockerOf(obj));
    }
    return result;
  }

  /**
   * BUG.remote-player-slab-fall-through - the registrar of the floor objects for `mover`'s ground queries
   * (floorObjectRegistrar over floorBlockersFor), null when no object shapes are wired.
   */
  private floorObjectsFor(mover: ServerObject, feetZ: number): MovementCreatureObstacles | null {
    const physics = this.objectPhysics;
    const aboveY = feetZ + FLOOR_ABOVE_FEET;
    return physics ? floorObjectRegistrar((x, z, range) => this.floorBlockersFor(mover, x, z, range, aboveY), physics) : null;
  }

  /**
   * BUG.camera-through-server-objects - the objects the third-person viewer sphere meets, posed for
   * collision (scene/ViewerObjectSweep.ts). CPhysicsObj::FindObjCollisions @ 0050f050 returns OK before
   * any shape test when the mover's object_info has IsViewer (0x4, set by SmartBox::update_viewer
   * @ 00453ce0) and the collidee's weenie vslot 0x2c is true (ACE PhysicsObj.cs:402: `IsViewer &&
   * IsCreature()`): creatures and players never block the camera. An Ethereal collidee is recorded
   * as OK, never an obstruction. Everything else blocks - doors, gates, chests, statues, signs, and
   * a non-ethereal missile in flight (the viewer does not set IgnoreCreatures 0x400, so missiles
   * are not exempted; ACE sends 360-spread projectiles as Ethereal for this reason), unlike
   * {@link getBlockersNear}, which skips projectiles and lets creatures block the player.
   * `reach` bounds the candidate search around (wx, wz); only objects whose reach (the larger of their
   * Setup radius and objectModelReach, the extent of their part BSPs / shapes, x scale) plus the 0.3 m
   * viewer sphere touches the boom's ground segment (wx, wz) -> (endX, endZ) are kept (of the point
   * (wx, wz) when the end is omitted or the boom is vertical). Far objects cost no allocation.
   * `out` is cleared and filled.
   */
  getViewerBlockersNear(
    wx: number, wz: number, reach: number, out: CreatureBlocker[] = [], endX = wx, endZ = wz,
  ): CreatureBlocker[] {
    out.length = 0;
    const sx = endX - wx, sz = endZ - wz;
    const segLen2 = sx * sx + sz * sz;
    const hasSegment = segLen2 > 1e-8;
    for (const obj of this.objectsNear(wx, wz, reach)) {
      // A missile in flight carries no RemotePhysicsObject (createObject builds it for the rest): its body is the physics.
      if (!obj.record?.geometry || obj.outOfWorld || obj.wielderId || (!obj.physics?.inCell && !this.projectiles.has(obj.guid))) continue;
      if (obj.itemType & ItemType.Creature) continue;
      if (obj.objectDescFlags & ObjectDescriptionFlag.Player) continue;
      if (obj.physicsState & PhysicsState.Ethereal) continue;
      const model = this.objectPhysics?.(obj.setupId);
      const modelReach = model ? objectModelReach(model) * (obj.record!.objScale || 1) : 0;
      const near = Math.max(obj.blockRadius, obj.collisionRadius, modelReach) + DungeonCollision.VIEWER_SPHERE_RADIUS + ServerObjectManager.VIEWER_OBJECT_MARGIN;
      let dx = obj.worldX - wx, dz = obj.worldZ - wz;
      if (hasSegment) {
        const u = Math.min(1, Math.max(0, (dx * sx + dz * sz) / segLen2));
        dx -= sx * u; dz -= sz * u;
      }
      if (dx * dx + dz * dz > near * near) continue;
      out.push(this.blockerOf(obj));
    }
    return out;
  }

  /** Slack (m) on getViewerBlockersNear's ground-segment cull, past the object's reach and the viewer sphere. */
  private static readonly VIEWER_OBJECT_MARGIN = 0.5;

  /**
   * An object posed for collision: its frame, scale and state, and — for a
   * HasPhysicsBSP object with a sequence — each part's frame at the current
   * animation frame (CreatureBlocker.partFrames; CPartArray::UpdateParts
   * @ 005190f0), so an open door collides as its open leaf.
   */
  private blockerOf(obj: ServerObject): CreatureBlocker {
    // THREE mesh quaternion (x, y, z, w) = AC (−x, −z, −y, w).
    const q = obj.record?.quat;
    const blocker: CreatureBlocker = {
      guid: obj.guid, worldX: obj.worldX, worldY: obj.worldY, worldZ: obj.worldZ,
      collisionRadius: obj.blockRadius, setupId: obj.setupId,
      quat: q ? { w: q[3], x: -q[0], y: -q[2], z: -q[1] } : { w: 1, x: 0, y: 0, z: 0 },
      scale: obj.record?.objScale || 1,
      physicsState: obj.physicsState,
    };
    if (obj.physicsState & PhysicsState.HasPhysicsBSP) {
      // The retail keyframe, not the drawn (blended) pose: the blocker is physics and keeps the array.
      const frames = this.animatedObjects.get(obj.guid)?.motionManager.getKeyframeTransforms()
        ?? this.defaultAnims.get(obj.guid)?.player.getKeyframeTransforms();
      if (frames && frames.length > 0) blocker.partFrames = frames;
    }
    return blocker;
  }

  /**
   * Create a server object from CreateObject data. Returns the object if model was built.
   *
   * DECOMP.recreate-teardown — `SmartBox::HandleCreateObject` @ 00454c80 for
   * a guid it already holds compares the wire INSTANCE_TS with the held
   * object's: an older instance is dropped (NETBLOB_OLD_INSTANCE), the SAME
   * instance updates the object in place (updateInPlace), and only a newer
   * instance — or an UpdateObject (`isUpdate`, `HandleUpdateObject` @
   * 00455580 passes is_update=1) — destroys it and builds a new one.
   */
  createObject(data: CreateObjectData, isUpdate = false): ServerObject | null {
    // Skip our own player — handled separately (its PK flags decide who blocks us)
    if (data.guid === this.playerGuid) { this.localDescFlags = data.objectDescFlags ?? 0; this.setPlayerUseDesc(data); return null; }

    const held = this.objects.get(data.guid);
    if (held) {
      const instance = data.timestamps?.[PhysicsTimestamp.Instance];
      if (!isUpdate && instance !== undefined && held.instanceSequence !== undefined
        && !isSequenceNewer(instance, held.instanceSequence)) {
        if (instance !== held.instanceSequence) return held; // NETBLOB_OLD_INSTANCE
        this.updateInPlace(held, data);
        return held;
      }
      this.deleteObject(data.guid, 'recreate');
    }
    this.droppedMissiles.forget(data.guid);

    const obj: ServerObject = {
      guid: data.guid,
      name: data.name,
      pluralName: data.pluralName || '',
      materialType: data.materialType || undefined,
      weenieClassId: data.weenieClassId,
      setupId: data.setupId,
      peTableId: data.peTableId,
      iconId: data.iconId,
      itemType: data.itemType,
      wireUiEffects: data.uiEffects || undefined, // DreamWeave Enhanced Graphics (weapon lights)
      physicsState: data.physicsState,
      position: data.position,
      worldX: 0,
      worldY: 0,
      worldZ: 0,
      radarColor: data.radarColor,
      radarBehavior: data.radarBehavior,
      usable: data.usable,
      combatUse: data.combatUse ?? 0,
      targetType: data.targetType ?? 0,
      useRadius: data.useRadius ?? 0.6,
      stackSize: data.stackSize || 0,
      maxStackSize: data.maxStackSize || 0,
      basePalette: data.basePalette,
      subPalettes: data.subPalettes,
      textureChanges: data.textureChanges,
      animPartChanges: data.animPartChanges,
      motionTableId: data.motionTableId || 0,
      soundTableId: data.soundTableId || 0,
      defaultScriptOverride: data.defaultScript || 0,
      defaultScriptIntensity: data.defaultScriptIntensity ?? 0,
      objectDescFlags: data.objectDescFlags || 0,
      petOwner: data.petOwner ?? 0,
      itemsCapacity: data.itemsCapacity ?? 0,
      containersCapacity: data.containersCapacity ?? 0,
      // BUG.uihidden-never-read — seed the mirror from the CreateObject
      // ObjectDescriptionFlag bits (ACE WorldObject_Networking.cs:867
      // UpdateObjectDescriptionFlag(UiHidden, UiHidden)); live PropertyBool
      // broadcasts (Hook.cs) update it afterwards.
      uiHidden: ((data.objectDescFlags || 0) & ObjectDescriptionFlag.UiHidden) !== 0,
      wielderId: data.wielderId || 0,
      wieldedLocation: data.currentWieldedLocation || 0,
      // BUG.clothingpriority-never-lands — per-object wire value (see the
      // field docblock); undefined when WeenieHeaderFlag.Priority absent.
      clothingPriority: data.clothingPriority,
      ammoType: data.ammoType,
      placement: serverObjectPlacement(data),
      translucency: data.translucency ?? 0,
      parentLocation: data.parentLocation || 0,
      collisionRadius: 0,
      blockRadius: 0,
      collisionHeight: 0,
      cellId: data.position ? (data.position.landblock & 0xFFFF) : 0xFFFF,
      // A held child has no cell of its own here: retail puts it in its holder's
      // cell (CPhysicsObj::set_parent @ 00515a90 -> change_cell(parent->cell) ->
      // enter_cell @ 00510ed0), and we keep no per-child cell, so 0 means "the
      // holder's". ACE's create for a held item carries a snapshot of the
      // holder's position at that moment, which goes stale as the holder moves.
      objCellId: data.position && !data.physicsParentId ? (data.position.landblock >>> 0) : 0,
      // FAITHFUL.581 — public vital state, 0 until first PublicUpdateVital
      // broadcast for this guid.
      healthCurrent: 0, healthMax: 0,
      staminaCurrent: 0, staminaMax: 0,
      manaCurrent: 0, manaMax: 0,
      // FAITHFUL.541 — propagate value + burden from CreateObject wire so the
      // trade panel can render partner-side items with accurate columns
      // (pre-fix the value/burden columns always showed 0 for items not in
      // the local player's inventory).
      value: data.value || 0,
      burden: data.burden || 0,
      iconOverlayId: data.iconOverlayId || 0,
      iconUnderlayId: data.iconUnderlayId || 0,
      monarchGuid: data.monarchGuid || 0,
      hookType: data.hookType || 0,
      hookItemTypes: data.hookItemTypes || 0,
      houseOwnerId: data.houseOwnerId || 0,
      cooldownId: data.cooldownId || 0,
      cooldownDuration: data.cooldownDuration || 0,
      // BUG.structure-maxstructure-discarded — uses-remaining bar inputs.
      structure: data.structure || 0,
      maxStructure: data.maxStructure || 0,
      // CPhysicsObj::set_description copies the PhysicsDesc timestamps into
      // update_times[]: later events gate against the create's values.
      lastStateSequence: data.timestamps?.[PhysicsTimestamp.State] ?? -1,
      lastVisualDescSeq: data.timestamps?.[PhysicsTimestamp.ObjDesc] ?? -1,
      instanceSequence: data.timestamps?.[PhysicsTimestamp.Instance],
      positionSequence: data.timestamps?.[PhysicsTimestamp.Position],
      // HandleCreateObject enters a parented object into no cell (only a
      // parentless one with a position gets enter_world): it draws as its
      // holder's attachment, never as a mesh of its own. ACE's create for an
      // item wielded in view carries the Parent block AND a position
      // (BUG.wielded-item-left-behind-on-teleport: the stone drew at the
      // wielder's feet as well as in hand, and stayed when they portaled).
      // A parentless object with no position (cell 0) enters no cell either.
      outOfWorld: !!data.physicsParentId || !data.position || data.position.landblock === 0,
      createData: data,
    };
    this.maintReleased.delete(data.guid >>> 0);

    // Check if this is a missile/projectile
    const isMissile = !!(data.physicsState & PhysicsState.Missile);

    // Compute world position
    if (data.position) {
      // DECOMP.invented-terrain-snap — the server's Z as sent: retail
      // `CPhysicsObj::enter_world` places the object at its Position; the
      // old 5 m snap-to-terrain pulled objects on bridges, docks and stairs
      // into the ground.
      const wp = acPositionToWorld(data.position);
      obj.worldX = wp.x;
      obj.worldY = wp.y;
      obj.worldZ = wp.z;
      obj.serverPlace = { cell: data.position.landblock >>> 0, worldX: wp.x, worldY: wp.y, worldZ: wp.z };
      obj.serverPlaceAt = performance.now();
    }
    // The object's physics: its CreateObject position, velocity, omega and
    // update timestamps (CPhysicsObj::set_description / makeObject).
    if (!isMissile) {
      const ts = data.timestamps;
      obj.physics = new RemotePhysicsObject({
        position: data.position ? {
          cell: data.position.landblock >>> 0,
          pos: { x: obj.worldX, y: obj.worldZ, z: obj.worldY },
          orient: { w: data.position.rw, x: data.position.rx, y: data.position.ry, z: data.position.rz },
        } : null,
        state: data.physicsState,
        stamps: ts ? { position: ts[0], vector: ts[3], teleport: ts[4] } : undefined,
        velocity: { x: data.velocityX || 0, y: data.velocityY || 0, z: data.velocityZ || 0 },
        omega: { x: data.omegaX ?? 0, y: data.omegaY ?? 0, z: data.omegaZ ?? 0 },
        scale: data.objScale || 1,
      });
      obj.motionState = readyMotion();
      obj.myRunRate = 1;
      this.bindPhysics(obj);
      // BUG.gravity-item-placed-midair — SmartBox::HandleCreateObject calls
      // CPhysicsObj::enter_world for a parentless object with a cell: a
      // Gravity item the server sends over a surface (the Academy's
      // Application Form at z 1.5 over a 0.92 m desk) falls onto it
      // (RemotePhysicsObject.enterWorld). Creatures are left to the server's
      // position stream (their heights come with contact every update).
      if (!obj.outOfWorld && data.setupId && (data.itemType & ItemType.Creature) === 0 && !this.forcedIntoCell(data)) {
        const setupId = data.setupId;
        obj.physics.enterWorld(() => {
          let setup: ReturnType<SetupModelRenderer['loadSetupModel']> | null = null;
          try { setup = this.setupModelRenderer.loadSetupModel(setupId); } catch { setup = null; }
          return setup ? { spheres: setup.spheres ?? [], stepDownHeight: setup.stepDownHeight ?? 0 } : null;
        });
      }
    }

    this.buildObjectParts(obj, data, isMissile);

    this.objects.set(data.guid, obj);
    if ((obj.objectDescFlags & ObjectDescriptionFlag.Door) !== 0) this.doorGuids.add(data.guid);
    this.noteObjectWorldChange(obj.worldX, obj.worldZ);

    // BUG.createobject-movement-placement-skipped — apply the object's
    // authoritative initial motion state from the PhysicsDesc Movement blob
    // (ACE SerializePhysicsData writes CurrentMotionState there). Corpses
    // carry MotionCommand.Dead (Corpse.cs:58), doors On/Off (Door.cs
    // motionOpen/motionClosed), so already-open doors and lying corpses
    // render correctly on first sight — this replaces the old "Corpse of "
    // name-prefix hack, which could never cover doors/chests/posed
    // creatures. Runs after objects.set so the death branch's collision
    // zeroing sees the registered object.
    if (!isMissile && data.initialMotion) {
      const animated = this.animatedObjects.get(data.guid);
      if (animated) {
        this.applyParsedMotion(data.guid, animated, data.initialMotion);
        // CPhysicsObj::enter_world (SmartBox::HandleCreateObject, for a
        // parentless object with a cell) removes the link animations the
        // state just queued: the object appears already in its final pose.
        if (!data.wielderId) animated.motionManager.removeAllLinkAnimations();
      } else {
        // STREAM.cold-creature-never-animates — no sequence yet (a streamed
        // motion table / animation is not resident): the state waits for it.
        this.pendingMotion.set(data.guid, data.initialMotion);
      }
    }

    if (obj.record?.geometry && this.onObjectCreated) {
      try { this.onObjectCreated(obj); } catch { /* never let the callback block object spawn */ }
    }
    const hiddenScript = hiddenEdgeScript(PHYSICS_STATE_CTOR_DEFAULT, obj.physicsState);
    if (hiddenScript !== null && this.onHiddenStateScript) {
      try { this.onHiddenStateScript(obj.guid, hiddenScript); } catch { /* never block object spawn */ }
    }
    return obj;
  }

  /** The root's place, in the renderer's Y-up axes: the record's, which is what acgl2 draws and every reader follows (C1b-3f-5: there is no scene node to mirror it to). */
  private placeRoot(obj: ServerObject, x: number, y: number, z: number): void {
    const r = obj.record;
    if (r !== undefined) { r.pos[0] = x; r.pos[1] = y; r.pos[2] = z; }
  }

  /** The root's rotation (three's x, y, z, w): see {@link placeRoot}. */
  private turnRoot(obj: ServerObject, qx: number, qy: number, qz: number, qw: number): void {
    const r = obj.record;
    if (r !== undefined) { const q = r.quat; q[0] = qx; q[1] = qy; q[2] = qz; q[3] = qw; }
  }

  /** The root's ObjScale: see {@link placeRoot}. */
  private scaleRoot(obj: ServerObject, scale: number): void {
    if (obj.record !== undefined) obj.record.objScale = scale;
  }

  /**
   * An object whose Setup is not resident (or has no parts) keeps its record but has no parts (a streamed arrival builds them again for the record it holds, `partsArrived`). The object
   * feed gates on the record, so the record says "not drawn" until the parts are filed again (`buildObjectParts` sets `drawn`, `applyVisibility` the rest): a Hidden record is drawn frozen, so `hidden` goes too.
   */
  private markPartless(rec: ObjectRecord): void {
    rec.drawn = false; rec.hidden = false; rec.geometry = false;
    // The parts are gone, and their state with them (a build starts from the server's value again: buildObjectParts applies the PhysicsDesc Translucency).
    rec.clearParts(); rec.liveTranslucency = RECORD_NONE; rec.translucencyOriginal = 0;
  }

  /**
   * The record of `guid` when its build produced drawable parts (`geometry`), else undefined: what "this object has a mesh" asked of the manager's callers before the record
   * existed without one (melee reach to a target, the cylinder the player measures to).
   */
  geometryRecordOf(guid: number): ObjectRecord | undefined {
    const r = this.objects.get(guid)?.record;
    return r !== undefined && r.geometry ? r : undefined;
  }

  /**
   * The Setup's part indices at the object's placement (`[]` when every part is elided under `?elideparts=`), or null when the Setup is not resident or has no parts. Three-free: what the object has is its Setup's parts, and acgl2
   * draws each one when its GfxObj is resident (a part it cannot draw is absent that frame). An ObjDesc's part changes swap a part's GfxObj, never the part indices.
   */
  private livePartIndices(setupId: number, placement: number, animPartChanges: CreateObjectData['animPartChanges']): number[] | null {
    let setup: ReturnType<SetupModelRenderer['loadSetupModel']> | null = null;
    try { setup = this.setupModelRenderer.loadSetupModel(setupId); } catch { setup = null; }
    if (!setup || setup.parts.length === 0) return null;
    // `?elideparts=`: the parts that can never draw are not live on the record, as the node build left them dormant (the renderer decides: it holds the degrade system).
    const smr = this.setupModelRenderer as Partial<Pick<SetupModelRenderer, 'livePartIndices'>>;
    if (typeof smr.livePartIndices === 'function' && elidePartsOn()) {
      const partChanges = new Map<number, number>();
      for (const ap of animPartChanges) partChanges.set(ap.partIndex, ap.partId);
      const idx = smr.livePartIndices.call(this.setupModelRenderer, setupId, placement, partChanges, true);
      // `[]` is a resident Setup whose every part is elided: the object still has a model (the node build made its group and the record is `geometry`, collidable, targetable, creation hooks run), it just has nothing live. Only a Setup that is not resident (or has no parts) answers null.
      return idx;
    }
    const out: number[] = [];
    for (const p of getPartPlacements(setup, placement)) out.push(p.partIndex);
    return out;
  }

  /**
   * The object's parts (CPhysicsObj::SetSetupID, CPartArray): its record's part slots at the object's position, lights, visibility, translucency, animation and
   * part-array cylinder, and a missile's local flight. Shared by createObject and the streamed arrival of the Setup of an object whose first build found it absent
   * (`partsArrived`), which builds the parts for the object it already holds.
   */
  private buildObjectParts(obj: ServerObject, data: CreateObjectData, isMissile: boolean): void {
    // The object has a model when it has a Setup id (CPhysicsObj::SetSetupID): its record is acquired here (C1b-3a-1). Every reader that asks "does this object exist and can it be
    // drawn" asks the record. A Setup that is not resident leaves the record not drawn (`markPartless`) until the streamed arrival builds the parts for the record it holds (`partsArrived`).
    if (data.setupId) {
      const rec = this.records.acquire(data.guid);
      obj.record = rec;
      rec.cellId = (obj.objCellId ?? 0) | 0;
      this.markPartless(rec);
      // The pose the object stands in, written whether or not a mesh follows (a pooled or kept record starts from the object's own place, rotation and scale, never the last holder's).
      this.placeRoot(obj, obj.worldX, obj.worldY, obj.worldZ);
      if (data.position) this.turnRoot(obj, -data.position.rx, -data.position.rz, -data.position.ry, data.position.rw); // no position: the record keeps its heading (identity from the pool; a kept record's own on a streamed rebuild)
      // FAITHFUL.374 — Apply ObjScale from the PhysicsDesc. Pre-fix every mesh rendered at scale 1.0 because the parser discarded the float; mob "tier"/growth/polymorph visuals were lost.
      this.scaleRoot(obj, data.objScale && data.objScale !== 1.0 ? data.objScale : 1);
      let parts: number[] | null = null;
      try {
        parts = this.livePartIndices(data.setupId, serverObjectPlacement(data), data.animPartChanges);
      } catch (err) {
        console.warn(`[AC] Failed to resolve the parts for guid=0x${data.guid.toString(16)} setupId=0x${data.setupId.toString(16)}:`, err);
        parts = null;
      }
      this.syncCellLighting(obj);

      if (parts !== null) {
        rec.geometry = true; // the Setup has parts: every reader that asked "is there a mesh" (blockers, missiles, body sync, melee reach) asks this now
        rec.drawn = true; // a new object is drawn until the frame's applyVisibility says otherwise
        rec.setLiveParts(parts); // the part slots exist from here on (the part writers and acgl2 read them); a part's state is the record's, so it outlives any change of look
        // BUG.remote-anim-sound-hooks — the object's sound table is its wire stable_id (CPhysicsObj::set_description @ 00514f40; 0 = none): the SoundTable hooks its animations /
        // scripts fire play from `obj.soundTableId` (the host's anchor lookup), CPhysicsPart::SetTranslucency @ 0050e670 reads the owner's state (Cloaked) from `obj.physicsState`.

        // BUG.server-object-setup-lights: the Setup's LightInfos are built by acgl2 from the object (the feed passes the PhysicsState), the host only notes whether it has any.
        this.noteSetupLights(obj);

        // FAITHFUL.375 — Apply Translucency from the PhysicsDesc.
        // Pre-fix every mesh rendered fully opaque even when the
        // server sent translucency=1.0 (ghost creatures, fading
        // lifestone, dispelled summons). Each material's opacity =
        // 1 - translucency.
        if (data.translucency > 0) {
          setRecordServerTranslucency(rec, data.translucency, this.isCloaked(obj));
        }

        // BUG.physicsstate-nodraw-ignored — an object can arrive with
        // Hidden/NoDraw already set in its CreateObject physicsState (e.g.
        // an empty house hook with hooks hidden). Apply the hide mask at
        // build time so it never flashes visible for the frame before
        // updateInteriorVisibility next runs.
        this.applyVisibility(obj);

        // Initialize idle animation if the model has a motion table (skip for missiles)
        if (!isMissile) {
          this.tryInitAnimation(obj);
        }
        // …else the Setup's DefaultAnimation loops (missiles too).
        if (!this.animatedObjects.has(obj.guid)) this.tryInitDefaultAnimation(obj);

        // SWEEP1006B.world-objects.remote-objects-radius-height-are — every
        // object with a part array (chests, doors, corpses, portals,
        // lifestones as well as creatures) has the bounding cylinder retail's
        // MoveToObject / melee / range checks measure from:
        // CPartArray::GetRadius/GetHeight = Setup radius/height × ObjScale; 0
        // when the Setup can't load (CPhysicsObj::GetRadius with no part
        // array). Only creatures get the cylsphere blocking radius.
        if (!isMissile) {
          this.applyPartArrayCylinder(obj, data.setupId, data.objScale || 1);
        }
      }
    }

    // BUG.spell-projectile-physics — every Missile is flown locally from its
    // CreateObject physics (CPhysicsObj::set_description: velocity, omega,
    // elasticity, state), including a zero-velocity one: the server's
    // SetState / VectorUpdate / DeleteObject drive what happens next.
    if (isMissile && obj.record?.geometry) {
      const p = data.position;
      let radius = 0;
      try {
        const setup = this.setupModelRenderer.loadSetupModel(data.setupId);
        radius = (setup?.spheres?.[0]?.radius ?? 0) * (data.objScale || 1);
      } catch { radius = 0; }
      this.projectiles.set(data.guid, createMissileBody({
        pos: { x: obj.worldX, y: obj.worldZ, z: obj.worldY },
        vel: { x: data.velocityX, y: data.velocityY, z: data.velocityZ },
        omega: { x: data.omegaX ?? 0, y: data.omegaY ?? 0, z: data.omegaZ ?? 0 },
        orient: p ? { w: p.rw, x: p.rx, y: p.ry, z: p.rz } : { w: 1, x: 0, y: 0, z: 0 },
        state: data.physicsState,
        elasticity: data.elasticity,
        radius,
      }));

      // BUG.spellcast-effects / BUG.projectile-glow-invented — no invented
      // glow: a spell projectile looks like its Setup (e.g. Flame Bolt
      // 0x0200040D) plus the DAT Launch script its PlayScript resolves
      // (trail emitters on part 0, Scale 2). The name-coloured PointLight +
      // emissive override this used to add was client art (and a PointLight
      // add recompiles every lit shader).
    }
  }

  /**
   * DECOMP.recreate-teardown — the same-instance branch of
   * `SmartBox::HandleCreateObject` @ 00454c80: the held CPhysicsObj stays
   * (mesh, animation, scripts, lights, attachments) and each desc is applied
   * through its own gated path, in retail's order: UpdateVisualDesc
   * (OBJDESC_TS), then the parent (DoParentEvent) or the position
   * (HandleReceivedPosition; no position → DoPickupEvent), the movement,
   * DoSetState (STATE_TS), DoVectorUpdate, and the weenie desc.
   */
  private updateInPlace(obj: ServerObject, data: CreateObjectData): void {
    const ts = data.timestamps ?? [];
    obj.createData = data;
    this.updateAppearance({
      guid: obj.guid,
      basePalette: data.basePalette, subPalettes: data.subPalettes,
      textureChanges: data.textureChanges, animPartChanges: data.animPartChanges,
      instanceSequence: ts[PhysicsTimestamp.Instance] ?? 0,
      visualDescSequence: ts[PhysicsTimestamp.ObjDesc] ?? 0,
    });
    const positionTs = ts[PhysicsTimestamp.Position] ?? 0;
    // The PhysicsDesc parent decides, as in the new-object branch (the
    // weenie Wielder can be set with no Parent block — worn armour).
    // Both take the desc's animframe_id raw (createObjectAnimFrame: 0 when
    // the desc carried no AnimationFrame).
    const animFrame = createObjectAnimFrame(data);
    if (data.physicsParentId) {
      // DoParentEvent @ 0x00452290: set_parent, then SetPlacementFrame.
      if (this.parentEvent(obj.guid, data.physicsParentId, data.parentLocation || 0, positionTs)) {
        this.setPlacementFrame(obj, animFrame);
      }
    } else if (data.position && data.position.landblock !== 0) {
      const p = data.position;
      // HandleReceivedPosition: a CreateObject's position is grounded
      // unless it moves (has_contact from the desc is not on the wire);
      // an object without animations takes the placement.
      this.applyPositionUpdate(obj.guid, p.landblock >>> 0, p.x, p.y, p.z, p.rw, p.rx, p.ry, p.rz, {
        contact: true,
        positionTs: ts[PhysicsTimestamp.Position],
        teleportTs: ts[PhysicsTimestamp.Teleport],
        placement: animFrame,
      });
      obj.position = p;
    } else {
      this.pickupEvent(obj.guid, positionTs);
    }
    if (data.initialMotion) {
      const animated = this.animatedObjects.get(obj.guid);
      if (animated) this.applyParsedMotion(obj.guid, animated, data.initialMotion);
      else this.pendingMotion.set(obj.guid, data.initialMotion);
    }
    this.setPhysicsState(obj.guid, data.physicsState, ts[PhysicsTimestamp.State]);
    this.applyVectorUpdate(obj.guid, data.velocityX ?? 0, data.velocityY ?? 0, data.velocityZ ?? 0,
      data.omegaX ?? 0, data.omegaY ?? 0, data.omegaZ ?? 0, ts[PhysicsTimestamp.Vector]);
    // The weenie desc (CObjectMaint's weenie update): name, icon, stack,
    // value, radar, use data — everything the UI reads off the record.
    obj.name = data.name;
    obj.pluralName = data.pluralName || '';
    obj.materialType = data.materialType || undefined;
    obj.weenieClassId = data.weenieClassId;
    obj.iconId = data.iconId;
    obj.itemType = data.itemType;
    obj.radarColor = data.radarColor;
    obj.radarBehavior = data.radarBehavior;
    obj.usable = data.usable;
    obj.combatUse = data.combatUse ?? 0;
    obj.targetType = data.targetType ?? 0;
    obj.useRadius = data.useRadius ?? 0.6;
    obj.stackSize = data.stackSize || 0;
    obj.maxStackSize = data.maxStackSize || 0;
    obj.objectDescFlags = data.objectDescFlags || 0;
    if ((obj.objectDescFlags & ObjectDescriptionFlag.Door) !== 0) this.doorGuids.add(obj.guid); else this.doorGuids.delete(obj.guid);
    obj.petOwner = data.petOwner ?? 0;
    obj.uiHidden = ((data.objectDescFlags || 0) & ObjectDescriptionFlag.UiHidden) !== 0;
    obj.itemsCapacity = data.itemsCapacity ?? 0;
    obj.containersCapacity = data.containersCapacity ?? 0;
    obj.wieldedLocation = data.currentWieldedLocation || 0;
    obj.clothingPriority = data.clothingPriority;
    obj.ammoType = data.ammoType;
    obj.value = data.value || 0;
    obj.burden = data.burden || 0;
    obj.iconOverlayId = data.iconOverlayId || 0;
    obj.iconUnderlayId = data.iconUnderlayId || 0;
    obj.monarchGuid = data.monarchGuid || 0;
    obj.hookType = data.hookType || 0;
    obj.hookItemTypes = data.hookItemTypes || 0;
    obj.houseOwnerId = data.houseOwnerId || 0;
    obj.cooldownId = data.cooldownId || 0;
    obj.cooldownDuration = data.cooldownDuration || 0;
    obj.structure = data.structure || 0;
    obj.maxStructure = data.maxStructure || 0;
  }

  /**
   * DECOMP.pickup-event-ignored — `SmartBox::DoPickupEvent` @ 00452240: when
   * the event's position timestamp is newer than the object's
   * (`update_times[POSITION_TS]`), `CPhysicsObj::unset_parent` @ 00513470
   * then `leave_world` @ 005155a0 — off its holder, out of every cell (not
   * drawn, not updated, off the destruction queue). The record is kept: a
   * later position (CreateObject / UpdatePosition) puts it back in the
   * world, a ParentEvent onto a new holder. `SmartBox::HandlePickupEvent`
   * @ 00453530 only runs it for the object's current instance. Returns
   * whether it was applied; the owner detaches the held mesh copy. A guid
   * that is not a tracked world object (the local player's own items — the
   * nocked arrow, a thrown weapon) has nothing to gate on: true, as
   * parentEvent answers, so its held copy comes off the hand
   * (BUG.own-ammo-pickup-event-ignored — ACE Player_Missile.cs:335 on
   * launch, Creature_Combat.cs HideAmmo on leaving missile mode).
   */
  pickupEvent(guid: number, positionSequence: number, instanceSequence?: number): boolean {
    const obj = this.objects.get(guid);
    if (!obj) return true;
    if (instanceSequence !== undefined && obj.instanceSequence !== undefined
      && instanceSequence !== obj.instanceSequence) return false;
    if (obj.positionSequence !== undefined && !isSequenceNewer(positionSequence, obj.positionSequence)) return false;
    obj.positionSequence = positionSequence;
    // unset_parent
    obj.wielderId = 0;
    obj.parentLocation = 0;
    this.leaveWorld(obj);
    return true;
  }

  /**
   * `SmartBox::DoParentEvent` @ 00452290 on the ServerObject record: gated
   * on the item's position timestamp like DoPickupEvent, then set_parent —
   * the object is held (drawn as its holder's attachment, not in a cell of
   * its own). Returns false for a stale event; true when applied or the
   * guid is not a tracked world object (the local player's own items).
   */
  parentEvent(guid: number, holderGuid: number, parentLocation: number, positionSequence: number): boolean {
    const obj = this.objects.get(guid);
    if (!obj) return true;
    if (obj.positionSequence !== undefined && !isSequenceNewer(positionSequence, obj.positionSequence)) return false;
    obj.positionSequence = positionSequence;
    obj.wielderId = holderGuid;
    obj.parentLocation = parentLocation;
    this.leaveWorld(obj);
    return true;
  }

  /** `CPhysicsObj::leave_world` @ 005155a0 on the record (see ServerObject.outOfWorld). */
  private leaveWorld(obj: ServerObject): void {
    obj.objCellId = 0;
    obj.lostCell = false;
    this.destructionQueue.delete(obj.guid);
    // leave_world: the MoveTo ends, the physics object has no cell — the
    // next position places it afresh (applyPositionUpdate).
    obj.moveTo?.cancelMoveTo();
    if (obj.physics) {
      obj.physics.interp.stopInterpolating();
      obj.physics.sticky.unStick();
      obj.physics.inCell = false;
      obj.physics.setVelocity({ x: 0, y: 0, z: 0 });
    }
    if (obj.outOfWorld) return;
    obj.outOfWorld = true;
    this.applyVisibility(obj);
    if (this.onObjectLeftWorld) {
      try { this.onObjectLeftWorld(obj); } catch { /* never block the event */ }
    }
  }

  /** Delete a server object and remove from scene. `reason` names the caller for the removal journal. */
  deleteObject(guid: number, reason: ObjectRemovalReason = 'server'): void {
    // The server deleted it: a copy ObjectMaint let go is not to come back.
    if (reason === 'server') this.maintReleased.delete(guid >>> 0);
    const obj = this.objects.get(guid);
    if (!obj) return;

    // Projectiles are removed instantly (no death fade)
    if (this.projectiles.has(guid)) {
      this.projectiles.delete(guid);
      this.forceDelete(guid, reason);
      return;
    }

    // BUG.double-corpse — a dead creature leaves at once. ACE's die chain
    // (Creature_Death.cs:131-135) runs CreateCorpse + Destroy in one action
    // after the death animation, and retail's SmartBox::HandleDeleteObject
    // @ 00451ea0 hands the delete straight to CObjectMaint::DeleteObject —
    // no linger. The corpse object is the body from here on; holding the
    // creature's mesh drew two bodies for 4.5 s.
    this.animatedObjects.delete(guid);
    this.serverActionStamps.delete(guid);
    this.pendingMotion.delete(guid);
    this.dyingObjects.delete(guid);
    this.destructionQueue.delete(guid);

    if (obj.record?.geometry) {
      if (this.onObjectDeleted) {
        try { this.onObjectDeleted(obj); } catch { /* never let the callback block object teardown */ }
      }
    }

    this.objects.delete(guid);
    this.lender?.forget();
    this.doorGuids.delete(guid);
    if (obj.record !== undefined) dropHeldRecordsOf(obj.record, this.onHeldCopyReleased ?? undefined); // the holder is gone: its copies' scripts stop, then their records go back before the holder's is pooled
    this.records.remove(guid);
    obj.record = undefined;
    this.noteObjectWorldChange(obj.worldX, obj.worldZ);
    this.removals.push({ guid, reason });
    this.unparentChildren(guid);
  }

  /**
   * CObjectMaint::DeleteObject @ 00508460 → CPhysicsObj::unparent_children:
   * the objects a deleted holder held lose their parent (unset_parent) and
   * stay out of the world, kept for a later CreateObject / ParentEvent.
   * Their held copies went with the holder's mesh.
   */
  private unparentChildren(holderGuid: number): void {
    for (const child of this.objects.values()) {
      if (child.wielderId !== holderGuid) continue;
      child.wielderId = 0;
      child.parentLocation = 0;
    }
  }

  /** Force-delete an object (bypass fade). */
  private forceDelete(guid: number, reason: ObjectRemovalReason): void {
    this.dyingObjects.delete(guid);
    this.projectiles.delete(guid);
    this.droppedMissiles.untrack(guid);
    this.destructionQueue.delete(guid);
    const obj = this.objects.get(guid);
    if (!obj) return;

    this.animatedObjects.delete(guid);
    this.serverActionStamps.delete(guid);
    this.pendingMotion.delete(guid);
    if (obj.record?.geometry) {
      if (this.onObjectDeleted) {
        try { this.onObjectDeleted(obj); } catch { /* never let the callback block object teardown */ }
      }
    }
    this.objects.delete(guid);
    this.lender?.forget();
    this.doorGuids.delete(guid);
    if (obj.record !== undefined) dropHeldRecordsOf(obj.record, this.onHeldCopyReleased ?? undefined); // the holder is gone: its copies' scripts stop, then their records go back before the holder's is pooled
    this.records.remove(guid);
    obj.record = undefined;
    this.noteObjectWorldChange(obj.worldX, obj.worldZ);
    if (reason !== 'spent') this.removals.push({ guid, reason }); // a routine drop, many a second in a big fight: no bulk-removal report
    this.unparentChildren(guid);
  }

  /**
   * UpdatePosition (0xF748) — `SmartBox::HandleReceivedPosition @ 00453fd0`
   * (DECOMP.position-interpolation): stale / out-of-order positions are
   * dropped on the object's POSITION_TS and TELEPORT_TS, then
   * `CPhysicsObj::MoveOrTeleport @ 00516330` snaps a teleport, interpolates
   * a grounded position (PositionPack IsGrounded 0x4) within
   * MAX_PHYSICS_DISTANCE of us, and ignores an airborne one — the object is
   * flying on its own velocity (world/RemotePhysics.ts).
   */
  updatePosition(data: UpdatePositionData): void {
    this.applyPositionUpdate(data.guid, data.landblock >>> 0, data.x, data.y, data.z, data.rw, data.rx, data.ry, data.rz, {
      contact: (data.flags & POSITION_FLAG_IS_GROUNDED) !== 0,
      positionTs: data.positionSequence,
      teleportTs: data.teleportSequence,
      placement: data.placementId,
    });
  }

  /**
   * AutonomousPosition (GameMessageAutonomousPosition.cs) never carries a
   * landblock on the wire -- it's a peer's continuous-motion update within
   * its already-established landblock, unlike UpdatePosition's PositionPack.
   * Reconstruct the grid coordinates from the object's last known world
   * position instead.
   */
  updateAutonomousPosition(data: AutonomousPositionData): void {
    const obj = this.objects.get(data.guid);
    if (!obj) return;
    const lbX = Math.floor(obj.worldX / 192) & 0xFF;
    const lbY = Math.floor(obj.worldZ / 192) & 0xFF;
    const cell = (((lbX << 24) | (lbY << 16) | (obj.cellId & 0xFFFF)) >>> 0);
    this.applyPositionUpdate(data.guid, cell, data.x, data.y, data.z, data.rw, data.rx, data.ry, data.rz, {
      contact: data.contact !== 0,
      teleportTs: data.teleportSequence,
    });
  }

  private applyPositionUpdate(
    guid: number, cell: number,
    x: number, y: number, z: number, rw: number, rx: number, ry: number, rz: number,
    stamps: { contact: boolean; positionTs?: number; teleportTs?: number; placement?: number },
  ): void {
    const obj = this.objects.get(guid);
    if (!obj) return;
    const lbX = landblockX(cell);
    const lbY = landblockY(cell);
    const cellId = cell & 0xFFFF;
    const newX = lbX * 192 + x;
    const newY = z; // AC Z → Three.js Y
    const newZ = lbY * 192 + y; // AC Y → Three.js Z

    // BUG.spell-projectile-physics — a flying missile takes a server
    // position as-is (no lerp that would fight the local flight) and keeps
    // simulating from it.
    const missile = this.projectiles.get(guid);
    if (missile) {
      obj.objCellId = cell;
      missile.pos = { x: newX, y: newZ, z: newY };
      missile.orient = { w: rw, x: rx, y: ry, z: rz };
      obj.cellId = cellId;
      // The object's cell picks its draw pass and whether its lights pool.
      this.syncCellLighting(obj);
      this.syncMissileMesh(obj, missile);
      return;
    }

    const body = obj.physics;
    if (!body) return;
    // DECOMP.pickup-event-ignored — a position for an object that left the
    // world puts it back (HandleReceivedPosition → MoveOrTeleport →
    // enter_world): placed at the position, not slid there.
    const reentering = !!obj.outOfWorld;
    if (reentering) body.inCell = false;
    const me = this.localPlayerPosition?.();
    // CPhysicsObj::player_distance - the 3-D offset from the player (update_object @ 00515d10). MoveOrTeleport
    // @ 00516330 reads the value update_object cached, which is measured from where the object STANDS, not from the
    // position being received. With the activity gate on the body has not moved while it was inactive, so a far
    // object given a near position must snap (it would never step toward an interpolation node); without the gate
    // the position received stands in, as before.
    const from = this.activityGate && !reentering && body.inCell
      ? { x: body.pos.x, y: body.pos.y, z: body.pos.z }
      : { x: newX, y: newZ, z };
    const playerDistance = me ? Math.hypot(me.x - from.x, me.z - from.y, (me.y ?? from.z) - from.z) : 0;
    const clientWas = { ...body.pos };
    const r = body.receivePosition({
      cell, pos: { x: newX, y: newZ, z }, orient: { w: rw, x: rx, y: ry, z: rz },
      contact: stamps.contact, positionTs: stamps.positionTs, teleportTs: stamps.teleportTs,
    }, playerDistance);
    if (r === 'stale') return;
    // BUG.ac1999-monster-jitter — a creature corrected far from our copy (world/CreatureCorrectionLog.ts).
    if (this.correctionLog && (obj.itemType & ItemType.Creature) !== 0 && !reentering) {
      this.correctionLog.report({
        guid, name: obj.name, cell, server: { x: newX, y: newZ, z }, client: clientWas,
        movingTo: !!obj.moveTo?.isMovingTo(), sliding: body.sliding, contact: stamps.contact, result: r,
      }, performance.now());
    }
    // Where the server says it is, for the agent's observations (an airborne one the body ignores included).
    obj.serverPlace = { cell: cell >>> 0, worldX: newX, worldY: newY, worldZ: newZ };
    obj.serverPlaceAt = performance.now();
    obj.lastServerPosition = {
      position: { landblock: cell >>> 0, x, y, z, rw, rx, ry, rz },
      positionTs: stamps.positionTs ?? obj.lastServerPosition?.positionTs,
      teleportTs: stamps.teleportTs ?? obj.lastServerPosition?.teleportTs,
    };
    if (r === 'ignored') return;
    // SmartBox::HandleReceivedPosition @ 00453fd0: an object without
    // animations takes the position's placement (SetPlacementFrame; 0 when
    // the PositionPack had none).
    if (stamps.placement !== undefined && !this.animatedObjects.has(guid)) this.setPlacementFrame(obj, stamps.placement);
    // BUG.teleport-leaves-stale-objects — the cell the object now stands in
    // (updateObjectMaint moves it out of / back into the world by it).
    obj.objCellId = cell;
    obj.cellId = cellId;
    this.syncCellLighting(obj);
    if (reentering) obj.outOfWorld = false;
    if (r === 'teleport' || r === 'snap') this.syncBodyToMesh(obj);
    if (reentering) {
      if (obj.record?.geometry) this.applyVisibility(obj);
      if (this.onObjectReenteredWorld) {
        try { this.onObjectReenteredWorld(obj); } catch { /* never block the update */ }
      }
    }
  }

  /** CPhysicsObj::SetPlacementFrame: the object's placement frame, which the part frames the animation writes fall back to (the record's rest pose); nothing is posed here. */
  setPlacementFrame(obj: ServerObject, placement: number): void {
    if ((obj.placement ?? PLACEMENT_RESTING) === placement) return;
    obj.placement = placement;
  }

  /**
   * Update object appearance from ObjDescEvent.
   *
   * BUG.objdescevent-sequence-not-enforced — `visualDescSequence` (ushort,
   * ACE SequenceManager.cs ObjectVisualDesc) gates the update the same way
   * setPhysicsState's `stateSequence` guard does: a stale/out-of-order
   * appearance change (e.g. an unwield undoing a wield's texture swap
   * arriving after the wield) is silently dropped instead of clobbering the
   * newer appearance.
   */
  updateAppearance(data: ObjDescEventData): void {
    const obj = this.objects.get(data.guid);
    if (!obj) return;

    if (obj.lastVisualDescSeq !== -1 && !isSequenceNewer(data.visualDescSequence, obj.lastVisualDescSeq)) {
      return;
    }
    obj.lastVisualDescSeq = data.visualDescSequence;

    obj.basePalette = data.basePalette;
    obj.subPalettes = data.subPalettes;
    obj.textureChanges = data.textureChanges;
    obj.animPartChanges = data.animPartChanges;

    // Nothing is rebuilt (C1b-3f-5): the parts are the Setup's and a part's state is the record's, which an ObjDesc change leaves (retail swaps only a part's GfxObj, CPartArray::SetPart
    // @ 00518580, and DoObjDescChanges keeps the object's translucency). acgl2's object feed sees the new palette / texture / part changes through the object's own fields (its `changed`
    // compares them), re-dresses the model, and the held copies on the record are untouched. An animated remote object shows its current pose under the new look.
    if (obj.setupId && obj.record?.geometry) {
      // A part change can swap a never-drawn placeholder for a real part (or back): which slots are live follows the EFFECTIVE GfxObj (`?elideparts=`); the slots that stay keep their state.
      const parts = this.livePartIndices(obj.setupId, obj.placement ?? PLACEMENT_RESTING, obj.animPartChanges);
      if (parts !== null) obj.record.setLiveParts(parts);
      // FAITHFUL.375 - what the rebuild did: it read the LIVE translucency the old parts carried (a script's fade in flight, `liveTranslucency`; NaN = none) and wrote that on every new
      // part (`if (oldTranslucency !== 0) setObjectTranslucency(mesh, oldTranslucency)`), clearing the part hides with the new parts. None (NaN) or 0 writes nothing, and the record's live value goes back to none.
      const live = obj.record.liveTranslucency;
      obj.record.liveTranslucency = RECORD_NONE;
      if (live === live && live !== 0) setCopyObjectTranslucency(obj.record, live, { partCount: obj.record.partCount, floor: obj.record.translucencyOriginal, cloaked: this.isCloaked(obj) }); // clamps to the floor and files the live value, as setObjectTranslucency did
      const animated = this.animatedObjects.get(obj.guid);
      if (animated && obj.guid !== this.localPlayerGuid) animated.poseCurrent();
      if (this.onAppearanceChanged) {
        try { this.onAppearanceChanged(obj); } catch { /* never let the callback block the update */ }
      }
    }
  }

  /**
   * RELEASE.dat-streaming - DAT files the first build missed are resident now (docs/dat-streaming.md, "rebuild on arrival").
   *
   * STREAM.meshless-rebuild-drops-held-items - an object whose build found no parts at all (its Setup was not resident) gets its parts built for the object already held: retail's
   * CPhysicsObj persists and only its part array changes (SetSetupID), so the record keeps its held items (wielderId / parentLocation), its latest ObjDesc, SetState, position and
   * motion. Re-creating it from the CreateObject (deleteObject, unparent_children) dropped every held item and rolled the object back to its create. `createData` supplies the
   * create-only fields the record does not keep (translucency, velocity). Returns 'built' when the object got its first parts (the owner re-attaches its held items' copies and runs the
   * creation hooks), 'rebuilt' for an object that already had them (nothing to redo: acgl2 draws a part once its GfxObj is resident), else null.
   *
   * STREAM.initial-motion-not-retried - a running sequence whose current state's animation missed (MotionManager.retryMissedAnimation) plays it.
   *
   * STREAM.cold-creature-never-animates - either way, an object whose sequence could not start (its motion table's cycle animation or the Setup's DefaultAnimation missed) is started
   * now, with the motion state the server sent meanwhile.
   */
  partsArrived(guid: number, createData?: CreateObjectData): 'built' | 'rebuilt' | null {
    const obj = this.objects.get(guid);
    if (!obj || !obj.setupId) return null;
    // createObject flies a Missile locally and gives every other object a physics record.
    const isMissile = !obj.physics;
    if (obj.record?.geometry) {
      // STREAM.initial-motion-not-retried - a state whose cycle animation missed is drawn now (the old cycle had kept looping).
      this.retryMissedAnimation(guid);
      this.initStreamedAnimation(obj, isMissile);
      return 'rebuilt';
    }
    if (!createData || createData.guid !== guid) return null;
    this.buildObjectParts(obj, {
      ...createData,
      name: obj.name, setupId: obj.setupId, physicsState: obj.physicsState,
      position: obj.position ?? createData.position,
      basePalette: obj.basePalette, subPalettes: obj.subPalettes,
      textureChanges: obj.textureChanges, animPartChanges: obj.animPartChanges,
      motionTableId: obj.motionTableId, soundTableId: obj.soundTableId, placement: obj.placement,
      translucency: obj.translucency ?? createData.translucency,
      objScale: obj.physics?.scale ?? createData.objScale,
    }, isMissile);
    if (!obj.record?.geometry) return null;
    this.applyPendingMotion(obj);
    if (this.onObjectCreated) {
      try { this.onObjectCreated(obj); } catch { /* never let the callback block the rebuild */ }
    }
    return 'built';
  }

  /**
   * STREAM.initial-motion-not-retried — once the streamed files a motion
   * missed are resident (a MovementEvent into a style whose animations were
   * not prefetched, an emote, a rebuild), draw the object's committed state
   * (MotionManager.retryMissedAnimation). Our own character too: the retry
   * replays the state CharacterAnimController committed, it chooses nothing.
   */
  retryMissedAnimation(guid: number): boolean {
    return this.animatedObjects.get(guid)?.motionManager.retryMissedAnimation() ?? false;
  }

  /** retryMissedAnimation for every animated object (main.ts runs it when missed DAT files land). Returns how many caught up. */
  retryMissedAnimations(): number {
    let n = 0;
    for (const animated of this.animatedObjects.values()) if (animated.motionManager.retryMissedAnimation()) n++;
    return n;
  }

  /**
   * STREAM.cold-creature-never-animates — CPartArray::InitDefaults @ 00518980
   * and the motion table's default state, for an object whose first attempt
   * (createObject) found the animation not yet resident. A sequence that is
   * already running is left alone; a motion table that comes up replaces a
   * DefaultAnimation loop started in its place (as createObject chooses).
   */
  private initStreamedAnimation(obj: ServerObject, isMissile: boolean): void {
    if (this.animatedObjects.has(obj.guid)) return;
    if (!isMissile) this.tryInitAnimation(obj);
    if (this.animatedObjects.has(obj.guid)) {
      this.defaultAnims.delete(obj.guid);
      this.applyPendingMotion(obj);
    } else if (!this.defaultAnims.has(obj.guid)) {
      this.tryInitDefaultAnimation(obj);
    }
  }

  /**
   * The motion state held for an object while its sequence waited on streamed
   * files (pendingMotion), applied the way createObject applies a create's
   * state: the object is already where the state puts it — its link
   * animations go (CPhysicsObj::enter_world), unless it is held.
   */
  private applyPendingMotion(obj: ServerObject): void {
    const parsed = this.pendingMotion.get(obj.guid);
    const animated = this.animatedObjects.get(obj.guid);
    if (!parsed || !animated) return;
    this.pendingMotion.delete(obj.guid);
    this.applyParsedMotion(obj.guid, animated, parsed);
    if (!obj.wielderId) animated.motionManager.removeAllLinkAnimations();
  }

  /** Failed appearance rebuilds (rate-limited console channel). */
  static readonly rebuildWarn = new RateLimitedWarn('ServerObjectManager');

  /**
   * Set physics state on object.
   *
   * BUG.setstate-sequence-guard-not-enforced — `stateSequence` (ushort,
   * FAITHFUL.338) gates the update the same way the retail client's
   * SmartBox::DoSetState (@0x004520d0) does: a stale/out-of-order SetState
   * (e.g. a delayed "Dead" flag arriving just after a fresh post-respawn
   * "alive" one) is silently dropped instead of clobbering the newer state.
   * Omit `stateSequence` (or pass it as unset) to always apply, matching
   * pre-fix behavior for call sites that don't have a sequence to offer.
   */
  setPhysicsState(guid: number, state: number, stateSequence?: number): void {
    const obj = this.objects.get(guid);
    if (!obj) return;

    if (stateSequence !== undefined && obj.lastStateSequence !== -1) {
      if (!isSequenceNewer(stateSequence, obj.lastStateSequence)) return;
    }
    if (stateSequence !== undefined) obj.lastStateSequence = stateSequence;

    const hiddenScript = hiddenEdgeScript(obj.physicsState, state);
    // An object that gains a physics BSP joins this frame's floor list: derive the list again.
    if ((state & ~obj.physicsState & PhysicsState.HasPhysicsBSP) !== 0 && this.obstacleGrid) this.obstacleGrid.floor = null;
    obj.physicsState = state;
    // CPhysicsObj::set_state — the server's state replaces the missile's
    // local one (including any Missile bits it dropped on a local contact).
    const missile = this.projectiles.get(guid);
    if (missile) missile.state = state;
    // CPhysicsObj::set_state → calc_acceleration (Gravity may have flipped).
    obj.physics?.setState(state);

    // Handle visibility — NoDraw hides the object's own parts, Hidden its held items (applyVisibility)
    if (obj.record?.geometry) {
      this.applyVisibility(obj);
    }
    // BUG.server-object-setup-lights - CPhysicsObj::set_state @ 00514dd0: a LightingOn (0x800) edge builds / destroys the Setup lights. acgl2's feed reads obj.physicsState every frame
    // and calls setPhysicsState on a change, drawn or not, so the state stored above is all the host owes.
    // …and a Hidden (0x4000) edge runs set_hidden's Hidden / UnHide script.
    if (hiddenScript !== null) {
      this.onHiddenStateScript?.(guid, hiddenScript);
      // CPhysicsObj::set_hidden @ 00514c60 ends both branches with
      // CPartArray::RemoveLinkAnimations: what a teleporting object was
      // still playing (a lifestone recall frozen while this client sat in
      // portal space) is dropped, not resumed on arrival
      // (BUG.recall-replays-on-arrival).
      this.animatedObjects.get(guid)?.motionManager.removeAllLinkAnimations();
    }
  }

  /**
   * The object is drawn unless its PhysicsState has NoDraw or its cell is culled. A NoDraw object is still in the world, so it is flagged not-drawn and keeps its Setup lights
   * (BUG.hidden-object-lights-leave-pool - `set_hidden` @ 00514c60 leaves the LIGHTOBJs in the cell); a cell-culled one is not. The verdict is the record's (`drawn`, `hidden`).
   *
   * A Hidden-only object IS drawn, frozen (retail has no draw test on 0x4000: `set_hidden` @ 00514c60 no-draws only its children, and `UpdatePositionInternal` @ 00512c30 stops its
   * animation and physics; see updateAnimations); only the items it holds are no-drawn (the feed's syncCopy). NoDraw hides the whole object.
   */
  private applyVisibility(obj: ServerObject): void {
    const rec = obj.record;
    if (rec === undefined || !rec.geometry) return;
    const noDraw = (obj.physicsState & PHYSICS_NODRAW_MASK) !== 0;
    // set_hidden @ 00514c60: a Hidden holder's held items are no-drawn (and drawn again when the bit clears): the acgl2 feed does that from the holder's state (objectFeed.syncCopy).
    // A lost-cell object (BUG.teleport-leaves-stale-objects) is out of every cell: not drawn and its lights leave the lists, like a culled one. An object that left the world
    // (PickupEvent / ParentEvent) is in no cell either (DECOMP.pickup-event-ignored).
    const culled = !!obj._culledByCell || !!obj.lostCell || !!obj.outOfWorld;
    rec.drawn = !noDraw && !culled;
    rec.hidden = (obj.physicsState & PhysicsState.Hidden) !== 0;
  }

  /** The object's PhysicsState has Cloaked (0x100000): CPhysicsPart::SetTranslucency @ 0050e670 leaves a Cloaked object's parts as they are. */
  isCloaked(obj: ServerObject): boolean {
    return (obj.physicsState & PhysicsState.Cloaked) !== 0;
  }

  /**
   * Whether the object's Setup has any LightInfo (a lit lamp, torch or projectile): the object feed reads it with PhysicsState LightingOn to keep a lit object that no cull
   * draws in its cell (`keepLit`). The lights themselves live in acgl2 (ServerObjects.collectLights), built from the object's state.
   */
  private noteSetupLights(obj: ServerObject): void {
    if (!obj.setupId) { obj.setupHasLights = false; return; }
    let lights;
    try { lights = this.setupModelRenderer.loadSetupModel(obj.setupId)?.lights; } catch { lights = undefined; }
    obj.setupHasLights = !!lights && lights.size > 0;
  }

  /**
   * CORE.17.q.b — `PView::DrawCells` @ 005a4840 draws the objects in an env
   * cell (`DrawObjCell` @ 005a1a40) inside its `useSunlightSet(0)` span,
   * from inside the cell (`PView::DrawInside`) and through a building
   * portal from the street (`PView::DrawPortal`) alike; an outdoor object
   * is drawn by the landscape pass under `useSunlightSet(1)` (the sun as the
   * only active light). The object's own cell picks the light set.
   */
  syncCellLighting(obj: ServerObject): void {
    const rec = obj.record;
    if (rec === undefined) return;
    // The object's cell picks the light set its particles draw under (`inCell`), and a LAND-cell object degrades by its cell's 2-D viewer distance beyond 50 m (CORE.17.h.g.c.c.c,
    // RenderDeviceD3D::UpdateObjCell): the emitters read both off the record (effects/RecordEmitterFrame).
    rec.inCell = isInteriorCellIndex(obj.cellId);
  }

  /**
   * BUG.setlight-hook-emissive-only — `SetLightHook::Execute` @ 00526fd0 →
   * `CPhysicsObj::set_lights` @ 0050fcf0: flip PhysicsState LightingOn
   * (0x800) and build (`CPartArray::InitLights`) or destroy
   * (`DestroyLights`) the object's Setup lights. Local only — the server's
   * next SetState replaces the state as usual. Returns false for an unknown
   * object.
   */
  setLights(guid: number, on: boolean): boolean {
    const obj = this.objects.get(guid);
    if (!obj) return false;
    obj.physicsState = on
      ? (obj.physicsState | PhysicsState.LightingOn) >>> 0
      : (obj.physicsState & ~PhysicsState.LightingOn) >>> 0;
    // A missile's own state keeps its locally dropped bits; flip only this one.
    const missile = this.projectiles.get(guid);
    if (missile) {
      missile.state = on
        ? (missile.state | PhysicsState.LightingOn) >>> 0
        : (missile.state & ~PhysicsState.LightingOn) >>> 0;
    }
    return true;
  }

  /**
   * BUG.nodraw-hook-overwritten — `NoDrawHook::Execute` @ 00526be0 →
   * `CPhysicsObj::set_nodraw` @ 0050fca0: set / clear the PhysicsState NoDraw
   * bit (0x20) and the part array's no-draw. The bit is what applyVisibility
   * reads every frame, so writing the STATE (not just mesh.visible) keeps a
   * script's NoDraw (e.g. 0x33000109 on a hit bolt) from being undone the
   * next frame. Local only — the server's next SetState replaces it.
   */
  setNoDraw(guid: number, on: boolean): boolean {
    const obj = this.objects.get(guid);
    if (!obj) return false;
    const flip = (s: number): number => (on ? (s | PhysicsState.NoDraw) : (s & ~PhysicsState.NoDraw)) >>> 0;
    obj.physicsState = flip(obj.physicsState);
    const missile = this.projectiles.get(guid);
    if (missile) missile.state = flip(missile.state);
    this.applyVisibility(obj);
    return true;
  }

  /**
   * The server object a PhysicsScript / anim-hook anchor stands for (C1b-3b: the anchor is a record). An object's own record answers with the object; the local
   * player's own record with its ServerObject when it has one; a wielded item's held copy (`heldGuid`: the record of the child on its wielder's part,
   * DefaultScriptPart's target) with the ITEM's object, never the holder's. A record that is none of these (a static, a loose anchor, a pooled one) has no object.
   */
  objectForRecord(rec: ObjectRecord): ServerObject | undefined {
    if (rec.heldGuid !== 0) return this.objects.get(rec.heldGuid);
    if (rec === this.records.self) return this.localPlayerGuid !== 0 ? this.objects.get(this.localPlayerGuid) : undefined;
    const obj = this.objects.get(rec.guid);
    return obj !== undefined && obj.record === rec ? obj : undefined;
  }

  /** guid → the time (seconds) the lost object is destroyed (CObjectMaint's destruction queue). */
  private destructionQueue = new Map<number, number>();

  /**
   * BUG.teleport-leaves-stale-objects — CPhysicsObj::leave_visibility: the
   * object's cell was released. The owner freezes everything anchored on it
   * (scripts, emitters, hook sounds — update_object stops running).
   */
  onObjectLeftWorld: ((obj: ServerObject) => void) | null = null;
  /** …and CPhysicsObj::reenter_visibility: its cell is loaded again; it carries on. */
  onObjectReenteredWorld: ((obj: ServerObject) => void) | null = null;
  /**
   * One line per maintenance pass that changed something: the objects that
   * left the world (guid + cell) and those destroyed. A diagnostic for
   * BUG.ac1999-world-objects-missing-after-login (static objects gone a
   * minute after a 1999 login, not reproduced on demand): the owner logs it
   * with the viewer's state, so the next occurrence names its cause.
   */
  onObjectMaintReport: ((report: { left: Array<{ guid: number; cell: number }>; destroyed: number[] }) => void) | null = null;
  /** A pass that removed BULK_REMOVAL_REPORT or more objects, each with its reason (flushRemovalJournal). */
  onBulkRemoval: ((removed: Array<{ guid: number; reason: ObjectRemovalReason }>) => void) | null = null;
  /** Removals since the last maintenance pass (flushRemovalJournal). */
  private removals: Array<{ guid: number; reason: ObjectRemovalReason }> = [];

  /** Objects currently out of the world, waiting in the destruction queue (probes / tests). */
  get lostObjectCount(): number {
    return this.destructionQueue.size;
  }

  /**
   * BUG.teleport-leaves-stale-objects — CObjectMaint's visibility upkeep
   * (world/ObjectMaint.ts): every placed object whose cell `isLoaded`
   * rejects leaves the world and is queued for destruction
   * NONVISIBLE_OBJECT_DESTRUCTION_TIME (25 s) out; one whose cell is loaded
   * again comes back; an expired entry is deleted outright
   * (CObjectMaint::UseTime @ 005089b0 → DeleteObject @ 00508460). A wielded
   * item follows its wielder (prepare_to_leave_visibility queues the
   * children with the parent). The local player and carried / contained
   * items (no cell) are never queued. `nowSec` is any monotonic clock.
   *
   * `viewerCell` (the viewer's own cell, given in a dungeon): an expired
   * object is deleted only once the viewer has changed cell since it
   * expired. ACE expires its copy of the queue only then
   * (PhysicsObj.handle_visible_cells → ObjMaint.DestroyObjects, run from
   * enter_cell_server on the player's cell change), and until it does it
   * still counts the object as known: one that walks back into view is
   * never re-sent (handle_visible_obj: prevKnown, no CreateObject), so a
   * client that had already deleted it would be hit by an unseen monster.
   * Held this way the object stays hidden (lostCell) as retail's would, and
   * either side forgets it at the same moment.
   */
  private maintViewer: { cell: number; changedAt: number } | null = null;
  updateObjectMaint(isLoaded: (cellId: number) => boolean, nowSec: number, viewerCell?: number): void {
    if (viewerCell === undefined) this.maintViewer = null;
    else if (!this.maintViewer || this.maintViewer.cell !== (viewerCell >>> 0)) this.maintViewer = { cell: viewerCell >>> 0, changedAt: nowSec };
    const left: Array<{ guid: number; cell: number }> = [];
    const destroyed: number[] = [];
    const leave = (obj: ServerObject) => {
      if (obj.lostCell) return;
      obj.lostCell = true;
      left.push({ guid: obj.guid, cell: obj.objCellId ?? 0 });
      this.destructionQueue.set(obj.guid, nowSec + NONVISIBLE_OBJECT_DESTRUCTION_TIME);
      this.applyVisibility(obj);
      if (this.onObjectLeftWorld) {
        try { this.onObjectLeftWorld(obj); } catch { /* never block the upkeep */ }
      }
    };
    const reenter = (obj: ServerObject) => {
      if (!obj.lostCell) return;
      obj.lostCell = false;
      this.destructionQueue.delete(obj.guid);
      this.applyVisibility(obj);
      if (this.onObjectReenteredWorld) {
        try { this.onObjectReenteredWorld(obj); } catch { /* never block the upkeep */ }
      }
    };
    const placedLoaded = (obj: ServerObject): boolean | null => {
      if (obj.guid === this.playerGuid || obj.guid === this.localPlayerGuid) return null;
      const cell = obj.objCellId ?? 0;
      if (cell !== 0) return isLoaded(cell);
      return null;
    };
    for (const obj of this.objects.values()) {
      // A held item follows its holder alone: its cell is the holder's, and a
      // child is queued for destruction only with its parent
      // (CPhysicsObj::prepare_to_leave_visibility @ 00511f40).
      // Reading its own cell (the holder's, as ACE's create stamped it) let the
      // item time out and be released while the holder, and the copy drawn on
      // it, stayed in view: its later DeleteObject then found no record and the
      // copy stayed in the hand for good.
      const holder = obj.wielderId ? this.objects.get(obj.wielderId) : undefined;
      let loaded = holder ? null : placedLoaded(obj);
      if (loaded === null && holder) loaded = placedLoaded(holder);
      if (loaded === null) continue;
      if (loaded) reenter(obj);
      else leave(obj);
    }
    // CObjectMaint::UseTime — delete every object whose time ran out.
    for (const [guid, at] of [...this.destructionQueue]) {
      if (nowSec < at) continue;
      if (this.maintViewer && this.maintViewer.changedAt < at) continue;
      this.destructionQueue.delete(guid);
      const gone = this.objects.get(guid);
      if (gone?.lostCell) {
        this.keepReleasedRecord(gone);
        this.forceDelete(guid, 'maint');
        destroyed.push(guid);
      }
    }
    if ((left.length > 0 || destroyed.length > 0) && this.onObjectMaintReport) {
      try { this.onObjectMaintReport({ left, destroyed }); } catch { /* diagnostics never block the upkeep */ }
    }
    this.flushRemovalJournal();
  }

  /**
   * Objects ObjectMaint deleted (out of sight 25 s), each kept as the
   * CreateObject that re-makes it as last known (its latest position,
   * appearance and state). ACE forgets an object on its own schedule
   * (Physics/Common/ObjectMaint.cs DestroyObjects, run only from the
   * player's server-side cell change, with a clock the object's own cell
   * changes reset) and until then counts it as known: it never re-sends the
   * CreateObject (PhysicsObj.handle_visible_obj: prevKnown) and keeps
   * sending the object's movement, positions and states to every player in
   * its KnownPlayers. Whenever our release ran ahead of ACE's, every later
   * message for it named a guid we no longer held (retail queues such a blob
   * for a create that never comes, SmartBox::HandleVectorUpdate @ 00453480 →
   * CObjectMaint::QueueBlobForObject), so the object stayed invisible while
   * it moved beside us: Claude Bulwark for 8 minutes in Mountain Keep
   * 0x01D2010C (2026-10-17). The owner re-makes it from here on the first
   * such message ({@link takeReleasedRecord}); one the server never speaks
   * of again (a monster that died out of sight) stays gone. The call comes
   * from the object blob gate (ObjectBlobGate deps.reviveReleased), which
   * runs before the handlers: a call from inside a gated handler never
   * runs for a guid with no object.
   */
  private maintReleased = new Map<number, CreateObjectData>();
  /** The records ObjectMaint let go and still keeps (TELEMETRY.objsend-diagnostics counts them). */
  releasedRecords(): IterableIterator<CreateObjectData> { return this.maintReleased.values(); }
  /** Most released records kept (oldest dropped first). */
  static readonly MAINT_RELEASED_MAX = 1024;

  private keepReleasedRecord(obj: ServerObject): void {
    const d = obj.createData;
    if (!d || obj.guid === this.playerGuid || obj.guid === this.localPlayerGuid || this.projectiles.has(obj.guid)) return;
    const ts = [...(d.timestamps ?? [])];
    const last = obj.lastServerPosition;
    if (last?.positionTs !== undefined) ts[PhysicsTimestamp.Position] = last.positionTs;
    if (last?.teleportTs !== undefined) ts[PhysicsTimestamp.Teleport] = last.teleportTs;
    if (obj.lastStateSequence >= 0) ts[PhysicsTimestamp.State] = obj.lastStateSequence;
    if (obj.lastVisualDescSeq >= 0) ts[PhysicsTimestamp.ObjDesc] = obj.lastVisualDescSeq;
    const rec: CreateObjectData = {
      ...d,
      name: obj.name,
      position: last?.position ?? obj.position ?? d.position,
      physicsState: obj.physicsState,
      basePalette: obj.basePalette, subPalettes: obj.subPalettes,
      textureChanges: obj.textureChanges, animPartChanges: obj.animPartChanges,
      placement: obj.placement,
      // Its motion and velocity at create time are long over: the message that
      // brings it back (or the next) carries the current ones.
      initialMotion: undefined,
      velocityX: 0, velocityY: 0, velocityZ: 0,
      timestamps: ts,
    };
    const g = obj.guid >>> 0;
    this.maintReleased.delete(g);
    this.maintReleased.set(g, rec);
    while (this.maintReleased.size > ServerObjectManager.MAINT_RELEASED_MAX) {
      const oldest = this.maintReleased.keys().next().value;
      if (oldest === undefined) break;
      this.maintReleased.delete(oldest);
    }
  }

  /**
   * The record of an object ObjectMaint let go, to re-make it now that the
   * server speaks of it again (UpdatePosition, a movement, a vector, a state,
   * an ObjDesc): the server still counts it as known and sends no new
   * CreateObject. Taken once; null when the guid was never let go (or the
   * server deleted it since, or it is held again). Only a message of the
   * record's own instance (or one with no stamp) takes it: an OLDER one is for
   * an object that is gone (NETBLOB_OLD_INSTANCE), a NEWER one is for an
   * instance whose CreateObject is still to come (retail queues it, as
   * HandleVectorUpdate @ 00453480 does for an older object). Both leave the
   * record.
   */
  takeReleasedRecord(guid: number, messageInstance?: number): CreateObjectData | null {
    const g = guid >>> 0;
    const rec = this.maintReleased.get(g);
    if (!rec) return null;
    const recInstance = rec.timestamps?.[PhysicsTimestamp.Instance];
    if (messageInstance !== undefined && recInstance !== undefined && (messageInstance & 0xffff) !== (recInstance & 0xffff)) return null;
    this.maintReleased.delete(g);
    return this.objects.has(guid) ? null : rec;
  }

  /**
   * The server deleted `guid` (a DeleteObject): a copy ObjectMaint let go is not
   * to come back. A delete stamped with an OLDER instance than the record's is
   * for an object that is already gone and leaves the newer record.
   */
  forgetReleased(guid: number, messageInstance?: number): void {
    const g = guid >>> 0;
    const rec = this.maintReleased.get(g);
    if (!rec) return;
    const recInstance = rec.timestamps?.[PhysicsTimestamp.Instance];
    if (messageInstance !== undefined && recInstance !== undefined && isSequenceNewer(recInstance, messageInstance)) return;
    this.maintReleased.delete(g);
  }

  /** The released records of the items `holderGuid` held (they went with it): re-made with it. */
  takeReleasedHeldBy(holderGuid: number): CreateObjectData[] {
    const out: CreateObjectData[] = [];
    for (const [g, rec] of this.maintReleased) {
      if (((rec.physicsParentId || rec.wielderId || 0) >>> 0) !== (holderGuid >>> 0)) continue;
      this.maintReleased.delete(g);
      if (!this.objects.has(g)) out.push(rec);
    }
    return out;
  }

  /**
   * The server spoke of `guid` (a position, movement, vector, state or
   * ObjDesc): if ObjectMaint had let it go, re-make it, and the items it
   * held, through `make` (the owner's CreateObject path) before the message
   * applies. True when it was re-made.
   */
  reviveReleased(guid: number, make: (rec: CreateObjectData) => void, messageInstance?: number): boolean {
    if (guid === this.playerGuid || guid === this.localPlayerGuid || this.objects.has(guid)) return false;
    const rec = this.takeReleasedRecord(guid, messageInstance);
    if (!rec) return false;
    make(rec);
    for (const held of this.takeReleasedHeldBy(guid)) make(held);
    return true;
  }

  /** How many released records are kept (probes / tests). */
  get releasedRecordCount(): number {
    return this.maintReleased.size;
  }

  /**
   * BUG.ac1999-world-objects-missing-after-login — every removal since the
   * last pass, whatever its path (a server DeleteObject, a pickup or wield,
   * a recreate, CObjectMaint): a burst of BULK_REMOVAL_REPORT or more is
   * reported once, with each removal's reason, so a recurrence of the
   * missing-statics bug names the path that took them.
   */
  private flushRemovalJournal(): void {
    if (this.removals.length >= BULK_REMOVAL_REPORT && this.onBulkRemoval) {
      try { this.onBulkRemoval(this.removals.slice()); } catch { /* diagnostics never block the upkeep */ }
    }
    this.removals.length = 0;
  }

  /**
   * DECOMP.interior-objects-culled — an object in an env cell is drawn
   * exactly when its cell is: retail has no per-object indoor/outdoor gate.
   * `PView::DrawCells` @ 005a4840 walks the cells the portal view reached
   * (`cell_draw_list`) and draws each one's objects with it (`DrawObjCell`
   * @ 005a1a40); a building's doorway cells reach the view from the street
   * through its portals (`RenderDeviceD3D::DrawBuilding` @ 0059f2a0). So a
   * shopkeeper is seen through the open door and from inside, and an
   * object in a room no portal view reaches is not drawn. The pre-fix
   * `!playerInDungeon && indoor` rule (UI.32) hid every surface-building
   * object from a player who walked in — shopkeepers, doors, chests, the
   * Meeting Hall portal.
   *
   * `cellDrawn(objCellId)` answers from the cell renderers (surface
   * building cells, dungeon cells): true / false, or undefined when no
   * renderer holds the cell (then nothing is culled). Land-cell objects are
   * never culled here. Call once per frame after the cell visibility pass.
   * Still respects PhysicsState NoDraw (PHYSICS_NODRAW_MASK) and Hidden (the held copies).
   */
  updateInteriorVisibility(cellDrawn: (objCellId: number) => boolean | undefined): void {
    for (const obj of this.objects.values()) {
      if (!obj.record?.geometry) continue;
      // The object's own cell (CPhysicsObj::cell): its physics follows it between the server's positions
      // (RemotePhysicsObject.update re-finds it as the body moves), else the server's newest position's.
      const objCellId = (obj.physics?.inCell ? obj.physics.cell : obj.objCellId) ?? 0;
      obj.record.cellId = objCellId | 0;
      // The cell its particle emitters are judged by (dreamweave/perf/unreachedEmitters.ts). A missile's cell is its launch cell for the whole flight (syncMissileMesh moves the object
      // and never re-finds the cell), so judging its emitter by it would hide a bolt flying through a drawn room, or show a monster's bolt never: a projectile's emitters are not judged.
      obj.record.emitterCell = this.projectiles.has(obj.guid) ? 0 : objCellId >>> 0;
      // A lit object in a culled cell is culled like any other: nothing draws it, and the object feed still keeps its lights (`keepLit`: retail leaves them in the cell).
      obj._culledByCell = isInteriorCellIndex(objCellId & 0xffff) && objCellId !== 0
        && cellDrawn(objCellId) === false;
      // Combine with the physicsState draw bits (NoDraw hides the parts, Hidden the held items).
      this.applyVisibility(obj);
    }
  }

  /**
   * C2-ob (the three-era `?unreachedobjects` rule, perf/indoor-unreached-hide): in a dungeon, an object standing in an env cell the portal flood from the CAMERA's cell does not
   * reach is not drawn, though the PVS-only dungeon draw keeps it (the rooms behind a wall; retail PView::DrawCells draws only the reached cells' contents). Called once per frame
   * after the camera is final and after updateInteriorVisibility, with `DungeonCellFlood.consumerCells` (the cells the cell groups draw: the flood, the player's cell and the cells
   * whose statics spill into those; null = the flood has no answer, nothing is judged) and the player's cell (`playerCellForFlood`; its own cell is never judged).
   *
   * The verdict is the object's record (`drawn` false) and `_culledByCell`, as the PVS rule's: `root.visible` is NOT written (the next updateInteriorVisibility recomputes both, so it
   * holds for one frame). Exemptions kept from the three era: a root not parented to the scene (a held item hangs under its holder) and a root already hidden. Not kept: the
   * measurement-budget holds, which only spread work over frames, and the light exemption: an object with Setup lights is culled like any other (nothing draws it) and the object
   * feed keeps its lights in the cell undrawn (`keepLit`; retail `leave_cell` is the only thing that takes them out).
   */
  applyFloodCull(drawnCells: ReadonlySet<number> | null, playerCell: number): void {
    if (drawnCells === null) return;
    for (const obj of this.objects.values()) {
      const rec = obj.record;
      if (rec === undefined || !rec.geometry || obj._culledByCell === true || !rec.drawn || obj.wielderId) continue;
      const cell = objectFloodCell(rec.cellId & 0xffff, playerCell) & 0xffff;
      if (cell < 0x100 || drawnCells.has(cell)) continue;
      obj._culledByCell = true;
      rec.drawn = false;
    }
  }

  /**
   * A PhysicsScript scale ramp moved `anchor`'s root scale to `value` (PhysicsScriptPlayer `setScale`): the same scale goes to the record acgl2 draws: the object's own, the local player's
   * (the player has no ServerObject) or a held copy's. An anchor that is none of them (a static, a loose anchor) is not drawn from a record of this store: nothing to write.
   */
  recordScriptScale(anchor: ObjectRecord, value: number): void {
    if (anchor === this.records.self) { anchor.objScale = value; return; }
    // A held item's own ScaleHook (an elemental weapon that swells): the copy's record is the one acgl2 draws and the pose is composed from (HeldRecords.setHeldCopyScale). A child keeps its
    // own scale whatever its holder's (CPhysicsObj::UpdateChild: frames carry none), so the composed pose scales the item by `value` alone.
    if (anchor.heldGuid !== 0) { setHeldCopyScale(anchor, value); return; }
    const obj = this.objects.get(anchor.guid);
    if (obj !== undefined && obj.record === anchor) anchor.objScale = value;
  }

  /**
   * The object's place in the renderer's Y-up axes, read from its record into `out` (no allocation): what acgl2 draws it at, and where the markers and tags that follow an
   * object stand. False when the guid has no record. The local player's own record answers under its guid when it has no ServerObject of its own.
   */
  objectWorldPos(guid: number, out: { x: number; y: number; z: number }): boolean {
    let r = this.objects.get(guid)?.record;
    if (r === undefined && guid === this.playerGuid && this.playerGuid !== 0) r = this.records.self;
    if (r === undefined) return false;
    out.x = r.pos[0]; out.y = r.pos[1]; out.z = r.pos[2];
    return true;
  }

  /** Get objects near a world position within radius. */
  getObjectsInRange(wx: number, wz: number, radius: number): ServerObject[] {
    const r2 = radius * radius;
    const result: ServerObject[] = [];
    for (const obj of this.objects.values()) {
      const dx = obj.worldX - wx;
      const dz = obj.worldZ - wz;
      if (dx * dx + dz * dz <= r2) {
        result.push(obj);
      }
    }
    return result;
  }

  /**
   * Retail radar-dot eligibility, shared by the main-loop radar populate:
   * gmRadarUI::AddObject @ 004d9a00 refuses a UI-hidden object (bitfield
   * 0x80, BUG.uihidden-never-read) and any object whose
   * ACCWeenieObject::InqShowableOnRadar @ 0058c250 is false — RadarBehavior
   * must be ShowMovement / ShowAttacking / ShowAlways (Undefined, the
   * default when the wire omits it, and ShowNever get no blip).
   * BUG.radar-monsters-missing: the blip COLOR is not a gate — ACE sends no
   * RadarBlipColor for monsters (drudges, rats: ShowableOnRadar 2 only), and
   * retail's GetBlipColor colors them Creature gold from their type.
   * Range filtering stays at the call site (it needs player position).
   */
  static radarDotEligible(
    obj: Pick<ServerObject, 'radarBehavior' | 'uiHidden'>,
  ): boolean {
    return showableOnRadar(obj.radarBehavior, !!obj.uiHidden);
  }

  /**
   * FAITHFUL.581 — Apply a `GameMessagePublicUpdatePosition` Location
   * (PositionType=1) update. Distinct from the high-frequency
   * `UpdatePosition` (0xF748) which lerp-interpolates motion; this is a
   * one-shot teleport-style write triggered by server actions like an
   * ally setting Sanctuary or being moved by an admin. Skips interpolation
   * since the broadcast cadence is ad-hoc.
   *
   * For PositionTypes other than Location (Sanctuary/LinkedLifestone/etc.)
   * call sites should NOT use this path — those describe the visible
   * object's bind/portal destination, not its current location.
   */
  applyPublicLocationUpdate(
    guid: number,
    landblock: number,
    x: number, y: number, z: number,
    qw: number, qx: number, qy: number, qz: number,
  ): void {
    const obj = this.objects.get(guid);
    if (!obj) return;

    const wx = landblockX(landblock) * 192 + x;
    const wy = z;                                   // AC Z → Three.js Y
    const wz = landblockY(landblock) * 192 + y;     // AC Y → Three.js Z
    const cellId = landblock & 0xFFFF;
    // DECOMP.invented-terrain-snap — the server's Z as sent.
    const clampedY = wy;
    obj.objCellId = landblock >>> 0;

    obj.cellId = cellId;
    this.syncCellLighting(obj);
    // The spot it leaves counts as a change for a held blip miss (noteObjectPlaced sees only the new one here).
    this.noteObjectWorldChange(obj.worldX, obj.worldZ, wx, wz);
    obj.worldX = wx;
    obj.worldY = clampedY;
    obj.worldZ = wz;
    obj.serverPlace = { cell: landblock >>> 0, worldX: wx, worldY: clampedY, worldZ: wz };
    obj.serverPlaceAt = performance.now();
    obj.physics?.interp.stopInterpolating();
    obj.physics?.setPositionSimple({ cell: landblock >>> 0, pos: { x: wx, y: wz, z: clampedY }, orient: { w: qw, x: qx, y: qy, z: qz } });

    obj.position = { landblock, x, y, z, rw: qw, rx: qx, ry: qy, rz: qz };

    if (obj.record?.geometry) this.placeRoot(obj, wx, clampedY, wz);
  }

  /**
   * FAITHFUL.581 — Apply a `GameMessagePublicUpdateVital` (0x02E8) update
   * to a tracked ServerObject. The `attribute` is PropertyAttribute2nd
   * (per ACE: 1=Health, 3=Stamina, 5=Mana), distinct from the Vital
   * enum used in PrivateUpdateVital. Stores current + max on the
   * ServerObject so any HP-bar / vital overlay rendering can pick them up.
   *
   * Visible NPC targeting + fellowship-member vital bars both depend on
   * this. Pre-fix the message was silently dropped, so allied health
   * bars only updated on bulk FellowshipFullUpdate broadcasts (every
   * few seconds) and visible NPC HP never updated mid-combat — players
   * had to re-target to see the new value.
   */
  applyPublicVital(guid: number, attribute: number, current: number, max: number): void {
    const obj = this.objects.get(guid);
    if (!obj) return;
    // 1=Health, 3=Stamina, 5=Mana per PropertyAttribute2nd enum.
    if (attribute === 1) {
      obj.healthCurrent = current;
      obj.healthMax = max;
    } else if (attribute === 3) {
      obj.staminaCurrent = current;
      obj.staminaMax = max;
    } else if (attribute === 5) {
      obj.manaCurrent = current;
      obj.manaMax = max;
    }
  }

  /**
   * Handle MovementEvent (0xF74C) from server.
   *
   * Wire format (from aclogview CM_Movement.cs, after guid + instance_timestamp):
   *
   * MovementData header:
   *   movement_timestamp: uint16
   *   server_control_timestamp: uint16
   *   autonomous: uint8
   *   padding: 1 byte (DWORD align)
   *
   * MovementDataUnpack:
   *   movement_type: uint8 (0 = Invalid → InterpretedMotionState)
   *   movement_options: uint8
   *   style: uint16 (wire command index = lower 16 bits of stance)
   *
   * InterpretedMotionState (for type 0):
   *   bitfield: uint32
   *     bit 0: has current_style (uint16)
   *     bit 1: has forward_command (uint16)
   *     bit 2: has forward_speed (float32)
   *     bit 3: has sidestep_command (uint16)
   *     bit 4: has sidestep_speed (float32)
   *     bit 5: has turn_command (uint16)
   *     bit 6: has turn_speed (float32)
   *     bits 7-11: num_actions
   *   Commands read in order: style, forward, sidestep, turn (all uint16)
   *   Then speeds: forward, sidestep, turn (all float32)
   *   Then actions: each = command_index(uint16) + packed_sequence(uint16) + speed(float32)
   *
   * Wire command indices ARE the lower 16 bits of MotionCommand values.
   * Stances reconstruct as 0x80000000 | index.
   */
  handleMovementEvent(data: MovementEventData): void {
    const animated = this.animatedObjects.get(data.guid);
    if (!animated) {
      // STREAM.cold-creature-never-animates — an object whose sequence is
      // waiting on streamed files keeps its latest interpreted state
      // (CMotionInterp::move_to_interpreted_state holds it either way); the
      // streamed rebuild applies it. A MoveTo / TurnTo is not a state.
      const waiting = data.guid !== this.localPlayerGuid ? this.objects.get(data.guid) : undefined;
      if (waiting?.setupId && waiting.physics) { // missiles (no physics record) have no motion state
        const parsed = parseMovementData(data.movementData, true);
        if (parsed?.movementType === 0) this.pendingMotion.set(data.guid, { ...parsed, actions: [] });
        else if (parsed) this.pendingMotion.delete(data.guid);
      }
      return;
    }

    // 0xF74C body = MovementData with the 6-byte header form (movement +
    // server-control timestamps, autonomous byte, DWORD pad). The wire
    // decoding lives in @ac/network parseMovementData (shared with the
    // CreateObject PhysicsDesc Movement blob —
    // BUG.createobject-movement-placement-skipped).
    const parsed = parseMovementData(data.movementData, true);
    if (!parsed) return;

    this.applyParsedMotion(data.guid, animated, parsed, true);
  }

  /**
   * Apply a decoded MovementData to an animated entity — from a live
   * MovementEvent (0xF74C) or from a CreateObject's initial motion state
   * (BUG.createobject-movement-placement-skipped: ACE sends the object's
   * CurrentMotionState in the PhysicsDesc, so already-open doors, corpses,
   * and non-default creature poses render correctly on first sight instead
   * of waiting for their next live motion broadcast).
   */
  private applyParsedMotion(guid: number, animated: AnimatedEntity, parsed: ParsedMovementData, live = false): void {
    const styleIndex = parsed.styleIndex;
    const forwardCmd = parsed.forwardCommand;
    const sidestepCmd = parsed.sidestepCommand;
    const turnCmd = parsed.turnCommand;
    const forwardSpeed = parsed.forwardSpeed;
    const sidestepSpeed = parsed.sidestepSpeed;
    const turnSpeed = parsed.turnSpeed;

    // Our own character: retail applies only NON-autonomous movements to the
    // player (CPhysics::SetObjectMovement @ 00509690). A server MoveTo / TurnTo
    // for us (ACE CreateMoveToChain — the melee approach, Use approaches, the
    // cast turn) is run by the player's MoveToManager in main.ts. An
    // autonomous one is ACE echoing our own MoveToState back
    // (Player_Networking BroadcastMovement → MovementData IsAutonomous =
    // true): it is dropped whole — its commands list replayed every emote
    // key / *wave* a second time (BUG.own-emote-echo-plays-twice).
    const isServerMove = parsed.movementType === MovementType.MoveToObject || parsed.movementType === MovementType.MoveToPosition
      || parsed.movementType === MovementType.TurnToObject || parsed.movementType === MovementType.TurnToHeading;
    if (guid === this.localPlayerGuid) {
      if (parsed.autonomous) return;
      if (live) this.onLocalPlayerServerMotion?.();
      if (live) this.onLocalPlayerUnstick?.();
      if (isServerMove) {
        // unpack_movement @ 00524440 DoMotions the movement's style first for
        // every object, a MoveTo / TurnTo included (a melee approach begun in peace).
        if (live && parsed.styleIndex > 0) this.onLocalPlayerStyle?.(motionStanceFromIndex(parsed.styleIndex));
        this.onLocalPlayerMovement?.(parsed.movementType, { moveTo: parsed.moveTo, turnTo: parsed.turnTo });
        return;
      }
    } else {
      // MovementManager::unpack_movement @ 00524440: any movement first
      // cancels the object's MoveTo and unsticks it.
      const mover = this.objects.get(guid);
      if (mover) {
        mover.moveTo?.cancelMoveTo();
        mover.physics?.sticky.unStick();
      }
      // BUG.remote-stays-dead-after-respawn - a respawned player in view keeps their object, so this movement ends the death.
      if (animated.motionManager?.isDead && (isServerMove || (parsed.movementType === 0 && forwardCmd !== MOTION_DEAD_WIRE_INDEX))) {
        if (diesForGood(mover)) return;
        this.leaveDead(guid, animated.motionManager);
      }
      if (isServerMove) {
        // DECOMP.remote-turnto-dropped / DECOMP.remote-moveto-walk-seed —
        // cases 6-9 on any object: the style first (DoMotion(style) when it
        // differs), then the MoveToManager (controllers/MoveToManager.ts)
        // turns in place, runs / walks as get_command decides, and returns
        // to Ready — for every object, not only the ones chasing us.
        const mm = animated.motionManager;
        if (parsed.styleIndex > 0) {
          const fullStanceId = motionStanceFromIndex(parsed.styleIndex);
          if (mm.currentStyleId !== fullStanceId) {
            if (live && mm.currentStyleId !== 0) mm.changeStyle(fullStanceId); else mm.setStanceFromId(fullStanceId);
          }
        }
        if (mover) {
          const mgr = this.moveToManagerFor(mover);
          const runRate = performServerMovement(mgr, parsed.movementType, parsed, (id) => this.knowsObject(id));
          if (runRate !== null) mover.myRunRate = runRate;
        }
        return;
      }
    }
    if (parsed.movementType !== 0) return; // Types 1-5 — not InterpretedMotionState

    const mm = animated.motionManager;
    if (!mm) return;

    // For the local player, CharacterAnimController manages stance and forward
    // motion locally. Server-echoed movement events would reset the run/walk
    // cycle causing animation stutters. Only process action nodes (attacks) and
    // death for the local player.
    const isLocalPlayer = guid === this.localPlayerGuid;

    // Apply stance change (wire index = lower 16 bits). A style command equal
    // to the current style is a no-op (CMotionTable::GetObjectSequence
    // @ 00522860: `if (state->style == motion) return 1;`, ACE
    // MotionTable.cs:78) — the substate transition below then links from the
    // CURRENT substate (get_link(style, state->substate, …), MotionTable.cs:144).
    // Re-entering the style's default cycle on every event snapped an open
    // door shut (door 0x09000016's style default is Off) before its On→Off
    // link could be found, and replayed the opening swing on a re-sent On
    // (BUG.holdframe-cycle-renders-frame-zero). An event with no substate at
    // all still settles on the style default, as before.
    const fullStanceId = motionStanceFromIndex(styleIndex);
    const hasSubstate = forwardCmd > 0 || sidestepCmd > 0 || turnCmd > 0;
    // SWEEP1006 same-style stop — a live event in the current style with no
    // substate (a combat-stance player stopping: ACE leaves the forward
    // command out) is applied as Ready through its link, keeping a swing or
    // emote in progress (move_to_interpreted_state @ 005289c0 →
    // apply_interpreted_movement: the style DoInterpretedMotion is a no-op,
    // the Ready one runs GetObjectSequence's SubState branch). Only a
    // CreateObject's state snaps to the style default.
    const sameStyleStop = live && styleIndex > 0 && !isLocalPlayer && !hasSubstate
      && mm.currentStyleId === fullStanceId && !!mm.activeMotionTable;
    if (styleIndex > 0 && !isLocalPlayer && !sameStyleStop && (mm.currentStyleId !== fullStanceId || !hasSubstate)) {
      // A live style change (a player drawing a weapon, a monster going to
      // combat) plays its transition (MotionManager.changeStyle — the
      // GetObjectSequence style branch); the state a CreateObject carries is
      // simply where the object already is. The style plays at 1.0, not the
      // forward speed (DECOMP.style-change-speed): MovementManager::
      // unpack_movement @ 00524440 and apply_interpreted_movement @ 00528600
      // DoMotion the style with a default MovementParameters (speed 1.0) —
      // a player drawing a weapon while running drew it 2–3× fast.
      if (live && mm.currentStyleId !== fullStanceId && mm.currentStyleId !== 0) mm.changeStyle(fullStanceId, 1.0);
      else mm.setStanceFromId(fullStanceId, 1.0);
    }

    // Wire format: forwardCmd is the low 16 bits of a MotionCommand.X value.
    if (forwardCmd === MOTION_DEAD_WIRE_INDEX) {
      // Death animation — always apply, even for local player
      mm.playDeath(forwardCmd, forwardSpeed);
      this.dyingObjects.add(guid);
      // BUG.dying-creature-loses-collision — it keeps its collision (and
      // stops missiles) until its DeleteObject; dyingObjects only gates targeting.
      const deadObj = this.objects.get(guid);
      if (deadObj?.motionState) Object.assign(deadObj.motionState, readyMotion(), { forward: MotionCommand.Dead, forwardSpeed });
      // A fresh motion table state for the corpse (the next frame makes it at Dead): no modifier outlives the death.
      if (deadObj) deadObj.seqTable = undefined;
      return;
    }

    // Our own character standing back up. The server's next non-autonomous
    // movement after its Dead leaves the Dead substate: retail applies a
    // server movement to the player like any other (SetObjectMovement
    // @ 00509690); GetObjectSequence's link(Dead → Ready) is absent from
    // the human table, so the body returns to the Ready cycle. The AC1999 server's Revive (WeenieObject.cpp) re-sends Dead
    // with the lifestone position (0xF619), then StopCompletely and the
    // peace stance, then the vitals; when the vitals were applied first, the
    // late Dead held the character as a corpse that walked around lying down.
    // (ACE's "Stand back up" SetCombatMode after the death teleport is the
    // same signal.)
    if (isLocalPlayer && !parsed.autonomous && mm.isDead) {
      if (forwardCmd > 0) this.leaveDead(guid, mm, forwardCmd, forwardSpeed);
      else this.leaveDead(guid, mm);
    }

    // Retail CPhysics::SetObjectMovement @ 00509690 applies a movement to the
    // player object unless it is AUTONOMOUS (`if (!autonomous || !isPlayer)
    // unpack_movement`): the server's own motions for the player — ACE sends
    // a melee swing (Player_Melee DoSwingMotion) and Eat / Drink / Read
    // (Food/Healer UseItem motions) as a non-autonomous ForwardCommand —
    // play on the local character too. CharacterAnimController owns the
    // local locomotion cycle, so such a command plays as a one-shot action
    // (the server's following Ready is the controller's to handle); an
    // action already playing with the same command (a local prediction such
    // as a typed emote) is not restarted.
    //
    // A SUBSTATE-class command (the talisman cast gestures MagicBlast…
    // MagicPray 0x2b–0x39, CastSpell, Eat / Drink / Reading) is not a
    // one-shot: GetObjectSequence plays link(Ready → gesture), then the
    // gesture's hold cycle (framerate 0 — hands held out), and the server's
    // following Ready plays link(gesture → Ready) — the release / throw
    // (ACE Player_Magic DoCastGesture → FinishCast's Ready; human table
    // 0x09000001: link 0x490003→0x40000032 = 0x0300059d frames 0–21, cycle
    // 0x490032 holds frame 21, link 0x490032→0x41000003 = frames 21–52).
    // Played as a one-shot it snapped back to Ready and the release never
    // showed. ACTION-class commands (the windups MagicPowerUp01–10
    // 0x1000006f–78, swings) stay one-shots.
    //
    // The missile sequence is substates too (GAP.10; ACE Player_Missile
    // EnqueueMotionPersist(aim level), then Creature_Missile
    // ReloadMissileAmmo's Reload and Ready): Aim* 0x4000001e–2a hold the aim
    // frame, Reload 0x40000016 holds the arrow drawn back, and the Ready
    // plays link(Reload → Ready) — the nock (bow 0x030004ae frames 0–22,
    // hold 22, then 22–end). Atlatl / thrown link(Aim → Reload) 0x030004b0
    // frames 18–end is the throw itself. As one-shots the reload snapped
    // back at frame 22 and the throw never played
    // (BUG.missile-aim-reload-played-as-actions).
    if (isLocalPlayer && !parsed.autonomous) {
      // The style first: a swing or a reload is keyed to the server's style.
      if (styleIndex > 0 && live) this.onLocalPlayerStyle?.(fullStanceId);
      applyServerForwardToLocalPlayer(mm, forwardCmd, forwardSpeed, fullStanceId, sidestepCmd, turnCmd, this.actionMotionDone(guid));
    }

    // The object's interpreted motion state (CMotionInterp::
    // move_to_interpreted_state): forward, sidestep and turn with their
    // speeds — an absent forward command is Ready (ACE InterpretedMotionState
    // default). GetObjectSequence decides which of them is the substate the
    // sequence plays and which only add their physics (world/RemoteMotion
    // resolveMotion): a creature strafing or pivoting in place with Ready
    // forward plays the sidestep / turn cycle, a runner who turns keeps
    // running. The state also gives the sequence its velocity / omega
    // (DECOMP.remote-motion-no-displacement, updateAnimations).
    // Skip for local player — CharacterAnimController handles this locally.
    if (!isLocalPlayer) {
      const obj = this.objects.get(guid);
      const full = (wire: number): number => (motionCommandFromWireIndex(wire) ?? wire) >>> 0;
      const fullForward = forwardCmd > 0 ? full(forwardCmd) : MotionCommand.Ready;
      const forwardIsAction = forwardCmd > 0 && isActionCommand(fullForward);
      const st = obj?.motionState;
      if (st) {
        if (!forwardIsAction) { st.forward = fullForward; st.forwardSpeed = forwardCmd > 0 ? forwardSpeed : 1; }
        // apply_interpreted_movement @ 00528600: a RunForward state's speed is
        // the object's run rate from now on (my_run_rate) — what the
        // InterpolationManager's catch-up speed (get_adjusted_max_speed) and
        // a leave-ground velocity scale by once it stops running.
        if (obj && st.forward === MotionCommand.RunForward) obj.myRunRate = st.forwardSpeed;
        // The motion table keys only the right-hand turn / sidestep: a left
        // one is the right one at negative speed (adjust_motion's direction
        // flip), so the sequence plays the cycle backwards.
        const side = sidestepCmd > 0 ? full(sidestepCmd) : 0;
        st.sidestep = side === MotionCommand.SideStepLeft ? MotionCommand.SideStepRight : side;
        st.sidestepSpeed = side === MotionCommand.SideStepLeft ? -sidestepSpeed : sidestepSpeed;
        const turn = turnCmd > 0 ? full(turnCmd) : 0;
        st.turn = turn === MotionCommand.TurnLeft ? MotionCommand.TurnRight : turn;
        st.turnSpeed = turn === MotionCommand.TurnLeft ? -turnSpeed : turnSpeed;
        // move_to_interpreted_state @ 005289c0 -> apply_current_movement: the whole state through the object's
        // own motion table, every message (MOVE.observer-strafe-turn).
        // An action-class forward leaves the forward as it was; the sidestep and turn still apply (:282231-282250).
        if (obj) this.applyRemoteSequence(obj, mm);
      }
      if (forwardIsAction) {
        // An ACTION-class forward command is a one-shot (setForwardMotion queues it).
        mm.setForwardMotion(MotionManager.compositeKey(fullStanceId, forwardCmd), forwardSpeed, this.actionMotionDone(guid));
      } else if (hasSubstate) {
        if (obj && mm.activeMotionTable) {
          this.playMotionState(obj, mm);
        } else if (forwardCmd > 0 && forwardCmd !== MOTION_READY_WIRE_INDEX) {
          // No motion table to resolve against: the forward command, else
          // the sidestep, else the turn (ACE keeps forward at Ready while
          // strafing / pivoting in place).
          mm.setForwardMotion(MotionManager.compositeKey(fullStanceId, forwardCmd), forwardSpeed);
        } else if (sidestepCmd > 0) {
          mm.setForwardMotion(MotionManager.compositeKey(fullStanceId, sidestepCmd), sidestepSpeed);
        } else if (turnCmd > 0) {
          mm.setForwardMotion(MotionManager.compositeKey(fullStanceId, turnCmd), turnSpeed);
        } else {
          mm.setForwardMotion(MotionManager.compositeKey(fullStanceId, forwardCmd), forwardSpeed);
        }
      } else if ((styleIndex === 0 || sameStyleStop) && obj && mm.activeMotionTable) {
        // BUG.remote-stop-without-style — a stop with no style and no
        // substate still settles on Ready. The retail client packs
        // CurrentStyle only off NonCombat (RawMotionState::Pack @ 0051ed10),
        // so ACE broadcasts a peace-mode player's stop as style 0 with no
        // forward command (MovementData(Creature, MoveToState)). Retail
        // applies the whole state regardless: unpack_movement @ 00524440 →
        // CMotionInterp::move_to_interpreted_state @ 005289c0 copies it
        // (absent forward = Ready, InterpretedMotionState::UnPack @ 0051f400)
        // and apply_current_movement. The style branch above only settles a
        // stop that names a style, so these players walked in place forever.
        this.playMotionState(obj, mm);
      }
    }

    // Apply one-shot action commands (attacks, emotes, etc.) from the
    // MotionItem commands list (count at bitfield bits 7+).
    // SWEEP1006 action stamps — CMotionInterp::move_to_interpreted_state
    // @ 005289c0: an action plays only when its 15-bit server_action_stamp
    // is newer than the object's last (retail senders repeat an action until
    // it completes), and on our own character only when it is not
    // autonomous (bit 15, ACE MotionItem.PackedSequence).
    for (const action of parsed.actions) {
      if (action.command <= 0) continue;
      const stamp = action.sequence & 0x7fff;
      const autonomous = (action.sequence & 0x8000) !== 0;
      if (!this.actionStampIsNewer(stamp, this.serverActionStamps.get(guid) ?? 0)) continue;
      if (isLocalPlayer && autonomous) continue;
      this.serverActionStamps.set(guid, stamp);
      const key = MotionManager.compositeKey(fullStanceId, action.command);
      const full = motionCommandFromWireIndex(action.command);
      mm.queueAction(key, action.speed, full !== undefined && isActionCommand(full) ? this.actionMotionDone(guid) : undefined);
    }

    // MovementManager::unpack_movement @ 00524440 case 0: after move_to_interpreted_state, a movement carrying a
    // sticky guid (ACE DoSwingMotion: every swing, the swing's target) sticks the object to it
    // (CPhysicsObj::stick_to_object @ 005127e0 -> StickyManager::StickTo @ 00555710): it faces the target and
    // closes to a 0.3 m gap for up to 1 s (world/RemotePhysics.ts StickyManager; our own character:
    // player/LocalSticky.ts). Its unstick already ran at the top (every movement unsticks first).
    if (live && parsed.stickyObject) {
      if (isLocalPlayer) this.onLocalPlayerStick?.(parsed.stickyObject);
      else this.stickObjectTo(guid, parsed.stickyObject);
    }
  }

  /**
   * The object leaves the Dead substate for `motionWire`. Retail keeps no dead latch: Dead is a substate, replaced by the forward command of
   * the next movement (CMotionInterp::move_to_interpreted_state @ 005289c0, an absent one being Ready). Without this a finished
   * action returns to the Dead cycle (MotionManager.advanceFinishedNode), so a respawned player fought lying down between swings.
   * The interpreted state goes back to Ready with it: an action-class forward leaves that state as it was, which was Dead.
   */
  private leaveDead(guid: number, mm: MotionManager, motionWire = MOTION_READY_WIRE_INDEX, speed = 1.0): void {
    mm.revive();
    this.dyingObjects.delete(guid);
    const obj = this.objects.get(guid);
    if (obj?.motionState) {
      Object.assign(obj.motionState, readyMotion());
      obj.seqTable = undefined;
    }
    mm.setForwardMotion(MotionManager.compositeKey(mm.currentStyleId, motionWire), speed);
  }

  /** CPhysicsObj::stick_to_object @ 005127e0 for a remote object: an unknown target is ignored, its radius is its own. */
  private stickObjectTo(guid: number, targetGuid: number): void {
    if (!this.stickySwings) return;
    const body = this.objects.get(guid)?.physics;
    const t = this.targetInfo(targetGuid);
    if (!body || !t) return;
    body.sticky.stickTo(targetGuid >>> 0, t.radius, performance.now() / 1000);
  }

  /**
   * CMotionInterp::MotionDone @ 00527ec0: an Action-class motion (0x10000000: a swing, an emote) finishing at
   * the head of the pending motions unsticks its object (CPhysicsObj::unstick_from_object).
   */
  private actionMotionDone(guid: number): () => void {
    return () => {
      if (guid === this.localPlayerGuid) this.onLocalPlayerUnstick?.();
      else this.objects.get(guid)?.physics?.sticky.unStick();
    };
  }

  /** Remove all objects. */
  clear(): void {
    this.maintReleased.clear();
    this.dyingObjects.clear();
    this.projectiles.clear();
    this.droppedMissiles.clear();
    this.destructionQueue.clear();
    for (const guid of [...this.objects.keys()]) {
      this.forceDelete(guid, 'clear');
    }
    // The teardown logs itself ("World state torn down"); no burst report.
    this.removals.length = 0;
  }

  /**
   * Update all server objects one frame — each remote object's
   * `CPhysicsObj::update_object`: its MoveToManager steps
   * (`MoveToManager::UseTime`), its sequence advances and yields the root
   * motion + velocity / omega offset (`CPartArray::Update`), and its physics
   * moves it by that offset, the interpolation / sticky adjustments and its
   * own velocity (`UpdatePositionInternal @ 00512c30`, world/RemotePhysics).
   * Call once per frame from the render loop.
   *
   * SOUND.hook-stall-burst — a step longer than HUGE_QUANTUM (2 s: a
   * backgrounded tab, a long load) advances nothing: update_object @
   * 00515d10 only resets update_time, so no sequence frames are stepped and
   * none of their hooks (footsteps, swing sounds) replay at once on return.
   */
  /** The local player's Setup and placement (main installs it): the player has no ServerObject, and its part frames need them. */
  selfPartHost: { setupId(): number; placement(): number } | null = null;
  /** setupId -> placement -> the Setup's part placement frames by part index (built once per pair). */
  private readonly restFrameCache = new Map<number, Map<number, Frame[]>>();

  /** The Setup's part frames at `placement` by Setup part index (the pose its part nodes start at); null when the Setup does not load. */
  private restFramesOf(setupId: number, placement: number): readonly Frame[] | null {
    let byPlacement = this.restFrameCache.get(setupId);
    const hit = byPlacement?.get(placement);
    if (hit !== undefined) return hit;
    if (byPlacement === undefined) { byPlacement = new Map(); this.restFrameCache.set(setupId, byPlacement); }
    const frames: Frame[] = []; // stays empty when the Setup does not load: cached all the same, so a failing Setup is not reloaded every frame
    let setup: ReturnType<SetupModelRenderer['loadSetupModel']> | null = null;
    try { setup = this.setupModelRenderer.loadSetupModel(setupId); } catch { setup = null; }
    if (setup) {
      try { for (const p of getPartPlacements(setup, placement)) frames[p.partIndex] = p.frame; } catch { frames.length = 0; } // a Setup without part data: no rest pose (the animation frames still publish)
    }
    byPlacement.set(placement, frames);
    return frames;
  }

  /** Write `rec`'s part frames from the animation's pose now (C5b; see PartFrameWriter). */
  private publishFrames(rec: ObjectRecord, guid: number, setupId: number, placement: number): void {
    writePartFrames(rec, this.partFramesOf(guid), this.restFramesOf(setupId, placement), this.animationFrame);
  }

  /**
   * C1b-3d-2: the held copies' poses, composed from records. The holder's frames are asked of the host (`partFramesOf`: what the holder was drawn with this step, a frozen or
   * 30 Hz-held pose included), never read back from the holder's record.
   */
  private readonly heldBase: HeldBase = { setupId: 0, placement: PLACEMENT_RESTING, frames: null }; // one answer object, rewritten per ask: the per-frame writer allocates nothing
  private readonly heldPoses = new HeldCopyPoses({
    baseOf: (holder): HeldBase | null => {
      const b = this.heldBase;
      if (holder === this.records.self) {
        const host = this.selfPartHost;
        if (host === null || this.localPlayerGuid === 0) return null;
        b.setupId = host.setupId(); b.placement = host.placement(); b.frames = this.partFramesOf(this.localPlayerGuid);
        return b;
      }
      const obj = this.objects.get(holder.guid);
      if (obj === undefined || obj.record !== holder) return null;
      b.setupId = obj.setupId; b.placement = obj.placement ?? PLACEMENT_RESTING; b.frames = this.partFramesOf(obj.guid);
      return b;
    },
    setupOf: (setupId) => { try { return this.setupModelRenderer.loadSetupModel(setupId); } catch { return null; } },
  });

  /** The animation step's counter as a stamp that is never 0 (a copy composed before the first step is still composed). */
  private heldStamp(): number { return this.animationFrame > 0 ? this.animationFrame : 1; }

  /**
   * Every object that has a live part emitter (`wantPartFrames`) gets its part frames written, and every held copy something wants (an emitter on it) gets its pose composed from its
   * holder's; run once per frame, after the animation step and before the particles.
   */
  private publishWantedPartFrames(): void {
    const stamp = this.heldStamp();
    for (const obj of this.objects.values()) {
      const rec = obj.record;
      if (rec === undefined || !rec.geometry) continue;
      if (rec.wantPartFrames > 0) this.publishFrames(rec, obj.guid, obj.setupId, obj.placement ?? PLACEMENT_RESTING);
      if (rec.held.length > 0) this.heldPoses.publish(rec, stamp);
    }
    const self = this.records.self, host = this.selfPartHost;
    if (host !== null && this.localPlayerGuid !== 0) {
      if (self.wantPartFrames > 0) this.publishFrames(self, this.localPlayerGuid, host.setupId(), host.placement());
      if (self.held.length > 0) this.heldPoses.publish(self, stamp);
    }
  }

  /** An emitter just started riding a part of `root`'s object (or a held copy, any part or its root): write its part frames (its pose) for this frame now (the animation step has already run). */
  private readonly publishFor = (_root: object, rec: ObjectRecord): void => {
    if (rec.heldGuid !== 0) { this.heldPoses.publishCopy(rec, this.heldStamp()); return; }
    if (rec === this.records.self) {
      const host = this.selfPartHost;
      if (host !== null && this.localPlayerGuid !== 0) this.publishFrames(rec, this.localPlayerGuid, host.setupId(), host.placement());
      return;
    }
    const obj = this.objects.get(rec.guid);
    if (obj !== undefined && obj.record === rec) this.publishFrames(rec, obj.guid, obj.setupId, obj.placement ?? PLACEMENT_RESTING);
  };

  updateAnimations(deltaTime: number): void {
    this.animationFrame++;
    this.animationFrameDt = Math.max(0, deltaTime);
    this.animationTime += this.animationFrameDt;
    if (deltaTime > HUGE_QUANTUM) return;
    const now = performance.now() / 1000;
    const env = this.physicsEnv;
    const stepped = new Set<number>();
    // dreamweave/perf/activityGate.ts: the player's position, read once (null = the gate is off, or there is no player yet).
    // dreamweave/perf/animLod.ts: the lever (0 = off) and the player's position, read once.
    const lever = animLodDistance();
    const needMe = this.activityGate || lever > 0;
    const me = needMe ? this.localPlayerPosition?.() ?? null : null;
    const gateMe = this.activityGate ? me : null;
    const lodMe = lever > 0 ? me : null;
    let inactive = 0;
    let lodFrozen = 0, lodAnimated = 0;
    for (const obj of this.objects.values()) {
      if (!obj.record?.geometry) continue;
      // BUG.teleport-leaves-stale-objects — CPhysicsObj::update_object
      // returns at once for an object with no cell (lost, or picked up —
      // DECOMP.pickup-event-ignored).
      if (obj.lostCell || obj.outOfWorld) continue;
      const body = obj.physics;
      // A carried / wielded object is placed by its parent, not by physics.
      if (!body || !body.inCell || obj.wielderId) { if (obj.animLod?.frozen) this.animLodThaw(obj.animLod); continue; }
      // dreamweave/perf/animLod.ts: a creature past the lever and not engaged holds its pose (no sequence step, no part matrices).
      const lodOn = this.animLodUpdate(obj, body, lodMe);
      if (lodOn) lodFrozen++;
      // CPhysicsObj::update_object @ 00515d10: an object more than 96 m from the player is not active, and
      // UpdateObjectInternal @ 005156b0 does nothing for it (no MoveTo step, no sequence / hooks, no physics step).
      // A position received for it is still placed (applyPositionUpdate). Our own character is never gated.
      if (gateMe && this.beyondActivityRange(obj, body, gateMe)) {
        inactive++;
        stepped.add(obj.guid); // the catch-all loop below must not advance its sequence either
        continue;
      }
      if (lodOn) {
        // Frozen by distance: the MoveTo step and the physics step still run, the sequence and the pose do not. Only a creature that is
        // standing is frozen (animLodUpdate: a motion state that is not idle, or a body being moved by the server, keeps it animating),
        // so the sequence would add no root motion; the server's position nodes still interpolate the body.
        if (obj.checkEthereal) this.setEthereal(obj, false);
        obj.moveTo?.useTime();
        stepped.add(obj.guid);
        const lodT = recorderMarks.begin();
        body.update(deltaTime, null, env, now);
        this.syncBodyToMesh(obj);
        recorderMarks.end(REC_MARK.animMove, lodT);
        continue;
      }
      // UpdateObjectInternal @ 005156b0: a held object (CHECK_ETHEREAL)
      // tries set_ethereal(0) again before it moves.
      if (obj.checkEthereal) this.setEthereal(obj, false);
      obj.moveTo?.useTime();
      const anim = this.animatedObjects.get(obj.guid);
      let offset = null;
      let seqStep: SequenceStepInfo | undefined;
      if (anim && obj.guid !== this.localPlayerGuid) {
        const mm = anim.motionManager;
        const seq = this.syncRemoteSequence(obj, mm);
        const physics = seq ? seq.physics() : sequencePhysicsFor(mm.activeMotionTable, mm.currentStyleId, this.appliedMotionState(obj));
        const motion = { frame: identityFrame(), velocity: physics.velocity, omega: physics.omega };
        // MOVE.chunked-motion-judder — how the sequence stepped, for the draw lag.
        const player = mm.animationPlayer as AnimationPlayer | undefined;
        // A Hidden object is drawn but frozen: UpdatePositionInternal @ 00512c30 skips CPartArray::Update @ 00517db0 (the
        // sequence step, its root motion and its hooks) and the physics step while 0x4000 is set. It stays in `stepped` so
        // the catch-all loop below does not advance it either; the body still runs (it takes no offset while Hidden).
        if ((obj.physicsState & PhysicsState.Hidden) === 0) {
          player?.takeSteps();
          // 30 Hz limb posing (AnimatedEntity.update -> updateQuantised): everything but the player's own character and what it wields.
          anim.everyFrame = this.isOwnCharacterOrBelongsToIt(obj);
          const poseT = recorderMarks.begin();
          anim.update(deltaTime, motion);
          recorderMarks.end(REC_MARK.animPose, poseT);
          if ((obj.itemType & ItemType.Creature) !== 0) lodAnimated++;
          offset = motion.frame;
          if (player) seqStep = { steps: player.takeSteps(), phase: player.stepPhase, epoch: player.nodeEpoch };
        }
        stepped.add(obj.guid);
      }
      const moveT = recorderMarks.begin();
      body.update(deltaTime, offset, env, now, seqStep);
      this.syncBodyToMesh(obj);
      recorderMarks.end(REC_MARK.animMove, moveT);
    }

    // Update projectile physics (velocity + gravity + rotation)
    this.updateProjectiles(deltaTime, gateMe);

    // Setup DefaultAnimation loops (objects without a motion table).
    for (const [guid, d] of this.defaultAnims) {
      const o = this.objects.get(guid);
      if (!o?.record?.geometry || this.animatedObjects.has(guid)) { this.defaultAnims.delete(guid); continue; }
      if (o.lostCell || o.outOfWorld) continue;
      // Frozen while Hidden: UpdatePositionInternal @ 00512c30 skips CPartArray::Update.
      if ((o.physicsState & PhysicsState.Hidden) !== 0) continue;
      d.player.update(deltaTime);
    }

    // Advance the other animations (the local player's, objects not in a cell).
    for (const [guid, anim] of this.animatedObjects) {
      if (stepped.has(guid)) continue;
      if (guid === this.localPlayerGuid && this.localPlayerSequenceStepped) continue;
      // A lost-cell object's sequence stands still: no frames, no hooks.
      const o = this.objects.get(guid);
      if (o?.lostCell || o?.outOfWorld) continue;
      // What a character wields poses with it: every frame for our own, 30 Hz for anyone else's (the local player's own entity keeps its flag).
      if (o && guid !== this.localPlayerGuid) anim.everyFrame = this.isOwnCharacterOrBelongsToIt(o);
      const restT = recorderMarks.begin();
      anim.update(deltaTime);
      recorderMarks.end(REC_MARK.animPose, restT);
    }
    this.inactiveLastFrame = inactive;
    animLodStats.frozenCreatures = lodFrozen;
    animLodStats.animatedCreatures = lodAnimated;
    this.publishWantedPartFrames();
  }

  /**
   * dreamweave/perf/animLod.ts: whether an object is exempt from the distance freeze because the player selected or targets it
   * (main.ts sets it from the selected object and the current target). Null = nothing is exempt.
   */
  animLodExempt: ((guid: number) => boolean) | null = null;
  private readonly animLodSignals: EngagedSignals = { isPlayer: false, selected: false, motionsPending: false, combatStance: false, moving: false, displaced: false };

  /**
   * The distance freeze for one creature (an object with a motion table and the Creature item type), called once per frame from
   * updateAnimations. `me` is null when the lever is off or there is no player: any frozen object is thawed. Freezing composes every part's
   * pose (it is not stepped, so its part frames stay); thawing resumes the sequence the same frame. Returns whether the object is
   * frozen this frame.
   */
  private animLodUpdate(
    obj: ServerObject, body: RemotePhysicsObject, me: { x: number; z: number; y?: number } | null,
  ): boolean {
    const rec = obj.animLod;
    if (!me) { if (rec?.frozen) this.animLodThaw(rec); return false; }
    if ((obj.itemType & ItemType.Creature) === 0 || !obj.record?.geometry) return false;
    const anim = this.animatedObjects.get(obj.guid);
    if (!anim || obj.guid === this.localPlayerGuid || obj.guid === this.playerGuid) return false;
    const mm = anim.motionManager;
    const style = mm.currentStyleId;
    const table = mm.activeMotionTable;
    const sig = this.animLodSignals; // one scratch object: no allocation per creature per frame
    sig.isPlayer = (obj.objectDescFlags & ObjectDescriptionFlag.Player) !== 0;
    sig.selected = this.animLodExempt?.(obj.guid) === true;
    const r = rec ?? (obj.animLod = { frozen: false, engagedUntil: 0, anchor: newMoveAnchor(body.pos, body.orient), deathSeen: false });
    // A death with no link into Dead sets neither motionsPending nor the hold (MotionManager.playDeath), so the moment the creature
    // turns dead is a signal of its own (the 3 s tail then covers the fall and the Dead cycle's first frame); once that has played, a
    // dead creature that lingers may freeze again. A streamed animation that missed is only put on the player by its retry.
    const justDied = mm.isDead && !r.deathSeen;
    r.deathSeen = mm.isDead;
    sig.motionsPending = mm.motionsPending || mm.isHoldingForAnimation || mm.animationMissed || justDied;
    // Beyond the 96 m activity gate nothing of the creature is stepped, so nothing that needs stepping shows there: a combat stance, a
    // locomotion state and a displacement do not thaw it. (Motions pending, the selected target, a player and a death still do: they are
    // events, not poses.) The anchor still follows the body, so a creature that crosses back in has no stale displacement to report.
    const dx = me.x - body.pos.x, dy = me.z - body.pos.y, dz = (me.y ?? body.pos.z) - body.pos.z;
    const distSq = dx * dx + dy * dy + dz * dz;
    const stepped = !this.activityGate || physicsActive(distSq);
    // A style other than NonCombat and the table's own default (peace stance: a creature's table may default to another style).
    sig.combatStance = stepped && style !== 0 && style !== MotionStance.NonCombat && style !== (table?.defaultStyle ?? MotionStance.NonCombat);
    // Owner ruling 2026-12-10: a creature that begins acting thaws: its motion state is locomotion (a walk, a run, a sidestep, a turn;
    // held postures do not count), or a server position update is translating or turning it (a held creature would slide on frozen
    // legs). An attack or a cast on ANYONE reaches us as the creature's own action motion (motionsPending above), whoever the target is.
    const displaced = animLodDisplaced(r.anchor, body.pos, body.orient);
    sig.moving = stepped && animLodMoving(obj.motionState);
    sig.displaced = stepped && displaced;
    const engaged = animLodEngaged(sig);
    if (engaged) r.engagedUntil = this.animationTime + ANIM_LOD_ENGAGED_HOLD_S;
    const frozen = r.engagedUntil <= this.animationTime && animLodFrozen(r.frozen, distSq, animLodDistance());
    if (frozen === r.frozen) return frozen;
    if (frozen) { r.frozen = true; animLodStats.freezes++; }
    else this.animLodThaw(r);
    return frozen;
  }

  /**
   * Diagnostics (acDebug.animLodCensus, the perf-lab census): one entry per animated creature in the world, with its distance from the
   * player (m, 3-D), whether it is frozen now and whether an engaged signal holds it awake (the hold counts).
   */
  animLodCensus(): Array<{ guid: number; d: number; frozen: boolean; engaged: boolean; gated: boolean }> {
    const me = this.localPlayerPosition?.() ?? null;
    const out: Array<{ guid: number; d: number; frozen: boolean; engaged: boolean; gated: boolean }> = [];
    if (!me) return out;
    for (const obj of this.objects.values()) {
      const body = obj.physics;
      if (!obj.record?.geometry || !body || (obj.itemType & ItemType.Creature) === 0 || !this.animatedObjects.has(obj.guid)) continue;
      if (obj.guid === this.localPlayerGuid || obj.guid === this.playerGuid) continue;
      const dx = me.x - body.pos.x, dy = me.z - body.pos.y, dz = (me.y ?? body.pos.z) - body.pos.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      out.push({ guid: obj.guid, d, frozen: obj.animLod?.frozen === true, engaged: (obj.animLod?.engagedUntil ?? 0) > this.animationTime, gated: !physicsActive(d * d) });
    }
    return out;
  }

  private animLodThaw(r: AnimLodRecord): void {
    r.frozen = false;
    animLodStats.thaws++;
  }

  /**
   * The retail 96 m physics-activity gate (dreamweave/perf/activityGate.ts): set by main.ts from `?activitygate`
   * (on by default in DreamWeave); false (the default) = every object is stepped every frame, as before.
   */
  activityGate = false;
  /** How many objects, missiles aside, the last updateAnimations left inactive (beyond 96 m of the player): diagnostics and tests. */
  inactiveLastFrame = 0;

  /**
   * `CPhysicsObj::update_object @ 00515d10`: whether `obj` is past the activity range. The distance is the 3-D offset from
   * the player to the object's body (`me` is THREE axes: x, z horizontal, y the feet; the body is AC axes), the same offset
   * `applyPositionUpdate` and `transitionFor` measure. Our own character is never beyond it.
   */
  private beyondActivityRange(
    obj: ServerObject, body: { readonly pos: { x: number; y: number; z: number } }, me: { x: number; z: number; y?: number },
  ): boolean {
    if (obj.guid === this.localPlayerGuid || obj.guid === this.playerGuid) return false;
    const dx = me.x - body.pos.x, dy = me.z - body.pos.y, dz = (me.y ?? body.pos.z) - body.pos.z;
    return !physicsActive(dx * dx + dy * dy + dz * dz);
  }

  /** Copy an object's physics position (AC axes) onto its world coordinates and mesh (THREE axes). */
  private syncBodyToMesh(obj: ServerObject): void {
    const body = obj.physics;
    if (!body) return;
    obj.worldX = body.pos.x;
    obj.worldY = body.pos.z;
    obj.worldZ = body.pos.y;
    obj.bodySyncedAt = performance.now();
    if (!obj.record?.geometry || obj.wielderId || obj.outOfWorld) return;
    // MOVE.chunked-motion-judder — the mesh is drawn between the body's
    // whole-frame steps; worldX / Y / Z stay the simulated position.
    const draw = body.drawPosition();
    this.placeRoot(obj, draw.x, draw.z, draw.y);
    const [qx, qy, qz, qw] = acQuatToThree(body.drawOrientation());
    this.turnRoot(obj, qx, qy, qz, qw);
  }

  /** BUG.ac1999-monster-jitter — `[AC:Move] correction` lines for far creature corrections. */
  private readonly correctionLog = DW_DIAG_BUILD ? new CreatureCorrectionLog() : null; // DreamWeave fork: dev and probe builds only

  /** What remote physics reads from the world: the terrain height (AC z) outdoors. */
  private readonly physicsEnv: RemotePhysicsEnv = {
    terrainHeight: (x, y) => this.terrainCollision?.getHeightAt(x, y) ?? null,
    // BUG.ac1999-monster-jitter — the land's contact plane (three.js normal → AC axes).
    terrainNormal: (x, y) => {
      const n = this.terrainCollision?.getTriangleNormalAt?.(x, y);
      return n ? { x: n.x, y: n.z, z: n.y } : null;
    },
    landingZ: (cell, x, y, z, spheres) => this.objectLandingQuery?.(cell, x, y, z, spheres) ?? null,
    surfaceCellAt: (x, y, z, preferred) => this.surfaceCells?.surfaceCellAt(x, y, z, preferred) ?? 0,
    holdsSurfaceCell: (cell) => this.surfaceCells?.holdsSurfaceCell(cell) ?? false,
    surfaceFloorZ: (x, y, z) => this.surfaceCells?.surfaceFloorZ(x, y, z) ?? null,
  };

  /** Whether this client knows object `id` (CObjectMaint::GetObjectA) — us included. */
  private knowsObject(id: number): boolean {
    return id === this.playerGuid || id === this.localPlayerGuid || this.objects.has(id);
  }

  /** A MoveTo / TurnTo / sticky target's position (AC axes), radius and height. */
  targetInfo(id: number): { pos: SeqV3; radius: number; height: number } | null {
    if (id === this.playerGuid || id === this.localPlayerGuid) {
      const me = this.localPlayerPosition?.();
      if (!me) return null;
      return { pos: { x: me.x, y: me.z, z: me.y ?? 0 }, radius: me.radius, height: me.height ?? 0 };
    }
    const t = this.objects.get(id);
    if (!t) return null;
    const pos = t.physics?.inCell ? { ...t.physics.pos } : { x: t.worldX, y: t.worldZ, z: t.worldY };
    return { pos, radius: t.collisionRadius, height: t.collisionHeight };
  }

  /** Hook an object's physics up to its motion interpreter and MoveToManager. */
  private bindPhysics(obj: ServerObject): void {
    const body = obj.physics;
    if (!body) return;
    body.motion = {
      adjustedMaxSpeed: () => (this.animatedObjects.has(obj.guid) ? adjustedMaxSpeed(obj.motionState ?? readyMotion(), obj.myRunRate ?? 1) : 0),
      maxSpeed: () => (this.animatedObjects.has(obj.guid) ? maxSpeed(obj.myRunRate ?? 1) : 0),
      radius: () => obj.collisionRadius,
      isMovingTo: () => !!obj.moveTo?.isMovingTo(),
      cancelMoveTo: () => obj.moveTo?.cancelMoveTo(),
      // MovementManager::HitGround @ 00524300: the motion interpreter, then the MoveToManager.
      hitGround: () => { this.motionInterpGroundChange(obj, false); obj.moveTo?.hitGround(); },
      leaveGround: () => this.motionInterpGroundChange(obj, true),
      targetPosition: (id) => this.targetInfo(id)?.pos ?? null,
    };
    body.transition = (to, opts) => this.transitionFor(obj, to, opts);
    body.landingFloor = (x, y, fromZ) => this.landingFloorFor(obj, x, y, fromZ);
    // Every position set (a blip, a snap, a teleport, any edition): objectsNear's grid lists the body there too.
    body.placed = (p) => this.noteObjectPlaced(obj, p.pos.x, p.pos.y);
    this.bindCorrections(obj);
  }

  /** The edition's retail correction rules for every body, now and to come (RemotePhysicsObject.corrections); null = none. */
  setCorrectionPlacement(place: ((obj: ServerObject, at: PhysPosition) => PhysPosition | null) | null): void {
    this.correctionPlacement = place;
    for (const obj of this.objects.values()) this.bindCorrections(obj);
  }
  private correctionPlacement: ((obj: ServerObject, at: PhysPosition) => PhysPosition | null) | null = null;
  private bindCorrections(obj: ServerObject): void {
    const place = this.correctionPlacement;
    if (obj.physics) {
      obj.physics.corrections = place ? {
        place: (at) => {
          // UseTime @ 00555f20 retries a failed blip every frame. A body boxed in at the same server spot finds
          // the same nothing until something around it changes, so a miss stands for PLACEMENT_MISS_HOLD s
          // while no object was created, deleted or placed (each search tests up to a few hundred spots).
          const miss = this.placementMisses.get(obj);
          if (miss && miss.gen === this.objectWorldGen && this.animationTime - miss.at < PLACEMENT_MISS_HOLD
            && miss.cell === at.cell && miss.x === at.pos.x && miss.y === at.pos.y && miss.z === at.pos.z) return null;
          const p = place(obj, at);
          if (p) this.placementMisses.delete(obj);
          else this.placementMisses.set(obj, { cell: at.cell, x: at.pos.x, y: at.pos.y, z: at.pos.z, gen: this.objectWorldGen, at: this.animationTime });
          return p;
        },
      } : null;
    }
  }
  private readonly placementMisses = new WeakMap<ServerObject, { cell: number; x: number; y: number; z: number; gen: number; at: number }>();
  /**
   * Bumped when an object is created, deleted or placed where a blip can be: what a held placement miss was
   * found against. Only a body within MAX_PHYSICS_DISTANCE of us interpolates (and so blips), so a change
   * farther out (a far object's snap on every position update) leaves the misses standing.
   */
  private objectWorldGen = 0;
  /** A change at render (x, z), or for a move from there to (x2, z2). */
  private noteObjectWorldChange(x: number, z: number, x2 = x, z2 = z): void {
    const me = this.localPlayerPosition?.();
    const range = MAX_PHYSICS_DISTANCE + PLACEMENT_CHANGE_SLACK;
    if (!me || Math.hypot(me.x - x, me.z - z) <= range || Math.hypot(me.x - x2, me.z - z2) <= range) this.objectWorldGen++;
  }

  /**
   * What a remote body's blip placement tests (dreamweave/world/remoteCorrection.ts), around `at` out to
   * `reach` m: `bodyFree`, whether its spheres there (at the server's height) overlap no object it collides with
   * (FindObjCollisions @ 0050f050 via moverObstacles: the other objects' real shapes and our character's
   * spheres); `settle`, the spot reached from `at` through the static world's transition with its ground and
   * cell, or null when the static world stops the way there. Null when nothing can be tested (no spheres, no
   * collision world for the cell). `done` releases the registered shapes.
   */
  placementProbe(obj: ServerObject, at: PhysPosition, reach: number): {
    sphereRadius: number;
    bodyFree(x: number, y: number): boolean;
    settle(x: number, y: number): PhysPosition | null;
    done(): void;
  } | null {
    const world = this.remoteTransitionWorld;
    const shape = obj.transitionShape;
    if (!world || !obj.physics || !shape || !(shape.sphereRadius > 0)) return null;
    const where = remoteCollider(world, at.cell);
    if (!where) return null;
    const collider = (this.placementCollider ??= new DungeonCollision());
    const obstacles = this.moverObstacles(obj, this.localPlayerPosition?.(), reach + shape.radius + MOVER_OBSTACLE_SLACK);
    const release = obstacles ? obstacles(collider, at.pos.x, at.pos.y, Infinity) : () => {};
    const heights = shape.sphereHeights[0] === shape.sphereHeights[1] ? [shape.sphereHeights[0]] : shape.sphereHeights;
    const r = shape.sphereRadius;
    return {
      sphereRadius: r,
      bodyFree: (x, y) => !collider.spheresOverlap(heights.map((h) => ({ x, y, z: at.pos.z + h, radius: r }))),
      settle: (x, y) => {
        const t = remoteTransition(world, {
          shape, cell: at.cell, from: at.pos, to: { x, y }, airborne: false, edgeSlide: false,
          slide: { slidingNormal: null }, obstacles: null, wantGround: true, floorObjects: this.floorObjectsFor(obj, at.pos.z),
        });
        if (t?.blocked) return null;
        const z = t?.groundZ ?? at.pos.z;
        const cell = (at.cell & 0xffff) < 0x100
          ? landCellAt(x, y)
          : (where.collider.findCellContaining(x, y, z + shape.sphereHeights[0], at.cell) || at.cell);
        return { cell: cell >>> 0, pos: { x, y, z }, orient: at.orient };
      },
      done: release,
    };
  }
  private placementCollider: DungeonCollision | null = null;

  /**
   * BUG.remote-creature-obstacle-collision — the static world remote objects' transitions collide
   * with (main.ts: the landscape's and the dungeon's collision, the terrain, the sea). Null = none:
   * remote motion is not collided.
   */
  remoteTransitionWorld: RemoteTransitionWorld | null = null;
  /** Counters of remote transitions run (the frame-cost probe and tests read them). */
  readonly transitionStats = { runs: 0, blocked: 0 };

  /**
   * One remote object's transition (RemotePhysicsObject.transition): CPhysicsObj::update_object
   * @ 00515d10 moves only an object within MAX_PHYSICS_DISTANCE of the player, and
   * UpdateObjectInternal @ 005156b0 transitions only one with physics spheres. Missiles fly in
   * MissilePhysics; our own character is moved by the player's step.
   */
  private transitionFor(obj: ServerObject, to: { x: number; y: number }, opts: { airborne: boolean; wantGround: boolean }): RemoteTransitionResult | null {
    const world = this.remoteTransitionWorld;
    const body = obj.physics;
    const shape = obj.transitionShape;
    if (!world || !body || !shape || obj.guid === this.localPlayerGuid || this.projectiles.has(obj.guid)) return null;
    if (body.state & PhysicsState.Missile) return null;
    const me = this.localPlayerPosition?.();
    if (me && Math.hypot(me.x - body.pos.x, me.z - body.pos.y, (me.y ?? body.pos.z) - body.pos.z) > REMOTE_TRANSITION_RANGE) return null;
    const r = remoteTransition(world, {
      shape, cell: body.cell,
      from: body.pos, to,
      airborne: opts.airborne,
      edgeSlide: (body.state & PhysicsState.EdgeSlide) !== 0,
      slide: (obj.transitionSlide ??= { slidingNormal: null }),
      obstacles: this.moverObstacles(obj, me, Math.hypot(to.x - body.pos.x, to.y - body.pos.y) + shape.radius + MOVER_OBSTACLE_SLACK, this.crowdShapes),
      wantGround: opts.wantGround,
      floorObjects: opts.wantGround ? this.floorObjectsFor(obj, body.pos.z) : null,
    });
    if (r) {
      this.transitionStats.runs++;
      if (r.blocked) this.transitionStats.blocked++;
    }
    return r;
  }

  /**
   * BUG.remote-player-slab-fall-through - RemotePhysicsObject.landingFloor: where `obj`, falling outdoors, comes
   * down at AC (x, y) from `fromZ`: remoteLandingFloorZ over the static world with the floor objects that stop it
   * registered for the query. Null when it has no transition (no world, no spheres, a missile).
   */
  private landingFloorFor(obj: ServerObject, x: number, y: number, fromZ: number): number | null {
    const world = this.remoteTransitionWorld;
    const body = obj.physics;
    if (!world || !body || !obj.transitionShape || obj.guid === this.localPlayerGuid || this.projectiles.has(obj.guid)) return null;
    if (body.state & PhysicsState.Missile) return null;
    return remoteLandingFloorZ(world, body.cell, x, y, fromZ, this.floorObjectsFor(obj, fromZ), obj.transitionShape.radius + REMOTE_FLOOR_RANGE_MARGIN);
  }

  /**
   * What stops `mover` in its transition (CPhysicsObj::FindObjCollisions @ 0050f050 per object,
   * world/RemoteTransition.ts moverBlockedBy): the other objects' cylspheres / spheres / part BSPs
   * (creatures, players, closed doors) and our own character's spheres, registered in the
   * collider for the one move.
   */
  private moverObstacles(
    mover: ServerObject,
    // Read before the transition: inside it the collider holds the mover's shape, not ours.
    me: ReturnType<NonNullable<ServerObjectManager['localPlayerPosition']>> | null | undefined,
    /** How far the move can reach (its length + the mover's radius + slack): an object farther than this plus its own radius cannot touch it. */
    reach: number,
    /**
     * Lend the neighbours' standing shapes (dreamweave/world/standingCollision.ts) instead of registering them. Only for
     * a transition's own movement step: a collider's overlap queries (placementProbe) do not read lent shapes.
     */
    lend = false,
  ): MovementCreatureObstacles | null {
    if (!this.objectPhysics) return null;
    const physics = this.objectPhysics;
    const moverParty = { physicsState: mover.physics?.state ?? mover.physicsState, objectDescFlags: mover.objectDescFlags };
    return (collider, x, z, range) => {
      const collision = collider as DungeonCollision;
      if (lend) {
        const lender = this.crowdLender;
        return lender.lend(collision, this.objectsNear(x, z, reach, lender.candidates), mover, moverParty, physics, me, x, z, range, reach);
      }
      const blockers: CreatureBlocker[] = [];
      for (const obj of this.objectsNear(x, z, reach)) {
        if (!this.moverMeets(mover, moverParty, obj, x, z, range, reach)) continue;
        blockers.push(this.blockerOf(obj));
      }
      const keys = addCreatureObstacles(collision, blockers, physics);
      // Our character: its Setup spheres (the mover sees it as any other player object).
      if (me && me.y !== undefined && Math.hypot(me.x - x, me.z - z) <= Math.min(range, reach + me.radius)
        && moverBlockedBy(moverParty, { physicsState: this.localPhysicsState(), objectDescFlags: this.localDescFlags | ObjectDescriptionFlag.Player })) {
        const spheres = me.bodySpheres ?? {
          radius: DungeonCollision.BODY_SPHERE_RADIUS,
          heights: [DungeonCollision.LOWER_SPHERE_HEIGHT, DungeonCollision.UPPER_SPHERE_HEIGHT],
        };
        spheres.heights.forEach((h, i) => {
          const key = `creature:self:s${i}`;
          collision.addSphereObstacle(key, me.x, me.y! + h, me.z, spheres.radius);
          keys.push(key);
        });
      }
      return () => { for (const k of keys) collision.removeKey(k); };
    };
  }
  /**
   * Whether `obj` stops `mover`'s move near (x, z): the one neighbour test of moverObstacles' registered path and of the
   * lender (crowdShapes).
   */
  private moverMeets(
    mover: ServerObject, moverParty: CollisionParty, obj: ServerObject, x: number, z: number, range: number, reach: number,
  ): boolean {
    if (obj === mover || !obj.record?.geometry || obj.outOfWorld || obj.wielderId || !obj.physics?.inCell) return false;
    if (this.projectiles.has(obj.guid)) return false;
    if ((obj.itemType & ItemType.Creature) && obj.blockRadius <= 0) return false;
    if (beyondMove(obj, x, z, range, reach)) return false;
    return moverBlockedBy(moverParty, obj);
  }
  /**
   * The objects within `reach` m plus their own radius of render (x, z): moverObstacles' candidates, from a grid
   * of every object taken at most once per frame (updateAnimations) rather than a scan of every object per
   * transition (a scan per transition cost about 1 ms each with 5000 objects). A query reads the cells around it,
   * widened by the largest radius and OBJECT_GRID_SLACK for what moved since the grid was taken this frame; a
   * placement that jumps an object mid-frame lists it at its new spot too (`noteObjectPlaced`). An object wider
   * than OBJECT_GRID_LARGE is returned from every query instead of widening them all, and with fewer than
   * `objectGridMinObjects` objects every object is returned. The caller still tests each object's distance.
   */
  private objectsNear(
    x: number, z: number, reach: number,
    /** A list to fill instead of a new one; an object a mid-frame placement listed twice is then left in twice. */
    into?: ServerObject[],
  ): Iterable<ServerObject> {
    if (this.objects.size < this.objectGridMinObjects) return this.objects.values();
    const g = this.nearGrid();
    const r = reach + g.maxRadius + OBJECT_GRID_SLACK + OBJECT_GRID_SPEED * this.animationFrameDt;
    const out = collectNear(g.cells, g.large, x, z, r, into ?? []);
    return g.relisted && !into ? [...new Set(out)] : out;
  }
  /** objectsNear's grid, taken on the frame's first call. */
  private nearGrid(): ObstacleGrid {
    let g = this.obstacleGrid;
    if (!g || g.frame !== this.animationFrame) {
      const cells = new Map<number, ServerObject[]>();
      const large: ServerObject[] = [];
      let maxRadius = 0;
      for (const obj of this.objects.values()) {
        const radius = Math.max(obj.blockRadius, obj.collisionRadius);
        if (radius > OBJECT_GRID_LARGE) { large.push(obj); continue; }
        const k = Math.floor(obj.worldX / OBJECT_GRID_CELL) * 65536 + Math.floor(obj.worldZ / OBJECT_GRID_CELL);
        const cell = cells.get(k);
        if (cell) cell.push(obj); else cells.set(k, [obj]);
        if (radius > maxRadius) maxRadius = radius;
      }
      g = this.obstacleGrid = { cells, large, frame: this.animationFrame, maxRadius, relisted: false, floor: null };
    }
    return g;
  }
  /**
   * floorBlockersFor's candidates with crowdShapes on: objectsNear's, in its order, without the objects that have no
   * physics BSP and so can supply no floor. The list is derived from the grid on the frame's first floor query, and again
   * after an object gains a physics BSP (setPhysicsState).
   */
  private floorObjectsNear(x: number, z: number, reach: number): Iterable<ServerObject> {
    if (this.objects.size < this.objectGridMinObjects) return this.objects.values();
    const g = this.nearGrid();
    const floor = (g.floor ??= floorListOf(g.cells, g.large));
    if (floor.cells.size === 0 && floor.large.length === 0) return floor.large;
    const r = reach + g.maxRadius + OBJECT_GRID_SLACK + OBJECT_GRID_SPEED * this.animationFrameDt;
    const out = collectNear(floor.cells, floor.large, x, z, r, []);
    return g.relisted ? [...new Set(out)] : out;
  }
  private obstacleGrid: ObstacleGrid | null = null;
  /**
   * Remote movers borrow their neighbours' standing shapes and search only floor-capable objects for a floor
   * (dreamweave/world/standingCollision.ts; main.ts sets it from `?crowdshapes=`). False = the registered path.
   */
  crowdShapes = false;
  private lender: CrowdShapeLender | null = null;
  /** The gather behind crowdShapes, made on first use. */
  get crowdLender(): CrowdShapeLender {
    return (this.lender ??= new CrowdShapeLender({
      meets: (mover, moverParty, obj, x, z, range, reach) => this.moverMeets(mover, moverParty, obj, x, z, range, reach),
      blockerOf: (obj) => this.blockerOf(obj),
      localPhysicsState: () => this.localPhysicsState(),
      localDescFlags: () => this.localDescFlags,
    }));
  }
  /** objectsNear builds its grid only from this many objects (OBJECT_GRID_MIN_OBJECTS; tests lower it). */
  objectGridMinObjects = OBJECT_GRID_MIN_OBJECTS;
  /** Counts updateAnimations calls (objectsNear's grid is taken once per frame), the frame's time and their sum (s). */
  private animationFrame = 0;
  private animationFrameDt = 0;
  private animationTime = 0;
  /** An object placed (SetPositionSimple) at render (x, z): objectsNear's grid lists it there as well. */
  private noteObjectPlaced(obj: ServerObject, x: number, z: number): void {
    // Where it now is, and where it was: its render position still holds the old spot here on every path that
    // sets the body before the render position (a blip, a snap, a teleport). applyPublicLocationUpdate moves
    // the render position first and reports the old spot itself.
    this.noteObjectWorldChange(obj.worldX, obj.worldZ, x, z);
    const g = this.obstacleGrid;
    if (!g || g.frame !== this.animationFrame || g.large.includes(obj)) return;
    const k = Math.floor(x / OBJECT_GRID_CELL) * 65536 + Math.floor(z / OBJECT_GRID_CELL);
    const cell = g.cells.get(k);
    if (cell?.includes(obj)) return;
    if (cell) cell.push(obj); else g.cells.set(k, [obj]);
    if (g.floor) floorListAdd(g.floor, k, obj);
    g.relisted = true;
  }

  /** Our character's PhysicsState (main.ts keeps it; Ethereal while portaling). */
  localPhysicsState: () => number = () => 0;

  /**
   * What the object's sequence plays for its interpreted state
   * (`apply_interpreted_movement @ 00528600`): a creature with Gravity off
   * the walkable ground plays Falling in place of its forward / sidestep
   * (`contact_allows_move @ 00528240`).
   */
  private appliedMotionState(obj: ServerObject): InterpretedMotion {
    const st = obj.motionState ?? readyMotion();
    return appliedMotion(st, this.contactAllows(obj, st.forward));
  }

  /** `contact_allows_move @ 00528240` for `motion` on this object now. */
  private contactAllows(obj: ServerObject, motion: number): boolean {
    const body = obj.physics;
    const isCreature = (obj.itemType & ItemType.Creature) !== 0;
    const gravity = ((body ? body.state : obj.physicsState) & PhysicsState.Gravity) !== 0;
    const onGround = !body || (body.contact && body.onWalkable);
    return contactAllowsMove(motion, isCreature, gravity, onGround);
  }

  /**
   * MOVE.observer-strafe-turn - the object's motion table state for its current table and style (world/
   * RemoteSequenceTable.ts). A new one, for a first use or a changed table / style, starts at the style's default
   * substate and takes the current interpreted state at once. Null with no motion table.
   */
  private syncRemoteSequence(obj: ServerObject, mm: MotionManager): RemoteSequenceTable | null {
    const table = mm.activeMotionTable;
    if (!table || !obj.motionState) return null;
    const style = mm.currentStyleId || table.defaultStyle;
    const allows = this.contactAllows(obj, obj.motionState.forward);
    const cur = obj.seqTable;
    if (cur && cur.table === table && cur.style === style) {
      // Contact can change without a hitGround / leaveGround (RemotePhysics' sphereless placement): re-apply then,
      // as appliedMotionState did every frame.
      if (cur.allowsMove !== allows) cur.applyState(obj.motionState, allows);
      return cur;
    }
    const fresh = new RemoteSequenceTable(table, style);
    obj.seqTable = fresh;
    fresh.applyState(obj.motionState, allows);
    return fresh;
  }

  /** `apply_interpreted_movement @ 00528600`: the whole interpreted state through the object's motion table. */
  private applyRemoteSequence(obj: ServerObject, mm: MotionManager): void {
    const had = obj.seqTable;
    const seq = this.syncRemoteSequence(obj, mm);
    // A table just made has taken the state already.
    if (seq && seq === had && obj.motionState) seq.applyState(obj.motionState, this.contactAllows(obj, obj.motionState.forward));
  }

  /**
   * `CMotionInterp::LeaveGround @ 00528b00` / `HitGround @ 00528ac0` for a
   * remote creature with Gravity: leaving the ground sets the object's
   * velocity to its state's (get_leave_ground_velocity — kept as it is when
   * the state is still); both drop the playing links (RemoveLinkAnimations)
   * and re-apply the interpreted state (apply_current_movement), which is
   * Falling in the air and the state's own motion once landed.
   */
  private motionInterpGroundChange(obj: ServerObject, leaving: boolean): void {
    const body = obj.physics;
    if (!body || (obj.itemType & ItemType.Creature) === 0 || (body.state & PhysicsState.Gravity) === 0) return;
    if (leaving) {
      const v = leaveGroundVelocity(obj.motionState ?? readyMotion(), obj.myRunRate ?? 1);
      if (v) body.setLocalVelocity(v);
    }
    const mm = this.animatedObjects.get(obj.guid)?.motionManager;
    if (!mm || mm.isDead) return;
    mm.removeLinkAnimations();
    this.applyRemoteSequence(obj, mm);
    this.playMotionState(obj, mm);
  }

  /**
   * Play an object's motion state: the substate GetObjectSequence would
   * (world/RemoteMotion resolveMotion); a forward command with no cycle in
   * the table (a link / modifier-only motion) is handed to the
   * MotionManager as it is.
   */
  private playMotionState(obj: ServerObject, mm: MotionManager): void {
    if (!obj.motionState) return;
    const st = this.appliedMotionState(obj);
    const table = mm.activeMotionTable;
    if (!table) {
      // No table to resolve against: the forward command, else the sidestep, else the turn.
      const style = mm.currentStyleId || MotionStance.NonCombat;
      const [cmd, speed] = st.forward !== MotionCommand.Ready ? [st.forward, st.forwardSpeed]
        : st.sidestep ? [st.sidestep, st.sidestepSpeed] : st.turn ? [st.turn, st.turnSpeed] : [st.forward, st.forwardSpeed];
      mm.setForwardMotion(MotionManager.compositeKey(style, cmd), speed);
      return;
    }
    const style = mm.currentStyleId || table.defaultStyle;
    const r = resolveMotion(table, style, st);
    const forwardHasCycle = table.cycles.has(MotionManager.compositeKey(style, st.forward))
      || table.cycles.has(MotionManager.compositeKey(table.defaultStyle, st.forward));
    const chosenIsForward = r.substate !== st.sidestep && r.substate !== st.turn;
    if (!forwardHasCycle && chosenIsForward && st.forward !== MotionCommand.Ready) {
      mm.setForwardMotion(MotionManager.compositeKey(style, st.forward), st.forwardSpeed);
      return;
    }
    // MOVE.observer-strafe-turn - the substate the object's own table holds (its history: A then C plays the
    // turn cycle with the sidestep as a modifier, as on the mover's screen); the stateless resolve without one.
    const seq = this.syncRemoteSequence(obj, mm);
    if (seq) {
      mm.setForwardMotion(MotionManager.compositeKey(style, seq.state.substate), seq.state.substateMod);
      return;
    }
    mm.setForwardMotion(MotionManager.compositeKey(style, r.substate), r.substateSpeed);
  }

  /**
   * The object's MoveToManager, made on first use: its motions go through
   * the object's motion interpreter (`_DoMotion`: adjust_motion — creatures
   * only — then DoInterpretedMotion), its position is the object's physics.
   */
  private moveToManagerFor(obj: ServerObject): MoveToManager {
    if (obj.moveTo) return obj.moveTo;
    const isCreature = (obj.itemType & ItemType.Creature) !== 0;
    const motion = (cmd: number, speed: number, holdKey: number) =>
      (isCreature ? adjustMotion(cmd, speed, holdKey, HoldKey.None, obj.myRunRate ?? 1) : { motion: cmd, speed });
    const mm = () => this.animatedObjects.get(obj.guid)?.motionManager;
    const host: MoveToHost = {
      position: () => obj.physics?.pos ?? { x: obj.worldX, y: obj.worldZ, z: obj.worldY },
      heading: () => obj.physics?.heading ?? 0,
      setHeading: (h) => obj.physics?.setHeading(h),
      radius: () => obj.collisionRadius,
      height: () => obj.collisionHeight,
      doMotion: (cmd, speed, holdKey) => {
        const st = obj.motionState;
        const m = mm();
        if (!st || !m) return 0xb; // NoMotionInterpreter
        const a = motion(cmd, speed, holdKey);
        applyInterpretedMotion(st, a.motion, a.speed);
        // DoInterpretedMotion @ 00528360: this one command through the table, when contact allows it.
        const seq = this.syncRemoteSequence(obj, m);
        if (seq && this.contactAllows(obj, a.motion)) seq.state.doMotion(a.motion, a.speed);
        this.playMotionState(obj, m);
        return 0;
      },
      stopMotion: (cmd, speed, holdKey) => {
        const st = obj.motionState;
        const m = mm();
        if (!st || !m) return 0xb;
        const stopped = motion(cmd, speed, holdKey).motion;
        removeInterpretedMotion(st, stopped);
        // StopInterpretedMotion @ 00528470: this one command off the table.
        this.syncRemoteSequence(obj, m)?.state.stopMotion(stopped);
        this.playMotionState(obj, m);
        return 0;
      },
      stopCompletely: () => {
        const st = obj.motionState;
        const m = mm();
        if (!st || !m) return;
        Object.assign(st, readyMotion());
        this.applyRemoteSequence(obj, m);
        this.playMotionState(obj, m);
      },
      motionsPending: () => { const m = mm(); return !!m && (m.isPlayingAction || m.isChangingStyle); },
      hasContact: () => obj.physics?.contact ?? true,
      target: (id) => this.targetInfo(id),
      stickTo: (id, radius) => obj.physics?.sticky.stickTo(id, radius, performance.now() / 1000),
      unstick: () => obj.physics?.sticky.unStick(),
      now: () => performance.now() / 1000,
    };
    obj.moveTo = new MoveToManager(host);
    return obj.moveTo;
  }

  // BUG.invented-portal-burst-and-spell-effects — playHitRecoil (FAITHFUL.201,
  // a 0.12 m sin-bell shove) and flashHitIndicator (an emissive flash) are
  // gone: retail moves a creature only by its motions and position updates,
  // and a hit's visual is the server's Splatter* PlayScript (ACE
  // Player_Combat.cs:175) through the target's own PhysicsScriptTable.

  /**
   * CORE.17.k.b.b.a.g.b — `CPhysicsObj::SetLighting(luminosity, diffuse) @
   * 00511a80` → `CPartArray::SetLightingInternal`: the object's parts take the
   * levels as their luminosity and diffuse. The levels are the object's
   * `lightLevels`, which acgl2's object feed draws it with; no material is
   * copied or written. Returns false for an unknown / undrawn object
   * (retail: `CObjectMaint::GetObjectA` null → nothing).
   */
  setLighting(guid: number, levels: LightingLevels): boolean {
    const obj = this.objects.get(guid);
    if (!obj) return false;
    // A held item has no node to write (the feed reads `lightLevels` for its copy, objectFeed.syncCopy); it is lit when its copy exists. No material is copied for anyone.
    if (obj.wielderId) { if (this.heldCopyOf(obj) === undefined) return false; } else if (!obj.record?.geometry) return false;
    obj.lightLevels = levels;
    return true;
  }

  /** The held copy of `obj` on its wielder's record (the local player's included: its record is `records.self`), or undefined when `obj` is not held or its holder has none. */
  heldCopyOf(obj: ServerObject): ObjectRecord | undefined {
    return this.heldCopyOfGuid(obj.guid, obj.wielderId);
  }

  /** The copy of item `guid` held by `wielderGuid` (the local player's too), or undefined. */
  heldCopyOfGuid(guid: number, wielderGuid: number): ObjectRecord | undefined {
    if (!wielderGuid) return undefined;
    const holder = wielderGuid === this.localPlayerGuid && this.localPlayerGuid !== 0 ? this.records.self : this.objects.get(wielderGuid)?.record;
    return holder === undefined ? undefined : findHeldCopy(holder, guid);
  }

  /**
   * The record that carries where `obj` is drawn: its own while it stands in the world, its copy's (composed for this frame) while a holder holds it. Null when nothing draws it
   * (a held item whose holder has no copy yet or cannot be composed, an object with no mesh). Retail places a child by UpdateChild every frame, so everything that frames or
   * measures a held item reads the copy.
   */
  drawnRecord(obj: ServerObject): ObjectRecord | null {
    if (!obj.wielderId) return obj.record?.geometry ? obj.record : null;
    const copy = this.heldCopyOf(obj);
    if (copy === undefined || !this.heldPoses.publishCopy(copy, this.heldStamp())) return null;
    return copy;
  }

  /** Whether the held item `obj` is drawn: its holder is drawn (in the scene, visible) and not Hidden (set_hidden gives the holder's children NoDraw). False for an item that is not held. */
  heldCopyShown(obj: ServerObject): boolean {
    if (!obj.wielderId) return false;
    const holder = obj.wielderId === this.localPlayerGuid ? undefined : this.objects.get(obj.wielderId);
    if (holder === undefined) return obj.wielderId === this.localPlayerGuid && this.heldCopyOf(obj) !== undefined;
    if (!holder.record?.geometry || (holder.physicsState & PhysicsState.Hidden) !== 0 || !holder.record.drawn) return false;
    return this.heldCopyOf(obj) !== undefined;
  }

  /** The held copy on the holder's part `partIndex` (a DefaultScriptPart hook's target: the CHILDLIST entry whose part number matches), or undefined. */
  heldCopyOnPart(holder: ObjectRecord, partIndex: number): ObjectRecord | undefined {
    return this.heldPoses.copyOnPart(holder, partIndex);
  }

  /**
   * Where `obj` is drawn, as a world position in `out`: its mesh's position, or the pose of the copy it is held as (the holder's animated hand). False when nothing draws it.
   * `drawnRoot(obj).getWorldPosition` (the node accessor, gone with C1b-3f-5) read the holder's `part_N` node, which is at the rest pose now.
   */
  drawnPosition(obj: ServerObject, out: { x: number; y: number; z: number }): boolean {
    if (!obj.wielderId) {
      const r = obj.record;
      if (!r?.geometry) return false;
      out.x = r.pos[0]; out.y = r.pos[1]; out.z = r.pos[2];
      return true;
    }
    const rec = this.heldCopyOf(obj); // its pose composed from the holder's current part frames now (the copy's place is its record's, not the holder's `part_N` node, which nothing poses: C1b-3c)
    if (rec === undefined || !this.heldPoses.publishCopy(rec, this.heldStamp())) return false;
    out.x = rec.pos[0]; out.y = rec.pos[1]; out.z = rec.pos[2];
    return true;
  }

  /**
   * `local` (an offset in the drawn object's frame, three axes: the selection sphere's origin) as a world point in `out`: the mesh's own frame for a free object, the held copy's
   * record frame (`pos + quat * (objScale * local)`, the way the copy's parts compose) for a held one. False when nothing draws it.
   */
  drawnPoint(obj: ServerObject, lx: number, ly: number, lz: number, out: { x: number; y: number; z: number }): boolean {
    let rec: ObjectRecord | undefined;
    if (!obj.wielderId) {
      rec = obj.record;
      if (!rec?.geometry) return false;
    } else {
      rec = this.heldCopyOf(obj); // its pose composed from the holder's current part frames now (the copy's place is its record's, not the holder's `part_N` node, which nothing poses: C1b-3c)
    if (rec === undefined || !this.heldPoses.publishCopy(rec, this.heldStamp())) return false;
    }
    const s = rec.objScale, x = lx * s, y = ly * s, z = lz * s;
    const qx = rec.quat[0], qy = rec.quat[1], qz = rec.quat[2], qw = rec.quat[3];
    // v' = q * v * q^-1 (three's Vector3.applyQuaternion)
    const ix = qw * x + qy * z - qz * y, iy = qw * y + qz * x - qx * z, iz = qw * z + qx * y - qy * x, iw = -qx * x - qy * y - qz * z;
    out.x = ix * qw + iw * -qx + iy * -qz - iz * -qy + rec.pos[0];
    out.y = iy * qw + iw * -qy + iz * -qx - ix * -qz + rec.pos[1];
    out.z = iz * qw + iw * -qz + ix * -qy - iy * -qx + rec.pos[2];
    return true;
  }

  /** `CPhysicsObj::RestoreLighting @ 00511ab0` — the parts draw their own materials again. */
  restoreLighting(guid: number): boolean {
    const obj = this.objects.get(guid);
    // Only levels (the feed reads them; nothing was copied): cleared whether or not a held item is still held (it may have been unwielded between the two calls).
    if (!obj || obj.lightLevels === undefined) return false;
    obj.lightLevels = undefined;
    return true;
  }

  /**
   * Find a server object by name (case-insensitive).
   * Returns the first match. Used for combat notifications where only name is available.
   */
  findObjectByName(name: string): ServerObject | undefined {
    const lower = name.toLowerCase();
    for (const obj of this.objects.values()) {
      if (obj.name.toLowerCase() === lower) return obj;
    }
    return undefined;
  }

  // ─── Private ────────────────────────────────────────────────────

  /** Start the Setup's DefaultAnimation loop (see defaultAnims); false when it has none. */
  private tryInitDefaultAnimation(obj: ServerObject): boolean {
    if (!this.portalDb || !obj.record?.geometry || !obj.setupId) return false;
    let animId = 0;
    try { animId = this.setupModelRenderer.loadSetupModel(obj.setupId)?.defaultAnimation ?? 0; } catch { animId = 0; }
    if (!animId) return false;
    const data = this.portalDb.getFileData(animId);
    if (!data) return false;
    let anim: Animation;
    try { anim = new Animation(new DatReader(data)); } catch { return false; }
    if (anim.numFrames === 0) return false;
    wavePrefetch().hooks(anim.partFrames); // SOUND.wave-precache
    const player = new AnimationPlayer();
    // InitDefaults: AnimData(default_anim_id, low 0, high -1, 30 fps), appended as the cyclic tail.
    player.play(anim, 0, -1, 30, 1.0, true);
    const guid = obj.guid;
    player.onHook((hook) => this.runObjectHook(guid, hook));
    this.defaultAnims.set(guid, { player, hooked: anim.partFrames.some((f) => f.hooks.length > 0) });
    return true;
  }

  /** The DefaultAnimation loop's frame for an object (probes / tests); null when it has none. */
  defaultAnimationFrame(guid: number): number | null {
    const d = this.defaultAnims.get(guid);
    return d ? d.player.currentFrame : null;
  }

  /** Try to initialize idle animation for a server object. */
  private tryInitAnimation(obj: ServerObject): void {
    if (!this.portalDb || !obj.record?.geometry || !obj.setupId) return;

    // Use motionTableId from CreateObject data (server-sent), fallback to SetupModel default
    let motionTableId = obj.motionTableId;
    if (!motionTableId) {
      const setup = this.setupModelRenderer.loadSetupModel(obj.setupId);
      motionTableId = setup?.defaultMotionTable ?? 0;
    }
    if (!motionTableId) return;

    obj.motionTableId = motionTableId;

    try {
      const animated = new AnimatedEntity(this.portalDb);
      const ok = animated.initFromMotionTable(motionTableId);
      if (ok) {
        // InitObjectEnd / set_frame pose the parts from the default state's first frame (CPartArray::SetFrame @ 00519310),
        // not the placement frame: an object created beyond the activity gate's range never steps to get it.
        animated.everyFrame = this.isOwnCharacterOrBelongsToIt(obj);
        animated.poseCurrent();
        this.animatedObjects.set(obj.guid, animated);
        this.onAnimatedObjectReady?.(obj, animated.motionManager);
        // CSequence::execute_hooks → CAnimHook::Execute on this object; the
        // object is read at fire time (runObjectHook).
        const guid = obj.guid;
        animated.motionManager.onHook((hook) => this.runObjectHook(guid, hook));
      }
    } catch {
      // Animation init failure is non-fatal
    }
  }

  /**
   * BUG.spell-projectile-physics — fly every tracked missile one frame
   * (MissilePhysics.advanceMissile: retail CPhysicsObj::update_object) and
   * copy the result onto its mesh. No homing, no lifetime guess: the server's
   * SetState / VectorUpdate / DeleteObject end the flight.
   *
   * `gateMe` (the player's position, null = no gate): a missile more than 96 m from the player is as inactive as any other
   * object (update_object @ 00515d10, dreamweave/perf/activityGate.ts). It hangs where it is, untested, until the server
   * deletes it, places it elsewhere (a received position still counts) or the player comes back within range; then it flies
   * on from there with no catch-up.
   */
  private updateProjectiles(dt: number, gateMe: { x: number; z: number; y?: number } | null = null): void {
    const toRemove: number[] = [];
    this.missileTargetsShared = true; // the missiles of this frame share one list of what they can hit (missileTargetsNow)
    this.missileTargetsFresh = false;
    const spent = this.droppedMissiles;
    spent.frame(this.animationTime);
    for (const [guid, body] of this.projectiles) {
      const obj = this.objects.get(guid);
      if (!obj?.record?.geometry) {
        toRemove.push(guid);
        continue;
      }
      if (this.spentMissiles && spent.ready(guid, isSpent(obj.physicsState, body.vel), body.vel.z !== 0) && this.missileQuiet(obj, body)) spent.due.push(guid);
      if (gateMe && this.beyondActivityRange(obj, body, gateMe)) {
        body.carry = 0; // set_active @ 0050fc40 re-stamps update_time: no time is owed on return
        continue;
      }
      const events = advanceMissile(body, dt, this.missileSweepFor(guid));
      this.syncMissileMesh(obj, body);
      for (const e of events) {
        if (e.playDefaultScript && this.onMissileDefaultScript) {
          try { this.onMissileDefaultScript(obj); } catch { /* an effect never stops the flight */ }
          this.missileTargetsFresh = false; // the script may have changed any object
        }
      }
    }
    this.missileTargetsShared = this.missileTargetsFresh = false;
    this.missileTargets.clear();
    for (const guid of toRemove) this.projectiles.delete(guid);
    if (spent.due.length === 0) return;
    for (const guid of spent.due) {
      const obj = this.objects.get(guid);
      if (!obj) continue;
      spent.remember(guid, obj.instanceSequence);
      this.deleteObject(guid, 'spent');
    }
    spent.due.length = 0;
  }

  /** Nothing of a spent projectile can still be seen or heard. An animated one stays: its frames may carry sounds. */
  private missileQuiet(obj: ServerObject, body: MissileBody): boolean {
    const done = this.missileEffectsDone;
    if (done === null || this.animatedObjects.has(obj.guid) || this.defaultAnims.get(obj.guid)?.hooked === true || missileStillShows(obj)) return false;
    // Turning, or falling (a Gravity arc keeps its fall here after the server stopped it): an emitter's origin still moves.
    const w = body.omega;
    return done(obj, w.x !== 0 || w.y !== 0 || w.z !== 0 || body.vel.z !== 0);
  }

  /** Copy a missile body (AC axes) onto its ServerObject + mesh (THREE axes). */
  private syncMissileMesh(obj: ServerObject, body: MissileBody): void {
    obj.worldX = body.pos.x;
    obj.worldY = body.pos.z;
    obj.worldZ = body.pos.y;
    if (!obj.record?.geometry) return;
    this.placeRoot(obj, obj.worldX, obj.worldY, obj.worldZ);
    const [qx, qy, qz, qw] = acQuatToThree(body.orient);
    this.turnRoot(obj, qx, qy, qz, qw);
  }

  /**
   * BUG.missile-creature-shape — a creature's collision for a missile, as
   * CPhysicsObj::FindObjCollisions @ 0050f050 tests it: its Setup's
   * CylSpheres if it has any, else its Spheres, each scaled by the object's
   * scale (m_scale) at its position and heading (CCylSphere / CSphere::
   * intersects_sphere). AC world axes. Null when the Setup is not loaded
   * (the caller falls back to the Setup's bounding cylinder).
   */
  private creatureMissileShapes(o: ServerObject): {
    cylinders: Array<{ guid: number; x: number; y: number; z: number; radius: number; height: number }>;
    spheres: Array<{ guid: number; x: number; y: number; z: number; radius: number }>;
    reach: number;
  } | null {
    const setup = this.missileSetupOf(o);
    if (!setup) return null;
    const scale = o.record?.objScale || 1;
    // The record's quaternion is THREE's (x, y, z, w) = AC (−x, −z, −y, w).
    const q = o.record?.quat;
    const qw = q ? q[3] : 1, qx = q ? -q[0] : 0, qy = q ? -q[2] : 0, qz = q ? -q[1] : 0;
    const rot = (v: { x: number; y: number; z: number }) => {
      // v' = q v q*
      const tx = 2 * (qy * v.z - qz * v.y), ty = 2 * (qz * v.x - qx * v.z), tz = 2 * (qx * v.y - qy * v.x);
      return { x: v.x + qw * tx + (qy * tz - qz * ty), y: v.y + qw * ty + (qz * tx - qx * tz), z: v.z + qw * tz + (qx * ty - qy * tx) };
    };
    const base = { x: o.worldX, y: o.worldZ, z: o.worldY };
    const cylinders: Array<{ guid: number; x: number; y: number; z: number; radius: number; height: number }> = [];
    const spheres: Array<{ guid: number; x: number; y: number; z: number; radius: number }> = [];
    let reach = 0;
    const cyls = setup.cylSpheres ?? [];
    if (cyls.length > 0) {
      for (const c of cyls) {
        const off = rot(c.origin);
        cylinders.push({ guid: o.guid, x: base.x + off.x * scale, y: base.y + off.y * scale, z: base.z + off.z * scale, radius: c.radius * scale, height: c.height * scale });
        reach = Math.max(reach, (Math.hypot(off.x, off.y) + c.radius) * scale);
      }
    } else {
      for (const sp of setup.spheres ?? []) {
        const off = rot(sp.origin);
        spheres.push({ guid: o.guid, x: base.x + off.x * scale, y: base.y + off.y * scale, z: base.z + off.z * scale, radius: sp.radius * scale });
        reach = Math.max(reach, (Math.hypot(off.x, off.y) + sp.radius) * scale);
      }
    }
    return { cylinders, spheres, reach };
  }

  /** The Setup a creature's missile shapes come from; null when it is not loaded. */
  private missileSetupOf(o: ServerObject): ReturnType<SetupModelRenderer['loadSetupModel']> {
    try { return this.setupModelRenderer.loadSetupModel(o.setupId) ?? null; } catch { return null; }
  }

  private readonly missileTargets = new MissileTargets<ServerObject>();
  /** While {@link updateProjectiles} flies the missiles: they share one list. */
  private missileTargetsShared = false;
  private missileTargetsFresh = false;

  /**
   * DreamWeave: every object a missile might hit, in the objects map's order, with how far it can reach (dreamweave/perf/missileTargets.ts). Built once for all the missiles of a frame:
   * while they fly nothing else moves or changes, but for the missiles themselves and what a hit's default script does (updateProjectiles drops the list after one). A sweep asked for
   * outside updateProjectiles gets a new list. A method of its own so a test or bench can hand the sweep every object instead.
   */
  private missileTargetsNow(): MissileTargets<ServerObject> {
    const targets = this.missileTargets;
    if (this.missileTargetsFresh) return targets;
    targets.clear();
    for (const o of this.objects.values()) {
      if (!o.record?.geometry || classifyMissileObstacle(o.physicsState, 0) === 'ignore') continue;
      let reach = Infinity; // a tracked missile that counts as solid moves during the frame, and a creature whose Setup is not loaded has no known shapes
      if (!this.projectiles.has(o.guid)) {
        if ((o.itemType & ItemType.Creature) && !(o.physicsState & PhysicsState.HasPhysicsBSP)) {
          const setup = this.missileSetupOf(o);
          if (setup) reach = missileReachBound(setup, o.record.objScale || 1, o.record.quat);
        } else {
          if (o.wielderId || !ServerObjectManager.inWorldForMissiles(o)) continue;
          reach = ServerObjectManager.MISSILE_OBJECT_REACH;
        }
      }
      targets.add(o, o.worldX, o.worldZ, reach);
    }
    this.missileTargetsFresh = this.missileTargetsShared;
    return targets;
  }

  /**
   * The world + creatures a missile can hit this frame. Creatures are the
   * non-ethereal ones, by their Setup's CylSpheres / Spheres × scale
   * (creatureMissileShapes); a shape the missile starts inside only stops a
   * move heading inward (sweepCylinders).
   */
  private missileSweepFor(guid: number): MissileSweep {
    return (from: V3, to: V3, radius: number) => {
      const flying = this.projectiles.get(guid);
      const course = this.missileCourse && flying ? courseOf(flying) : undefined;
      let best = this.missileEnvironmentSweep ? this.missileEnvironmentSweep(from, to, radius, course) : null;
      const missileState = flying?.state ?? 0;
      const cylinders: { guid: number; x: number; y: number; z: number; radius: number; height: number }[] = [];
      const spheres: { guid: number; x: number; y: number; z: number; radius: number }[] = [];
      const kinds = new Map<number, MissileObstacleKind>();
      const reach = Math.hypot(to.x - from.x, to.y - from.y) + radius;
      const targets = this.missileTargetsNow();
      for (let i = 0; i < targets.count; i++) {
        if (targets.outOfReach(i, from.x, from.y, reach)) continue;
        const o = targets.at(i);
        if (o.guid === guid || !o.record?.geometry) continue;
        const kind = classifyMissileObstacle(o.physicsState, missileState);
        if (kind === 'ignore') continue;
        const d = Math.hypot(o.worldX - from.x, o.worldZ - from.y);
        // A creature with a physics BSP collides by its parts, like any object (below).
        if ((o.itemType & ItemType.Creature) && !(o.physicsState & PhysicsState.HasPhysicsBSP)) {
          const shapes = this.creatureMissileShapes(o);
          if (!shapes) {
            // Setup not loaded: its bounding cylinder.
            if (o.collisionRadius <= 0 || o.collisionHeight <= 0) continue;
            if (d > reach + o.collisionRadius) continue;
            kinds.set(o.guid, kind);
            cylinders.push({ guid: o.guid, x: o.worldX, y: o.worldZ, z: o.worldY, radius: o.collisionRadius, height: o.collisionHeight });
            continue;
          }
          if (d > reach + shapes.reach) continue;
          kinds.set(o.guid, kind);
          cylinders.push(...shapes.cylinders);
          spheres.push(...shapes.spheres);
          continue;
        }
        // VERIFY.spell-projectile-arc-ring-dungeon — every other solid
        // weenie object (a closed door, a chest, a lifestone) obstructs a
        // missile too: FindObjCollisions runs on any object in the cells the
        // missile crosses, with its Setup's BSP / CylSpheres / Spheres.
        // A wielded / held object is parented to its wielder, not in a cell
        // (CPhysicsObj::set_parent leaves the cell's object list).
        if (o.wielderId || !ServerObjectManager.inWorldForMissiles(o)) continue;
        if (!this.missileObjectSweep || d > reach + ServerObjectManager.MISSILE_OBJECT_REACH) continue;
        best = nearestContact(best, applyObstacleKind(this.missileObjectSweep(o, from, to, radius), kind, o.guid));
      }
      // Our own character is a creature in the cell like any other (the
      // retail client's player CPhysicsObj): a monster's arrow or bolt
      // stops at us locally, not only when the server's verdict arrives.
      const me = this.missileLocalPlayer?.();
      if (me && me.radius > 0 && me.height > 0 && classifyMissileObstacle(0, missileState) !== 'ignore'
        && Math.hypot(me.x - from.x, me.y - from.y) <= reach + me.radius) {
        cylinders.push({ guid: this.playerGuid, x: me.x, y: me.y, z: me.z, radius: me.radius, height: me.height });
      }
      let creature = nearestContact(sweepCylinders(from, to, radius, cylinders), sweepSpheres(from, to, radius, spheres));
      if (creature?.objectGuid !== undefined) creature = applyObstacleKind(creature, kinds.get(creature.objectGuid) ?? 'object', creature.objectGuid);
      return nearestContact(best, creature);
    };
  }

  /**
   * Is there a clear line of fire from our character to `guid` for a bolt? The path the server flies one
   * ({@link boltLaunch}, ACE WorldObject_Magic): it spawns ahead of you at two thirds of your height, must see back to
   * your eye from there (IsProjectileVisible), then flies straight at the target's two-thirds point until it touches
   * the target. Both legs are swept through the same walls, terrain and solid objects (closed doors, …) our missiles
   * collide with; creatures other than the target are left out (they move, and a targeted bolt passes them). So an
   * obstacle hugging either body (a closed door you and a monster are both pressed against) blocks: the old
   * eye-to-target line skipped its first 0.6 m and stopped 0.7 m short of the target, and a skeleton clawing at the
   * mage through a timed door took its bolts in silence (2026-10-14). `blockedAt` is the ground distance (m) from you to where the bolt dies, null when it reaches the
   * target. null when the target or our body isn't known.
   */
  lineOfFire(guid: number, radius = DEFAULT_PROJECTILE_RADIUS): { dist: number; blockedAt: number | null; blocker?: string; beforeSpawn?: boolean; spawnAhead?: number; serverSpot?: { dist: number; dz: number } } | null {
    const o = this.objects.get(guid);
    const me = this.missileLocalPlayer?.();
    if (!o || !me || !this.missileEnvironmentSweep) return null;
    const shown = this.boltPathFrom(me, o, radius);
    if (shown.blockedAt !== null) return shown;
    // The server flies the bolt at the target where the SERVER has it. A creature whose MoveTo the client plays out on its
    // own can run far from the server's body: a Dread the server held on the floor 6 m over Arcanist ran down to her in
    // our view, so walk_to line=true "arrived (1.7 m away); the line of fire to it is open", the bolt that followed hit
    // nothing, and the next cast found it 12.9 m off and 6 m up (Mountain Keep 0x01D20200, 2026-10-17 20:32:06–17Z).
    // Split that far (a storey, or SERVER_SPLIT_M across), the line must be open to the server's spot as well.
    const sp = o.serverPlace;
    if (!sp || !Number.isFinite(sp.worldX) || !Number.isFinite(sp.worldZ)) return shown;
    const dz = sp.worldY - o.worldY;
    const across = Math.hypot(sp.worldX - o.worldX, sp.worldZ - o.worldZ);
    if (Math.abs(dz) < ServerObjectManager.SERVER_SPLIT_DZ_M && across < ServerObjectManager.SERVER_SPLIT_M) return shown;
    const there = this.boltPathFrom(me, { ...o, worldX: sp.worldX, worldY: sp.worldY, worldZ: sp.worldZ }, radius);
    if (there.blockedAt === null) return shown;
    return { ...there, serverSpot: { dist: Math.round(there.dist * 10) / 10, dz: Math.round((sp.worldY - me.z) * 10) / 10 } };
  }

  /**
   * How far the client's copy of a creature may stray from where the server last placed it before a line of fire is
   * checked to the server's spot too (m across; m up or down): a run between two of the server's position updates
   * stays inside these.
   */
  static readonly SERVER_SPLIT_M = 6;
  static readonly SERVER_SPLIT_DZ_M = 2.5;

  /**
   * {@link lineOfFire} as it would be with your body standing where `fromGuid` stands (a fellow): Arcanist got an open
   * line by walking to Bulwark after six of his 40 "no line of fire" refusals in Mountain Keep (2026-10-17 07:14–08:16Z),
   * while the 3 m open-spot search found a spot only once. null when either object or our body isn't known.
   */
  lineOfFireFrom(guid: number, fromGuid: number, radius = DEFAULT_PROJECTILE_RADIUS): { dist: number; blockedAt: number | null; blocker?: string } | null {
    const o = this.objects.get(guid);
    const at = this.objects.get(fromGuid);
    const me = this.missileLocalPlayer?.();
    if (!o || !at || !me || !this.missileEnvironmentSweep) return null;
    return this.boltPathFrom({ ...me, x: at.worldX, y: at.worldZ, z: at.worldY }, o, radius);
  }

  /**
   * {@link lineOfFire} from a caster body at `me` (feet, AC global metres). `beforeSpawn`: the blocker stands between
   * you and the spawn point (`spawnAhead` m out, ground distance): the bolt starts past it and can't see back to you
   * (ACE IsProjectileVisible), so stepping off the wall, not nearer the target, opens the line.
   */
  private boltPathFrom(me: { x: number; y: number; z: number; radius: number; height: number; physicsRadius?: number }, o: ServerObject, radius: number): { dist: number; blockedAt: number | null; blocker?: string; beforeSpawn?: boolean; spawnAhead?: number } {
    const feet = { x: o.worldX, y: o.worldZ, z: o.worldY };
    const dist = Math.hypot(feet.x - me.x, feet.y - me.y);
    const bolt = boltLaunch({
      from: { x: me.x, y: me.y, z: me.z }, to: feet,
      casterHeight: me.height, casterRadius: me.radius, casterPhysicsRadius: me.physicsRadius ?? me.radius,
      targetHeight: Math.max(o.collisionHeight, 0.6), targetRadius: Math.max(o.collisionRadius, 0), projectileRadius: radius,
    });
    const guid = o.guid;
    const ground = (a: V3, b: V3, t: number): number => Math.round(Math.hypot(a.x + (b.x - a.x) * t - me.x, a.y + (b.y - a.y) * t - me.y) * 10) / 10;
    // IsProjectileVisible: swept outward from your eye to the spawn point (a wall or door it crosses is met face on).
    const back = this.missileSegmentContact(bolt.eye, bolt.origin, radius, guid);
    if (back && back.t < 1) {
      const spawnAhead = Math.round(Math.hypot(bolt.origin.x - me.x, bolt.origin.y - me.y) * 10) / 10;
      return { dist, blockedAt: ground(bolt.eye, bolt.origin, back.t), blocker: this.missileBlockerName(back), beforeSpawn: true, spawnAhead };
    }
    // The flight, to the target's two-thirds point. A spawn point already inside the target hits at once (ACE's entry
    // collision). Otherwise an obstacle anywhere up to that point blocks, even one our copy of the target overlaps:
    // the server's target can't stand inside a closed door, so a door our view puts through its body is in front of
    // it (dungeon 0x0145's timed Door #70145010: our skeleton 0.1 m past the door's plane, its front already through it).
    if (this.missileTargetContact(o, bolt.origin, bolt.aim, radius) === 0) return { dist, blockedAt: null };
    const best = this.missileSegmentContact(bolt.origin, bolt.aim, radius, guid);
    if (!best || best.t >= 1) return { dist, blockedAt: null };
    return { dist, blockedAt: ground(bolt.origin, bolt.aim, best.t), blocker: this.missileBlockerName(best) };
  }

  /**
   * The nearest spot within `maxDist` m that you can step to in a straight line on your own floor and from which a
   * bolt reaches `guid` ({@link lineOfFire} from there): rings every 0.5 m, the 8 compass points (what walk_to's "1.5m northeast" takes), nearest ring first and, on a
   * ring, the bearing nearest the target's. `dx` / `dy` are metres east / north of you. null when there is none, or
   * the target or our body isn't known. For a refusal's advice only: the target may move meanwhile.
   */
  openLineSpot(guid: number, maxDist = 3, radius = DEFAULT_PROJECTILE_RADIUS): { dx: number; dy: number; dist: number } | null {
    const o = this.objects.get(guid);
    const me = this.missileLocalPlayer?.();
    if (!o || !me || !this.missileEnvironmentSweep) return null;
    const toTarget = Math.atan2(o.worldX - me.x, o.worldZ - me.y);
    // Your body's sphere (GetPhysicsRadius) at knee height for the step: a wall, pillar or closed door in the way stops it.
    const bodyR = Math.min(me.physicsRadius ?? me.radius, 0.48);
    const stepZ = me.z + bodyR + 0.25;
    for (let ring = 0.5; ring <= maxDist + 1e-6; ring += 0.5) {
      const bearings: number[] = [];
      for (let i = 0; i < 8; i++) bearings.push((i * Math.PI) / 4);
      const off = (b: number) => Math.abs(Math.atan2(Math.sin(b - toTarget), Math.cos(b - toTarget)));
      bearings.sort((a, b) => off(a) - off(b));
      for (const b of bearings) {
        const dx = Math.sin(b) * ring, dy = Math.cos(b) * ring;
        const at = { x: me.x + dx, y: me.y + dy };
        // The step there, clear of walls and solid objects.
        const step = this.missileSegmentContact({ x: me.x, y: me.y, z: stepZ }, { x: at.x, y: at.y, z: stepZ }, bodyR, guid);
        if (step && step.t < 1) continue;
        // Floor under it at about your height (no ledge or hole): a sphere dropped from above your knee lands on it.
        const top = me.z + 0.6, drop = 1.2, fr = 0.2;
        const floor = this.missileSegmentContact({ x: at.x, y: at.y, z: top }, { x: at.x, y: at.y, z: top - drop }, fr, guid);
        if (!floor || !floor.normal || floor.normal.z < 0.7) continue;
        const floorZ = top - drop * floor.t - fr;
        if (Math.abs(floorZ - me.z) > 0.5) continue;
        // A few cm of margin on the bolt: a line that only just grazes past a corner is no advice to walk to.
        if (this.boltPathFrom({ ...me, x: at.x, y: at.y, z: floorZ }, o, radius + ServerObjectManager.OPEN_SPOT_MARGIN).blockedAt === null) {
          return { dx: Math.round(dx * 10) / 10 || 0, dy: Math.round(dy * 10) / 10 || 0, dist: ring };
        }
      }
    }
    return null;
  }

  /**
   * How far along `from` → `to` (0..1) a missile sphere of `radius` first touches `o`'s own collision shape (its Setup
   * CylSpheres / Spheres × scale, else its bounding cylinder); 1 when it never does, 0 when it starts inside.
   */
  private missileTargetContact(o: ServerObject, from: V3, to: V3, radius: number): number {
    const shapes = (o.itemType & ItemType.Creature) && !(o.physicsState & PhysicsState.HasPhysicsBSP) ? this.creatureMissileShapes(o) : null;
    const cylinders = shapes ? shapes.cylinders
      : o.collisionRadius > 0 && o.collisionHeight > 0 ? [{ guid: o.guid, x: o.worldX, y: o.worldZ, z: o.worldY, radius: o.collisionRadius, height: o.collisionHeight }] : [];
    const hit = nearestContact(sweepCylinders(from, to, radius, cylinders), sweepSpheres(from, to, radius, shapes?.spheres ?? []));
    return hit ? hit.t : 1;
  }

  /**
   * The first wall, ground or solid object (creatures left out) a missile sphere of `radius` meets from `from` to `to`
   * (AC world axes), with the object's guid; `exclude` (the target) and our own body are not obstacles.
   */
  private missileSegmentContact(from: V3, to: V3, radius: number, exclude: number): MissileContact | null {
    if (!this.missileEnvironmentSweep) return null;
    let best: MissileContact | null = this.missileEnvironmentSweep(from, to, radius);
    const reach = Math.hypot(to.x - from.x, to.y - from.y) + radius;
    for (const s of this.objects.values()) {
      if (s.guid === exclude || s.guid === this.playerGuid || !s.record?.geometry || s.wielderId || (s.itemType & ItemType.Creature)) continue;
      // Only objects in a cell: a held item (physics parent), one carried in a pack or a corpse, or one released out
      // of range has no place in the world for a bolt to hit (CPhysicsObj::set_parent / leave_world leave the cell).
      if (!ServerObjectManager.inWorldForMissiles(s)) continue;
      if (classifyMissileObstacle(s.physicsState, PhysicsState.Missile) === 'ignore' || !this.missileObjectSweep) continue;
      if (Math.hypot(s.worldX - from.x, s.worldZ - from.y) > reach + ServerObjectManager.MISSILE_OBJECT_REACH) continue;
      const hit = this.missileObjectSweep(s, from, to, radius);
      if (hit) best = nearestContact(best, { ...hit, objectGuid: s.guid });
    }
    return best;
  }

  /** What a missile contact is, as a player would see it: the object's name, else the wall / floor / ceiling its normal says. */
  private missileBlockerName(c: MissileContact): string {
    const n = c.normal;
    return c.objectGuid !== undefined ? (this.objects.get(c.objectGuid)?.name || 'an object')
      : n && Math.abs(n.z) > 0.7 ? (n.z < 0 ? 'the ceiling' : 'the floor or ground') : 'a wall';
  }

  /**
   * Would an arrow, bolt or thrown weapon reach `guid` from here? Unlike a bolt (which flies straight: lineOfFire), a
   * missile flies the server's arc ({@link missileArc}: ACE Player_Missile spawns it 2 × (your radius + its own) in
   * front of you at Height × 0.8454, tilted by the aim motion, and launches it on the low solve_ballistic_arc to the
   * target's Height / GetAimHeight). This samples that arc and sweeps each piece against the same walls, terrain and
   * solid objects lineOfFire does, plus the server's first check (WorldObject.IsProjectileVisible: from the spawn point
   * back to your eye, so a spawn point through a wall or over a lip is caught). `blockedAt` is the ground distance (m)
   * from you to the first contact, null when the arc reaches the target. `noArc`: no arc reaches it at this speed (the
   * server's "Out of Range!"). null when the target or our body isn't known.
   */
  missileArcOfFire(guid: number, shot: { speed: number; aim?: 'high' | 'medium' | 'low'; projectileRadius?: number }): { dist: number; blockedAt: number | null; blocker?: string; noArc?: boolean } | null {
    const o = this.objects.get(guid);
    const me = this.missileLocalPlayer?.();
    if (!o || !me || !this.missileEnvironmentSweep) return null;
    const radius = shot.projectileRadius ?? DEFAULT_PROJECTILE_RADIUS;
    const feet = { x: o.worldX, y: o.worldZ, z: o.worldY };
    const dist = Math.hypot(feet.x - me.x, feet.y - me.y);
    const arc = missileArc({
      // GetProjectileSpawnOrigin: your physics radius (the first collision sphere's), not the Setup radius.
      from: { x: me.x, y: me.y, z: me.z }, to: feet, speed: shot.speed, shooterHeight: me.height, shooterRadius: me.physicsRadius ?? me.radius,
      targetHeight: Math.max(o.collisionHeight, 0.6), aim: shot.aim ?? 'medium', projectileRadius: radius,
    });
    if (!arc) return { dist, blockedAt: null, noArc: true };
    const ground = (p: V3): number => Math.round(Math.hypot(p.x - me.x, p.y - me.y) * 10) / 10;
    // IsProjectileVisible: the spawn point must see you (at eye height less the projectile's own height).
    const eye = { x: me.x, y: me.y, z: me.z + me.height - radius * 2 };
    const back = this.missileSegmentContact(eye, arc.origin, radius, guid);
    if (back && back.t < 1) return { dist, blockedAt: ground({ x: eye.x + (arc.origin.x - eye.x) * back.t, y: eye.y + (arc.origin.y - eye.y) * back.t, z: 0 }), blocker: this.missileBlockerName(back) };
    // The arc, in pieces of about a metre, up to the target's surface (it is no obstacle to itself).
    const endOff = Math.max(o.collisionRadius, 0.3) + radius;
    const len = Math.hypot(arc.aim.x - arc.origin.x, arc.aim.y - arc.origin.y, arc.aim.z - arc.origin.z);
    if (len <= endOff) return { dist, blockedAt: null };
    const tEnd = arc.time * (1 - endOff / len);
    const n = Math.max(6, Math.ceil((len - endOff) / 1));
    let prev = arc.origin;
    for (let i = 1; i <= n; i++) {
      const p = missileArcPoint(arc, (tEnd * i) / n);
      const c = this.missileSegmentContact(prev, p, radius, guid);
      if (c && c.t < 1) return { dist, blockedAt: ground({ x: prev.x + (p.x - prev.x) * c.t, y: prev.y + (p.y - prev.y) * c.t, z: 0 }), blocker: this.missileBlockerName(c) };
      prev = p;
    }
    return { dist, blockedAt: null };
  }

  /**
   * Is there room `dist` metres ahead of our character along the compass
   * `headingDeg` (0 north, 90 east), at body height? The same walls, terrain
   * and solid objects {@link lineOfFire} sweeps (creatures left out). The
   * automation's pet summon asks it (VirindiTank checks 3 m of room before a
   * summon: the pet appears there). null when our body isn't known.
   */
  roomAhead(headingDeg: number, dist: number, radius = 0.4): boolean | null {
    const me = this.missileLocalPlayer?.();
    if (!me || !this.missileEnvironmentSweep) return null;
    const rad = (headingDeg * Math.PI) / 180;
    const u = { x: Math.sin(rad), y: Math.cos(rad), z: 0 };
    const startOff = me.radius + radius;
    const z = me.z + me.height * 0.5;
    const from = { x: me.x + u.x * startOff, y: me.y + u.y * startOff, z };
    const to = { x: from.x + u.x * dist, y: from.y + u.y * dist, z };
    let best = this.missileEnvironmentSweep(from, to, radius);
    for (const s of this.objects.values()) {
      if (s.guid === this.playerGuid || !s.record?.geometry || s.wielderId || (s.itemType & ItemType.Creature)) continue;
      if (classifyMissileObstacle(s.physicsState, PhysicsState.Missile) === 'ignore' || !this.missileObjectSweep) continue;
      if (Math.hypot(s.worldX - from.x, s.worldZ - from.y) > dist + radius + ServerObjectManager.MISSILE_OBJECT_REACH) continue;
      best = nearestContact(best, this.missileObjectSweep(s, from, to, radius));
    }
    return !(best && best.t < 1);
  }

  /** openLineSpot's margin (m) on the bolt's radius: suggested spots clear corners by this much more than ACE needs. */
  static readonly OPEN_SPOT_MARGIN = 0.05;

  /** An object a missile can hit: in a cell (not held, carried, out of the world, or released out of range). */
  static inWorldForMissiles(o: ServerObject): boolean {
    return !o.outOfWorld && !o.lostCell;
  }

  /** Coarse cull for {@link missileObjectSweep}: no server object's collision reaches further than this (m) from its origin. */
  private static readonly MISSILE_OBJECT_REACH = 20;

  private readonly liveProjectileScratch: ServerObject[] = [];

  /**
   * The missiles in flight (tracked, with a mesh, body still Missile, not NoDraw); one reused array. A hit projectile keeps the Missile bit until the
   * server deletes it but is NoDraw: it leaves the list, so its glow light goes out at the hit, and comes back if the server clears NoDraw.
   */
  liveProjectileObjects(): readonly ServerObject[] {
    const out = this.liveProjectileScratch;
    out.length = 0;
    for (const [guid, body] of this.projectiles) {
      if ((body.state & PhysicsState.Missile) === 0) continue;
      const obj = this.objects.get(guid);
      if (obj?.record?.geometry && (obj.physicsState & PHYSICS_NODRAW_MASK) === 0) out.push(obj);
    }
    return out;
  }

  /** Check if an object is a tracked projectile. */
  isProjectile(guid: number): boolean {
    return this.projectiles.has(guid);
  }

  /**
   * VectorUpdate (0xF74E) — `SmartBox::DoVectorUpdate @ 004521c0`
   * (DECOMP.remote-vector-update): a VectorUpdate newer than the object's
   * VECTOR_TS sets its velocity (`set_velocity`, clamped to 50) and omega —
   * on ANY object: a peer's jump arc and a knockback fly on it
   * (world/RemotePhysics.ts), a missile corrects its flight (MissilePhysics;
   * ACE's SpellProjectile.ProjectileImpact sends VectorUpdate(0) to stop one).
   * AC axes. Returns true when it was applied.
   */
  applyVectorUpdate(
    guid: number, acVelX: number, acVelY: number, acVelZ: number,
    acOmegaX = 0, acOmegaY = 0, acOmegaZ = 0, vectorSequence?: number,
  ): boolean {
    const obj = this.objects.get(guid);
    if (!obj) return false;
    const isMissile = this.projectiles.has(guid) || (obj.physicsState & PhysicsState.Missile) !== 0;
    if (!isMissile) {
      const body = obj.physics;
      if (!body) return false;
      return body.receiveVector({ x: acVelX, y: acVelY, z: acVelZ }, { x: acOmegaX, y: acOmegaY, z: acOmegaZ }, vectorSequence);
    }
    // Require a record (the object has a model): registering a model-less object would make updateProjectiles drop it on the next tick.
    if (!obj.record?.geometry) return false;
    let body = this.projectiles.get(guid);
    if (!body) {
      const q = obj.record.quat; // THREE (x, y, z, w) = AC (−x, −z, −y, w)
      body = createMissileBody({
        pos: { x: obj.worldX, y: obj.worldZ, z: obj.worldY },
        vel: { x: 0, y: 0, z: 0 },
        orient: { w: q[3], x: -q[0], y: -q[2], z: -q[1] },
        state: obj.physicsState,
      });
      this.projectiles.set(guid, body);
    }
    body.vel = { x: acVelX, y: acVelY, z: acVelZ };
    body.omega = { x: acOmegaX, y: acOmegaY, z: acOmegaZ };
    return true;
  }

  /** The missile body of a tracked projectile (AC axes) — probes and tests. */
  getMissileBody(guid: number): Readonly<MissileBody> | undefined {
    return this.projectiles.get(guid);
  }
}

/**
 * SWEEP1006 action stamps — move_to_interpreted_state's wrap-aware 15-bit
 * comparison: within half the range (0x4000) the larger stamp is newer,
 * otherwise the smaller (it wrapped).
 */
export function isServerActionNewer(stamp: number, last: number): boolean {
  const a = stamp & 0x7fff, b = last & 0x7fff;
  const diff = a > b ? a - b : b - a;
  return diff < 0x4000 ? b < a : a < b;
}

/**
 * webac#16 — the 1999 client's test (CMotionInterp_move_to_interpreted_state
 * @ 0x00473400): a plain `server_action_stamp < stamp` on the 15-bit stamp
 * (the unpack @ 0x00475ac0 keeps `stamp & 0x7fff`), no wrap window. An object
 * first seen with its counter at 0x4000 or more (the AC1999 server's
 * per-weenie m_wAnimSequence, bumped by every swing, MoveTo and TurnTo) plays
 * its actions there; the end-of-retail window read them as older than 0 and
 * dropped every swing until the counter wrapped.
 */
export function isServerActionNewer1999(stamp: number, last: number): boolean {
  return (last & 0x7fff) < (stamp & 0x7fff);
}
