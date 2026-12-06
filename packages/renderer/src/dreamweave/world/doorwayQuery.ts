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
 * A result is a frame or more late. Per doorway: HIDDEN only after HIDE_AFTER_ZEROS zero results in a row, REOPENED on the
 * first nonzero one. A mark mesh three did not draw at all (its bounding sphere is outside the frustum) is a zero without a
 * query, but only when another hooked mesh did draw in that interval (else no render may have happened between the two updates). Every result is stamped with the camera epoch it was issued in: a camera cut (a teleport, a jump over CUT_METRES, a
 * turn over CUT_DEGREES between two updates) bumps the epoch, clears every state, and drops the results still in flight, so no
 * doorway stays hidden across a cut and none is hidden from an answer about a different view. Results older than MAX_AGE_FRAMES
 * are dropped. Only draws by the main camera count (the water mirror's and the shadow passes' draws are not queried).
 */
import * as THREE from 'three';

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

/** The WebGL2 surface the manager uses (a test passes a fake). */
export interface QueryGL {
  readonly ANY_SAMPLES_PASSED_CONSERVATIVE: number;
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
  /** The latest sample answer (the query result; 0 for a mesh three did not draw). */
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

/** Whether the camera moved or turned enough between two updates to count as a cut. */
export function cameraCut(prevPos: THREE.Vector3, prevDir: THREE.Vector3, pos: THREE.Vector3, dir: THREE.Vector3,
  metres = CUT_METRES, degrees = CUT_DEGREES): boolean {
  if (prevPos.distanceTo(pos) >= metres) return true;
  const c = Math.max(-1, Math.min(1, prevDir.dot(dir)));
  return Math.acos(c) * (180 / Math.PI) >= degrees;
}

interface InFlight { q: unknown; frame: number; epoch: number }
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
}

/** Counters for the latest period (the live reports and the tests). */
export interface QueryStats {
  issued: number;
  results: number;
  zeroResults: number;
  /** Zero answers for a mesh three never drew. */
  undrawn: number;
  droppedStale: number;
  droppedEpoch: number;
  /** Draws that got no query: every ring entry in flight, or another query already open. */
  skippedBusy: number;
  resets: number;
}

/**
 * Occlusion queries around chosen mesh draws, one hysteresis state per key (a doorway gate). `attach` hooks a mesh, `note`
 * says the mesh is expected to draw this update, `poll` (at the start of the next update) reads what finished.
 */
export class DoorwayQueries {
  readonly stats: QueryStats = { issued: 0, results: 0, zeroResults: 0, undrawn: 0, droppedStale: 0, droppedEpoch: 0, skippedBusy: 0, resets: 0 };
  hideAfter = HIDE_AFTER_ZEROS;
  private readonly slots = new Map<object, Slot>();
  private readonly hooked = new WeakSet<THREE.Mesh>();
  private epoch = 0;
  private frameNo = 0;
  /** The update number whose render drew ANY hooked mesh with the main camera (proof that a render happened between two updates). */
  private anyDrawnFrame = -1;
  /** Queries are issued only while on (the hooks stay installed). */
  private on = false;
  private open: { slot: Slot; q: unknown } | null = null;

  constructor(private readonly gl: QueryGL | null, private readonly mainCamera: () => THREE.Camera | null) {}

  /** Whether the context can run queries at all. */
  get supported(): boolean { return this.gl !== null; }

  get currentFrame(): number { return this.frameNo; }

  /** Switch issuing on or off. Off drops every state (a doorway hidden by an old answer must not stay hidden). */
  setOn(on: boolean): void {
    if (this.on === on) return;
    this.on = on;
    if (!on) this.reset();
  }

  /** A camera cut, a teleport, or the cull standing down: forget every answer and drop the ones in flight. */
  reset(): void {
    this.epoch++;
    this.stats.resets++;
    for (const s of this.slots.values()) { s.state.zeros = 0; s.state.hidden = false; s.state.last = -1; }
  }

  stateOf(key: object): GateQueryState | undefined { return this.slots.get(key)?.state; }

  /** Start an update: the draws after it belong to this frame number. */
  beginFrame(): void { this.frameNo++; }

  /** Hook `mesh`'s draw for `key` (idempotent per mesh; a key keeps its first mesh). */
  attach(key: object, mesh: THREE.Mesh): void {
    if (this.slots.has(key)) return;
    const slot: Slot = { key, mesh, state: newQueryState(), ring: [], inflight: [], drawnFrame: -1, expectedFrame: -1 };
    this.slots.set(key, slot);
    if (this.hooked.has(mesh)) return;
    this.hooked.add(mesh);
    const ownBefore = Object.prototype.hasOwnProperty.call(mesh, 'onBeforeRender') ? mesh.onBeforeRender : null;
    const ownAfter = Object.prototype.hasOwnProperty.call(mesh, 'onAfterRender') ? mesh.onAfterRender : null;
    const self = this;
    mesh.onBeforeRender = function (this: THREE.Object3D, ...a: Parameters<THREE.Object3D['onBeforeRender']>) {
      self.beforeDraw(slot, a[2]);
      if (ownBefore) ownBefore.apply(this, a);
    };
    mesh.onAfterRender = function (this: THREE.Object3D, ...a: Parameters<THREE.Object3D['onAfterRender']>) {
      self.afterDraw(slot);
      if (ownAfter) ownAfter.apply(this, a);
    };
  }

  /** The mesh of `key` is expected to draw in this update's render (its punch is visible). */
  note(key: object): void {
    const s = this.slots.get(key);
    if (s) s.expectedFrame = this.frameNo;
  }

  /** Forget a key (its gate left the registry). */
  forget(key: object): void {
    const s = this.slots.get(key);
    if (!s) return;
    this.freeSlot(s);
    this.slots.delete(key);
  }

  /** Keys the manager tracks (the cull forgets the ones that left the registry). */
  keys(): IterableIterator<object> { return this.slots.keys(); }

  private freeSlot(s: Slot): void {
    if (!this.gl) return;
    for (const f of s.inflight) this.gl.deleteQuery(f.q);
    for (const q of s.ring) this.gl.deleteQuery(q);
    s.inflight.length = 0; s.ring.length = 0;
  }

  private beforeDraw(slot: Slot, camera: unknown): void {
    if (!this.on || !this.gl || camera !== this.mainCamera()) return;
    slot.drawnFrame = this.frameNo;
    this.anyDrawnFrame = this.frameNo;
    if (this.open) { this.stats.skippedBusy++; return; }
    if (slot.inflight.length >= RING) { this.stats.skippedBusy++; return; }
    const gl = this.gl;
    try {
      if (gl.getQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, gl.CURRENT_QUERY)) { this.stats.skippedBusy++; return; }
      const q = slot.ring.pop() ?? gl.createQuery();
      gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, q);
      this.open = { slot, q };
    } catch {
      this.open = null;
      this.stats.skippedBusy++;
    }
  }

  private afterDraw(slot: Slot): void {
    const o = this.open;
    if (!o || o.slot !== slot || !this.gl) return;
    this.open = null;
    try {
      this.gl.endQuery(this.gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
      slot.inflight.push({ q: o.q, frame: this.frameNo, epoch: this.epoch });
      this.stats.issued++;
    } catch { /* the query is lost with the draw */ }
  }

  /**
   * Read what finished since the last update. Call it right after `beginFrame`. A slot noted in the previous update whose mesh
   * three did not draw answers zero at once (it was outside the frustum).
   */
  poll(): void {
    if (!this.on) return;
    const prev = this.frameNo - 1;
    for (const s of this.slots.values()) {
      // Undrawn: expected to draw in update `prev`, and no main-camera draw ran for it.
      // Only when some hooked mesh did draw in that interval: two updates with no render between them (a switch that re-runs the cull, a skipped frame) are not evidence.
      if (s.expectedFrame === prev && s.drawnFrame !== prev && this.anyDrawnFrame === prev) {
        this.stats.undrawn++;
        applyQueryResult(s.state, 0, this.hideAfter);
      }
      if (!this.gl) continue;
      while (s.inflight.length > 0) {
        const f = s.inflight[0];
        if (!this.gl.getQueryParameter(f.q, this.gl.QUERY_RESULT_AVAILABLE)) break;
        s.inflight.shift();
        const samples = Number(this.gl.getQueryParameter(f.q, this.gl.QUERY_RESULT)) > 0 ? 1 : 0;
        s.ring.push(f.q);
        if (f.epoch !== this.epoch) { this.stats.droppedEpoch++; continue; }
        if (this.frameNo - f.frame > MAX_AGE_FRAMES) { this.stats.droppedStale++; continue; }
        this.stats.results++;
        if (samples === 0) this.stats.zeroResults++;
        applyQueryResult(s.state, samples, this.hideAfter);
      }
    }
  }

  dispose(): void {
    for (const s of this.slots.values()) this.freeSlot(s);
    this.slots.clear();
  }
}
