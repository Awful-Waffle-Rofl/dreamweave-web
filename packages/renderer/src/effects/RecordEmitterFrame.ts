import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { DegradeLod } from '../models/DegradeLod.js';
import { CELL_LIGHTING_KEY } from '../models/RetailLighting.js';
import { linkedRoot, requestPartFrames } from '../models/PartRecordLink.js';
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
 * Still read off the owner's three root, because they are flags and not the frame: `inCell` (CELL_LIGHTING_KEY), `ownerCell` (`emitterCellId`) and `inLandCell`
 * (DegradeLod.LAND_CELL_KEY). Their records are C2-ob's (cells) and C1b's.
 */
export const NO_PART = 0xFFFFFFFF;

/** The slice of a three object the flag reads need (structural: no three import). */
interface FlagNode { readonly userData: Record<string, unknown>; readonly parent: FlagNode | null }

export interface Vec3Like { x: number; y: number; z: number }
export interface QuatLike { x: number; y: number; z: number; w: number }

export function makeRecordEmitterFrameSource(root: object, rec: ObjectRecord, offset: Vec3Like, partIndex: number): ParticleFrameSource {
  let owner = root as FlagNode;
  const epoch = rec.epoch;
  const part = (partIndex >>> 0) === NO_PART ? -1 : partIndex;
  // A held copy has no pose of its own to read: the host composes it (`world/HeldCopyPose`) for a copy somebody wants, and that is a root emitter's pose as much as a part's.
  const held = rec.heldGuid !== 0;
  const wants = part >= 0 || held;
  // A held copy has no node of its own: its cell flags are its HOLDER's, read from the holder's node as it is NOW (a rebuild of the holder's mesh moves the root).
  const holderNode = (): FlagNode | null => { const h = holderRecordOf(rec); return h === undefined ? null : ((linkedRoot(h) as FlagNode | undefined) ?? null); };
  const flagOwner = (): FlagNode | null => (held ? holderNode() : owner);
  let released = false;
  if (wants) {
    rec.wantPartFrames++;
    requestPartFrames(owner, rec); // the part's frame (a copy's pose) for THIS frame: the animation step has already run
  }
  return {
    kind: 'record',
    offset: { x: offset.x, y: offset.y, z: offset.z },
    rebind(from: object, to: object) {
      if (owner === (from as FlagNode)) owner = to as FlagNode;
    },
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
      for (let n: FlagNode | null = flagOwner(); n; n = n.parent) {
        const v = n.userData[CELL_LIGHTING_KEY];
        if (v !== undefined) return v === true;
      }
      return false;
    },
    ownerCell() {
      for (let n: FlagNode | null = flagOwner(); n; n = n.parent) {
        const v = n.userData.emitterCellId;
        if (typeof v === 'number') return v >>> 0;
      }
      return 0;
    },
    inLandCell() {
      for (let n: FlagNode | null = flagOwner(); n; n = n.parent) {
        const v = n.userData[DegradeLod.LAND_CELL_KEY];
        if (v !== undefined) return v === true;
      }
      return false;
    },
  };
}
