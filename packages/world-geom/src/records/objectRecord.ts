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
 *   - `liveTranslucency`: the root's own live translucency (the server's value with the floor applied), NaN = none written yet.
 *
 * Per part (indexed by Setup part index; `partCount` slots exist, the arrays may be longer; C1a-2):
 *   - `partLive` Uint8Array: 1 when the slot has a part node on the host's object (a Setup part the host dropped or has not built stays 0 and is never read: a reader
 *     treating it as translucency 0 would see parts that disagree where retail's parts do not).
 *   - `translucencyQ` Int32Array (millionths, CPhysicsPart::curTranslucency), `partHidden` Uint8Array (CPhysicsPart draw_state bit 1: translucency 1, the part has no
 *     draw), `undrawnKids` Uint8Array (1 when a mesh of the part is marked not drawn although the part itself is not hidden), `luminous` and `diffuse` Float32Array
 *     (a PhysicsScript's SetLuminosity / SetDiffusion value, NaN = none written).
 *   - `version`: a counter bumped when a part value or the part set changes (`setPart`, `ensurePart`, `setPartCount`, `touchParts`), so a reader can skip an unchanged record.
 *
 * Writers of the part values (all in the renderer, through `models/ObjectTranslucency.ts` and `models/PartMaterialState.ts`, which find the record by the object's root):
 * a part's translucency (server value, a fade / cloak, a PhysicsScript PartTranslucency or Transparent hook), a part's draw state, a script's luminosity / diffusion, a streamed or
 * degrade-level mesh built after the part state was set, and a rebuilt part node that carries the old one's state. Readers: the acgl2 object feed.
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

  readonly pos = new Float64Array(3);
  /** x, y, z, w. */
  readonly quat = new Float64Array(4);
  objScale = 1;
  cellId = 0;
  drawn = false;
  hidden = false;
  noDegrade = false;
  viewerFadeQ = 0;
  liveTranslucency = RECORD_NONE;

  /** How many parts are live (the Setup's part count). */
  partCount = 0;
  translucencyQ: Int32Array<ArrayBuffer> = new Int32Array(0);
  partLive: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  partHidden: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  undrawnKids: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  luminous: Float32Array<ArrayBuffer> = new Float32Array(0);
  diffuse: Float32Array<ArrayBuffer> = new Float32Array(0);
  /** Bumped by `touchParts` and by `setPartCount` when the part set changes. */
  version = 0;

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
      const uk = new Uint8Array(cap); uk.set(this.undrawnKids.subarray(0, old)); this.undrawnKids = uk;
      const lu = new Float32Array(cap).fill(NaN); lu.set(this.luminous.subarray(0, old)); this.luminous = lu;
      const df = new Float32Array(cap).fill(NaN); df.set(this.diffuse.subarray(0, old)); this.diffuse = df;
    }
    if (n > old) this.resetParts(old, n);
    this.partCount = n;
    this.version++;
  }

  /** A writer changed a part value: readers that cached by `version` look again. */
  touchParts(): void { this.version++; }

  /** Part slot `i` exists on the host's object: the arrays grow to hold it and it is live (read by the feed). Changes `version` only when the slot was not live. */
  ensurePart(i: number): void {
    if (i >= this.partCount) this.setPartCount(i + 1);
    if (this.partLive[i] === 0) { this.partLive[i] = 1; this.version++; }
  }

  /**
   * Write slot `i` whole (it becomes live): the part's translucency in millionths, its draw-state bit, whether one of its meshes is undrawn, and the script's luminosity /
   * diffuse (NaN = none). `version` moves only when a value changed, so a writer may call this on every update. Allocates nothing once the arrays hold the slot.
   */
  setPart(i: number, translucencyQ: number, hidden: boolean, undrawnKids: boolean, luminous: number, diffuse: number): void {
    this.ensurePart(i);
    const h = hidden ? 1 : 0, u = undrawnKids ? 1 : 0;
    const lu = Math.fround(luminous), df = Math.fround(diffuse);
    const sameL = lu === this.luminous[i] || (lu !== lu && this.luminous[i] !== this.luminous[i]);
    const sameD = df === this.diffuse[i] || (df !== df && this.diffuse[i] !== this.diffuse[i]);
    if (this.translucencyQ[i] === translucencyQ && this.partHidden[i] === h && this.undrawnKids[i] === u && sameL && sameD) return;
    this.translucencyQ[i] = translucencyQ; this.partHidden[i] = h; this.undrawnKids[i] = u;
    this.luminous[i] = lu; this.diffuse[i] = df;
    this.version++;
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
    this.undrawnKids.fill(0, from, to);
    this.luminous.fill(NaN, from, to);
    this.diffuse.fill(NaN, from, to);
  }

  /** Back to the state of a new record (the part arrays keep their capacity). */
  reset(): void {
    this.guid = 0;
    this.pos.fill(0);
    this.quat.fill(0); this.quat[3] = 1;
    this.objScale = 1; this.cellId = 0;
    this.drawn = false; this.hidden = false; this.noDegrade = false;
    this.viewerFadeQ = 0; this.liveTranslucency = RECORD_NONE;
    this.resetParts(0, this.partCount);
    this.partCount = 0;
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
