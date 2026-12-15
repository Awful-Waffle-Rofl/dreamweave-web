import { ObjectRecordStore, type ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { getPartPlacements } from '@ac/world-geom/SetupModelGroup.js';
import { setStaticPartFramePublisher } from '../models/PartRecordLink.js';
import { markStaticAnchor, unmarkStaticAnchor } from '../effects/ScriptAnchors.js';
import { writePartFrames, type PartFrameLike } from './PartFrameWriter.js';

/**
 * C13c: a DAT static's or scenery's script anchor IS a record. There is no three node for it (before: a transform-only Object3D in the scene, linked to a record that was copied
 * from it once a frame).
 *
 * A landblock static or a piece of landscape scenery whose Setup has a DefaultScript (a torch, a chandelier, a chimney, a snow pine) keeps a script ANCHOR: the key every
 * `PhysicsScriptPlayer` table is filed under. The anchor holds an `ObjectRecord`: the root's pose, and every part's rest frame from the Setup, written once when the anchor is made. The
 * script player rides that record (its emitters read the pose and the part frames from it, a sound plays at its position) and writes a ScaleHook's scale and a SetOmega's spin on it.
 * A looping static's animated part frames are written by the `StaticAnimationDriver`.
 *
 * Whether the anchor's emitters show is `visible` on the anchor and on its `group` (an env cell's anchors share the cell's group, which follows the cell's slot): the
 * `StaticScriptDriver` hides the anchor's emitters while either is false, and the streamer hides an anchor outside the object ring the way it hid the node. A NoDraw hook clears `visible`.
 *
 * A static that has an animation but no script has no anchor at all: `acquirePlain` gives it a record of the same private store, so the script player runs its animation's hooks on the
 * record alone (a sound at the record's position).
 *
 * The records come from a private store, never the server objects' store, so acgl2's object feed does not see them: nothing is drawn from a static record, it is the
 * emitter's parent frame only. `release` hands the record back (the store resets it, `epoch` moves, an emitter still riding it ends) and is the only release: a
 * block's unload, a rebuilt block and the teleport clear all reach it through the streamer's `dropObject`.
 *
 * This module imports no three.
 */

/** The Setup fields the rest frames come from. */
export type AnchorSetup = Parameters<typeof getPartPlacements>[0];

/** What makes one anchor: `pose` = [px, py, pz, qx, qy, qz, qw, scale] in the scene (Y-up, block offset included). */
export interface StaticAnchorSpec {
  name: string;
  setupId: number;
  /** The Setup's DefaultScript (0x33...) the static script driver plays on it. */
  scriptId: number;
  setup: AnchorSetup | null;
  pose: ArrayLike<number>;
}

/** A group of anchors that show and hide together (an env cell's statics): the cell's slot writes `visible`. */
export interface AnchorGroup {
  visible: boolean;
  readonly cellId: number;
  readonly anchors: StaticAnchor[];
}

/** One static script anchor. */
export class StaticAnchor {
  /** Own show flag: false = the streamer hid it (outside the object ring, a sealed interior) or a NoDraw hook ran. */
  visible = true;
  /** False once released: the static script driver hides what a released anchor still holds. */
  live = true;
  /** The cell group this anchor belongs to (an env cell's stab), or null. */
  group: AnchorGroup | null = null;
  /** Where this anchor sits in `entries`: kept current by the swap-remove in `release`, so a release costs no search. */
  index = 0;
  constructor(
    readonly name: string,
    readonly rec: ObjectRecord,
    readonly guid: number,
    readonly setupId: number,
    readonly scriptId: number,
  ) {}
}

export class StaticAnchorRecords {
  /** The private store: not the server objects' (acgl2 reads those). */
  readonly store = new ObjectRecordStore();
  private nextGuid = 1;
  private readonly entries: StaticAnchor[] = [];
  private readonly byRecord = new Map<ObjectRecord, StaticAnchor>();
  /** Node-less records (`acquirePlain`) and their guids. */
  private readonly plain = new Map<ObjectRecord, number>();
  /** A Setup's rest frames, by Setup object: many anchors share one Setup. */
  private readonly restBySetup = new WeakMap<object, PartFrameLike[]>();

  /** Anchors held now (plain records not counted). */
  get size(): number { return this.entries.length; }

  /** Plain records held now. */
  get plainSize(): number { return this.plain.size; }

  /** The anchor `rec` is the record of, or undefined. */
  anchorOf(rec: ObjectRecord): StaticAnchor | undefined { return this.byRecord.get(rec); }

  /** The Setup `rec`'s anchor was made for (what its sound table falls back to), or undefined. */
  setupIdOf(rec: ObjectRecord): number | undefined { return this.byRecord.get(rec)?.setupId; }

  /**
   * A NoDraw hook on a static anchor's record (`PhysicsScriptPlayer`'s `setNoDraw` dep): the anchor hides, so the static script driver hides its emitters (what the node's `visible`
   * was). False when `rec` is no anchor of this store.
   */
  setNoDraw(rec: ObjectRecord, on: boolean): boolean {
    const anchor = this.byRecord.get(rec);
    if (anchor === undefined) return false;
    anchor.visible = !on;
    return true;
  }

  /** A new anchor at `spec.pose` with its Setup's rest part frames. */
  make(spec: StaticAnchorSpec): StaticAnchor {
    const guid = this.nextGuid++;
    const rec = this.store.acquire(guid);
    rec.drawn = true;
    const p = spec.pose;
    rec.pos[0] = p[0]; rec.pos[1] = p[1]; rec.pos[2] = p[2];
    rec.quat[0] = p[3]; rec.quat[1] = p[4]; rec.quat[2] = p[5]; rec.quat[3] = p[6];
    rec.objScale = p[7];
    if (spec.setup) writePartFrames(rec, null, this.restFrames(spec.setup), 0);
    const anchor = new StaticAnchor(spec.name, rec, guid, spec.setupId, spec.scriptId);
    anchor.index = this.entries.length;
    this.entries.push(anchor);
    this.byRecord.set(rec, anchor);
    markStaticAnchor(rec);
    return anchor;
  }

  /** `anchor` left the world: hand its record back (an emitter still riding it ends). False when it was not held. */
  release(anchor: StaticAnchor): boolean {
    if (this.byRecord.get(anchor.rec) !== anchor) return false;
    anchor.live = false;
    this.byRecord.delete(anchor.rec);
    const last = this.entries.pop()!;
    if (last !== anchor) { this.entries[anchor.index] = last; last.index = anchor.index; }
    unmarkStaticAnchor(anchor.rec); // before the record goes back to the pool: a stale mark must not follow the next object
    this.store.remove(anchor.guid);
    return true;
  }

  /**
   * A record with no script (a static that only animates): the pose [px, py, pz, qx, qy, qz, qw, scale] and the Setup's rest part frames, in the private store. Hand it back
   * with `releasePlain`.
   */
  acquirePlain(pose: ArrayLike<number>, setup: AnchorSetup | null): ObjectRecord {
    const guid = this.nextGuid++;
    const rec = this.store.acquire(guid);
    rec.drawn = true;
    rec.pos[0] = pose[0]; rec.pos[1] = pose[1]; rec.pos[2] = pose[2];
    rec.quat[0] = pose[3]; rec.quat[1] = pose[4]; rec.quat[2] = pose[5]; rec.quat[3] = pose[6];
    rec.objScale = pose[7];
    if (setup) writePartFrames(rec, null, this.restFrames(setup), 0);
    this.plain.set(rec, guid);
    return rec;
  }

  /** The record of `acquirePlain` goes back (an emitter or script still riding it ends). False when it was not held here. */
  releasePlain(rec: ObjectRecord): boolean {
    const guid = this.plain.get(rec);
    if (guid === undefined) return false;
    this.plain.delete(rec);
    this.store.remove(guid);
    return true;
  }

  /**
   * Take the part-frame requests of emitters starting on this store's anchors (`requestPartFrames`): `publishParts` (the static animation driver's `publish`) writes the part
   * frames the static stands at now (the frames are otherwise written only once an emitter wants them). The root pose is the record's own: nothing to copy.
   */
  installPublisher(publishParts?: (rec: ObjectRecord) => unknown): void {
    setStaticPartFramePublisher((_root, rec) => {
      if (this.byRecord.has(rec)) publishParts?.(rec);
    });
  }

  /** Every anchor leaves (a teardown): all records go back. */
  clear(): void {
    for (const a of this.entries) { a.live = false; unmarkStaticAnchor(a.rec); }
    this.entries.length = 0;
    this.byRecord.clear();
    this.plain.clear();
    this.store.clear();
  }

  private restFrames(setup: AnchorSetup): PartFrameLike[] {
    let frames = this.restBySetup.get(setup);
    if (frames === undefined) {
      frames = [];
      for (const p of getPartPlacements(setup)) frames[p.partIndex] = p.frame;
      this.restBySetup.set(setup, frames);
    }
    return frames;
  }
}
