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
 * part's rest frame from the Setup, written once when the anchor is placed. `sync()` keeps the record on the anchor for what moves it afterwards: a looping static's
 * spin, a ScaleHook, and, for an anchor with a live part emitter (`wantPartFrames`), the animation step's part poses read off its `part_N` children.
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
  readonly children: ArrayLike<AnchorNode>;
  readonly name: string;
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

/** `part_<n>`'s n, or -1: no regular expression, so the per-frame walk of a part emitter's anchor allocates nothing. */
function partIndexOfName(name: string): number {
  if (name.length < 6 || name.charCodeAt(0) !== 112 || name.charCodeAt(4) !== 95 || !name.startsWith('part_')) return -1;
  let n = 0;
  for (let i = 5; i < name.length; i++) {
    const c = name.charCodeAt(i) - 48;
    if (c < 0 || c > 9) return -1;
    n = n * 10 + c;
  }
  return n;
}

export class StaticAnchorRecords {
  /** The private store: not the server objects' (acgl2 reads those). */
  readonly store = new ObjectRecordStore();
  private nextGuid = 1;
  private readonly entries: Entry[] = [];
  private readonly byAnchor = new Map<object, Entry>();
  /** A Setup's rest frames, by Setup object: many anchors share one Setup. */
  private readonly restBySetup = new WeakMap<object, PartFrameLike[]>();

  /** Anchors linked now. */
  get size(): number { return this.entries.length; }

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

  /** Take the part-frame requests of emitters starting on this store's anchors (`requestPartFrames`): their frames are written for THIS frame, before the first read. */
  installPublisher(): void {
    setStaticPartFramePublisher((root, rec) => {
      const entry = this.byAnchor.get(root);
      if (entry !== undefined && entry.rec === rec) { this.copyRoot(entry.anchor, rec); this.copyParts(entry); }
    });
  }

  /**
   * Copy what moved an anchor since the last call into its record. Run once a frame, after the script player and the static animation step have run, so the next
   * particle update reads the pose the nodes ended the frame at (the pose the node path read). Allocates nothing.
   */
  sync(): void {
    const list = this.entries;
    for (let i = 0; i < list.length; i++) {
      const e = list[i], a = e.anchor, rec = e.rec;
      this.copyRoot(a, rec);
      if (rec.wantPartFrames > 0) this.copyParts(e);
    }
  }

  /** The anchor's `part_N` children's local frames into the record (a part with no node keeps its rest frame). */
  private copyParts(e: Entry): void {
    const kids = e.anchor.children, rec = e.rec;
    for (let k = 0; k < kids.length; k++) {
      const kid = kids[k];
      const idx = partIndexOfName(kid.name);
      if (idx < 0) continue;
      rec.ensurePartFrames(idx + 1);
      const p = kid.position, q = kid.quaternion;
      rec.setPartFrame(idx, p.x, p.y, p.z, q.x, q.y, q.z, q.w);
    }
  }

  /** Every anchor leaves (a teardown): all records go back. */
  clear(): void {
    for (const e of this.entries) unlinkPartRecord(e.anchor);
    this.entries.length = 0;
    this.byAnchor.clear();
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
