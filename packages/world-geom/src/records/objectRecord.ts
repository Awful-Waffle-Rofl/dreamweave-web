/**
 * Object record (C1a): what acgl2 consumes about each server object and the local player, held as plain numbers and typed arrays in the renderer's Y-up world
 * frame, written in place by the host's game code and read by the object feed. Three-free: this file imports nothing (see ./README.md).
 *
 * One {@link ObjectRecord} per object, keyed by guid in an {@link ObjectRecordStore}, plus one self record for the local player (it has no guid in the store:
 * it is never a key of the guid map). A record is created once (`acquire`), written every frame by whoever owns the field and handed back (`remove`) when the
 * object goes; a handed-back record is reset and reused by the next `acquire`, so object churn does not allocate once the pool is warm.
 *
 * Per object (one set of fields, written in place):
 *   - `pos` f64[3] and `quat` f64[4] (x, y, z, w): the root's place and rotation, Y-up, the pose acgl2 files. No scale in them: `objScale` is separate.
 *   - `objScale`: the ObjScale the layer multiplies into the pose.
 *   - `cellId`: the env cell the object stands in as an int32 (the id's bits), 0 = outdoors. -1 = the host knows the object is indoors but not in which cell.
 *   - `drawn`: the result of the host's visibility rules for the root (cell, offscreen and hide rules); acgl2 files the object only while it is true.
 *   - `hidden`: the object's PhysicsState Hidden bit as the host last wrote it. `noDegrade`: the object's parts never degrade (the local player's own model).
 *   - `viewerFadeQ`: the camera's viewer fade on the root in millionths (0 = none, 1_000_000 = fully faded), an integer so the feed can compare it unboxed.
 *   - `liveTranslucency`: the root's own live translucency (the server's value with the floor applied), NaN = none written yet. `translucencyOriginal`: the server's Translucency
 *     (CPhysicsObj::translucencyOriginal), the floor every later fade clamps to; 0 until the server sends one.
 *   - `drawnFrame`: the frame number the object feed last accounted for the object in: filed and posed it, or held it unposed as off camera (-1 = never, or since the record was handed back). The feed writes it, `drewRecord` reads it, and the object
 *     census (tools/acgl2-object-census) judges "drawn by acgl2" from it; it replaces the stamp the feed used to write on the three root.
 *
 * Per part (indexed by Setup part index; `partCount` slots exist, the arrays may be longer; C1a-2):
 *   - `partLive` Uint8Array: 1 when the slot has a part node on the host's object (a Setup part the host dropped or has not built stays 0 and is never read: a reader
 *     treating it as translucency 0 would see parts that disagree where retail's parts do not).
 *   - `translucencyQ` Int32Array (millionths, CPhysicsPart::curTranslucency), `partHidden` Uint8Array (CPhysicsPart draw_state bit 1: translucency 1, the part has no
 *     draw), `luminous` and `diffuse` Float32Array
 *     (a PhysicsScript's SetLuminosity / SetDiffusion value, NaN = none written), `uvVelU` / `uvVelV` Float32Array (a TextureVelocity / TextureVelocityPart hook's texture-scroll velocity
 *     in uv units per second, 0 = none; retail `CPhysics::AddGfxVelocity @ 00509b60`, which SETS it).
 *   - `version`: a counter bumped when a part value or the part set changes (`setPart`, `ensurePart`, `setPartCount`, `touchParts`), so a reader can skip an unchanged record.
 *
 * Held copies (C1b-1): a held item is drawn as a copy hung on its holder's part, and the copy has a record of its own (the same class: its part slots are the copy's parts).
 *   - on the copy's record: `heldGuid` (the item's guid), `heldLoc` (the ParentLocation, -1 = none) and `heldPlacement` (the Placement the copy was built with, NaN = none).
 *   - on the HOLDER's record: `held`, the records of the copies hanging on its parts, in the order the host attached them. A copy's record is not in the guid map of a
 *     store: the host takes it from its own pool (`models/HeldRecords.ts`) and hands it back when the copy goes.
 *
 * Writers of the part values (all in the renderer, through `models/ObjectTranslucency.ts` and `models/PartMaterialState.ts`, which find the record by the object's root):
 * a part's translucency (server value, a fade / cloak, a PhysicsScript PartTranslucency or Transparent hook), a part's draw state and a script's luminosity / diffusion. The record
 * is the only place that state lives (C1b-3f-3): a slot outlives its part node, so a streamed or rebuilt node needs no carry. Readers: the acgl2 object feed.
 */

/** The marker for "no value" in the float fields (`liveTranslucency`, `luminous`, `diffuse`). */
export const RECORD_NONE = NaN;

/** One millionth-scaled integer for a whole value (1.0). */
export const RECORD_Q_ONE = 1000000;

export class ObjectRecord {
  /** The guid the record was acquired for (0 for the self record and for a pooled record). */
  guid = 0;
  /** Whether this is the local player's record (set once by the store; `reset` keeps it). */
  self = false;
  /** Bumped by every `reset`: a holder of the record (an emitter riding it) compares it to know the record went back to the pool and may be another object's now. */
  epoch = 0;

  readonly pos = new Float64Array(3);
  /** x, y, z, w. */
  readonly quat = new Float64Array(4);
  objScale = 1;
  cellId = 0;
  /**
   * The host's flags of the cell the object stands in, for the particle emitters that ride it (effects/RecordEmitterFrame): `inCell` the object is in an env cell (its particles draw under
   * the indoor light set; false = a land cell, whose 2-D viewer distance degrades it), `emitterCell` the cell its emitters are judged by (0 = none: a projectile's is stale in flight).
   */
  inCell = false;
  emitterCell = 0;
  /** The env cell (full id, 0 none) a cell stab's script anchor belongs to: the indoor view draws that cell's emitters in the pass the cell draws in. A server object uses `emitterCell`; this is left 0 there, so the judge of `emitterCell` never sees an anchor. */
  passCell = 0;
  /**
   * The host's build of this object produced drawable parts (a Setup that resolved with at least one part): what "the object has a mesh" meant to every reader before the record
   * existed without one. False for an object that has a Setup id but whose build gave nothing (zero parts, a dat miss, a throw) - the record exists, the object is not in the
   * world's collision, missile flight or body sync, as it was not when the mesh was the test.
   */
  geometry = false;
  drawn = false;
  hidden = false;
  noDegrade = false;
  viewerFadeQ = 0;
  liveTranslucency = RECORD_NONE;
  translucencyOriginal = 0;
  /** The frame number the object feed last posed this object in (-1 = never): the feed's drawn-frame stamp, kept on the record instead of on a three root. */
  drawnFrame = -1;

  /** A held copy's record: the item's guid (0 on any other record), the ParentLocation it hangs at (-1 = none) and the Placement it was built with (NaN = none). */
  heldGuid = 0;
  heldLoc = -1;
  heldPlacement = NaN;
  /** The records of the held copies hanging on this object's parts (C1b-1). Filled and emptied by the host (`models/HeldRecords.ts`); `reset` empties it. */
  readonly held: ObjectRecord[] = [];

  /** How many parts are live (the Setup's part count). */
  partCount = 0;
  translucencyQ: Int32Array<ArrayBuffer> = new Int32Array(0);
  partLive: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  partHidden: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  luminous: Float32Array<ArrayBuffer> = new Float32Array(0);
  diffuse: Float32Array<ArrayBuffer> = new Float32Array(0);
  /** Per Setup part: the texture-scroll velocity (uv units per second) a TextureVelocity / TextureVelocityPart hook set; 0, 0 = none. Sized by `setPartUvVelocity`, not by `partCount`. */
  uvVelU: Float32Array<ArrayBuffer> = new Float32Array(0);
  uvVelV: Float32Array<ArrayBuffer> = new Float32Array(0);
  /** The velocity a TextureVelocity (whole object) hook last SET: a part slot the arrays do not reach (a part built after the hook) reads it. */
  uvAllU = 0;
  uvAllV = 0;
  /** Bumped by `touchParts` and by `setPartCount` when the part set changes. */
  version = 0;

  /**
   * Part frames (C5b): each part's frame LOCAL to the object root (the root's Setup space, Y-up, before ObjScale), the animation frame this host step posed it at, or its rest
   * placement. `partPos` (3 per slot) and `partQuat` (x, y, z, w per slot) hold them; `partFrameSet` is 1 for a slot the host has written. Written only for an object some
   * consumer wants (`wantPartFrames` > 0: an emitter rides one of its parts), by the host's animation step; `partFrameStamp` is that step's counter (0 = never written).
   * `partWorldFrameInto` composes a slot with the root's pose, so a reader never lags the root.
   */
  wantPartFrames = 0;
  partFrameStamp = 0;
  partPos: Float64Array<ArrayBuffer> = new Float64Array(0);
  partQuat: Float64Array<ArrayBuffer> = new Float64Array(0);
  partFrameSet: Uint8Array<ArrayBuffer> = new Uint8Array(0);

  constructor() { this.quat[3] = 1; }

  /**
   * Set the number of live parts. Growing past the arrays' capacity reallocates them (doubling, so a model that grows part by part allocates log n times); shrinking
   * or growing within the capacity allocates nothing. Every slot that becomes live is reset to its default (translucency 0, drawn, luminous and diffuse none), so a
   * reused slot never carries a previous object's value. A change of count bumps `version`.
   */
  setPartCount(n: number): void {
    if (n < 0 || !Number.isInteger(n)) throw new RangeError('part count must be a non-negative integer');
    const old = this.partCount;
    if (n === old) return;
    if (n > this.translucencyQ.length) {
      const cap = Math.max(n, this.translucencyQ.length * 2, 8);
      const tq = new Int32Array(cap); tq.set(this.translucencyQ.subarray(0, old)); this.translucencyQ = tq;
      const pl = new Uint8Array(cap); pl.set(this.partLive.subarray(0, old)); this.partLive = pl;
      const ph = new Uint8Array(cap); ph.set(this.partHidden.subarray(0, old)); this.partHidden = ph;
      const lu = new Float32Array(cap).fill(NaN); lu.set(this.luminous.subarray(0, old)); this.luminous = lu;
      const df = new Float32Array(cap).fill(NaN); df.set(this.diffuse.subarray(0, old)); this.diffuse = df;
    }
    if (n > old) this.resetParts(old, n);
    this.partCount = n;
    this.version++;
  }

  /** The part-frame arrays hold slots `0..n-1` (doubling; slots that are new read as unwritten). Allocates only when `n` passes the capacity. */
  ensurePartFrames(n: number): void {
    const cap = this.partFrameSet.length;
    if (n <= cap) return;
    const c = Math.max(n, cap * 2, 8);
    const pp = new Float64Array(c * 3); pp.set(this.partPos); this.partPos = pp;
    const pq = new Float64Array(c * 4); pq.set(this.partQuat); this.partQuat = pq;
    const fs = new Uint8Array(c); fs.set(this.partFrameSet); this.partFrameSet = fs;
  }

  /** Write part `i`'s local frame (Y-up: position, then the orientation x, y, z, w). Allocates nothing once the slot exists. */
  setPartFrame(i: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number): void {
    const p = i * 3, q = i * 4, a = this.partPos, b = this.partQuat;
    a[p] = px; a[p + 1] = py; a[p + 2] = pz;
    b[q] = qx; b[q + 1] = qy; b[q + 2] = qz; b[q + 3] = qw;
    this.partFrameSet[i] = 1;
  }

  /**
   * Part `i`'s frame in world space, into `outPos` (x, y, z) and `outQuat` (x, y, z, w): the root's pose composed with the part's local frame (position
   * `pos + quat * (objScale * local)`, orientation `quat * local`), the transform three's `matrixWorld.decompose` gave the part node. An unwritten slot (or one past the
   * arrays) answers the ROOT's own frame, false. Allocates nothing.
   */
  partWorldFrameInto(i: number, outPos: { x: number; y: number; z: number }, outQuat: { x: number; y: number; z: number; w: number }): boolean {
    const rp = this.pos, rq = this.quat;
    const qx = rq[0], qy = rq[1], qz = rq[2], qw = rq[3];
    if (!(i >= 0 && i < this.partFrameSet.length) || this.partFrameSet[i] === 0) {
      outPos.x = rp[0]; outPos.y = rp[1]; outPos.z = rp[2];
      outQuat.x = qx; outQuat.y = qy; outQuat.z = qz; outQuat.w = qw;
      return false;
    }
    const s = this.objScale, lp = this.partPos, lq = this.partQuat, p = i * 3, q = i * 4;
    const vx = lp[p] * s, vy = lp[p + 1] * s, vz = lp[p + 2] * s;
    // v' = q * v * q^-1 (the same expansion as three's Vector3.applyQuaternion)
    const ix = qw * vx + qy * vz - qz * vy, iy = qw * vy + qz * vx - qx * vz, iz = qw * vz + qx * vy - qy * vx, iw = -qx * vx - qy * vy - qz * vz;
    outPos.x = ix * qw + iw * -qx + iy * -qz - iz * -qy + rp[0];
    outPos.y = iy * qw + iw * -qy + iz * -qx - ix * -qz + rp[1];
    outPos.z = iz * qw + iw * -qz + ix * -qy - iy * -qx + rp[2];
    // q * lq (three's Quaternion.multiplyQuaternions)
    const bx = lq[q], by = lq[q + 1], bz = lq[q + 2], bw = lq[q + 3];
    outQuat.x = qx * bw + qw * bx + qy * bz - qz * by;
    outQuat.y = qy * bw + qw * by + qz * bx - qx * bz;
    outQuat.z = qz * bw + qw * bz + qx * by - qy * bx;
    outQuat.w = qw * bw - qx * bx - qy * by - qz * bz;
    return true;
  }

  /** A writer changed a part value: readers that cached by `version` look again. */
  touchParts(): void { this.version++; }

  /** Part slot `i` exists on the host's object: the arrays grow to hold it and it is live (read by the feed). Changes `version` only when the slot was not live. */
  ensurePart(i: number): void {
    if (i >= this.partCount) this.setPartCount(i + 1);
    if (this.partLive[i] === 0) { this.partLive[i] = 1; this.version++; }
  }

  /**
   * Write slot `i` whole (it becomes live): the part's translucency in millionths, its draw-state bit, and the script's luminosity /
   * diffuse (NaN = none). `version` moves only when a value changed, so a writer may call this on every update. Allocates nothing once the arrays hold the slot.
   */
  setPart(i: number, translucencyQ: number, hidden: boolean, luminous: number, diffuse: number): void {
    this.ensurePart(i);
    const h = hidden ? 1 : 0;
    const lu = Math.fround(luminous), df = Math.fround(diffuse);
    const sameL = lu === this.luminous[i] || (lu !== lu && this.luminous[i] !== this.luminous[i]);
    const sameD = df === this.diffuse[i] || (df !== df && this.diffuse[i] !== this.diffuse[i]);
    if (this.translucencyQ[i] === translucencyQ && this.partHidden[i] === h && sameL && sameD) return;
    this.translucencyQ[i] = translucencyQ; this.partHidden[i] = h;
    this.luminous[i] = lu; this.diffuse[i] = df;
    this.version++;
  }

  /**
   * Set part `i`'s texture-scroll velocity (uv units per second; 0, 0 = none): what a TextureVelocity hook says for the whole object (every part) or a TextureVelocityPart hook for one
   * (`CPhysics::AddGfxVelocity @ 00509b60` SETS it, never adds). A velocity belongs to the Setup part, not to a built part node: it outlives `clearParts` and a rebuilt mesh (the
   * physics system keeps it by GfxObj in retail), so these arrays are sized by the writes, not by `partCount`, and only `reset` clears them. `version` moves only when the value changed.
   * Allocates only when `i` passes the arrays' capacity.
   */
  setPartUvVelocity(i: number, u: number, v: number): void {
    if (i < 0 || !Number.isInteger(i)) throw new RangeError('part index must be a non-negative integer');
    const fu = Math.fround(u), fv = Math.fround(v);
    if (i >= this.uvVelU.length) {
      if (fu === this.uvAllU && fv === this.uvAllV) return; // the slot already reads this (the whole-object value)
      const old = this.uvVelU.length, cap = Math.max(i + 1, old * 2, 8);
      const vu = new Float32Array(cap); vu.set(this.uvVelU); vu.fill(this.uvAllU, old); this.uvVelU = vu;
      const vv = new Float32Array(cap); vv.set(this.uvVelV); vv.fill(this.uvAllV, old); this.uvVelV = vv;
    }
    if (this.uvVelU[i] === fu && this.uvVelV[i] === fv) return;
    this.uvVelU[i] = fu; this.uvVelV[i] = fv;
    this.version++;
  }

  /**
   * Set EVERY part's texture-scroll velocity (a TextureVelocity hook: `CPartArray::SetTextureVelocityInternal @ 00518cb0` SETS it on each part): the slots written so far and any part
   * built later. `version` moves only when something changed.
   */
  setUvVelocityAll(u: number, v: number): void {
    const fu = Math.fround(u), fv = Math.fround(v);
    let changed = fu !== this.uvAllU || fv !== this.uvAllV;
    for (let i = 0; i < this.uvVelU.length && !changed; i++) if (this.uvVelU[i] !== fu || this.uvVelV[i] !== fv) changed = true;
    if (!changed) return;
    this.uvAllU = fu; this.uvAllV = fv;
    this.uvVelU.fill(fu); this.uvVelV.fill(fv);
    this.version++;
  }

  /**
   * The host filed the object's parts again (a build, a transplant): exactly `indices` are live afterwards. A slot that stays keeps its values (they are the part's, not the node's:
   * retail swaps only the part's GfxObj, CPartArray::SetPart @ 00518580); a slot that is not in the list goes back to the defaults, and the count follows the highest index.
   * Allocates (a rebuild, not a frame).
   */
  setLiveParts(indices: readonly number[]): void {
    let n = 0;
    for (const i of indices) if (i + 1 > n) n = i + 1;
    const keep = new Uint8Array(Math.max(n, this.partCount));
    for (const i of indices) keep[i] = 1;
    if (keep.length > this.partCount) this.setPartCount(keep.length);
    for (let i = 0; i < keep.length; i++) {
      if (keep[i] !== 0) { if (this.partLive[i] === 0) { this.partLive[i] = 1; this.version++; } }
      else if (this.partLive[i] !== 0 || this.translucencyQ[i] !== 0 || this.partHidden[i] !== 0 || this.luminous[i] === this.luminous[i] || this.diffuse[i] === this.diffuse[i]) {
        this.translucencyQ[i] = 0; this.partLive[i] = 0; this.partHidden[i] = 0; this.luminous[i] = NaN; this.diffuse[i] = NaN; this.version++;
      }
    }
    if (n < this.partCount) { this.partCount = n; this.version++; }
  }

  /** The host rebuilt the object's parts: every slot goes (the arrays keep their capacity) and the writers refill what exists. */
  clearParts(): void {
    this.resetParts(0, this.partCount);
    this.partCount = 0;
    this.version++;
  }

  private resetParts(from: number, to: number): void {
    this.translucencyQ.fill(0, from, to);
    this.partLive.fill(0, from, to);
    this.partHidden.fill(0, from, to);
    this.luminous.fill(NaN, from, to);
    this.diffuse.fill(NaN, from, to);
  }

  /** Back to the state of a new record (the part arrays keep their capacity). */
  reset(): void {
    this.epoch++;
    this.guid = 0;
    this.pos.fill(0);
    this.quat.fill(0); this.quat[3] = 1;
    this.objScale = 1; this.cellId = 0; this.inCell = false; this.emitterCell = 0; this.passCell = 0;
    this.geometry = false; this.drawn = false; this.hidden = false; this.noDegrade = false;
    this.viewerFadeQ = 0; this.liveTranslucency = RECORD_NONE; this.translucencyOriginal = 0; this.drawnFrame = -1;
    this.heldGuid = 0; this.heldLoc = -1; this.heldPlacement = NaN; this.held.length = 0;
    this.resetParts(0, this.partCount);
    this.partCount = 0;
    this.wantPartFrames = 0; this.partFrameStamp = 0; this.partFrameSet.fill(0);
    this.uvVelU.fill(0); this.uvVelV.fill(0); this.uvAllU = 0; this.uvAllV = 0;
    this.version++;
  }
}

/** The records of every server object by guid, plus the local player's. */
export class ObjectRecordStore {
  /** The local player's record: always present, `self` true, never a key of the guid map. */
  readonly self: ObjectRecord;
  private readonly byGuid = new Map<number, ObjectRecord>();
  private readonly pool: ObjectRecord[] = [];

  constructor() {
    this.self = new ObjectRecord();
    this.self.self = true;
  }

  get size(): number { return this.byGuid.size; }

  get(guid: number): ObjectRecord | undefined { return this.byGuid.get(guid); }

  has(guid: number): boolean { return this.byGuid.has(guid); }

  /** The record for `guid`, made (from the pool when it holds one) if there is none. The same object comes back until `remove`. */
  acquire(guid: number): ObjectRecord {
    let r = this.byGuid.get(guid);
    if (r !== undefined) return r;
    r = this.pool.pop() ?? new ObjectRecord();
    r.guid = guid;
    this.byGuid.set(guid, r);
    return r;
  }

  /** Hand the record back: it is reset and kept for the next `acquire`. False when there was none. Whoever held it must drop its reference. */
  remove(guid: number): boolean {
    const r = this.byGuid.get(guid);
    if (r === undefined) return false;
    this.byGuid.delete(guid);
    r.reset();
    this.pool.push(r);
    return true;
  }

  /** Every record, in insertion order. Member callbacks, so a frame walk allocates nothing. Do not `remove` from inside the callback. */
  forEach(fn: (rec: ObjectRecord, guid: number) => void): void { this.byGuid.forEach(fn); }

  /**
   * Drop every guid record (the self record is reset too). Only safe once every holder (a `ServerObject.record`, a feed's per-object state) has dropped its reference:
   * the records go back to the pool and are handed out again by the next `acquire`, so a stale reference would then read another object's state.
   */
  clear(): void {
    this.byGuid.forEach((r) => { r.reset(); this.pool.push(r); });
    this.byGuid.clear();
    this.self.reset();
  }
}
