/**
 * DreamWeave perf (rule 2 of the doorway occlusion candidate; design:
 * docs/superpowers/specs/2026-12-06-doorway-occlusion-design.md): a doorway the camera cannot see opens nothing.
 *
 * A doorway's PORTAL PUNCH draws a mark pass (PortalPunch.ts portalPunchMarkMaterial) right after the terrain: it sets the
 * stencil bit where the doorway polygon is in front of the terrain, no colour and no depth write. Wrapping that one draw in an
 * occlusion query (ANY_SAMPLES_PASSED_CONSERVATIVE) costs no extra draw and answers "does any sample of the doorway survive the
 * terrain": zero means the doorway is wholly behind terrain (or off screen), so nothing the punch would mark exists, the erase
 * pass has nothing to erase, and every cell wall, furniture mesh and object part held to the punch draws on no pixel.
 * `?doorwayquery=proxy` adds a LATE proxy (the doorway polygon redrawn after the opaque world, colour and depth writes off, in a
 * query of its own) that also catches a doorway hidden behind a building or a fence; it costs one draw per candidate doorway.
 *
 * THE RULE IS "UNKNOWN MEANS OPEN". A result is one or more frames late, so a hide is a claim about a view that is gone. Every way the
 * evidence can be missing, stale or about another view leaves the doorway OPEN (more drawn than needed, never less):
 *  - Hysteresis: HIDDEN only after HIDE_AFTER_ZEROS zero results in a row, REOPENED on the first nonzero one.
 *  - Pose: each query is stamped with the camera pose it was issued at. A zero counts only while the camera is within EVIDENCE_METRES and
 *    EVIDENCE_DEGREES of that pose (a zero about a view the camera has left clears the doorway instead), and a hidden doorway reopens when the
 *    camera leaves the pose of its latest zero.
 *  - A gap: a doorway not expected to draw for one or more updates (off screen, seen from behind) forgets its state, and every result issued
 *    before the gap is dropped (F1).
 *  - Silence: a doorway with no answer for MAX_AGE_FRAMES updates reopens (F3); when nothing at all ever answers, a watchdog switches the
 *    manager off for the session.
 *  - Undrawn: a mark mesh three did not draw is "unknown", not zero (F7).
 *  - A camera cut (a teleport, a jump over CUT_METRES, a turn over CUT_DEGREES between two updates), a resize, a pixel-ratio or projection
 *    change, a preset change, a suspension and the cull standing down all bump the epoch: every state clears and the results in flight are
 *    dropped (F4, F8). Results older than MAX_AGE_FRAMES are dropped. Only draws by the main camera count.
 *  - Another tool's occlusion query: ANGLE may treat ANY_SAMPLES_PASSED and ..._CONSERVATIVE as one slot, so the manager checks both targets
 *    before it begins and confirms its query became current after (F6); a query that did not begin is never counted.
 *
 * Suspension (another tool needs the occlusion-query slot): while suspended no query is issued and no result is read, and entering or leaving
 * the suspension RESETS every state (a live hide is never frozen across it; a DRY rule keeps its states through entry so the census's tags survive, `freezeOnSuspend`). Explicit through `setSuspended` (`?doorwayquerysuspend=1`,
 * acDebug.setDoorwayQuerySuspend), and automatic while the renderer's `renderBufferDirect` is not the function it was when the first
 * query was issued: tools/visibility-census.ts wraps every draw in its own `ANY_SAMPLES_PASSED` query.
 */
import * as THREE from 'three';
import { perfSwitchExplicitOn } from '../perf/perfSwitch.js';

/** Zero results in a row before a doorway counts as hidden. */
export const HIDE_AFTER_ZEROS = 2;
/** Queries per mesh in flight at once (a result is read a frame or more after its draw). */
const RING = 3;
/** A result older than this many updates is dropped (the view it answers is gone). */
export const MAX_AGE_FRAMES = 6;
/** A camera move of at least this many metres between two updates is a cut. */
export const CUT_METRES = 3;
/** A camera turn of at least this many degrees between two updates is a cut (a fast mouse turn included). */
export const CUT_DEGREES = 25;
/** A zero counts only while the camera is within this many metres of the pose its query was issued at (and of the pose of a hidden doorway's latest zero). */
export const EVIDENCE_METRES = 0.5;
/** ... and within this many degrees of its view direction. */
export const EVIDENCE_DEGREES = 3;
/** The watchdog: this many updates with queries issued and not one answer ever read latches the manager off. */
export const WATCHDOG_FRAMES = 60;
export const WATCHDOG_ISSUED = 12;

/** The WebGL2 surface the manager uses (a test passes a fake). */
export interface QueryGL {
  readonly ANY_SAMPLES_PASSED_CONSERVATIVE: number;
  readonly ANY_SAMPLES_PASSED: number;
  readonly QUERY_RESULT_AVAILABLE: number;
  readonly QUERY_RESULT: number;
  readonly CURRENT_QUERY: number;
  createQuery(): unknown;
  deleteQuery(q: unknown): void;
  beginQuery(target: number, q: unknown): void;
  endQuery(target: number): void;
  getQuery(target: number, pname: number): unknown;
  getQueryParameter(q: unknown, pname: number): unknown;
}

/** One doorway's hysteresis state. */
export interface GateQueryState {
  /** Zero results in a row. */
  zeros: number;
  /** Hidden: HIDE_AFTER_ZEROS zero results in a row, and no nonzero result since. */
  hidden: boolean;
  /** The latest sample answer (the query result; -1 when nothing is known). */
  last: number;
}

export function newQueryState(): GateQueryState { return { zeros: 0, hidden: false, last: -1 }; }

/** One result into a doorway's state: a nonzero answer reopens it at once, `hideAfter` zeros in a row hide it. */
export function applyQueryResult(s: GateQueryState, samples: number, hideAfter = HIDE_AFTER_ZEROS): void {
  s.last = samples;
  if (samples > 0) { s.zeros = 0; s.hidden = false; return; }
  s.zeros++;
  if (s.zeros >= hideAfter) s.hidden = true;
}

/** Nothing is known about this doorway: open, no zeros counted. */
function forgetState(s: GateQueryState): void { s.zeros = 0; s.hidden = false; s.last = -1; }

/** Whether the camera moved or turned enough between two updates to count as a cut. */
export function cameraCut(prevPos: THREE.Vector3, prevDir: THREE.Vector3, pos: THREE.Vector3, dir: THREE.Vector3,
  metres = CUT_METRES, degrees = CUT_DEGREES): boolean {
  if (prevPos.distanceTo(pos) >= metres) return true;
  const c = Math.max(-1, Math.min(1, prevDir.dot(dir)));
  return Math.acos(c) * (180 / Math.PI) >= degrees;
}

/** A camera pose: position (0..2) and unit view direction (3..5). */
type Pose = [number, number, number, number, number, number];
const newPose = (): Pose => [0, 0, 0, 0, 0, -1];
/** Whether two poses are within the evidence tolerance (EVIDENCE_METRES, EVIDENCE_DEGREES). */
export function poseNear(a: ReadonlyArray<number>, b: ReadonlyArray<number>, metres = EVIDENCE_METRES, degrees = EVIDENCE_DEGREES): boolean {
  const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
  if (dx * dx + dy * dy + dz * dz > metres * metres) return false;
  const c = a[3] * b[3] + a[4] * b[4] + a[5] * b[5];
  // Unit directions: the angle is acos(c). Compare cosines, no trig.
  return c >= Math.cos((degrees * Math.PI) / 180) - 1e-12;
}

interface InFlight { q: unknown; frame: number; epoch: number; pose: Pose }
interface Slot {
  key: object;
  mesh: THREE.Mesh;
  state: GateQueryState;
  ring: unknown[];
  inflight: InFlight[];
  /** The update number whose render drew this mesh with the main camera (a draw's hook runs between update N and the next). */
  drawnFrame: number;
  /** The update that noted this slot as expected to draw (its punch is visible). */
  expectedFrame: number;
  /** The first update of the current unbroken run of notes: results issued before it are about a view the doorway was not in. */
  visibleSince: number;
  /** The latest update at which any result for this slot was read (or the slot was reset): silence past MAX_AGE_FRAMES reopens it. */
  lastAnswerFrame: number;
  /** The issue pose of the latest zero that counted, while hidden. */
  zeroPose: Pose;
  /** Forgotten: its hooks do nothing. */
  dead: boolean;
}

/** Counters for the latest period (the live reports and the tests). */
export interface QueryStats {
  issued: number;
  results: number;
  zeroResults: number;
  /** Updates at which a doorway expected to draw was not drawn by three (unknown, not zero). */
  undrawn: number;
  droppedStale: number;
  droppedEpoch: number;
  /** Results dropped because the doorway was off screen (a gap) between their draw and now. */
  droppedGap: number;
  /** Zeros not counted: the camera had left the pose the query was issued at. */
  droppedMoved: number;
  /** Hidden doorways reopened because the camera left the pose of their latest zero. */
  reopenedMoved: number;
  /** Doorways reopened after MAX_AGE_FRAMES with no answer. */
  expired: number;
  /** Main-camera draws that issued no query because the manager was suspended. */
  suspendedDraws: number;
  /** Draws that got no query: every ring entry in flight, or an earlier query still open. */
  skippedBusy: number;
  /** Draws that got no query: another tool's occlusion query was open, or ours did not become current. */
  skippedForeign: number;
  /** A query left open by a draw that threw, ended at the next update. */
  recoveredOpen: number;
  resets: number;
  /** The watchdog latched the manager off (no answer ever came back). */
  watchdog: boolean;
  /** Result latency in updates (issue update to the update that read it): index i = i updates, the last index = MAX_AGE_FRAMES + 1 or more. */
  latency: number[];
}

const newStats = (): QueryStats => ({
  issued: 0, results: 0, zeroResults: 0, undrawn: 0, droppedStale: 0, droppedEpoch: 0, droppedGap: 0, droppedMoved: 0, reopenedMoved: 0, expired: 0,
  suspendedDraws: 0, skippedBusy: 0, skippedForeign: 0, recoveredOpen: 0, resets: 0, watchdog: false, latency: new Array<number>(MAX_AGE_FRAMES + 2).fill(0),
});

/**
 * Occlusion queries around chosen mesh draws, one hysteresis state per key (a doorway gate). `attach` hooks a mesh, `note`
 * says the mesh is expected to draw this update, `poll` (at the start of the next update) reads what finished.
 */
export class DoorwayQueries {
  readonly stats: QueryStats = newStats();
  hideAfter = HIDE_AFTER_ZEROS;
  private readonly slots = new Map<object, Slot>();
  private readonly hooked = new WeakSet<THREE.Mesh>();
  /** The slot whose hooks currently drive a mesh (a mesh re-attached to another key re-points here). */
  private readonly owner = new WeakMap<THREE.Mesh, Slot>();
  private epoch = 0;
  private frameNo = 0;
  /** The update number whose render drew ANY hooked mesh with the main camera (proof that a render happened between two updates). */
  private anyDrawnFrame = -1;
  /** Queries are issued only while on (the hooks stay installed). */
  private on = false;
  private open: { slot: Slot; q: unknown } | null = null;
  private explicitSuspend = false;
  /** The renderer's `renderBufferDirect` when the first query was issued; a different one means another tool wrapped it. */
  private baselineRbd: unknown = undefined;
  private baselineSet = false;
  private wrapSuspended = false;
  private wasSuspended = false;
  /**
   * Keep the states through a suspension instead of resetting them on entry. For a DRY rule only (the cull sets it): a dry rule hides nothing, and the census that suspends the
   * queries (it needs the occlusion slot) reads the dry tags those states produce, so they must survive its run. A live rule never freezes: a hide carried across a suspension is the stale-hide bug.
   * Leaving a suspension always resets.
   */
  private freeze = false;
  get freezeOnSuspend(): boolean { return this.freeze; }
  /** Going true to false while suspended resets: the states a dry rule kept frozen must not be read by a rule that is now live (nothing polls while suspended, so a hide would never be revised). */
  set freezeOnSuspend(v: boolean) {
    if (this.freeze && !v && this.suspended) this.reset();
    this.freeze = v;
  }
  /** The camera of the current update (the render that follows it uses it). */
  private readonly cam: Pose = newPose();
  /** What the view-dependent evidence was gathered at: drawing buffer size, pixel ratio, projection (x and y scale). NaN = not read yet. */
  private readonly view = { w: NaN, h: NaN, ratio: NaN, p0: NaN, p5: NaN };
  private readonly sizeScratch = new THREE.Vector2();
  /** The update number of the first query ever issued, and the unsuspended updates since: the watchdog counts from the first query, not from when the rule went on (a quiet field first is not silence). */
  private firstIssueSeen = false;
  private framesSinceFirstIssue = 0;
  private answered = 0;
  private latched = false;

  constructor(private readonly gl: QueryGL | null, private readonly mainCamera: () => THREE.Camera | null) {}

  /** Whether the context can run queries at all (false after the watchdog latched the manager off). */
  get supported(): boolean { return this.gl !== null && !this.latched; }

  get currentFrame(): number { return this.frameNo; }

  /** Suspend or resume issuing and reading. Entering or leaving a suspension resets every state. */
  setSuspended(on: boolean): void { this.explicitSuspend = on; this.syncSuspension(); }

  /** Whether the manager is suspended now (explicitly, or because another tool wrapped the renderer's draw call). */
  get suspended(): boolean { return this.explicitSuspend || this.wrapSuspended; }

  private syncSuspension(): void {
    const s = this.suspended;
    if (s === this.wasSuspended) return;
    this.wasSuspended = s;
    if (s && this.freeze) return;
    this.reset();
  }

  /** Switch issuing on or off. Off drops every state (a doorway hidden by an old answer must not stay hidden). */
  setOn(on: boolean): void {
    if (this.on === on) return;
    this.on = on;
    if (!on) {
      this.reset();
      this.baselineSet = false; this.wrapSuspended = false; this.wasSuspended = this.explicitSuspend;
      this.view.w = this.view.h = this.view.ratio = this.view.p0 = this.view.p5 = NaN;
      this.abandonOpen();
    }
  }

  /** A camera cut, a teleport, a resize, or the cull standing down: forget every answer and drop the ones in flight. */
  reset(): void {
    this.epoch++;
    this.stats.resets++;
    for (const s of this.slots.values()) { forgetState(s.state); s.lastAnswerFrame = this.frameNo; s.visibleSince = this.frameNo; }
  }

  stateOf(key: object): GateQueryState | undefined { return this.slots.get(key)?.state; }

  /** Start an update: the draws after it belong to this frame number. A query a draw left open (it threw before its after-hook) is ended here. */
  beginFrame(): void {
    this.frameNo++;
    if (this.open) { this.stats.recoveredOpen++; this.abandonOpen(); }
    if (this.firstIssueSeen && this.on && !this.suspended && !this.latched) this.framesSinceFirstIssue++;
  }

  private abandonOpen(): void {
    const o = this.open;
    if (!o) return;
    this.open = null;
    if (!this.gl) return;
    try { this.gl.endQuery(this.gl.ANY_SAMPLES_PASSED_CONSERVATIVE); } catch { /* nothing to end */ }
    try { this.gl.deleteQuery(o.q); } catch { /* gone */ }
  }

  /** The camera of this update (its position and view direction): the evidence of the queries the render issues is about it. */
  setCamera(pos: { x: number; y: number; z: number }, dir: { x: number; y: number; z: number }): void {
    const c = this.cam;
    c[0] = pos.x; c[1] = pos.y; c[2] = pos.z; c[3] = dir.x; c[4] = dir.y; c[5] = dir.z;
  }

  /** The projection's x and y scale of this update (a field-of-view or aspect change makes every answer about another view). */
  noteProjection(p0: number, p5: number): void {
    const v = this.view;
    const changed = (Number.isFinite(v.p0) && Math.abs(v.p0 - p0) > 1e-9) || (Number.isFinite(v.p5) && Math.abs(v.p5 - p5) > 1e-9);
    v.p0 = p0; v.p5 = p5;
    if (changed) this.reset();
  }

  /** Hook `mesh`'s draw for `key` (idempotent per key; a mesh driven by another key is re-pointed to this one and the old key forgotten). */
  attach(key: object, mesh: THREE.Mesh): void {
    if (this.slots.has(key)) return;
    const slot: Slot = {
      key, mesh, state: newQueryState(), ring: [], inflight: [], drawnFrame: -1, expectedFrame: -1, visibleSince: this.frameNo, lastAnswerFrame: this.frameNo,
      zeroPose: newPose(), dead: false,
    };
    this.slots.set(key, slot);
    const old = this.owner.get(mesh);
    if (old && old.key !== key) this.forget(old.key);
    this.owner.set(mesh, slot);
    if (this.hooked.has(mesh)) return;
    this.hooked.add(mesh);
    const ownBefore = Object.prototype.hasOwnProperty.call(mesh, 'onBeforeRender') ? mesh.onBeforeRender : null;
    const ownAfter = Object.prototype.hasOwnProperty.call(mesh, 'onAfterRender') ? mesh.onAfterRender : null;
    const self = this;
    mesh.onBeforeRender = function (this: THREE.Object3D, ...a: Parameters<THREE.Object3D['onBeforeRender']>) {
      const sl = self.owner.get(mesh);
      if (sl) self.beforeDraw(sl, a[2], a[0]);
      if (ownBefore) ownBefore.apply(this, a);
    };
    mesh.onAfterRender = function (this: THREE.Object3D, ...a: Parameters<THREE.Object3D['onAfterRender']>) {
      const sl = self.owner.get(mesh);
      if (sl) self.afterDraw(sl);
      if (ownAfter) ownAfter.apply(this, a);
    };
  }

  /**
   * The mesh of `key` is expected to draw in this update's render (its punch is visible). A gap of one or more updates without a note means
   * the doorway was off screen: what was known about it is unknown now, and the results issued before the gap are about a view it was not in.
   */
  note(key: object): void {
    const s = this.slots.get(key);
    if (!s) return;
    if (s.expectedFrame < this.frameNo - 1) { forgetState(s.state); s.visibleSince = this.frameNo; s.lastAnswerFrame = this.frameNo; }
    s.expectedFrame = this.frameNo;
  }

  /** Forget a key (its gate left the registry): its queries are freed and its hooks stop. */
  forget(key: object): void {
    const s = this.slots.get(key);
    if (!s) return;
    s.dead = true;
    if (this.open?.slot === s) this.abandonOpen();
    this.freeSlot(s);
    this.slots.delete(key);
    if (this.owner.get(s.mesh) === s) this.owner.delete(s.mesh);
  }

  /** Keys the manager tracks (the cull forgets the ones that left the registry). */
  keys(): IterableIterator<object> { return this.slots.keys(); }

  get keyCount(): number { return this.slots.size; }

  private freeSlot(s: Slot): void {
    if (!this.gl) return;
    for (const f of s.inflight) this.gl.deleteQuery(f.q);
    for (const q of s.ring) this.gl.deleteQuery(q);
    s.inflight.length = 0; s.ring.length = 0;
  }

  /** The renderer's own view of the frame (drawing buffer size and pixel ratio): a change makes every answer about another sample grid. */
  private checkRenderer(renderer: unknown): void {
    const r = renderer as { getDrawingBufferSize?: (t: THREE.Vector2) => THREE.Vector2; getPixelRatio?: () => number } | null | undefined;
    if (!r) return;
    const v = this.view;
    let changed = false;
    if (typeof r.getDrawingBufferSize === 'function') {
      const sz = r.getDrawingBufferSize(this.sizeScratch);
      if ((Number.isFinite(v.w) && (v.w !== sz.x || v.h !== sz.y))) changed = true;
      v.w = sz.x; v.h = sz.y;
    }
    if (typeof r.getPixelRatio === 'function') {
      const pr = r.getPixelRatio();
      if (Number.isFinite(v.ratio) && v.ratio !== pr) changed = true;
      v.ratio = pr;
    }
    if (changed) this.reset();
  }

  private beforeDraw(slot: Slot, camera: unknown, renderer: unknown): void {
    if (!this.on || this.latched || slot.dead || !this.gl || camera !== this.mainCamera()) return;
    const rbd = (renderer as { renderBufferDirect?: unknown } | null | undefined)?.renderBufferDirect;
    if (!this.baselineSet) { this.baselineSet = true; this.baselineRbd = rbd; }
    this.wrapSuspended = rbd !== this.baselineRbd;
    this.syncSuspension();
    if (this.explicitSuspend || this.wrapSuspended) { this.stats.suspendedDraws++; return; }
    this.checkRenderer(renderer);
    slot.drawnFrame = this.frameNo;
    this.anyDrawnFrame = this.frameNo;
    if (this.open) { this.stats.skippedBusy++; return; }
    if (slot.inflight.length >= RING) { this.stats.skippedBusy++; return; }
    const gl = this.gl;
    let q: unknown = null;
    try {
      // ANGLE may treat the two ANY_SAMPLES_PASSED targets as one occlusion slot: another tool's query on either blocks ours.
      if (gl.getQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, gl.CURRENT_QUERY) || gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY)) { this.stats.skippedForeign++; return; }
      q = slot.ring.pop() ?? gl.createQuery();
      gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, q);
      // A begin that failed sets a GL error and does not throw: it counts only if the query is now the current one.
      if (gl.getQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, gl.CURRENT_QUERY) !== q) { slot.ring.push(q); this.stats.skippedForeign++; return; }
      this.open = { slot, q };
      this.openPose = this.cam.slice() as Pose;
    } catch {
      this.open = null;
      if (q !== null) slot.ring.push(q);
      this.stats.skippedBusy++;
    }
  }
  private openPose: Pose = newPose();

  private afterDraw(slot: Slot): void {
    const o = this.open;
    if (!o || o.slot !== slot || !this.gl) return;
    this.open = null;
    try {
      this.gl.endQuery(this.gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
      slot.inflight.push({ q: o.q, frame: this.frameNo, epoch: this.epoch, pose: this.openPose });
      this.stats.issued++;
      this.firstIssueSeen = true;
    } catch { /* the query is lost with the draw */ }
  }

  /**
   * Read what finished since the last update. Call it right after `beginFrame` (and `setCamera`). A slot noted in the previous update whose mesh
   * three did not draw is unknown (open), never a zero.
   */
  poll(): void {
    if (!this.on || this.latched) return;
    this.syncSuspension();
    if (this.suspended) return;
    const prev = this.frameNo - 1;
    for (const s of this.slots.values()) {
      const onScreenLast = s.expectedFrame === prev;
      if (onScreenLast && s.drawnFrame !== prev && this.anyDrawnFrame === prev) {
        // Expected to draw, and some hooked mesh drew in that interval, but not this one: three's own cull disagreed with the punch's. Unknown.
        this.stats.undrawn++;
        forgetState(s.state);
      }
      if (this.gl) {
        while (s.inflight.length > 0) {
          const f = s.inflight[0];
          if (!this.gl.getQueryParameter(f.q, this.gl.QUERY_RESULT_AVAILABLE)) break;
          s.inflight.shift();
          const samples = Number(this.gl.getQueryParameter(f.q, this.gl.QUERY_RESULT)) > 0 ? 1 : 0;
          s.ring.push(f.q);
          this.answered++;
          s.lastAnswerFrame = this.frameNo;
          const age = this.frameNo - f.frame;
          this.stats.latency[Math.max(0, Math.min(age, MAX_AGE_FRAMES + 1))]++;
          if (f.epoch !== this.epoch) { this.stats.droppedEpoch++; continue; }
          if (age > MAX_AGE_FRAMES) { this.stats.droppedStale++; continue; }
          if (f.frame < s.visibleSince || !onScreenLast) { this.stats.droppedGap++; continue; }
          this.stats.results++;
          if (samples === 0) {
            this.stats.zeroResults++;
            // A zero is evidence about the view it was issued in: with the camera elsewhere it says nothing about this one.
            if (!poseNear(f.pose, this.cam)) { this.stats.droppedMoved++; forgetState(s.state); continue; }
            applyQueryResult(s.state, 0, this.hideAfter);
            if (s.state.hidden) s.zeroPose = f.pose;
          } else applyQueryResult(s.state, 1, this.hideAfter);
        }
      }
      if (s.state.hidden && !poseNear(s.zeroPose, this.cam)) { this.stats.reopenedMoved++; forgetState(s.state); }
      if ((s.state.hidden || s.state.zeros > 0) && this.frameNo - s.lastAnswerFrame > MAX_AGE_FRAMES) { this.stats.expired++; forgetState(s.state); }
    }
    if (!this.latched && this.framesSinceFirstIssue >= WATCHDOG_FRAMES && this.stats.issued >= WATCHDOG_ISSUED && this.answered === 0) {
      this.latched = true;
      this.stats.watchdog = true;
      this.reset();
    }
  }

  dispose(): void {
    this.abandonOpen();
    for (const s of this.slots.values()) { s.dead = true; this.freeSlot(s); }
    this.slots.clear();
  }
}

/** Probe: trials, calls per trial, and the dearest read (microseconds per call, best trial) at which the query rule still pays. */
export const READ_PROBE_TRIALS = 3;
export const READ_PROBE_CALLS = 20;
export const READ_COST_LIMIT_US = 25;

/**
 * Whether reading a query's state is cheap in this browser (Firefox: it is not). Chromium answers `getQueryParameter` from shared memory
 * (about 0.1 us a call); Firefox 162 on Windows makes a synchronous round trip to its graphics process for each one (about 110 us, measured
 * on the real DoorwayQueries class: 2 ms a frame at 10 doorways, 3 ms at 20, 6 ms at 40, against 0 in Edge), while the rule saves about 0.5 ms
 * at the town view. The probe times READ_PROBE_CALLS reads of a fresh, ended query, READ_PROBE_TRIALS times, and keeps the BEST trial, so one
 * late frame or garbage collection cannot turn the rule off. Unknown means on: a throw, or a clock too coarse to see the cost (a hardened
 * Firefox rounds to 100 ms), leaves the rule as it was.
 *
 * Resolution: the best trial is READ_PROBE_CALLS reads read off a clock with some quantum, so the smallest cost per read it can tell is
 * quantum / READ_PROBE_CALLS. Firefox's default clock rounds to 1 ms, which is 50 us per read at 20 calls: under that clock a read below
 * about 30 us is always called cheap, one of 30 to 50 us flips from page load to page load, and one above 50 us is called dear, so the
 * limit is effectively 30 to 50 us there, not READ_COST_LIMIT_US. The measured Firefox read (110 us) is far above that band and Chromium
 * (0.1 us) far below it; a browser inside the band can go either way. More calls per trial would narrow the band but cost a 7-8 ms one-time
 * hitch per 20 calls in Firefox, so the numbers stay. A read of a query ended in the same task is what is timed, which may differ from a
 * finished query's read in a browser other than Firefox and Chromium (unchecked there).
 *
 * Returns null when the probe could not run (no query could be made, another query was open, the context is lost, a call threw): the
 * caller treats that as cheap and must not remember it.
 */
export function probeQueryReadCost(gl: QueryGL, now: () => number = () => performance.now()): boolean | null {
  let q: unknown = null;
  try {
    if ((gl as { isContextLost?: () => boolean }).isContextLost?.() === true) return null;
    // Another tool's occlusion query holds the slot: a begin would only set a GL error. Not between frames today; the manager's own guard.
    if (gl.getQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, gl.CURRENT_QUERY) || gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY)) return null;
    q = gl.createQuery();
    if (q === null || q === undefined) return null;
    gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, q);
    gl.endQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
    let best = Infinity;
    for (let t = 0; t < READ_PROBE_TRIALS; t++) {
      const t0 = now();
      for (let i = 0; i < READ_PROBE_CALLS; i++) gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE);
      best = Math.min(best, now() - t0);
    }
    return (best * 1000) / READ_PROBE_CALLS <= READ_COST_LIMIT_US;
  } catch {
    return null;
  } finally {
    try { if (q !== null && q !== undefined) gl.deleteQuery(q); } catch { /* gone */ }
  }
}

/** probeQueryReadCost with unknown read as cheap (the rule stays as it was). */
export function queryReadsAreCheap(gl: QueryGL, now?: () => number): boolean {
  return probeQueryReadCost(gl, now) ?? true;
}

const readsCheapByContext = new WeakMap<object, boolean>();
/** queryReadsAreCheap, run until it gives an answer, then once per context: a probe that could not run (lost context, no query) is not remembered. */
export function doorwayQueryReadsCheap(gl: QueryGL & object, now?: () => number): boolean {
  const known = readsCheapByContext.get(gl);
  if (known !== undefined) return known;
  const v = probeQueryReadCost(gl, now);
  if (v === null) return true;
  readsCheapByContext.set(gl, v);
  return v;
}

/**
 * Whether the page forces the doorway query rule on whatever the probe says: `acDebug.setDoorwayQuery(true)` (the debug override), or
 * `?doorwayquery=1` where URL overrides are honoured (a dev server, or a VITE_ACJS_URL_OVERRIDES=1 build; a deployed page ignores `=1`,
 * perfSwitch.ts). `=0` is not handled here: it turns the rule off in the cull itself.
 */
export function queryRuleForced(search: string, urlOverrides: boolean, debugOverride: boolean | null): boolean {
  return debugOverride === true || perfSwitchExplicitOn('doorwayquery', search, urlOverrides);
}

/** The manager main.ts holds and what it was built from. */
export interface QueryManagerState {
  queries: DoorwayQueries;
  /** Built with the context (issues and reads queries); false: built with none (a browser where a read is dear), so it does nothing. */
  usesGl: boolean;
}

export interface QueryManagerPick extends QueryManagerState {
  /** A new manager was built this call (the caller applies its suspension and logs). */
  rebuilt: boolean;
  /** The new manager has no context because reading a query is dear here. */
  dear: boolean;
}

/**
 * The decision main.ts makes every world frame, as a pure function: which manager the cull gets.
 *  - Forced (queryRuleForced): a manager with the context, whatever the probe says. A manager that was built without one is replaced.
 *  - Not forced: the context when a read is cheap, none when it is dear. A manager built with the context under a force is replaced by a
 *    context-less one when the force goes away in a browser where a read is dear.
 * Replacing disposes the old manager (its open query ended, its slots freed); the cull attaches its doorways to the new one on its next
 * pass. The probe runs at most once per context (doorwayQueryReadsCheap), so asking every frame is a map lookup.
 */
export function chooseDoorwayQueries(
  current: QueryManagerState | null, gl: QueryGL & object, mainCamera: () => THREE.Camera | null, forced: boolean,
  probe: (gl: QueryGL & object) => boolean = doorwayQueryReadsCheap,
): QueryManagerPick {
  const wantGl = forced || probe(gl);
  if (current && current.usesGl === wantGl) return { ...current, rebuilt: false, dear: false };
  current?.queries.dispose();
  return { queries: new DoorwayQueries(wantGl ? gl : null, mainCamera), usesGl: wantGl, rebuilt: true, dear: !wantGl };
}

/** A preset change (or any change the settings controller announces) re-keys the render path: every doorway answer is about the old one. Returns the unsubscribe function. */
export function wireQueryResets(subscribe: (fn: () => void) => () => void, queries: () => DoorwayQueries | null): () => void {
  return subscribe(() => { queries()?.reset(); });
}

/** The suspension the page asks for: the acDebug override when set, else the page switch. */
export function applyQuerySuspension(queries: DoorwayQueries | null, debugOverride: boolean | null, pageSwitch: boolean): void {
  queries?.setSuspended(debugOverride ?? pageSwitch);
}
