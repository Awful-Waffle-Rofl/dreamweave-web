/**
 * C1b-3e-3 (review of #686): the local player's object as the HOST holds it, now that the player has no three model.
 *
 *  - `anchor`: the one childless node PhysicsScriptPlayer binds an emitter's cell flags, its in-scene latch and omega to (owner of its removal: C13c-a). null = no own object.
 *  - the figure serial: what consumers of "the own figure" (the combat overlay's body height, GameUI's paperdoll basis and canvas cache) compare to tell "another figure". It is
 *    MONOTONIC for the page's life: a relog or a character switch makes the next number, never a number an earlier figure already had (a reset to 0 at session end made the next
 *    login serial 1 again, so a cache keyed on it kept the old character's height and portrait). `figure` answers 0 only while there is no own object.
 *  - the wire sound table of the own object (`SoundTable` of the CreateObject, then every SoundTable DID update): it has no node tag to read.
 *
 * `end` is the session-end teardown and the one place its steps are written, so the test that pins it runs the code main.ts runs.
 */
import type * as THREE from 'three';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { dropHeldRecordsOf } from '../models/HeldRecords.js';
import { unlinkPartRecord } from '../models/PartRecordLink.js';

export interface OwnObjectEndDeps {
  /** PhysicsScriptPlayer.stopForNode: the anchor's scripts and emitters. */
  stopForNode(anchor: THREE.Object3D): void;
  /** The self record. */
  record: ObjectRecord;
  /** Frees a held copy's own scripts (the wielded wand's looping DefaultScript). */
  releaseHeld(copy: ObjectRecord): void;
  /** LocalPlayerDefaults.reset: a pending InitDefaults of the ended object must not play for the next. */
  resetDefaults(): void;
}

export class OwnObject {
  anchor: THREE.Object3D | null = null;
  /** The wire's SoundTable DID of the own object; not cleared at session end (the next CreateObject overwrites it before anything reads it). */
  soundTable = 0;
  private serial = 0;

  /** The own figure: its serial, or 0 while there is no own object. */
  get figure(): number { return this.anchor !== null ? this.serial : 0; }

  /** The raw counter (never reset): for a consumer that is already gated on there being an own object. */
  get figureSerial(): number { return this.serial; }

  /** The anchor node, made on the first own CreateObject (a re-sent one keeps it). */
  ensureAnchor(make: () => THREE.Object3D): THREE.Object3D {
    if (this.anchor === null) { this.anchor = make(); this.anchor.name = 'player-script-anchor'; }
    return this.anchor;
  }

  /** A re-sent own CreateObject replaces the object (HandleCreateObject destroys the old CPhysicsObj): its scripts, emitters and held copies go with it. */
  replaced(deps: Pick<OwnObjectEndDeps, 'stopForNode' | 'record' | 'releaseHeld'>): void {
    if (this.anchor === null) return;
    deps.stopForNode(this.anchor);
    dropHeldRecordsOf(deps.record, deps.releaseHeld);
  }

  /** A new own object was made (set_description @ 00514f40 copies the sound table): another figure. */
  made(soundTableId: number | undefined): void {
    this.soundTable = soundTableId || 0;
    this.serial++;
  }

  /** The table the server-sound path plays the player's sounds with; null = there is no own object. */
  serverSoundTable(): number | null { return this.anchor !== null ? this.soundTable : null; }

  /** Session end: ~CPhysicsObj takes its scripts, emitters and held items' own objects with it; the record holds no parts afterwards (the feed and the own find see no player). */
  end(deps: OwnObjectEndDeps): void {
    const anchor = this.anchor;
    if (anchor === null) return;
    deps.stopForNode(anchor);
    anchor.parent?.remove(anchor);
    unlinkPartRecord(anchor);
    dropHeldRecordsOf(deps.record, deps.releaseHeld);
    this.anchor = null;
    deps.resetDefaults();
    deps.record.clearParts();
  }
}
