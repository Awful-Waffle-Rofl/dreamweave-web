/**
 * BUG.self-heritage-effects — our own character is a CPhysicsObj like every
 * other: the defaults its Setup and PhysicsDesc give an object when it is
 * made apply to it too.
 *
 * Our client builds the local player's model apart from ServerObjectManager
 * (its own CreateObject returns early there), so everything
 * `onObjectCreated` / `buildObjectParts` did for other objects was missed
 * for ours. The visible case (Levistras, 2026-10-21): Undead, Umbraen,
 * Penumbraen and Empyrean characters' Setups carry a DefaultScript whose
 * CreateParticle hooks draw the flaming skull, the smoke body and crown, the
 * wing glow (e.g. Undead male 0x02001A0E → 0x33001280, five emitters on part
 * 16; Umbraen male 0x0200196F → 0x33001256). Other players showed them; our
 * own never did.
 *
 * Retail: CPartArray::SetSetupID → CPhysicsObj::InitDefaults @ 005139d0
 * (`if (setup->default_script_id) play_script_internal(...)`) for every
 * object, the player included; CPhysicsObj::set_description @ 00514f40
 * copies ObjScale and the sound table for every object.
 */
import type * as THREE from 'three';
import type { PhysicsScript } from '@ac/dat-parser';
import { RECORD_NONE, type ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { resolveSetupParts, type SetupPartsSource } from '@ac/world-geom/setupParts.js';
import { playCreationDefaultScript } from '../effects/PlayScriptResolve.js';
import { scriptAnchor } from '../effects/ScriptAnchors.js';
import { linkPartRecord } from '../models/PartRecordLink.js';

export interface SetupDefaultsDeps {
  /** The Setup's DefaultScript DID (0 / undefined = none). */
  setupDefaultScript(setupId: number): number | undefined;
  loadScript(scriptId: number): PhysicsScript | null;
  play(script: PhysicsScript, anchor: ObjectRecord): void;
}

/**
 * CPhysicsObj::InitDefaults @ 005139d0 on `anchor`: tag it with its Setup
 * (DefaultScript[Part] hooks and the sound-table fallback resolve through
 * `userData.setupId`) and play the Setup's DefaultScript. The one path every
 * object takes — server objects, held copies and our own character.
 * Returns the script DID it started, or undefined.
 */
export function initSetupDefaults(anchor: THREE.Object3D, setupId: number, deps: SetupDefaultsDeps): number | undefined {
  anchor.userData.setupId = setupId;
  // The script plays on the anchor's record (C1b-3b): a server object's own, a held copy's own, our character's self record.
  return playCreationDefaultScript(scriptAnchor(anchor), deps.setupDefaultScript(setupId), deps.loadScript, deps.play);
}

/** What our own CreateObject says about the object (CreateObjectData's fields). */
export interface LocalPlayerCreate {
  name: string;
  setupId: number;
  soundTableId?: number;
  objScale?: number;
}

/**
 * The local player's object, made into its CPhysicsObj the way ServerObjectManager.buildObjectParts makes every other object, on its RECORD (C1b-3e-3: there is no model):
 * its own parts never degrade (CPhysicsPart::UpdateViewerDistance skips physobj id == player_iid) and ObjScale from the PhysicsDesc (set_description @ 00514f40). The
 * wire sound table and the name live in the host's player state (the sound table is main.ts's `playerSoundTable`).
 *
 * `anchor` is the player's SCRIPT ANCHOR, a childless three node: PhysicsScriptPlayer binds an emitter's cell flags, its in-scene latch and a script's omega to a node
 * (owner: the script player's three-free port). It is linked to the record here, so the script player reaches the record through it and the node through the record.
 * The record's part slots are NOT filed here: `fileSelfParts` does that once the Setup resolved.
 */
export function initLocalPlayerObject(anchor: THREE.Object3D, create: LocalPlayerCreate, record: ObjectRecord): void {
  record.noDegrade = true;
  // A new own object starts unfaded: the record outlives the one it faded (a re-sent CreateObject in first person), so its level is reset and the next applyViewerFade re-fades it.
  record.viewerFadeQ = 0;
  linkPartRecord(anchor, record);
  record.objScale = create.objScale && create.objScale > 0 ? create.objScale : 1;
}

/**
 * The record's part slots for the player's Setup at `placementKey`: one live slot per Setup part (the parts acgl2 builds the figure from, `resolveSetupParts`), every
 * value at its default. They are what the object feed reads for the player's parts and what a script's translucency / luminosity / diffusion writes land on
 * (PhysicsScriptPlayer, `models/HeldCopyState`). Refilling resets them, like a rebuilt object. Returns the part count; 0 (nothing filed) for a Setup with no parts.
 */
export function fileSelfParts(record: ObjectRecord, setup: SetupPartsSource, placementKey: number): number {
  record.clearParts();
  const parts = resolveSetupParts(setup, placementKey);
  for (let i = 0; i < parts.length; i++) record.ensurePart(parts[i].partIndex);
  record.liveTranslucency = RECORD_NONE; record.translucencyOriginal = 0; // the record outlives the object it was filed for: its script fade and the object's own floor start fresh (#679's record fields)
  return record.partCount;
}

/**
 * InitDefaults for our own object, once it stands where it is. Other objects play their Setup DefaultScript in onObjectCreated, after buildObjectParts has placed them; ours
 * is placed by the frame loop (its feet height is known only there), and an emitter's initial burst (ParticleEmitter::InitEnd) is born at its parent's frame of that moment.
 * So `built` arms it and the frame loop's `placed`, right after it positions the player's record, plays the script once per built object.
 */
export class LocalPlayerDefaults {
  private pending: { record: ObjectRecord; setupId: number } | null = null;

  constructor(private readonly deps: () => SetupDefaultsDeps) {}

  /** A new own object was made (login, or a re-sent own CreateObject). */
  built(record: ObjectRecord, setupId: number): void {
    this.pending = { record, setupId };
  }

  /** The frame loop placed the player: its Setup DefaultScript starts now (once). Returns the DID started. */
  placed(): number | undefined {
    const p = this.pending;
    if (!p) return undefined;
    this.pending = null;
    const deps = this.deps();
    return playCreationDefaultScript(p.record, deps.setupDefaultScript(p.setupId), deps.loadScript, deps.play);
  }

  /** The session ended before the player was placed. */
  reset(): void { this.pending = null; }
}
