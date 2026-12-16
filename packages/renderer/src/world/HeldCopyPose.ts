import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { mat4, quat, vec3 } from '@ac/world-geom/math/index.js';
import { acFrameMatrixInto, heldItemMatrixInto, heldItemPartMatrixInto, mul4Into, PLACEMENT_RESTING, resolveSetupParts, type AcFrameVec3, type ResolvedSetupPart, type SetupPartsSource } from '@ac/world-geom';
import { heldCopyInfo, holderRecordOf } from '../models/HeldRecords.js';
import type { PartFrameLike } from './PartFrameWriter.js';

/**
 * C1b-3d-2: the pose of a held copy, composed from records and the world-geom `heldItemMatrixInto`, with no scene graph. A held copy has an `ObjectRecord` of its own
 * (`models/HeldRecords`), and its emitters and scripts (`effects/RecordEmitterFrame`, `PhysicsScriptPlayer`) follow that record: the root's `pos`, `quat` and `objScale`, and the
 * part frames local to the copy root (`ObjectRecord.partWorldFrameInto`). This module is the one writer of those fields for a copy.
 *
 * The copy's pose is the DECOMPOSITION of the matrices, as the old read took it (`matrixWorld.decompose` of the copy node and of each of its part nodes): the root's `pos` and `quat`, and
 * each part's world position and rotation, stored as a frame local to the root (so `partWorldFrameInto` gives the part's decomposed world frame back, shear and all, not
 * `root x local` of a rigid copy: a holder part with a non-uniform Setup scale makes the held matrix a shear, and the two differ by tens of centimetres there).
 *
 * The composition is the one acgl2 draws the copy at (`acgl2/world/ServerObjects.poseItem`, the same `heldItemMatrixInto`) and the one the old copy tree gave `matrixWorld`:
 *   holder root (record pose x ObjScale) x holder part frame (the frame the host DREW the holder with this step: its posed animation frames, else the placement frame) x the part's
 *   Setup scale x the holding location's frame x the item's ObjScale, with the chain `holder ObjScale x part scale` divided out of the offset and the scale (retail does not scale a
 *   child by its holder). The copy's part frames are the item's placement frames at the placement the copy was built with.
 *
 * It reads the holder's frames from the host (`HeldPoseHost.baseOf`), never from the holder record's own `partPos`: those are written only for a holder with a part emitter of
 * its own, so a copy composed from them would stand at a stale pose when the holder has none, or when the host holds the holder's pose (anim-LOD freeze, the 30 Hz pose quantum).
 * A copy is always held by an OBJECT's record (C1b-3d-3: the dart and the atlatl are siblings on the holder, as on retail's CHILDLIST); a copy that holds copies was only ever the old copy tree's `part_N`
 * name collision, and is not composed.
 *
 * Allocates nothing per call once the setups are resolved (a setup and placement are resolved once, then cached). Imports no three.
 */

/** What the host says about a non-copy holder: its Setup, the placement its parts rest at, and the part frames it was drawn with this step (AC axes, by Setup part index), or null for rest. */
export interface HeldBase {
  setupId: number;
  placement: number;
  frames: ArrayLike<PartFrameLike | null | undefined> | null;
}

export interface HeldPoseHost {
  /** The holder's base data, or null when the record is none of the host's objects (the copy then has no pose this step). */
  baseOf(holder: ObjectRecord): HeldBase | null;
  /** The Setup, or null when it does not load. */
  setupOf(setupId: number): SetupPartsSource | null;
}

interface Resolved { parts: ResolvedSetupPart[] }

const scratchRoot = new Float64Array(16);
const scratchPart = new Float64Array(16);
const scratchWorld = new Float64Array(16);
const scratchHeld = new Float64Array(16);
const scratchPartM = new Float64Array(16);
const scratchP = new Float64Array(3), scratchD = new Float64Array(3), scratchL = new Float64Array(3);
const scratchQ = new Float64Array(4), scratchQInv = new Float64Array(4), scratchLQ = new Float64Array(4);
const scratchScale: [number, number, number] = [1, 1, 1];
const scratchChain: AcFrameVec3 = { x: 1, y: 1, z: 1 };

export class HeldCopyPoses {
  private readonly resolved = new Map<number, Map<number, Resolved>>();

  constructor(private readonly host: HeldPoseHost) {}

  /** The Setup's parts at `placement`, resolved once. Empty when the Setup does not load. */
  private partsOf(setupId: number, placement: number): Resolved {
    let byPlacement = this.resolved.get(setupId);
    const hit = byPlacement?.get(placement);
    if (hit !== undefined) return hit;
    if (byPlacement === undefined) { byPlacement = new Map(); this.resolved.set(setupId, byPlacement); }
    const r: Resolved = { parts: [] };
    try {
      const s = this.host.setupOf(setupId);
      // A Setup that is not there yet (null, or the loader threw) is NOT cached: the next compose asks again, instead of a copy with no part frames for good.
      if (s === null) return r;
      r.parts = resolveSetupParts(s, placement);
    } catch { return { parts: [] }; }
    byPlacement.set(placement, r);
    return r;
  }

  /**
   * The copy on `holder`'s part `partIndex` (the CHILDLIST entry whose holding location names that part: a DefaultScriptPart hook plays the default script of the child held there),
   * or undefined. The first such copy, in the order they were filed. Not per frame.
   */
  copyOnPart(holder: ObjectRecord, partIndex: number): ObjectRecord | undefined {
    const base = this.host.baseOf(holder);
    if (base === null || holder.held.length === 0) return undefined;
    const setup = this.host.setupOf(base.setupId);
    if (setup === null) return undefined;
    for (let i = 0; i < holder.held.length; i++) {
      const copy = holder.held[i];
      if (setup.holdingLocations.get(copy.heldLoc)?.partId === partIndex) return copy;
    }
    return undefined;
  }

  /**
   * Compose every copy of `holder` that something wants (`wantPartFrames` > 0, or a copy of it that does) into its record. Run once per frame by the host, after the animation step
   * and the holder's own pose. Allocates nothing.
   */
  publish(holder: ObjectRecord, stamp: number): void {
    const held = holder.held;
    for (let i = 0; i < held.length; i++) {
      const copy = held[i];
      if (!this.wanted(copy)) continue;
      this.compose(holder, copy, stamp);
    }
  }

  /**
   * Compose one copy now, whoever wants it (an emitter that has just started, a hook that reads the copy's place). True when the copy now has a pose. Allocates nothing.
   */
  publishCopy(copy: ObjectRecord, stamp: number): boolean {
    const holder = holderRecordOf(copy);
    if (holder === undefined) return false;
    return this.compose(holder, copy, stamp);
  }

  private wanted(copy: ObjectRecord): boolean {
    return copy.wantPartFrames > 0;
  }

  private compose(holder: ObjectRecord, copy: ObjectRecord, stamp: number): boolean {
    const info = heldCopyInfo(copy);
    if (info === undefined) return false;
    if (holder.heldGuid !== 0) return false; // a copy never holds a copy
    const base = this.host.baseOf(holder);
    if (base === null) return false;
    const setupId = base.setupId, placement = base.placement, frames = base.frames;
    const setup = this.host.setupOf(setupId);
    const hold = setup === null ? undefined : setup.holdingLocations.get(copy.heldLoc);
    if (hold === undefined) return false;
    const part = this.partsOf(setupId, placement).parts[hold.partId];
    if (part === undefined) return false;
    const f = frames !== null ? frames[hold.partId] : null;
    const frame = f ?? part.frame;

    // The holder's root: the record's pose with its ObjScale (three's compose of the root node).
    const hs = holder.objScale;
    scratchScale[0] = hs; scratchScale[1] = hs; scratchScale[2] = hs;
    mat4.compose(scratchRoot, holder.pos, holder.quat, scratchScale);
    acFrameMatrixInto(scratchPart, frame.origin, frame.orientation, part.scale);
    mul4Into(scratchWorld, scratchRoot, scratchPart);
    const ps = part.scale;
    scratchChain.x = hs * (ps ? ps.x : 1); scratchChain.y = hs * (ps ? ps.y : 1); scratchChain.z = hs * (ps ? ps.z : 1);
    heldItemMatrixInto(scratchHeld, scratchWorld, hold.frame, info.objScale, scratchChain);
    mat4.decompose(scratchHeld, copy.pos, copy.quat, null);
    // A unit quaternion (three's decompose of a matrix built from dat quaternions is off by ~1e-7): the part frames below are relative to it.
    const cq = copy.quat, qn = 1 / (Math.sqrt(cq[0] * cq[0] + cq[1] * cq[1] + cq[2] * cq[2] + cq[3] * cq[3]) || 1); // not Math.hypot: it allocates
    cq[0] *= qn; cq[1] *= qn; cq[2] *= qn; cq[3] *= qn;
    copy.objScale = info.objScale;

    // The copy's parts: each item part at the item's placement frame, decomposed in the world, then expressed local to the copy root (`partWorldFrameInto` composes it back with the
    // root's pose and ObjScale: position `pos + quat * (objScale * local)`, orientation `quat * local`).
    const itemParts = this.partsOf(info.setupId, Number.isNaN(copy.heldPlacement) ? PLACEMENT_RESTING : copy.heldPlacement).parts;
    copy.ensurePartFrames(itemParts.length);
    quat.invert(scratchQInv, cq);
    const s = copy.objScale, inv = s !== 0 ? 1 / s : 1;
    for (let i = 0; i < itemParts.length; i++) {
      const p = itemParts[i];
      heldItemPartMatrixInto(scratchPartM, scratchHeld, p.frame, p.scale);
      mat4.decompose(scratchPartM, scratchP, scratchQ, null);
      vec3.sub(scratchD, scratchP, copy.pos);
      vec3.applyQuaternion(scratchL, scratchD, scratchQInv);
      quat.multiply(scratchLQ, scratchQInv, scratchQ);
      copy.setPartFrame(p.partIndex, scratchL[0] * inv, scratchL[1] * inv, scratchL[2] * inv, scratchLQ[0], scratchLQ[1], scratchLQ[2], scratchLQ[3]);
    }
    copy.partFrameStamp = stamp;
    return true;
  }
}
