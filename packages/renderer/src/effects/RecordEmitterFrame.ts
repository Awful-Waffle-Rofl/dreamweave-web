import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { requestPartFrames } from '../models/PartRecordLink.js';
import { holderRecordOf } from '../models/HeldRecords.js';
import type { ParticleFrameSource } from './ParticleSystem.js';

/**
 * The frame an emitter rides when its owner is a server object or the local player (C5b): the parent's world frame comes from the object's `ObjectRecord`, not from a
 * three node. A root emitter (`NO_PART`) takes the record's pose; a part emitter takes the part's frame from the record's part frames
 * (`ObjectRecord.partWorldFrameInto`, the root's pose composed with the part's local frame), which the host's animation step writes for an object that has a live
 * part emitter (`wantPartFrames`). This module imports no three.
 *
 * The source holds the RECORD, so a rebuilt mesh (an ObjDesc change, a streamed GfxObj) leaves it untouched: there is no node to follow. It ends (getFrame false, the emitter
 * stops) when the record has gone back to the store's pool (`epoch` moved), so an object that left the world never keeps a parent, and a pooled record reused by another
 * object is never followed.
 *
 * A held copy (`heldGuid` set) is a record nobody writes from a three node: its pose comes from `world/HeldCopyPose`, composed by the host for a copy with `wantPartFrames` (a root
 * emitter takes the claim too) and at once when an emitter starts (`requestPartFrames`). A copy the host could not compose (`partFrameStamp` still 0) has no frame: getFrame false.
 *
 * The cell flags are `inCell`, `ownerCell` and `inLandCell`. A node-less owner has them on its record (`inCell`, `emitterCell`; a land cell is not an env cell). A DAT static's script anchor and the
 * local player's self record (C13c: both are records now) answer `inLandCell` false whatever their `inCell` says, as their nodes did (no LAND_CELL_KEY was ever set on them): `landCellFollowsRecord` false.
 *  */
export const NO_PART = 0xFFFFFFFF;

export interface Vec3Like { x: number; y: number; z: number }
export interface QuatLike { x: number; y: number; z: number; w: number }

export function makeRecordEmitterFrameSource(rec: ObjectRecord, offset: Vec3Like, partIndex: number, landCellFollowsRecord = true): ParticleFrameSource {
  const epoch = rec.epoch;
  const part = (partIndex >>> 0) === NO_PART ? -1 : partIndex;
  // A held copy has no pose of its own to read: the host composes it (`world/HeldCopyPose`) for a copy somebody wants, and that is a root emitter's pose as much as a part's.
  const held = rec.heldGuid !== 0;
  const wants = part >= 0 || held;
  // A held copy's cell flags are its HOLDER's.
  const flagRec = (): ObjectRecord => (held ? holderRecordOf(rec) ?? rec : rec);
  let released = false;
  if (wants) {
    rec.wantPartFrames++;
    requestPartFrames(rec, rec); // the part's frame (a copy's pose) for THIS frame: the animation step has already run
  }
  return {
    kind: 'record',
    offset: { x: offset.x, y: offset.y, z: offset.z },
    getFrame(outPos: Vec3Like, outQuat: QuatLike): boolean {
      if (rec.epoch !== epoch) return false;
      if (held && rec.partFrameStamp === 0) return false; // the host could not compose the copy (no holding location, no Setup): there is no pose to follow
      if (part < 0) {
        const p = rec.pos, q = rec.quat;
        outPos.x = p[0]; outPos.y = p[1]; outPos.z = p[2];
        outQuat.x = q[0]; outQuat.y = q[1]; outQuat.z = q[2]; outQuat.w = q[3];
      } else {
        rec.partWorldFrameInto(part, outPos, outQuat);
      }
      return true;
    },
    release() {
      if (released) return;
      released = true;
      if (wants && rec.epoch === epoch && rec.wantPartFrames > 0) rec.wantPartFrames--;
    },
    inCell() {
      return flagRec().inCell;
    },
    ownerCell() {
      return flagRec().emitterCell >>> 0;
    },
    passCell() {
      const f = flagRec();
      return (f.emitterCell || f.passCell) >>> 0; // a server object's judged cell, else a cell stab's anchor's cell
    },
    inLandCell() {
      // The player's own record and its held copies (flagRec is the holder) say false: they were a childless anchor node with no land-cell tag; every other record says "not in a cell".
      const f = flagRec();
      return landCellFollowsRecord && !f.self ? !f.inCell : false;
    },
  };
}
