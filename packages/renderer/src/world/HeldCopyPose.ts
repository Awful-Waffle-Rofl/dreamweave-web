import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { mat4 } from '@ac/world-geom/math/index.js';
import { acFrameMatrixInto, heldItemMatrixInto, mul4Into, PLACEMENT_RESTING, resolveSetupParts, type AcFrameVec3, type ResolvedSetupPart, type SetupPartsSource } from '@ac/world-geom';
import { heldCopyInfo, holderRecordOf } from '../models/HeldRecords.js';
import { writePartFrames, type PartFrameLike } from './PartFrameWriter.js';

/**
 * C1b-3d-2: the pose of a held copy, composed from records and the world-geom `heldItemMatrixInto`, with no scene graph. A held copy has an `ObjectRecord` of its own
 * (`models/HeldRecords`), and its emitters and scripts (`effects/RecordEmitterFrame`, `PhysicsScriptPlayer`) follow that record: the root's `pos`, `quat` and `objScale`, and the
 * part frames local to the copy root (`ObjectRecord.partWorldFrameInto`). This module is the one writer of those fields for a copy.
 *
 * The composition is the one acgl2 draws the copy at (`acgl2/world/ServerObjects.poseItem`, the same `heldItemMatrixInto`) and the one the old copy tree gave `matrixWorld`:
 *   holder root (record pose x ObjScale) x holder part frame (the frame the host DREW the holder with this step: its posed animation frames, else the placement frame) x the part's
 *   Setup scale x the holding location's frame x the item's ObjScale, with the chain `holder ObjScale x part scale` divided out of the offset and the scale (retail does not scale a
 *   child by its holder). The copy's part frames are the item's placement frames at the placement the copy was built with.
 *
 * It reads the holder's frames from the host (`HeldPoseHost.baseOf`), never from the holder record's own `partPos`: those are written only for a holder with a part emitter of
 * its own, so a copy composed from them would stand at a stale pose when the holder has none, or when the host holds the holder's pose (anim-LOD freeze, the 30 Hz pose quantum).
 * A copy whose holder is itself a copy (a name collision of the old copy tree; not reachable through the wield handlers) composes from that copy's record and placement frames.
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

interface Resolved { parts: ResolvedSetupPart[]; frames: Array<ResolvedSetupPart['frame'] | undefined> }

const scratchRoot = new Float64Array(16);
const scratchPart = new Float64Array(16);
const scratchWorld = new Float64Array(16);
const scratchHeld = new Float64Array(16);
const scratchScale: [number, number, number] = [1, 1, 1];
const scratchChain: AcFrameVec3 = { x: 1, y: 1, z: 1 };

export class HeldCopyPoses {
  private readonly resolved = new Map<number, Map<number, Resolved>>();

  constructor(private readonly host: HeldPoseHost) {}

  /** The Setup's parts at `placement`, resolved once (and their frames by part index, the shape `writePartFrames` takes). Empty when the Setup does not load. */
  private partsOf(setupId: number, placement: number): Resolved {
    let byPlacement = this.resolved.get(setupId);
    const hit = byPlacement?.get(placement);
    if (hit !== undefined) return hit;
    if (byPlacement === undefined) { byPlacement = new Map(); this.resolved.set(setupId, byPlacement); }
    const r: Resolved = { parts: [], frames: [] };
    try {
      const s = this.host.setupOf(setupId);
      if (s !== null) { r.parts = resolveSetupParts(s, placement); for (const p of r.parts) r.frames[p.partIndex] = p.frame; }
    } catch { r.parts = []; r.frames = []; }
    byPlacement.set(placement, r);
    return r;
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
      if (copy.held.length > 0) this.publish(copy, stamp);
    }
  }

  /**
   * Compose one copy now, whoever wants it (an emitter that has just started, a hook that reads the copy's place): its holder first when that is a copy. True when the copy now has a
   * pose. Allocates nothing.
   */
  publishCopy(copy: ObjectRecord, stamp: number): boolean {
    const holder = holderRecordOf(copy);
    if (holder === undefined) return false;
    if (holder.heldGuid !== 0 && !this.publishCopy(holder, stamp)) return false;
    return this.compose(holder, copy, stamp);
  }

  private wanted(copy: ObjectRecord): boolean {
    if (copy.wantPartFrames > 0) return true;
    for (let i = 0; i < copy.held.length; i++) if (this.wanted(copy.held[i])) return true;
    return false;
  }

  private compose(holder: ObjectRecord, copy: ObjectRecord, stamp: number): boolean {
    const info = heldCopyInfo(copy);
    if (info === undefined) return false;
    let setupId: number, placement: number, frames: ArrayLike<PartFrameLike | null | undefined> | null;
    if (holder.heldGuid !== 0) {
      const h = heldCopyInfo(holder);
      if (h === undefined) return false;
      setupId = h.setupId; placement = Number.isNaN(holder.heldPlacement) ? PLACEMENT_RESTING : holder.heldPlacement; frames = null;
    } else {
      const base = this.host.baseOf(holder);
      if (base === null) return false;
      setupId = base.setupId; placement = base.placement; frames = base.frames;
    }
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
    copy.objScale = info.objScale;

    // The copy's parts: the item's own placement frames, local to the copy root (ObjScale not applied: `partWorldFrameInto` applies it).
    writePartFrames(copy, null, this.partsOf(info.setupId, Number.isNaN(copy.heldPlacement) ? PLACEMENT_RESTING : copy.heldPlacement).frames, stamp);
    return true;
  }
}
