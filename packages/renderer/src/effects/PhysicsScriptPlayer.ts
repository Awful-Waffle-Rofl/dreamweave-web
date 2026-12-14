import * as THREE from 'three';
import {
  AnimationHookType,
  type AnimationHook, type SoundHookData, type CreateParticleHookData,
  type SetLightHookData, type NoDrawHookData,
  type ScaleHookData, type LuminousHookData, type DiffuseHookData,
  type TransparentHookData,
  type EtherealHookData, type CallPESHookData, type SetOmegaHookData,
  type ReplaceObjectHookData, type SoundTweakedHookData,
  type DestroyParticleHookData, type StopParticleHookData,
  type LuminousPartHookData, type DiffusePartHookData, type TransparentPartHookData,
  type TextureVelocityHookData, type TextureVelocityPartHookData, type SoundTableHookData,
  type DefaultScriptPartHookData,
} from '@ac/dat-parser/file-types/AnimationHook.js';
import { HUGE_QUANTUM, MIN_QUANTUM } from '@ac/shared';
import { STATIC_ANIM_KEY } from '../world/StaticAnimationDriver.js';
import type { PhysicsScript } from '@ac/dat-parser';
import type { ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';
import type { SpellEffects } from './SpellEffects.js';
import type { SoundPlayer } from '../audio/SoundPlayer.js';
import type { ParticleFrameSource, ParticleSkyPass, ParticleSpriteOptions, ParticleSystem } from './ParticleSystem.js';
import type { SkyAnchorNode } from '../dreamweave/acgl2/skyWeather.js';
import type { SkyObjectFrame } from './SkyboxRenderer.js';
import { ownMeshMaterials } from '../models/MaterialOwnership.js';
import { setObjectNoDraw } from './ObjectLights.js';
import { DegradeLod } from '../models/DegradeLod.js';
import { CELL_LIGHTING_KEY } from '../models/RetailLighting.js';
import { PART_SCRIPT_MATERIAL_KEY, setPartMaterialValue, type PartScriptMaterial } from '../models/PartMaterialState.js';
import { partOrMaterialize } from '../models/ElidedParts.js';
import { linkedRoot, requestPartFrames } from '../models/PartRecordLink.js';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { type AnchorNode, releaseScriptAnchor, scriptAnchor, scriptAnchorIfAny, scriptAnchorNode } from './ScriptAnchors.js';
import { makeRecordEmitterFrameSource } from './RecordEmitterFrame.js';
import { heldCopyInfo, holderRecordOf } from '../models/HeldRecords.js';
import { setCopyObjectTranslucency, setCopyPartMaterial, setCopyPartTranslucency, type HeldCopyShape } from '../models/HeldCopyState.js';
import { TRANSLUCENCY_KEY, DEFAULT_TRANSLUCENCY, carryPartTranslucency, objectPart, objectParts, partMeshes, setObjectTranslucency, setPartTranslucency } from '../models/ObjectTranslucency.js';

/**
 * PhysicsScriptPlayer — the per-object script, hook and particle machinery of
 * retail's CPhysicsObj, driven against an ObjectRecord anchor (an
 * NPC, item, portal, the player, a static, a held copy, …; C1b-3b: the key is the record INSTANCE, a rebuilt mesh does not change it). The three node the
 * node-bound state (part translucency / materials, UV scroll, userData) acts on is `scriptAnchorNode(record)`.
 *
 *  - ScriptManager (AddScriptInternal @ 0051b310 / UpdateScripts @ 0051b480):
 *    each object plays its PhysicsScripts ONE AFTER ANOTHER — a script added
 *    while another is queued starts when the last queued one ends
 *    (`start = prev.start + prev.length`); an idle object starts it now.
 *    Adding a script only queues it (play_script_internal @ 00510cd0 →
 *    AddScript @ 0051b3a0); UpdateScripts' own loop fires every due hook,
 *    including those of a script a hook just queued (a CallPES with no
 *    pause, a DefaultScript hook), so a self-calling loop runs iteratively,
 *    never by recursion (BUG.callpes-loop-stack-overflow).
 *  - PhysicsObjHooks (FPHook, process_hooks @ 00511550): the timed value
 *    ramps (scale, translucency, luminosity, diffusion, per part) and the
 *    delayed CallPES, each evaluated from its own start on the object's clock.
 *  - CAnimHook::Execute for every hook type — a script's steps and the
 *    object's animation frames (CSequence::execute_hooks @ 00524830 →
 *    add_anim_hook → process_hooks) run the same hooks (executeHook).
 *
 * The object's clock only runs while it is in the world: an object out of it
 * (setAnchorSuspended) runs nothing (`update_object` returns at once), and a
 * script played on it is dropped (`play_script @ 00510d30`: cell == 0).
 */

export interface PhysicsScriptDeps {
  spellEffects: SpellEffects;
  soundPlayer: SoundPlayer;
  /** Loader for ParticleEmitterInfo (0x32xxxxxx) — looked up per CreateParticle hook. */
  loadEmitterInfo: (emitterId: number) => ParticleEmitterInfo | null;
  /** The listener (the viewer): world position for attenuation, compass heading for the pan. */
  getListenerPos: () => { x: number; y: number; z: number; heading?: number };
  /**
   * Loader for nested scripts (CallPES hook) — `pes` is a 0x33xxxxxx
   * PhysicsScript ID. Returning null skips the nested call.
   */
  loadScript?: (scriptId: number) => PhysicsScript | null;
  /**
   * CPhysicsObj::play_default_script @ 005132b0 — the script an object's
   * DefaultScript[Part] hook plays: its PhysicsDesc DefaultScript (a
   * PlayScript type) looked up in its own PhysicsScriptTable by its
   * DefaultScriptIntensity (PhysicsScriptTable::GetScript). Null = the object
   * has no table / no entry: nothing plays. Absent → the hooks do nothing.
   */
  resolveDefaultScript?: (anchor: ObjectRecord) => PhysicsScript | null;
  /**
   * Resolves the sprite quad (texture + additive bit + quad extent) a
   * ParticleEmitterInfo renders with — see resolveEmitterSprite. Callers
   * should cache per emitter id. Absent/null → untextured point fallback.
   */
  resolveEmitterSprite?: (info: ParticleEmitterInfo) => ParticleSpriteOptions | null;
  /**
   * Streamed DATs: null when the emitter's files (its info, HW GfxObj,
   * surfaces, textures) are resident, else a promise for their arrival. The
   * emitter is then created on arrival instead of now: without its sprite
   * every particle draws as an untextured white square (the login bubbles and
   * other players' buffs, 2026-10-06, right after streaming went live).
   */
  emitterPending?: (emitterInfoId: number) => Promise<void> | null;
  /**
   * The sky cell's emitters (a SETUP sky object's CreateParticle hook, anchors tagged `skyTracked`): an owner that draws the sky itself (acgl2, A4.5b) builds the
   * emitter and returns a handle shaped like a ParticleSystem (`stop`, `isDone`, `isDisposed`, `object3D`, `rebindParent`, and `releaseAcgl2` which the player
   * calls instead of SpellEffects.removeParticleSystem); null = not taken (the owner builds none), and the player builds its own simulation-only emitter, which nothing draws. Asked once per emitter, at creation: an owner that cannot start it yet keeps it waiting itself.
   */
  skyEmitterSink?: (anchor: SkyAnchorNode, info: ParticleEmitterInfo, offset: { x: number; y: number; z: number }) => ParticleSystem | null;
  /**
   * SoundTableHook::Execute — play `soundType` from the anchor's own
   * SoundTable (CPhysicsObj::play_sound → its sound table) at `pos`.
   * Absent → SoundTable hooks are skipped.
   */
  playSoundTableSound?: (anchor: ObjectRecord, soundType: number, pos: { x: number; y: number; z: number }) => void;
  /**
   * SetLightHook::Execute @ 00526fd0 → CPhysicsObj::set_lights @ 0050fcf0 on
   * the anchor's object: LightingOn on/off and its Setup lights built /
   * destroyed (ServerObjectManager.setLights). Absent → only
   * `anchor.userData.lit` records it.
   */
  setLights?: (anchor: ObjectRecord, on: boolean) => void;
  /**
   * CPhysicsObj::SetScale @ 005136a0 (a ScaleHook's ramp, `process_fp_hook` @ 005135c0): the anchor's root scale was just set to `value`; the host writes the same scale to
   * the object's record (the local player's, or its server object's), which is what acgl2 draws and what `setObjectScale` compares a later server scale with. Absent: only the
   * root is written.
   */
  setScale?: (anchor: ObjectRecord, value: number) => void;
  /** A held item's Setup part count (`SetupModel.parts.length`; 0 when its Setup is not resident): the slots a script's translucency, luminosity and diffusion write on a held copy's record (`models/HeldCopyState`). Absent: a copy keeps only its object translucency. */
  heldPartCount?: (setupId: number) => number;
  /** The held copy on `anchor`'s part `partIndex` (a DefaultScriptPart hook's child: the CHILDLIST entry whose holding location names that part), or undefined. C1b-3d-3: a held copy is a record, there is no part node to look under. */
  heldCopyOnPart?: (anchor: ObjectRecord, partIndex: number) => ObjectRecord | undefined;
  /**
   * NoDrawHook::Execute @ 00526be0 → CPhysicsObj::set_nodraw @ 0050fca0 on
   * the anchor's server object (its PhysicsState NoDraw bit). Returns true
   * when the anchor is a server object and the state was set; otherwise the
   * hook hides the anchor directly (our player, statics).
   */
  setNoDraw?: (anchor: ObjectRecord, on: boolean) => boolean;
  /** Random::RollDice(0, max) — injectable for tests; default uniform. */
  rollDice?: (min: number, max: number) => number;
}

/** F_EPSILON (globals.tsv): a ramp shorter than this applies its end value at once. */
export const F_EPSILON = 0.0002;

/** CreateParticleHook part_index meaning "the object itself" (0xFFFFFFFF). */
const NO_PART = 0xFFFFFFFF;

const PART_NAME_RE = /^part_\d+$/;

/**
 * Part-node userData key: the luminosity / diffusion a script last set on
 * the part (CPhysicsPart's material copy — SetLuminosity @ 0050e5f0,
 * SetDiffusion), so a rebuilt part node draws them too.
 */
export { PART_SCRIPT_MATERIAL_KEY };

/**
 * The node an emitter rides: the object, or its part `partIndex` — the
 * setup group's DIRECT `part_N` child (a wielded item's own `part_N` must
 * not shadow the owner's; see AnimatedEntity.collectPartObjects).
 */
export function emitterParentNode(anchor: THREE.Object3D, partIndex: number): THREE.Object3D {
  if ((partIndex >>> 0) === NO_PART) return anchor;
  // A dormant (never-drawn, elided) part becomes its node here: an emitter is something drawn that rides it.
  return partOrMaterialize(anchor, partIndex) ?? anchor;
}

/**
 * ParticleEmitter::SetParenting @ 0051c190 — the frame an emitter follows:
 * the parent node's live world transform, with the hook's offset in the
 * parent's local frame (AC axes). Gone once the node leaves the scene graph
 * (after having been in it, whether at the emitter's birth or since).
 */
export function makeEmitterFrameSource(node: THREE.Object3D, offset: { x: number; y: number; z: number }, partIndex?: number): ParticleFrameSource {
  const inScene = (): boolean => {
    let root: THREE.Object3D = node;
    while (root.parent) root = root.parent;
    return (root as THREE.Scene).isScene === true;
  };
  // A parent that was drawn and has since left the scene (despawned) is
  // gone; one never placed in a scene is a bare frame. A rebuilt parent is
  // not gone: rebind moves the frame to the new mesh's matching node.
  let wasInScene = inScene();
  return {
    offset: { x: offset.x, y: offset.y, z: offset.z },
    rebind(fromObj, toObj) {
      const from = fromObj as THREE.Object3D, to = toObj as THREE.Object3D;
      if (!isUnder(node, from)) return;
      // A part node swapped in place (the local player's part transplant):
      // the emitter rides its replacement.
      node = node === from && PART_NAME_RE.test(from.name) ? to
        : partIndex !== undefined ? emitterParentNode(to, partIndex)
        : node === from ? to
        : (/^part_\d+$/.test(node.name) ? partOrMaterialize(to, Number(node.name.slice(5))) : null) ?? to;
      wasInScene = inScene();
    },
    getFrame(outPos, outQuat) {
      // Placed after the emitter started (the local player's Hidden-script
      // bubbles start before its model joins the scene): from then on its
      // leaving the scene ends the emitter too. Unlatched, a world teardown
      // mid-login left those bubbles standing where the player had been.
      if (!wasInScene) wasInScene = inScene();
      else if (!inScene()) return false;
      node.updateWorldMatrix(true, false);
      node.matrixWorld.decompose(EMITTER_POS_SCRATCH, EMITTER_QUAT_SCRATCH, EMITTER_SCALE_SCRATCH);
      outPos.x = EMITTER_POS_SCRATCH.x; outPos.y = EMITTER_POS_SCRATCH.y; outPos.z = EMITTER_POS_SCRATCH.z;
      outQuat.x = EMITTER_QUAT_SCRATCH.x; outQuat.y = EMITTER_QUAT_SCRATCH.y; outQuat.z = EMITTER_QUAT_SCRATCH.z; outQuat.w = EMITTER_QUAT_SCRATCH.w;
      return true;
    },
    // VISUAL.particle-surfaces-unlit — the particle object is drawn in its
    // parent's pass: an owner in an env cell (setCellLighting's
    // CELL_LIGHTING_KEY) draws its particles under useSunlightSet(0).
    inCell() {
      for (let n: THREE.Object3D | null = node; n; n = n.parent) {
        const v = n.userData[CELL_LIGHTING_KEY];
        if (v !== undefined) return v === true;
      }
      return false;
    },
    // The cell the owner object's emitters are judged by: ServerObjectManager.updateInteriorVisibility stamps `emitterCellId` on the object's root every frame
    // (its cell, or 0 for a projectile, whose cell is stale in flight).
    ownerCell() {
      for (let n: THREE.Object3D | null = node; n; n = n.parent) {
        const v = n.userData.emitterCellId;
        if (typeof v === 'number') return v >>> 0;
      }
      return 0;
    },
    // The particle object shares its parent's cell: an outdoor (land-cell)
    // owner is tagged DegradeLod.LAND_CELL_KEY by the object streamers.
    inLandCell() {
      for (let n: THREE.Object3D | null = node; n; n = n.parent) {
        const v = n.userData[DegradeLod.LAND_CELL_KEY];
        if (v !== undefined) return v === true;
      }
      return false;
    },
  };
}
const EMITTER_POS_SCRATCH = new THREE.Vector3();
const EMITTER_QUAT_SCRATCH = new THREE.Quaternion();
const EMITTER_SCALE_SCRATCH = new THREE.Vector3();

/**
 * VISUAL.night-sky-vs-retail.a — the frame a SETUP sky object's emitter
 * rides: the sky object's physics frame (SkyObjectFrame, GameSky::
 * UpdatePosition @ 00506dd0), LOCAL to the viewer's current landblock, with
 * that landblock as the cell each particle is stamped with at emission
 * (AddPartToShadowCells @ 00510e00). So the always-on drifters
 * (0x2000714) sit at the landblock origin + 250 m, not on the camera, and a
 * particle stays in the landblock it was born in until it dies. (The
 * DreamWeave edition centres the frame on the viewer instead, so new
 * particles never jump at a landblock line: dreamweave/world/skyFollow.ts.)
 * The anchor
 * leaving the sky group (slot closed, group rebuilt) ends the frame.
 */
export function makeSkyEmitterFrameSource(anchor: THREE.Object3D, frame: SkyObjectFrame, offset: { x: number; y: number; z: number }): ParticleFrameSource {
  return {
    offset: { x: offset.x, y: offset.y, z: offset.z },
    getFrame(outPos, outQuat) {
      if (!anchor.parent) return false;
      const l = frame.local, q = anchor.quaternion;
      outPos.x = l.x; outPos.y = l.y; outPos.z = l.z;
      outQuat.x = q.x; outQuat.y = q.y; outQuat.z = q.z; outQuat.w = q.w;
      return true;
    },
    cellOrigin(out) {
      out.x = frame.cell.x; out.y = frame.cell.y; out.z = frame.cell.z;
    },
    // The sky cells are env cells (CEnvCell::GetViewerDistance is 0, so the
    // per-object distance applies), drawn in the sky pass, not a cell pass.
    inCell: () => false,
    inLandCell: () => false,
  };
}

/** ScriptManager's ScriptData: a queued script and its start on the object's clock. */
interface ScriptData { script: PhysicsScript; start: number; length: number }

/**
 * BUG.callpes-loop-stack-overflow — the most hooks one object fires in one
 * pass (a frame, or a play from outside). Retail's UpdateScripts loop has no
 * bound: a cycle of zero-pause CallPES scripts of zero total length would
 * never leave it (no era's DAT has one), and a long freeze (a suspended tab,
 * a sleeping machine) makes a looping script replay every iteration it
 * missed, all in one tick. Past the budget the rest waits for the next pass,
 * so a catch-up spreads over a few frames and nothing can hang the page.
 * Normal play fires a handful per pass.
 */
export const MAX_SCRIPT_HOOKS_PER_PASS = 1024;

/** The FPHook kinds process_fp_hook @ 005135c0 switches on. */
type FPKind = 'scale' | 'translucency' | 'partTranslucency' | 'luminosity' | 'diffusion'
  | 'partLuminosity' | 'partDiffusion' | 'callPES';

/** FPHook: a value ramped from `from` to `to` over `duration` from `created` (object clock). */
interface FPHook {
  kind: FPKind;
  created: number;
  duration: number;
  from: number;
  to: number;
  /** The part index (part ramps). */
  part: number;
  /** The nested script (CallPES). */
  script: PhysicsScript | null;
}

/** One object's script manager + hook list + clock. */
interface ObjState {
  /** The object's own time (s) — runs only while it is in the world. */
  clock: number;
  /** ScriptManager's queue, current first. */
  scripts: ScriptData[];
  /** Index of the last hook fired in scripts[0] (hook_index; −1 = none yet). */
  hookIndex: number;
  /** PhysicsObjHooks, newest first (CallPES / SetTranslucency2 … push at the head). */
  hooks: FPHook[];
  /** A script was queued while this object's scripts were running: the pass runs the queue again. */
  requeued: boolean;
}

/** PhysicsScript's length: its last hook's start time (UnPack sorts, then keeps the last). */
function scriptLength(script: PhysicsScript): number {
  let len = 0;
  for (const s of script.steps) if (s.startTime > len) len = s.startTime;
  return len;
}

/** CPhysics's GfxVelocityDesc: a GfxObj's scroll velocity and accumulated UV offset. */
interface GfxVelocity {
  u: number;
  v: number;
  totalU: number;
  totalV: number;
  /** The part nodes drawing this GfxObj that the offset is written to. */
  nodes: Set<THREE.Object3D>;
}

/** Part-node userData key the SetupModelRenderer tags with the part's GfxObj DID. */
export const PART_GFXOBJ_KEY = 'gfxObjId';

/** `F_EPSILON` as `Frame::grotate @ 005357a0` compares it: an omega vector shorter than this turns nothing. */
const STATIC_SPIN_EPSILON = 0.0002;

export class PhysicsScriptPlayer {
  private deps: PhysicsScriptDeps;
  /**
   * Anchors with continuous SetOmega rotation. Applied per update(dt) tick;
   * call removeOmega(anchor) to stop spinning.
   */
  private omegaAnchors: Set<ObjectRecord> = new Set();
  /** Per looping static with a spin: the time since its last spin step (animate_static_object's own update_time, as a span). */
  private staticSpinClock = new WeakMap<THREE.Object3D, number>();
  /**
   * DECOMP.texture-velocity-shared — CPhysics::texture_velocity_gids: one
   * entry per GfxObj (keyed by its DID; a part node with no DID tag is its
   * own key), set — never added to — by AddGfxVelocity @ 00509b60 and
   * advanced once per tick by UpdateTexVelocity @ 00509820.
   */
  private gfxVelocities = new Map<number | THREE.Object3D, GfxVelocity>();
  /** The anchor each UV-scroll part node belongs to (stopForAnchor drops its nodes without needing the anchor's node, which may be unlinked by then). */
  private readonly gfxOwner = new WeakMap<THREE.Object3D, ObjectRecord>();
  /**
   * The object's ParticleManager: every emitter it owns (endless ones never
   * finish on their own). ~CPhysicsObj deletes them all, so stopForAnchor()
   * disposes them explicitly.
   */
  private objectSystems: Map<ObjectRecord, Set<ParticleSystem>> = new Map();
  /**
   * ParticleManager's emitter table per object, keyed by the hooks'
   * emitter_id: CreateParticleEmitter with a non-zero id first destroys the
   * emitter already holding it; StopParticle / DestroyParticle address it.
   */
  private emittersById: Map<ObjectRecord, Map<number, ParticleSystem>> = new Map();
  /**
   * FX.pending-emitter-misses-stop — emitters still waiting for their
   * streamed files, by hook emitter id. Retail creates an emitter the
   * moment its hook runs (DBObj::Get blocks), so a later StopParticle /
   * DestroyParticle / same-id Create always finds it; here those land on
   * the slot and apply, in hook order, when the files do. (An UnHide's
   * StopParticle that missed its Hidden emitters left the bubbles running.)
   */
  private pendingEmitters: Map<ObjectRecord, Map<number, { stopped: boolean; cancelled: boolean }>> = new Map();
  /**
   * The live three-built emitters of the sky cell's objects (the sink's, acgl2's, are not in it). The Environs fog override reaches acgl2's sky
   * particle layers through the sky frame input (`FrameInput.sky.fogOverrideActive`), not through here.
   */
  private skySystems = new Set<ParticleSystem>();
  /** Per-object script manager / hook list / clock. */
  private states = new Map<ObjectRecord, ObjState>();
  /**
   * The `epoch` each anchor record had when the player first held anything for it. A record handed back to its store (the object left the world, a held copy was
   * dropped) is reused by the next object: state kept for the old incarnation must never run on the new one, so an anchor whose record moved on is stopped
   * (`fresh`) before anything else touches it, and `update` sweeps the rest.
   */
  private readonly born = new Map<ObjectRecord, number>();
  /** update()'s reusable snapshot of `states` (no per-frame allocation). */
  private readonly stateScratch: Array<[ObjectRecord, ObjState]> = [];
  /**
   * BUG.callpes-loop-stack-overflow — objects whose scripts / hooks are being
   * run right now. A script played on one of them from inside that run (its
   * own CallPES or DefaultScript hook, a CallPES ramp coming due) only
   * queues, as AddScript does; the run's loop picks it up.
   */
  private readonly running = new Set<ObjectRecord>();
  /** Script errors already sent to the page's error telemetry (one per distinct message). */
  private readonly reportedFaults = new Set<string>();

  constructor(deps: PhysicsScriptDeps) {
    this.deps = deps;
  }

  /** `update`'s sweep of `born` (a bound field: no closure per frame). */
  private readonly sweepBorn = (e: number, rec: ObjectRecord): void => { if (e !== rec.epoch) this.stopForAnchor(rec); };

  /** The node `anchor`'s node-bound state acts on, or undefined (an anchor with no mesh: only its record-side state runs). */
  private nodeOf(anchor: ObjectRecord): THREE.Object3D | undefined {
    return scriptAnchorNode(anchor) as THREE.Object3D | undefined;
  }

  /**
   * The node an EMITTER on `anchor` reads its flags from: the anchor's own, or for a held copy (a record with no node, C1b-3d-3) its holder's, whose cell flags a copy shares. The emitter's
   * frame is the copy's own record, never this node.
   */
  private emitterOwnerNode(anchor: ObjectRecord): THREE.Object3D | undefined {
    const own = this.nodeOf(anchor);
    if (own !== undefined || anchor.heldGuid === 0) return own;
    const holder = holderRecordOf(anchor);
    return holder === undefined ? undefined : this.nodeOf(holder);
  }

  /** The scratch `HeldCopyShape` of a held copy (its Setup's part count and the item's own translucency), or undefined when `anchor` is no held copy (or was filed without its info). Reused: read it at once. */
  private heldShape(anchor: ObjectRecord): HeldCopyShape | undefined {
    if (anchor.heldGuid === 0) return undefined;
    const info = heldCopyInfo(anchor);
    if (info === undefined) return undefined;
    const sh = this.shapeScratch;
    sh.partCount = this.deps.heldPartCount?.(info.setupId) ?? 0;
    sh.floor = info.translucency;
    return sh;
  }
  private readonly shapeScratch: HeldCopyShape = { partCount: 0, floor: 0 };

  /**
   * `anchor` is held for by the player from now on: remembers the incarnation of its record, and first stops whatever an earlier incarnation of the same (pooled) record left.
   * Called by every entry point and every table insert.
   */
  private fresh(anchor: ObjectRecord): void {
    const e = this.born.get(anchor);
    if (e === undefined) { this.born.set(anchor, anchor.epoch); return; }
    if (e !== anchor.epoch) {
      this.stopForAnchor(anchor);
      this.born.set(anchor, anchor.epoch);
    }
  }

  private stateFor(anchor: ObjectRecord): ObjState {
    this.fresh(anchor);
    let st = this.states.get(anchor);
    if (!st) {
      st = { clock: 0, scripts: [], hookIndex: -1, hooks: [], requeued: false };
      this.states.set(anchor, st);
    }
    return st;
  }

  /**
   * CPhysicsObj::play_script @ 00510d30 → play_script_internal @ 00510cd0 →
   * ScriptManager::AddScriptInternal @ 0051b310: queue `script` on the
   * object. An object out of the world plays nothing (cell == 0 → return).
   * Played from outside the object's own script run, hooks already due (an
   * idle object's t=0 hooks) fire now, so a caller's anchor-position lookups
   * are accurate before any later reposition (retail fires them in the same
   * tick's update_object). Played from inside it (a CallPES / DefaultScript
   * hook, a CallPES ramp coming due), it only queues and that run fires it.
   */
  play(script: PhysicsScript, anchor: ObjectRecord): void {
    this.fresh(anchor);
    // DECOMP.scripts-replayed-on-reentry — play_script drops it outright.
    if (this.suspendedAnchors.has(anchor)) return;
    this.playInternal(script, anchor);
  }

  /**
   * CPhysicsObj::play_script_internal @ 00510cd0 itself: no cell test, so
   * the script queues on an object out of the world and runs once it is
   * back (update_object resumes). set_hidden @ 00514c60 plays its Hidden /
   * UnHide scripts this way (as do InitDefaults and makeObject): an UnHide
   * that lands while the object's cell is still loading must not be lost,
   * or the Hidden script's bubbles and fade outlive the Hidden state.
   */
  playInternal(script: PhysicsScript, anchor: ObjectRecord): void {
    if (!script.steps.length) return;
    const st = this.stateFor(anchor);
    const last = st.scripts[st.scripts.length - 1];
    const start = last ? last.start + last.length : st.clock;
    st.scripts.push({ script, start, length: scriptLength(script) });
    if (st.scripts.length === 1) st.hookIndex = -1;
    // Out of the world, update_object does not run: it waits for the return.
    if (this.suspendedAnchors.has(anchor)) return;
    // BUG.callpes-loop-stack-overflow — AddScript only queues: inside the
    // object's own run, that run's loop fires it (no recursion).
    if (this.running.has(anchor)) {
      st.requeued = true;
      return;
    }
    this.advance(anchor, st);
  }

  /**
   * One pass over an object at its current clock: UpdateScripts (every due
   * hook, in order) and process_hooks (its ramps and delayed CallPES), again
   * while a CallPES ramp coming due queued a script. Retail runs
   * process_hooks before UpdateScripts in the same UpdateObjectInternal
   * @ 005156b0, so that script's due hooks fire in the same tick. Scripts
   * the hooks play on this object only queue (`running`). An error in a
   * hook is contained here: it drops this object's script queue instead of
   * escaping into the frame loop or a message handler.
   */
  private advance(anchor: ObjectRecord, st: ObjState): void {
    this.running.add(anchor);
    try {
      let budget = MAX_SCRIPT_HOOKS_PER_PASS;
      // Bounded: a CallPES ramp only comes due once time has passed, so a
      // ramp queued in this pass cannot fire in it.
      for (let round = 0; round < 8; round++) {
        st.requeued = false;
        budget = this.runScripts(anchor, st, budget);
        if (this.states.get(anchor) !== st) return;
        this.processHooks(anchor, st);
        if (this.states.get(anchor) !== st) return;
        if (!st.requeued || budget <= 0) return;
      }
    } catch (err) {
      this.scriptFault(anchor, err);
    } finally {
      this.running.delete(anchor);
    }
  }

  /**
   * A hook threw (a broken DAT record, a part that is not there): log it,
   * report it once to the page's error telemetry without throwing, and drop
   * the object's queued scripts and ramps so the same failure does not
   * repeat every frame. Its emitters and every other object carry on.
   */
  private scriptFault(anchor: ObjectRecord, err: unknown): void {
    const st = this.states.get(anchor);
    const script = st?.scripts[0]?.script;
    const where = script ? ` in script 0x${(script.id >>> 0).toString(16)}, hook ${st!.hookIndex}` : '';
    console.error(`[AC:FX] PhysicsScript error${where}: the object's scripts are dropped`, err);
    if (st) this.states.delete(anchor);
    const key = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    if (this.reportedFaults.has(key)) return;
    this.reportedFaults.add(key);
    const report = (globalThis as { reportError?: (e: unknown) => void }).reportError;
    if (typeof report === 'function') {
      try { report(err); } catch { /* reporting never throws into the caller */ }
    }
  }

  /**
   * ScriptManager::UpdateScripts @ 0051b480: fire every hook of the queue
   * whose time (script start + hook start) has come, in order; a script
   * whose hooks are all fired leaves the queue and the next one continues,
   * a script one of these hooks just queued included (retail's while loop
   * re-reads curr_data and next_hook_time each turn). Fires at most
   * `budget` hooks and returns what is left of it.
   */
  private runScripts(anchor: ObjectRecord, st: ObjState, budget: number): number {
    for (;;) {
      const cur = st.scripts[0];
      if (!cur) return budget;
      const idx = st.hookIndex + 1;
      if (idx >= cur.script.steps.length) {
        st.scripts.shift();
        st.hookIndex = -1;
        continue;
      }
      if (cur.start + cur.script.steps[idx].startTime > st.clock) return budget;
      if (budget <= 0) return 0;
      budget--;
      st.hookIndex = idx;
      this.dispatchHook(cur.script.steps[idx].hook, anchor);
      // A hook may have removed the object (stopForAnchor) mid-script.
      if (this.states.get(anchor) !== st) return budget;
    }
  }

  /**
   * CPhysicsObj::process_hooks @ 00511550 (its PhysicsObjHook half):
   * FPHook::Execute @ 0051baa0 for each — fraction = elapsed / duration
   * (0 until time has passed, 1 once it is over), value = from + (to − from)
   * · fraction handed to process_fp_hook @ 005135c0 — and the hook is
   * deleted once its fraction reaches 1.
   */
  private processHooks(anchor: ObjectRecord, st: ObjState): void {
    if (st.hooks.length === 0) return;
    // Hooks a CallPES'd script starts meanwhile go on the (new) head.
    const hooks = st.hooks;
    st.hooks = [];
    let w = 0;
    for (let i = 0; i < hooks.length; i++) {
      const h = hooks[i];
      const elapsed = st.clock - h.created;
      const frac = elapsed > 0 ? (elapsed < h.duration ? elapsed / h.duration : 1) : 0;
      this.processFpHook(anchor, h, (h.to - h.from) * frac + h.from);
      if (frac !== 1) hooks[w++] = h;
    }
    hooks.length = w;
    if (st.hooks.length > 0) st.hooks.push(...hooks);
    else st.hooks = hooks;
  }

  /** CPhysicsObj::process_fp_hook @ 005135c0. */
  private processFpHook(anchor: ObjectRecord, h: FPHook, value: number): void {
    switch (h.kind) {
      case 'scale': this.nodeOf(anchor)?.scale.setScalar(value); this.deps.setScale?.(anchor, value); break;
      case 'translucency': {
        // A held copy has no node (C1b-3d-3): its translucency is written on its own record, which the feed reads (models/HeldCopyState).
        const shape = this.heldShape(anchor);
        if (shape !== undefined) { setCopyObjectTranslucency(anchor, value, shape); break; }
        const node = this.nodeOf(anchor);
        if (node) setObjectTranslucency(node, value);
        break;
      }
      case 'partTranslucency': {
        const shape = this.heldShape(anchor);
        if (shape !== undefined) { setCopyPartTranslucency(anchor, h.part, value, shape); break; }
        const node = this.nodeOf(anchor);
        const part = node ? objectPart(node, h.part) : null;
        if (part) setPartTranslucency(part, value);
        break;
      }
      case 'luminosity': this.applyMaterialValue('luminous', anchor, value); break;
      case 'diffusion': this.applyMaterialValue('diffuse', anchor, value); break;
      case 'partLuminosity': this.applyMaterialValue('luminous', anchor, value, h.part); break;
      case 'partDiffusion': this.applyMaterialValue('diffuse', anchor, value, h.part); break;
      case 'callPES':
        // CallPESInternal @ 00511ac0: at the end of the wait, if in the world.
        if (value >= 1 && h.script && !this.suspendedAnchors.has(anchor)) this.play(h.script, anchor);
        break;
    }
  }

  /**
   * The SetScale / SetTranslucency2 / SetLuminosity / … shape: a ramp of at
   * least F_EPSILON becomes an FPHook at the head of the object's hook list;
   * a shorter one applies its end value at once.
   */
  private addRamp(anchor: ObjectRecord, kind: FPKind, from: number, to: number, time: number, part = 0, script: PhysicsScript | null = null): void {
    if (time >= F_EPSILON) {
      const st = this.stateFor(anchor);
      st.hooks.unshift({ kind, created: st.clock, duration: time, from, to, part, script });
      return;
    }
    this.processFpHook(anchor, { kind, created: 0, duration: 0, from, to, part, script }, to);
  }

  /**
   * Advance every object in the world by `dt` seconds: its queued scripts,
   * its hooks, and the global texture scroll.
   */
  update(dt: number): void {
    this.updateTexVelocity(dt);
    // SOUND.hook-stall-burst — a MOVER's omega spin is CPhysicsObj::
    // UpdatePhysicsInternal, inside update_object, which a step over
    // HUGE_QUANTUM skips; a looping static's is animate_static_object's
    // grotate (see the loop below), gated by its own clock. The script clock
    // below is not: ScriptManager::
    // UpdateScripts and FPHook::Execute read absolute time, so overdue
    // script hooks still run on return (UpdateTexVelocity takes the raw delta).
    if (this.omegaAnchors.size > 0) {
      const tmpQuat = new THREE.Quaternion();
      const tmpVec = new THREE.Vector3();
      for (const rec of this.omegaAnchors) {
        if (this.suspendedAnchors.has(rec)) continue;
        const anchor = this.nodeOf(rec);
        if (!anchor) { this.omegaAnchors.delete(rec); continue; }
        const omega = anchor.userData.omega as { x: number; y: number; z: number } | undefined;
        if (!omega) { this.omegaAnchors.delete(rec); continue; }
        // Axis-angle rotation: angle = |omega| * dt, axis = omega normalized.
        const len = Math.sqrt(omega.x * omega.x + omega.y * omega.y + omega.z * omega.z);
        if (len === 0) { this.omegaAnchors.delete(rec); continue; }
        if (anchor.userData[STATIC_ANIM_KEY]) { // the StaticAnimationDriver's own test of a looping static (a 0 animation id is not one)
          // A looping DAT static (StaticAnimationDriver): CPhysics::UseTime @ 00509950 -> animate_static_object @ 00513df0 calls
          // Frame::grotate @ 005357a0 with m_omegaVector ITSELF (no * dt: the angle is |omega| radians per STEP), at most once per
          // MIN_QUANTUM (1/30 s) of the object's own clock; a span over HUGE_QUANTUM only resets that clock. grotate ignores a vector
          // shorter than F_EPSILON. The axis maps AC -> Y-up as every orientation does (acFrame.ts: (x, y, z, w) -> (-x, -z, -y, w)).
          const clock = (this.staticSpinClock.get(anchor) ?? 0) + dt;
          if (clock > HUGE_QUANTUM) { this.staticSpinClock.set(anchor, 0); continue; }
          if (clock < MIN_QUANTUM) { this.staticSpinClock.set(anchor, clock); continue; }
          this.staticSpinClock.set(anchor, 0);
          if (!(len * len >= STATIC_SPIN_EPSILON * STATIC_SPIN_EPSILON)) continue;
          tmpVec.set(-omega.x / len, -omega.z / len, -omega.y / len);
          tmpQuat.setFromAxisAngle(tmpVec, len);
          anchor.quaternion.multiplyQuaternions(tmpQuat, anchor.quaternion);
          continue;
        }
        // A mover: CPhysicsObj::UpdatePhysicsInternal @ 00510700 grotates by omega * dt, skipped on a step over HUGE_QUANTUM.
        if (dt > HUGE_QUANTUM) continue;
        // AC Z-up → THREE Y-up: swap Y and Z.
        tmpVec.set(omega.x / len, omega.z / len, omega.y / len);
        tmpQuat.setFromAxisAngle(tmpVec, len * dt);
        anchor.quaternion.multiplyQuaternions(tmpQuat, anchor.quaternion);
      }
    }

    // A record handed back to its store since the player last held it (an object that left the world, a dropped held copy): everything kept for it goes.
    this.born.forEach(this.sweepBorn);

    if (this.states.size === 0) return;
    const snap = this.stateScratch;
    snap.length = 0;
    for (const e of this.states) snap.push(e);
    for (const [anchor, st] of snap) {
      if (this.states.get(anchor) !== st) continue; // stopped by an earlier object's hook
      if (this.suspendedAnchors.has(anchor)) continue;
      st.clock += dt;
      this.advance(anchor, st);
      if (this.states.get(anchor) !== st) continue;
      if (st.scripts.length === 0 && st.hooks.length === 0 && this.states.get(anchor) === st) this.states.delete(anchor);
    }
    snap.length = 0;
  }

  /**
   * CPhysics::UpdateTexVelocity @ 00509820 — once per tick, each GfxObj's
   * accumulated offset advances by velocity · dt (wrapping back by 1 once it
   * has reached 1) and is written as that GfxObj's UV delta
   * (CGfxObj::TexVelocity @ 005341d0): every part drawing it scrolls by the
   * same amount, however many objects set it.
   */
  private updateTexVelocity(dt: number): void {
    for (const [key, g] of this.gfxVelocities) {
      if (g.nodes.size === 0) { this.gfxVelocities.delete(key); continue; }
      let du = dt * g.u;
      let dv = dt * g.v;
      if (g.totalU >= 1) du -= 1;
      if (g.totalV >= 1) dv -= 1;
      g.totalU += du;
      g.totalV += dv;
      for (const node of g.nodes) {
        for (const mesh of partMeshes(node)) {
          for (const mat of ownMeshMaterials(mesh)) {
            const m = mat as THREE.Material & { map?: THREE.Texture | null };
            if (!m.map) continue;
            // The UV delta is this part's own: a MaterialFactory texture is
            // shared by every surface user, so the part draws a copy of it
            // (same image source, its own offset).
            if (!m.map.userData.acUvOwned) {
              m.map = m.map.clone();
              m.map.userData.acUvOwned = true;
            }
            m.map.offset.set(g.totalU, g.totalV);
          }
        }
      }
    }
  }

  /**
   * CPhysics::AddGfxVelocity @ 00509b60 for one part: the GfxObj's entry
   * takes the new velocity (0,0 removes it); a new GfxObj gets an entry
   * starting at offset 0.
   */
  private addGfxVelocity(owner: ObjectRecord, part: THREE.Object3D, u: number, v: number): void {
    this.gfxOwner.set(part, owner);
    const key = (part.userData[PART_GFXOBJ_KEY] as number | undefined) ?? part;
    const g = this.gfxVelocities.get(key);
    if (g) {
      if (u !== 0 || v !== 0) {
        g.u = u; g.v = v;
        g.nodes.add(part);
      } else {
        this.gfxVelocities.delete(key);
      }
      return;
    }
    this.gfxVelocities.set(key, { u, v, totalU: 0, totalV: 0, nodes: new Set([part]) });
  }

  /** The texture-scroll velocity set on a part's GfxObj (probes / tests), or null. */
  gfxVelocityOf(part: THREE.Object3D): { u: number; v: number; totalU: number; totalV: number } | null {
    const key = (part.userData[PART_GFXOBJ_KEY] as number | undefined) ?? part;
    const g = this.gfxVelocities.get(key);
    return g ? { u: g.u, v: g.v, totalU: g.totalU, totalV: g.totalV } : null;
  }

  /**
   * Apply a luminous / diffuse value to the anchor's parts' materials — or,
   * with `partIdx`, to that one DIRECT part (never a wielded item's part).
   */
  private applyMaterialValue(kind: 'luminous' | 'diffuse', rec: ObjectRecord, value: number, partIdx?: number): void {
    const shape = this.heldShape(rec);
    if (shape !== undefined) { setCopyPartMaterial(rec, kind, value, partIdx, shape); return; } // a held copy: its own record (models/HeldCopyState)
    const anchor = this.nodeOf(rec);
    if (!anchor) return;
    let parts: THREE.Object3D[];
    if (partIdx !== undefined) {
      const part = objectPart(anchor, partIdx);
      if (!part) return;
      parts = [part];
    } else {
      parts = objectParts(anchor);
    }
    for (const part of parts) this.applyPartMaterialValue(kind, part, value);
  }

  /**
   * One part's luminous / diffuse value (CPhysicsPart::SetLuminosity /
   * SetDiffusion), remembered on the part node (PART_SCRIPT_MATERIAL_KEY) so
   * a rebuilt or transplanted part, a degrade level built later
   * (RENDER.lazy-lod-misses-state) and the cell / landscape material swap
   * all keep it (PartMaterialState).
   */
  private applyPartMaterialValue(kind: 'luminous' | 'diffuse', part: THREE.Object3D, value: number): void {
    setPartMaterialValue(kind, part, value);
  }

  /**
   * FX.part-script-state-lost-on-rebuild — the part node `from` was rebuilt
   * as `to`. Retail keeps the CPhysicsPart and swaps only its GfxObj
   * (CPartArray::SetPart @ 00518580 → CPhysicsPart::SetPart @ 0050e700), so
   * the translucency, luminosity and diffusion a script left on it stay.
   */
  private carryPartState(from: THREE.Object3D, to: THREE.Object3D): void {
    carryPartTranslucency(from, to);
    const rec = from.userData[PART_SCRIPT_MATERIAL_KEY] as PartScriptMaterial | undefined;
    if (rec?.luminous !== undefined) this.applyPartMaterialValue('luminous', to, rec.luminous);
    if (rec?.diffuse !== undefined) this.applyPartMaterialValue('diffuse', to, rec.diffuse);
  }

  /** Anchors whose emitters are hidden (their static object is not drawn). */
  private hiddenAnchors = new Set<ObjectRecord>();

  /**
   * VISUAL.dat-static-default-scripts — show / hide the emitters an
   * anchor owns (a DAT static in a cell or block that is not drawn draws no
   * particles either). Emitters it creates while hidden start hidden.
   */
  setAnchorParticlesVisible(anchor: ObjectRecord, visible: boolean): void {
    this.fresh(anchor);
    if (visible) this.hiddenAnchors.delete(anchor);
    else this.hiddenAnchors.add(anchor);
    this.applyEmitterVisibility(anchor);
  }

  /** Anchors out of the world (a lost-cell server object): frozen, emitters hidden. */
  private suspendedAnchors = new Set<ObjectRecord>();

  /**
   * BUG.teleport-leaves-stale-objects — CPhysicsObj::leave_visibility /
   * reenter_visibility for everything this player runs on an object: while
   * suspended, `update_object` (@ 00515d10) does not run for it — its
   * scripts, ramps, spin and pending CallPES stand still, its hook sounds do
   * not fire, and its emitters (out of every cell) are not drawn. Resuming
   * carries on where it stopped. Scripts played on it meanwhile are gone
   * (play_script @ 00510d30 returns when cell == 0).
   */
  setAnchorSuspended(anchor: ObjectRecord, suspended: boolean): void {
    this.fresh(anchor);
    if (suspended === this.suspendedAnchors.has(anchor)) return;
    if (suspended) this.suspendedAnchors.add(anchor);
    else this.suspendedAnchors.delete(anchor);
    this.applyEmitterVisibility(anchor);
  }

  /** Whether `anchor` is out of the world (see setAnchorSuspended). */
  isAnchorSuspended(anchor: ObjectRecord): boolean {
    this.fresh(anchor);
    return this.suspendedAnchors.has(anchor);
  }

  /** An anchor's emitters draw unless it is hidden (static not drawn) or suspended (out of the world). */
  private applyEmitterVisibility(anchor: ObjectRecord): void {
    const visible = !this.hiddenAnchors.has(anchor) && !this.suspendedAnchors.has(anchor);
    const systems = this.objectSystems.get(anchor);
    if (systems) for (const system of systems) system.object3D.visible = visible;
    const byId = this.emittersById.get(anchor);
    if (byId) for (const system of byId.values()) system.object3D.visible = visible;
  }

  /** Queued scripts on anchors that pass `filter` (the server-object cap skips DAT statics). */
  countActive(filter: (anchor: ObjectRecord) => boolean): number {
    let n = 0;
    for (const [anchor, st] of this.states) if (filter(anchor)) n += st.scripts.length;
    return n;
  }

  /** The scripts queued on one object, current first (probes / tests). */
  queuedScripts(anchor: ObjectRecord): readonly PhysicsScript[] {
    this.fresh(anchor);
    return (this.states.get(anchor)?.scripts ?? []).map(d => d.script);
  }

  /**
   * `stopForAnchor` for a caller that holds only the three node (a static anchor, a held copy, a sky object, the front door's figure): the node's record, if it has one, stops,
   * and a loose record made for the node goes back.
   */
  stopForNode(node: AnchorNode): void {
    if (node instanceof ObjectRecord) throw new Error('stopForNode takes a three node, not a record: use stopForAnchor');
    const rec = scriptAnchorIfAny(node);
    if (rec !== undefined) this.stopForAnchor(rec);
    releaseScriptAnchor(node);
  }

  /** Cancel everything targeting the given anchor (e.g. when the object unloads). */
  stopForAnchor(anchor: ObjectRecord): void {
    this.born.delete(anchor);
    this.hiddenAnchors.delete(anchor);
    this.suspendedAnchors.delete(anchor);
    // ~CPhysicsObj: its script manager and hook list (pending CallPES included) go.
    this.states.delete(anchor);
    this.omegaAnchors.delete(anchor);
    for (const [key, g] of this.gfxVelocities) {
      for (const node of g.nodes) if (this.gfxOwner.get(node) === anchor) g.nodes.delete(node);
      if (g.nodes.size === 0) this.gfxVelocities.delete(key);
    }
    const systems = this.objectSystems.get(anchor);
    if (systems) {
      for (const system of systems) this.releaseEmitter(system);
      this.objectSystems.delete(anchor);
    }
    // The object's particle manager goes with it (~CPhysicsObj).
    const byId = this.emittersById.get(anchor);
    if (byId) {
      for (const system of byId.values()) this.releaseEmitter(system);
      this.emittersById.delete(anchor);
    }
    const pendingById = this.pendingEmitters.get(anchor);
    if (pendingById) {
      for (const slot of pendingById.values()) slot.cancelled = true;
      this.pendingEmitters.delete(anchor);
    }
  }

  /**
   * Execute one animation-frame hook against an object — CSequence::
   * execute_hooks @ 00524830 → add_anim_hook → process_hooks @ 00511550 →
   * CAnimHook::Execute: EVERY hook type runs on the animating object (the
   * cast windup's hand glow, a gromnie's breath via DefaultScript, a
   * statue's TransparentPart, footsteps …). Ramps it starts keep running.
   */
  executeHook(hook: AnimationHook, anchor: ObjectRecord): void {
    this.fresh(anchor);
    // An object out of the world runs no animation hooks.
    if (this.suspendedAnchors.has(anchor)) return;
    // Inside the object's own script run (no script hook drives an
    // animation, but stay flat if one ever does): the run carries on.
    if (this.running.has(anchor)) {
      this.dispatchHook(hook, anchor);
      return;
    }
    this.running.add(anchor);
    let st: ObjState | undefined;
    try {
      this.dispatchHook(hook, anchor);
      st = this.states.get(anchor);
      if (st && !st.requeued) this.processHooks(anchor, st);
    } catch (err) {
      this.scriptFault(anchor, err);
      return;
    } finally {
      this.running.delete(anchor);
    }
    // A script the hook played (DefaultScript, a CallPES with no pause)
    // fires its due hooks now, then the ramps run, as before.
    if (st?.requeued && this.states.get(anchor) === st) this.advance(anchor, st);
  }

  /** The live sky-cell emitters (probes / tests). */
  get skyEmitters(): ReadonlySet<ParticleSystem> {
    this.pruneSkySystems();
    return this.skySystems;
  }

  private pruneSkySystems(): void {
    for (const s of this.skySystems) {
      if (s.isDone || s.isDisposed) this.skySystems.delete(s);
    }
  }

  /** Live emitters an object owns by hook emitter id (probes / tests). */
  emittersFor(anchor: ObjectRecord): ReadonlyMap<number, ParticleSystem> {
    this.fresh(anchor);
    return this.emittersById.get(anchor) ?? new Map();
  }

  /** Script-owned per-anchor state kept on userData (hooks write these). */
  private static readonly ANCHOR_STATE_KEYS = [
    'setupId', 'omega', 'lit', 'ethereal', 'particleDestroy', 'particleStop',
  ] as const;

  /**
   * REND.appearance-rebuild-orphans-emitters — an appearance update rebuilt
   * the object's mesh. Retail keeps the same CPhysicsObj across an ObjDesc
   * change (CPhysicsObj::DoObjDescChanges @ 0050fa30 only swaps the part
   * array's parts), so its running scripts, hooks, spin, UV scroll and
   * endless emitters carry on: re-key all of it from the orphaned mesh to
   * the new one instead of leaving it running against a mesh nothing draws.
   */
  transferAnchor(anchor: ObjectRecord, from: THREE.Object3D, to: THREE.Object3D): void {
    if (from === to) return;
    // The scripts, hooks, clock, spin, emitters and pending emitters are keyed by the record, which a rebuild does not change: only what is bound to the NODES moves.
    this.fresh(anchor);
    for (const key of PhysicsScriptPlayer.ANCHOR_STATE_KEYS) {
      if (key in from.userData && !(key in to.userData)) to.userData[key] = from.userData[key];
    }
    // UV scroll: the new parts are drawn from the same GfxObjs.
    for (const g of this.gfxVelocities.values()) {
      for (const node of [...g.nodes]) {
        if (!isUnder(node, from) || this.gfxOwner.get(node) !== anchor) continue;
        g.nodes.delete(node);
        const part = node === from ? to : (node.name ? objectPart(to, Number(node.name.slice(5))) : null);
        if (part) { g.nodes.add(part); this.gfxOwner.set(part, anchor); }
      }
    }
    const systems = this.objectSystems.get(anchor);
    // Each emitter follows its part on the new mesh (the old parts are disposed).
    if (systems) for (const sys of systems) sys.rebindParent(from, to);
    // FX.part-script-state-lost-on-rebuild — each part keeps its script values.
    const fromParts = from.children.filter(c => PART_NAME_RE.test(c.name));
    if (fromParts.length === 0) {
      if (!to.children.some(c => PART_NAME_RE.test(c.name))) this.carryPartState(from, to);
    } else {
      for (const part of fromParts) {
        const next = objectPart(to, Number(part.name.slice(5)));
        if (next) this.carryPartState(part, next);
      }
    }
    this.reapplyObjectTranslucency(to);
  }

  /**
   * CPhysicsObj::DoObjDescChanges @ 0050fa30: after the parts change, a
   * non-default object translucency is set on every part again.
   */
  private reapplyObjectTranslucency(anchor: THREE.Object3D): void {
    const t = anchor.userData[TRANSLUCENCY_KEY] as number | undefined;
    if (t !== undefined && t !== DEFAULT_TRANSLUCENCY) setObjectTranslucency(anchor, t);
  }

  /**
   * FX.player-transplant-kills-part-emitters — `anchor` stays, but some of
   * its part nodes were replaced in place (`[old, new]` pairs; the local
   * player's appearance change, transplantPartChildren). Retail keeps every
   * CPhysicsPart and swaps only its GfxObj (CPartArray::DoObjDescChanges
   * @ 00519210 → SetPart @ 00518580 → CPhysicsPart::SetPart @ 0050e700), so
   * the emitters parented to a part (ParticleEmitter::SetParenting
   * @ 0051c190) ride the new one, its GfxObj's texture scroll keeps writing
   * to it, and its script translucency / luminosity / diffusion stay.
   */
  transferParts(rec: ObjectRecord, pairs: ReadonlyArray<readonly [THREE.Object3D, THREE.Object3D]>): void {
    this.fresh(rec);
    const anchor = this.nodeOf(rec);
    const systems = this.objectSystems.get(rec);
    for (const [from, to] of pairs) {
      if (from === to) continue;
      if (systems) for (const sys of systems) sys.rebindParent(from, to);
      // CPhysics::texture_velocity_gids is keyed by GfxObj: the new part
      // scrolls with its entry when it draws the same GfxObj.
      const toKey = (to.userData[PART_GFXOBJ_KEY] as number | undefined) ?? to;
      for (const [key, g] of [...this.gfxVelocities]) {
        if (!g.nodes.delete(from)) continue;
        if (key === from) {
          this.gfxVelocities.delete(key);
          if (!this.gfxVelocities.has(toKey)) { g.nodes.add(to); this.gfxOwner.set(to, rec); this.gfxVelocities.set(toKey, g); }
        } else if (key === toKey) {
          g.nodes.add(to);
          this.gfxOwner.set(to, rec);
        }
      }
      this.carryPartState(from, to);
    }
    // An emitter whose part was not built yet rode the object itself
    // (emitterParentNode's fallback): re-resolve every emitter by its hook's
    // part index, so it moves onto a part_N the new parts brought.
    if (systems && anchor) for (const sys of systems) sys.rebindParent(anchor, anchor);
    if (anchor) this.reapplyObjectTranslucency(anchor);
  }

  /** Scripts queued plus timed hooks pending, over every object — for debug/perf inspection. */
  get activeCount(): number {
    let n = 0;
    for (const st of this.states.values()) n += st.scripts.length + st.hooks.length;
    return n;
  }

  /**
   * FX.relog-leak — objects still holding script state (queued scripts or
   * ramps, live emitters, a spin, a UV scroll node) that no scene draws and
   * that are not merely out of the world (suspended). Every object leaving
   * the scene goes through stopForAnchor, so this stays 0; a count that grows
   * names the leak shape (an object removed without it). Telemetry / probes.
   */
  detachedAnchorCount(): number {
    const holders = new Set<ObjectRecord>(this.states.keys());
    for (const [anchor, systems] of this.objectSystems) {
      for (const s of systems) if (!s.isDone && !s.isDisposed) { holders.add(anchor); break; }
    }
    for (const anchor of this.omegaAnchors) holders.add(anchor);
    let n = 0;
    for (const anchor of holders) {
      if (this.suspendedAnchors.has(anchor)) continue;
      if (anchor.heldGuid !== 0) { if (holderRecordOf(anchor) === undefined) n++; continue; } // a held copy has no node (C1b-3d-3): it is attached while it is on its holder's list
      const node = this.nodeOf(anchor);
      if (!node || !inScene(node)) n++;
    }
    for (const g of this.gfxVelocities.values()) {
      for (const node of g.nodes) if (!inScene(node)) n++;
    }
    return n;
  }

  /** FX.relog-leak — the fx phase's live counts (first_minute telemetry). */
  fxState(): { emitters: number; scripts: number; detached: number } {
    return { emitters: this.deps.spellEffects.activeCount, scripts: this.activeCount, detached: this.detachedAnchorCount() };
  }

  private destroyEmitter(anchor: ObjectRecord, emitterId: number): void {
    const slot = this.pendingEmitters.get(anchor)?.get(emitterId >>> 0);
    if (slot) {
      slot.cancelled = true;
      this.pendingEmitters.get(anchor)!.delete(emitterId >>> 0);
    }
    const byId = this.emittersById.get(anchor);
    const system = byId?.get(emitterId >>> 0);
    if (!byId || !system) return;
    byId.delete(emitterId >>> 0);
    this.objectSystems.get(anchor)?.delete(system);
    this.releaseEmitter(system);
  }

  /** An emitter goes away: a sink's handle releases itself (its owner draws it), three's goes through SpellEffects. */
  private releaseEmitter(system: ParticleSystem): void {
    const own = (system as unknown as { releaseAcgl2?: () => void }).releaseAcgl2;
    if (own) own.call(system); else this.deps.spellEffects.removeParticleSystem(system);
  }

  /** Whether the object's emitter table holds a live emitter under `emitterId`. */
  private hasLiveEmitter(anchor: ObjectRecord, emitterId: number): boolean {
    // One still waiting for its files is live: retail would have built it.
    if (this.pendingEmitters.get(anchor)?.has(emitterId >>> 0)) return true;
    const system = this.emittersById.get(anchor)?.get(emitterId >>> 0);
    // ParticleManager::UpdateParticles removes an emitter the tick its
    // UpdateParticles returns 0 — a done / disposed system is not in the table.
    return !!system && !system.isDone && !system.isDisposed;
  }

  /**
   * CPhysicsObj::create_particle_emitter → ParticleManager::
   * CreateParticleEmitter @ 0051b6c0: replace any emitter holding the
   * hook's id, build the emitter (SetInfo fails without a HW GfxObj —
   * ParticleEmitter::SetInfo @ 0051ce90), parent it to the object or its
   * part at the hook's offset (SetParenting @ 0051c190) and burst its
   * initial particles (InitEnd @ 0051d400).
   */
  private createParticleEmitter(data: CreateParticleHookData, anchor: ObjectRecord, worldPos: THREE.Vector3, arrived = false): void {
    this.fresh(anchor); // first: state left on a record that was reset and pooled goes before anything here reads or writes this anchor's tables
    const emitterId = (data.emitterId ?? 0) >>> 0;
    if (emitterId !== 0) this.destroyEmitter(anchor, emitterId);
    // Retail's DBObj::Get blocks until the file is local; a streamed emitter
    // waits for its files and is created ~1 RTT late (once: a failed fetch
    // falls through to the normal path below).
    const pending = arrived ? null : this.deps.emitterPending?.(data.emitterInfoId >>> 0);
    if (pending) {
      const slot = { stopped: false, cancelled: false };
      if (emitterId !== 0) {
        const slots = this.pendingEmitters.get(anchor) ?? new Map<number, { stopped: boolean; cancelled: boolean }>();
        this.pendingEmitters.set(anchor, slots);
        slots.set(emitterId, slot);
      }
      const born = anchor.epoch;
      const settle = (): void => {
        // FX.pending-emitter-orphaned-by-rebuild — the object may have been rebuilt meanwhile: the record is the same one, and its node now is the new mesh.
        const slots = this.pendingEmitters.get(anchor);
        if (slots?.get(emitterId) === slot) {
          slots.delete(emitterId);
          if (slots.size === 0) this.pendingEmitters.delete(anchor);
        }
      };
      pending.then(() => {
        settle();
        // The record went back to its store meanwhile (the object left the world): it is another object's now.
        if (slot.cancelled || anchor.epoch !== born) return;
        const cur = this.emitterOwnerNode(anchor);
        if (!cur || !cur.parent) return;
        const at = this.placeOf(anchor, anchor.heldGuid !== 0 ? undefined : cur);
        if (at === null) return; // a held copy the host could not compose: no place to start at
        this.createParticleEmitter(data, anchor, at, true);
        // A StopParticle that came first: created, then stopped, as retail ran them.
        if (slot.stopped && emitterId !== 0) this.emittersById.get(anchor)?.get(emitterId)?.stop();
      }, () => { settle(); /* fetch failed: the effect is skipped */ });
      return;
    }
    const info = this.deps.loadEmitterInfo(data.emitterInfoId);
    if (!info) return;
    // Retail builds every particle from the hardware GfxObj; an emitter
    // without one is never created.
    if (!info.hwGfxObjId) return;
    const rawOff = data.offset?.origin ?? { x: 0, y: 0, z: 0 };
    // Retail renders each particle as the emitter's own GfxObj quad —
    // without the resolved sprite (texture + additive + quad extent)
    // particles draw as untextured white squares.
    const sprite = this.deps.resolveEmitterSprite?.(info) ?? undefined;
    // Every emitter is removed only when it reports itself done
    // (ParticleManager::UpdateParticles @ 0051b800) or its object goes —
    // an endless one (no time or count bound, e.g. the portal vortex
    // 0x320009D9/DA) lives as long as the object.
    // CORE.9.b / VISUAL.night-sky-vs-retail.a — anchors tagged skyTracked
    // (SETUP sky objects) are retail sky physics objects (GameSky::MakeObject
    // → AddObjectToSingleCell(before/after_sky_cell)): their emitters ride
    // the sky object's frame in the viewer's landblock, stamp each particle
    // with the landblock it was born in, and draw in GameSky::Draw's pass.
    const node = this.emitterOwnerNode(anchor);
    if (!node) return; // an anchor with no node (its object is gone): nothing to ride
    const skyTracked = anchor.heldGuid === 0 && node.userData.skyTracked === true;
    let system: ParticleSystem | undefined;
    if (skyTracked) {
      // An anchor SkyboxRenderer never framed sits at the world origin.
      const frame = (node.userData.skyFrame as SkyObjectFrame | undefined)
        ?? { local: new THREE.Vector3(), cell: new THREE.Vector3() };
      const skyPass = node.userData.skyPass as ParticleSkyPass | undefined;
      const taken = this.deps.skyEmitterSink?.(node, info, rawOff) ?? null;
      if (taken) {
        system = taken; // drawn by the sink's owner: three builds nothing for it (no skySystems entry: the fog override is the owner's)
      } else {
        const frameSource = makeSkyEmitterFrameSource(node, frame, rawOff);
        system = this.deps.spellEffects.spawnParticleEffect(
          info, { x: 0, y: 0, z: 0 }, undefined, sprite, undefined, { frameSource },
        );
        if (system && skyPass) system.setSkyPass?.(skyPass);
        if (system) {
          this.pruneSkySystems();
          this.skySystems.add(system);
        }
      }
    } else {
      // Every other emitter follows its parent frame — the object or the
      // named part (a casting hand) — at the hook offset, rotated with it.
      // C5b: a server object's or the local player's emitter reads its parent frame from the object's record (root pose, or the part's frame the animation step wrote); anything
      // without a record (a loose anchor: the front door's figure, a probe) still follows its three node. C1b-3d-2: a HELD COPY's record is composed by the host from the
      // holder's records (`world/HeldCopyPose`), so it takes the record path like any object.
      const rec = anchor.heldGuid !== 0 || linkedRoot(anchor) !== undefined ? anchor : undefined;
      let frameSource: ParticleFrameSource;
      const v = new THREE.Vector3(rawOff.x, rawOff.z, rawOff.y);
      const start = new THREE.Vector3();
      if (rec !== undefined) {
        frameSource = makeRecordEmitterFrameSource(node, rec, rawOff, data.partIndex);
        const q = new THREE.Quaternion();
        frameSource.getFrame(start, q);
        v.applyQuaternion(q);
      } else {
        const parent = emitterParentNode(node, data.partIndex);
        frameSource = makeEmitterFrameSource(parent, rawOff, data.partIndex);
        v.applyQuaternion(parent.getWorldQuaternion(new THREE.Quaternion()));
        start.copy(parent === node ? worldPos : parent.getWorldPosition(new THREE.Vector3()));
      }
      system = this.deps.spellEffects.spawnParticleEffect(
        info, { x: start.x + v.x, y: start.y + v.y, z: start.z + v.z }, undefined, sprite, undefined,
        { frameSource, partIndex: data.partIndex },
      );
    }
    if (!system) return;
    // VISUAL.dat-static-default-scripts — an emitter born while its
    // static is not drawn stays hidden until it is.
    if (this.hiddenAnchors.has(anchor) || this.suspendedAnchors.has(anchor)) system.object3D.visible = false;
    this.fresh(anchor);
    let systems = this.objectSystems.get(anchor);
    if (!systems) {
      systems = new Set();
      this.objectSystems.set(anchor, systems);
    }
    for (const s of systems) if (s.isDone || s.isDisposed) systems.delete(s);
    systems.add(system);
    if (emitterId !== 0) {
      const byId = this.emittersById.get(anchor) ?? new Map<number, ParticleSystem>();
      this.emittersById.set(anchor, byId);
      byId.set(emitterId, system);
    }
  }

  /**
   * CPhysicsObj::play_default_script @ 005132b0 (DefaultScriptHook) on
   * `target` — nothing while it is out of the world.
   */
  private playDefaultScript(target: ObjectRecord): void {
    if (this.suspendedAnchors.has(target)) return;
    const script = this.deps.resolveDefaultScript?.(target);
    if (script) this.play(script, target);
  }

  /**
   * The anchor's place now. A held copy's is composed from records (`world/HeldCopyPose`, asked for here: the host's per-frame step composes only the copies something wants);
   * any other anchor's is its node's world position, or (no node: a record whose mesh is not built or is gone) the record's own pose.
   */
  private placeOf(anchor: ObjectRecord, node: THREE.Object3D | undefined): THREE.Vector3 | null {
    if (anchor.heldGuid !== 0) {
      requestPartFrames(anchor, anchor);
      // The host could not compose the copy (no holding location, an unknown holder, no Setup yet): its record holds no pose, only the reset (0, 0, 0). A hook that needs a place is skipped, as
      // the record emitter frame source ends an emitter on the same stamp.
      if (anchor.partFrameStamp === 0) return null;
    }
    else if (node) return node.getWorldPosition(new THREE.Vector3());
    return new THREE.Vector3(anchor.pos[0], anchor.pos[1], anchor.pos[2]);
  }

  /** CAnimHook::Execute for one hook on `anchor`. */
  private dispatchHook(hook: AnimationHook | null, anchor: ObjectRecord): void {
    if (!hook) return;
    const node = this.nodeOf(anchor);
    // The object's place: its node's world position, or (no node: a record whose mesh is not built or is gone) the record's own pose.
    const worldPos = this.placeOf(anchor, node);
    // A held copy with no composed pose has no place: the hooks that need one are skipped (the others do not read it).
    if (worldPos === null) {
      switch (hook.hookType) {
        case AnimationHookType.Sound: case AnimationHookType.SoundTweaked: case AnimationHookType.CreateParticle:
        case AnimationHookType.CreateBlockingParticle: case AnimationHookType.SoundTable: return;
        default: break;
      }
    }
    switch (hook.hookType) {
      case AnimationHookType.Sound: {
        const data = hook as SoundHookData;
        // SoundHook::Execute → SoundManager::PlaySoundA(gid, obj) @ 00550730:
        // a direct wave (0x0Axxxxxx) at the object's position, played AT
        // effect_sound_volume — GetAttenuation applies the preference again
        // (SWEEP1006 hook volume).
        const listener = this.deps.getListenerPos();
        this.deps.soundPlayer.playPositionalSound(
          data.soundId, { x: worldPos!.x, y: worldPos!.y, z: worldPos!.z }, listener,
          'effects', this.deps.soundPlayer.effectsVolume ?? 1,
        ).catch(() => { /* ignore decode failures */ });
        break;
      }
      case AnimationHookType.SoundTweaked: {
        // SoundTweaked is a probability-gated Sound at its own volume (idle
        // creature emissions, rain loops, every portal's hum). The fields
        // are retail's order (SoundTweakedHook::UnPack @ 00527780: gid,
        // prob, prio, vol — ACE swaps prob/prio; see AnimationHook.ts).
        const data = hook as SoundTweakedHookData;
        // SoundManager::PlaySoundA(gid, obj, prio, prob, vol) @ 005507a0 —
        // PlayProbability @ 005500e0 plays when rand/RAND_MAX < prob.
        if (!(Math.random() < data.probability)) break;
        const listener2 = this.deps.getListenerPos();
        // CORE.9.a — honor the hook's stored volume (the Rainy day groups'
        // ambient rain loops play the same wave at 0.35 vs 0.10).
        this.deps.soundPlayer.playPositionalSound(
          data.soundId, { x: worldPos!.x, y: worldPos!.y, z: worldPos!.z }, listener2,
          undefined, data.volume,
        ).catch(() => { /* ignore decode failures */ });
        break;
      }
      case AnimationHookType.CreateParticle: {
        this.createParticleEmitter(hook as CreateParticleHookData, anchor, worldPos!);
        break;
      }
      case AnimationHookType.CreateBlockingParticle: {
        // DECOMP.blocking-emitter-restarts — ParticleManager::
        // CreateBlockingParticleEmitter @ 0051b8a0: a live emitter already
        // holding the id blocks it (returns 0); otherwise it is an ordinary
        // CreateParticleEmitter.
        const data = hook as CreateParticleHookData;
        const emitterId = (data.emitterId ?? 0) >>> 0;
        if (emitterId !== 0 && this.hasLiveEmitter(anchor, emitterId)) break;
        this.createParticleEmitter(data, anchor, worldPos!);
        break;
      }
      case AnimationHookType.SoundTable: {
        // SoundTableHook::Execute — the object's own SoundTable entry.
        const data = hook as SoundTableHookData;
        this.deps.playSoundTableSound?.(anchor, data.soundType, { x: worldPos!.x, y: worldPos!.y, z: worldPos!.z });
        break;
      }
      case AnimationHookType.NoDraw: {
        const data = hook as NoDrawHookData;
        // BUG.nodraw-hook-overwritten — a server object's NoDraw lives in its
        // PhysicsState (set_nodraw sets bit 0x20), which its per-frame
        // visibility reads; writing only mesh.visible was undone next frame.
        if (this.deps.setNoDraw?.(anchor, !!data.noDraw)) break;
        if (!node) break;
        node.visible = !data.noDraw;
        // set_nodraw keeps the object's lights (BUG.hidden-object-lights-leave-pool).
        setObjectNoDraw(node, !!data.noDraw);
        break;
      }
      case AnimationHookType.SetLight: {
        // BUG.setlight-hook-emissive-only — SetLightHook::Execute @ 00526fd0
        // is `CPhysicsObj::set_lights(obj, lights_on, 0)` @ 0050fcf0: the
        // LightingOn state bit plus CPartArray::InitLights / DestroyLights —
        // the object's Setup LIGHTS, nothing about its materials (the old
        // emissive toggle was invented). The one EoL script with the hook is
        // 0x33000109 (NoDraw + lights off), the ProjectileCollision (0x5A)
        // entry of 42 spell-projectile tables (Flame Bolt's 0x34000005): a
        // bolt vanishes and its light goes out on impact.
        const data = hook as SetLightHookData;
        const lit = data.lightsOn !== 0;
        if (node) node.userData.lit = lit;
        this.deps.setLights?.(anchor, lit);
        break;
      }
      case AnimationHookType.Scale: {
        // ScaleHook::Execute @ 00526e40 → CPhysicsObj::SetScale @ 005136a0:
        // from the current scale to `end` over `time`.
        const data = hook as ScaleHookData;
        this.addRamp(anchor, 'scale', node ? node.scale.x : anchor.objScale, data.end, data.time);
        break;
      }
      case AnimationHookType.Luminous: {
        // LuminousHook::Execute @ 00526d60 → CPhysicsObj::SetLuminosity.
        const data = hook as LuminousHookData;
        this.addRamp(anchor, 'luminosity', data.start, data.end, data.time);
        break;
      }
      case AnimationHookType.Diffuse: {
        // DiffuseHook::Execute @ 00526e00 → CPhysicsObj::SetDiffusion.
        const data = hook as DiffuseHookData;
        this.addRamp(anchor, 'diffusion', data.start, data.end, data.time);
        break;
      }
      case AnimationHookType.Transparent: {
        // BUG.transparent-hook-inverted — the value is TRANSLUCENCY
        // (TransparentHook::Execute @ 00526c30 → CPhysicsObj::SetTranslucency2
        // @ 0050fb50): 1 = invisible, 0 = solid; the Create script
        // (0x33000232: 1 → 0 over 1 s) fades a spawn IN. Each step is
        // SetTranslucencyInternal (clamped to the server's translucency).
        const data = hook as TransparentHookData;
        this.addRamp(anchor, 'translucency', data.start, data.end, data.time);
        break;
      }
      case AnimationHookType.TransparentPart: {
        // TransparentPartHook::Execute @ 00526cc0 → SetPartTranslucency @ 00511730.
        const data = hook as TransparentPartHookData;
        this.addRamp(anchor, 'partTranslucency', data.start, data.end, data.time, data.part);
        break;
      }
      case AnimationHookType.LuminousPart: {
        const data = hook as LuminousPartHookData;
        this.addRamp(anchor, 'partLuminosity', data.start, data.end, data.time, data.part);
        break;
      }
      case AnimationHookType.DiffusePart: {
        const data = hook as DiffusePartHookData;
        this.addRamp(anchor, 'partDiffusion', data.start, data.end, data.time, data.part);
        break;
      }
      case AnimationHookType.Ethereal: {
        // EtherealHook::Execute @ 00526bc0 → CPhysicsObj::set_ethereal: the
        // flag rides on userData for collision queries against this anchor.
        // A held copy has no node and nothing reads the flag of a copy (models/HeldCopyState: not ported).
        const data = hook as EtherealHookData;
        if (node) node.userData.ethereal = data.ethereal !== 0;
        break;
      }
      case AnimationHookType.ReplaceObject: {
        // ReplaceObject swaps a SetupModel part to a different GfxObj at
        // partIndex: tag the object's own part with the new ID.
        const data = hook as ReplaceObjectHookData;
        const part = node ? objectPart(node, data.partIndex) : null;
        if (part) part.userData.replacePartId = data.partId;
        break;
      }
      case AnimationHookType.DefaultScript: {
        // DefaultScriptHook::Execute @ 00526c10 → play_default_script @ 005132b0.
        this.playDefaultScript(anchor);
        break;
      }
      case AnimationHookType.DefaultScriptPart: {
        // DefaultScriptPartHook::Execute @ 00526c00 → play_default_script(part)
        // @ 00513300: the default script of the CHILD object held on that
        // part (the CHILDLIST entry whose part number matches — a wielded
        // item), played on the child.
        const data = hook as DefaultScriptPartHookData;
        // The held copy's OWN record (never the holder's).
        const child = this.deps.heldCopyOnPart?.(anchor, data.partIndex);
        if (child !== undefined) this.playDefaultScript(child);
        break;
      }
      case AnimationHookType.CallPES: {
        // CallPESHook::Execute @ 00526e20 → CPhysicsObj::CallPES @ 00511af0:
        // the nested script plays after RollDice(0, pause) on the object's
        // clock (a CALL_PES FPHook); a pause under F_EPSILON plays it now.
        const data = hook as CallPESHookData;
        if (!this.deps.loadScript) break;
        const nested = this.deps.loadScript(data.pes);
        if (!nested) break;
        if (data.pause >= F_EPSILON) {
          const wait = this.deps.rollDice ? this.deps.rollDice(0, data.pause) : Math.random() * data.pause;
          const st = this.stateFor(anchor);
          st.hooks.unshift({ kind: 'callPES', created: st.clock, duration: wait, from: 0, to: 1, part: 0, script: nested });
        } else if (!this.suspendedAnchors.has(anchor)) {
          this.play(nested, anchor);
        }
        break;
      }
      case AnimationHookType.SetOmega: {
        // SetOmegaHook::Execute @ 00526f30 → set_omega: the object's spin
        // (axis × radians/s), applied each update(); a zero axis stops it.
        const data = hook as SetOmegaHookData;
        if (!node) break;
        node.userData.omega = data.axis;
        if (data.axis.x !== 0 || data.axis.y !== 0 || data.axis.z !== 0) {
          this.omegaAnchors.add(anchor);
        } else {
          this.omegaAnchors.delete(anchor);
        }
        break;
      }
      case AnimationHookType.DestroyParticle: {
        // DestroyParticleHook::Execute → ParticleManager::DestroyParticleEmitter
        // @ 0051b770: the emitter AND its live particles go immediately.
        const data = hook as DestroyParticleHookData;
        this.destroyEmitter(anchor, data.emitterId);
        break;
      }
      case AnimationHookType.StopParticle: {
        // StopParticleHook::Execute → ParticleManager::StopParticleEmitter
        // @ 0051b7b0: set the emitter's stopped flag — no new particles, the
        // live ones play out (the windup's hand glow when the hands lower).
        const data = hook as StopParticleHookData;
        this.emittersById.get(anchor)?.get(data.emitterId >>> 0)?.stop();
        const slot = this.pendingEmitters.get(anchor)?.get(data.emitterId >>> 0);
        if (slot) slot.stopped = true;
        break;
      }
      case AnimationHookType.TextureVelocity: {
        // TextureVelocityHook::Execute @ 00526fb0 → SetTextureVelocity →
        // CPartArray::SetTextureVelocityInternal @ 00518cb0: every part's
        // GfxObj (AddGfxVelocity).
        const data = hook as TextureVelocityHookData;
        if (node) for (const part of objectParts(node)) this.addGfxVelocity(anchor, part, data.uSpeed, data.vSpeed);
        break;
      }
      case AnimationHookType.TextureVelocityPart: {
        // TextureVelocityPartHook::Execute @ 00526f50 → SetPartTextureVelocity.
        const data = hook as TextureVelocityPartHookData;
        const part = node ? objectPart(node, data.partIndex) : null;
        if (part) this.addGfxVelocity(anchor, part, data.uSpeed, data.vSpeed);
        break;
      }
      // AttackHook::Execute @ 00526b70 (CPhysicsObj::attack — the attack
      // cone reported for the server's hit volume) and AnimDoneHook::Execute
      // @ 00526c20 (CPartArray::AnimationDone — the motion system's own
      // completion) draw and play nothing here; NoOp is a no-op.
      default:
        break;
    }
  }
}

/** Whether `node` hangs under a three Scene (a drawn tree). */
function inScene(node: THREE.Object3D): boolean {
  let root = node;
  while (root.parent) root = root.parent;
  return (root as THREE.Scene).isScene === true;
}

function isUnder(node: THREE.Object3D, root: THREE.Object3D): boolean {
  for (let n: THREE.Object3D | null = node; n; n = n.parent) if (n === root) return true;
  return false;
}
