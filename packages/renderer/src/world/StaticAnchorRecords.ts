import { ObjectRecordStore, type ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { getPartPlacements } from '@ac/world-geom/SetupModelGroup.js';
import { linkPartRecord, setStaticPartFramePublisher, unlinkPartRecord } from '../models/PartRecordLink.js';
import { writePartFrames, type PartFrameLike } from './PartFrameWriter.js';

/**
 * C3-sc: the frame a DAT static's or scenery's emitters ride is a record, not a three node.
 *
 * A landblock static or a piece of landscape scenery whose Setup has a DefaultScript (a torch, a chandelier, a chimney, a snow pine) keeps a script ANCHOR: the
 * key every `PhysicsScriptPlayer` table is filed under (still an Object3D until C1b-3 re-keys the player). The anchor is no longer where the emitter reads its frame.
 * Each anchor is linked to an `ObjectRecord` (`PartRecordLink.linkPartRecord`, the link C5b's `RecordEmitterFrame` already follows): the root's pose, and every
 * part's rest frame from the Setup, written once when the anchor is placed. `sync()` keeps the record on the anchor for what moves it afterwards (a ScaleHook, a hook's move).
 * A looping static's animated part frames are written by the `StaticAnimationDriver` (C3-z: no `part_N` node is read any more; the animated meshes are gone).
 *
 * A static that has an animation but no script has no anchor node at all (C3-z): `acquirePlain` gives it a record of the same private store, never linked to a node, so the
 * script player runs its animation's hooks on the record alone (a sound at the record's position, nothing node-bound).
 *
 * The records come from a private store, never the server objects' store, so acgl2's object feed does not see them: nothing is drawn from a static record, it is the
 * emitter's parent frame only. `unlink` hands the record back (the store resets it, `epoch` moves, an emitter still riding it ends) and is the only release: a
 * block's unload, a rebuilt block and the teleport clear all reach it through the streamer's `dropObject`.
 *
 * This module imports no three. The anchor is structural (the slice of an Object3D it reads).
 */

/** The slice of a three `Object3D` the records read: plain numbers, no three type. */
export interface AnchorNode {
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly quaternion: { readonly x: number; readonly y: number; readonly z: number; readonly w: number };
  readonly scale: { readonly x: number };
}

/** The Setup fields the rest frames come from. */
export type AnchorSetup = Parameters<typeof getPartPlacements>[0];

interface Entry {
  readonly anchor: AnchorNode;
  readonly rec: ObjectRecord;
  readonly guid: number;
  /** Where this entry sits in `entries`: kept current by the swap-remove in `unlink`, so a release costs no search. */
  index: number;
}

export class StaticAnchorRecords {
  /** The private store: not the server objects' (acgl2 reads those). */
  readonly store = new ObjectRecordStore();
  private nextGuid = 1;
  private readonly entries: Entry[] = [];
  private readonly byAnchor = new Map<object, Entry>();
  /** Node-less records (`acquirePlain`) and their guids. */
  private readonly plain = new Map<ObjectRecord, number>();
  /** A Setup's rest frames, by Setup object: many anchors share one Setup. */
  private readonly restBySetup = new WeakMap<object, PartFrameLike[]>();

  /** Anchors linked now (plain records not counted). */
  get size(): number { return this.entries.length; }

  /** Node-less records held now. */
  get plainSize(): number { return this.plain.size; }

  /** The record of `anchor`, or undefined. */
  recordOf(anchor: object): ObjectRecord | undefined { return this.byAnchor.get(anchor)?.rec; }

  /**
   * File `anchor` (at its placed pose) with its Setup's rest part frames, and link it so emitters ride the record. A second call for the same anchor returns its record and
   * writes nothing.
   */
  link(anchor: AnchorNode, setup: AnchorSetup | null): ObjectRecord {
    const had = this.byAnchor.get(anchor);
    if (had !== undefined) return had.rec;
    const guid = this.nextGuid++;
    const rec = this.store.acquire(guid);
    rec.drawn = true;
    this.copyRoot(anchor, rec);
    if (setup) writePartFrames(rec, null, this.restFrames(setup), 0);
    const entry: Entry = { anchor, rec, guid, index: this.entries.length };
    this.entries.push(entry);
    this.byAnchor.set(anchor, entry);
    linkPartRecord(anchor, rec);
    return rec;
  }

  /** `anchor` left the world: unlink it and hand its record back (an emitter still riding it ends). False when it was not linked. */
  unlink(anchor: object): boolean {
    const entry = this.byAnchor.get(anchor);
    if (entry === undefined) return false;
    this.byAnchor.delete(anchor);
    const last = this.entries.pop()!;
    if (last !== entry) { this.entries[entry.index] = last; last.index = entry.index; }
    unlinkPartRecord(anchor); // before the record goes back to the pool: a stale anchor must not write the next record
    this.store.remove(entry.guid);
    return true;
  }

  /**
   * A record with no node (a static that only animates): the pose [px, py, pz, qx, qy, qz, qw, scale] and the Setup's rest part frames, in the private store. Hand it back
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
   * Take the part-frame requests of emitters starting on this store's anchors (`requestPartFrames`): the root pose is written for THIS frame, before the first read, and
   * `publishParts` (the static animation driver's `publish`) writes the part frames the static stands at now (the frames are otherwise written only once an emitter wants them).
   */
  installPublisher(publishParts?: (rec: ObjectRecord) => unknown): void {
    setStaticPartFramePublisher((root, rec) => {
      const entry = this.byAnchor.get(root);
      if (entry !== undefined && entry.rec === rec) { this.copyRoot(entry.anchor, rec); publishParts?.(rec); }
    });
  }

  /**
   * Copy what moved an anchor since the last call into its record. Run once a frame, after the script player has run, so the next particle update reads the pose the
   * nodes ended the frame at. Allocates nothing.
   */
  sync(): void {
    const list = this.entries;
    for (let i = 0; i < list.length; i++) this.copyRoot(list[i].anchor, list[i].rec);
  }

  /** Every anchor leaves (a teardown): all records go back. */
  clear(): void {
    for (const e of this.entries) unlinkPartRecord(e.anchor);
    this.entries.length = 0;
    this.byAnchor.clear();
    this.plain.clear();
    this.store.clear();
  }

  private copyRoot(a: AnchorNode, rec: ObjectRecord): void {
    const p = a.position, q = a.quaternion;
    rec.pos[0] = p.x; rec.pos[1] = p.y; rec.pos[2] = p.z;
    rec.quat[0] = q.x; rec.quat[1] = q.y; rec.quat[2] = q.z; rec.quat[3] = q.w;
    rec.objScale = a.scale.x;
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
