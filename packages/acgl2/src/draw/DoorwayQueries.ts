/**
 * The GPU half of the hidden-doorway rule (verdicts and their stale-hide bounds: world-geom `gateQuery.ts`).
 *
 * After the opaque world has drawn (terrain, the building shells, the cells, every depth-writing part), each doorway polygon that is open to the camera is redrawn
 * ONCE more by the DOOR_PROBE pipeline (the punch program at its real depth, LEQUAL, no colour, depth or stencil write) inside an ANY_SAMPLES_PASSED_CONSERVATIVE
 * query. No sample passed = the doorway is wholly behind terrain, another building or its own building. The answer is read a frame or more later (QUERY_RESULT_AVAILABLE
 * first, never a stall) and handed to the book, whose verdict closes the doorway's gate on a later frame.
 *
 * Why a late proxy and not the punch's own MARK draw: the mark runs right after the terrain, before any building, so a doorway behind another building still passes
 * it. The proxy costs one draw per candidate doorway; the live A/B (`doorway.query.off`) measures it against the cells it saves.
 *
 * One query is open at a time, and each one wraps all the draws of ONE doorway key (the records of a probe list are sorted by key). Queries go through the GL
 * directly: the state cache owns no query state.
 *
 * Another tool's query: ANGLE may treat ANY_SAMPLES_PASSED and ..._CONSERVATIVE as one occlusion slot, so both targets are checked before a begin and the begin is
 * confirmed after (a failed begin sets a GL error and does not throw); a query that did not begin is never counted. (The perf recorder's GPU timer is
 * TIME_ELAPSED_EXT, a different target.)
 */
import { GateQueryBook } from '@ac/world-geom';
import { linkInFlight } from '../gl/LinkQueue.js';

/** The WebGL2 surface used (a test passes a fake). */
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

/** Queries per doorway in flight at once (a result is read a frame or more after its draw). */
export const QUERY_RING = 3;
/** A doorway not probed for this many frames frees its queries and its state. */
export const IDLE_FREE_FRAMES = 240;

interface InFlight { q: unknown; frame: number; epoch: number; pose: Float64Array }
interface KeySlot { ring: unknown[]; inflight: InFlight[]; spare: InFlight[]; lastIssue: number }

/** Counters beyond the book's (the live report and the tests). */
export interface QueryGlStats {
  /** Draws that got no query: every ring entry in flight, or an earlier query still open. */
  skippedBusy: number;
  /** Draws that got no query: another tool's occlusion query was open, or ours did not become current. */
  skippedForeign: number;
  /** Probes asked for while the rule was off or latched. */
  skippedOff: number;
}

export class DoorwayQueries {
  readonly book = new GateQueryBook();
  readonly glStats: QueryGlStats = { skippedBusy: 0, skippedForeign: 0, skippedOff: 0 };
  private readonly slots = new Map<number, KeySlot>();
  /** The open query (one at a time): a reused record, so a frame allocates nothing once every doorway has met a frame. */
  private readonly openRec: { slot: KeySlot | null; q: unknown } = { slot: null, q: null };
  private isOpen = false;
  private enabled = true;
  /** DRY: queries are issued and read and the verdicts kept, but `hidden` answers false (nothing is closed or skipped). The pixel twin's other arm: same state, rule applied nowhere. */
  dry = false;
  private lost = false;

  /** `gl` null = no manager (a browser where a query read is dear): nothing is issued and no doorway is ever hidden. */
  constructor(private readonly gl: QueryGL | null) {}

  /** Whether the manager issues queries now (it has a context, is switched on and the book's watchdog has not latched it off). */
  get active(): boolean { return this.gl !== null && this.enabled && !this.lost && this.book.live; }
  get usesGl(): boolean { return this.gl !== null; }

  /** Switch the rule on or off. Off drops every state (a doorway hidden by an old answer must not stay hidden) and the answers in flight. */
  setEnabled(on: boolean): void {
    if (this.enabled === on) return;
    this.enabled = on;
    this.abandonOpen();
    this.book.reset();
    if (!on) this.releaseAll();
  }

  /** The context was lost or restored: every GL object is gone (never deleted: they belong to the dead context) and the answers are about nothing. */
  contextLost(): void {
    this.lost = true;
    this.abandonOpen(false);
    this.slots.clear();
    this.book.reset();
  }
  contextRestored(): void { this.lost = false; }

  /** Start a frame at camera pose `cam` (position, unit view direction): reads what finished, then advances the book. */
  beginFrame(cam: ArrayLike<number>): void {
    if (this.isOpen) this.abandonOpen(); // a draw threw between begin and end
    if (this.linkHeld()) return; // the whole rule rests while a program link is in flight (below): its book does not count these frames either
    this.book.beginFrame(cam);
    if (!this.active) { if (this.slots.size > 0 && !this.lost) this.releaseAll(); return; } // switched off or latched by the watchdog: the answers in flight will never be read, so free them

    const gl = this.gl!;
    for (const [key, s] of this.slots) {
      while (s.inflight.length > 0) {
        const f = s.inflight[0];
        let ready = false;
        try { ready = !!gl.getQueryParameter(f.q, gl.QUERY_RESULT_AVAILABLE); } catch { ready = false; }
        if (!ready) break;
        s.inflight.shift();
        let samples = 1; // an unreadable result is "something drew": open
        try { samples = Number(gl.getQueryParameter(f.q, gl.QUERY_RESULT)) > 0 ? 1 : 0; } catch { samples = 1; }
        s.ring.push(f.q);
        this.book.noteRead();
        this.book.answer(key, f.frame, f.epoch, f.pose, samples);
        s.spare.push(f);
      }
    }
    if ((this.book.frame & 63) === 0) this.freeIdle();
  }

  /** The doorway `key` is probed this frame (its draw is in the probe list): the book's gap tracking. */
  note(key: number): void { this.book.note(key); }
  /** A doorway the view clips (or cannot judge): its verdict is dropped, so it is open until judged again. */
  drop(key: number): void { this.book.forget(key); }

  /** The verdict: doorway `key` is hidden (its gate stays closed). */
  hidden(key: number): boolean { return this.active && !this.dry && !this.linkHeld() && this.book.hidden(key); }

  /** A program link is in flight (gl/LinkQueue.ts): a query read would ask the context, and an answer not re-read goes stale, so no doorway is hidden and none is probed. */
  private linkHeld(): boolean { return this.gl !== null && linkInFlight(this.gl as unknown as WebGL2RenderingContext); }

  /**
   * Open the query of doorway `key` around the draws that follow. False when no query was opened (off, no ring entry free, another tool's query open): the draws then
   * still run, and the doorway simply gets no answer this frame (unknown = open). Always pair a true with `end`.
   */
  begin(key: number): boolean {
    if (!this.active || this.linkHeld()) { this.glStats.skippedOff++; return false; }
    if (this.isOpen) { this.glStats.skippedBusy++; return false; }
    const gl = this.gl!;
    let slot = this.slots.get(key);
    if (slot === undefined) { slot = { ring: [], inflight: [], spare: [], lastIssue: this.book.frame }; this.slots.set(key, slot); }
    if (slot.inflight.length >= QUERY_RING) { this.glStats.skippedBusy++; return false; }
    let q: unknown = null, began = false;
    try {
      if (gl.getQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, gl.CURRENT_QUERY) || gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY)) { this.glStats.skippedForeign++; return false; }
      q = slot.ring.pop() ?? gl.createQuery();
      gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, q);
      began = true;
      if (gl.getQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, gl.CURRENT_QUERY) !== q) { began = false; slot.ring.push(q); this.glStats.skippedForeign++; return false; }
    } catch {
      if (began) { try { gl.endQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE); } catch { /* gone */ } } // our begin took: never leave it open on the GL
      if (q !== null && q !== undefined) slot.ring.push(q);
      this.glStats.skippedBusy++;
      return false;
    }
    this.openRec.slot = slot; this.openRec.q = q; this.isOpen = true;
    return true;
  }

  /** Close the open query (a no-op when none is open). */
  end(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    const o = this.openRec, slot = o.slot!;
    try {
      this.gl!.endQuery(this.gl!.ANY_SAMPLES_PASSED_CONSERVATIVE);
    } catch { try { this.gl!.deleteQuery(o.q); } catch { /* gone */ } o.slot = null; return; } // an end that threw: the query is not recycled, and not leaked
    const f = slot.spare.pop() ?? { q: null, frame: 0, epoch: 0, pose: new Float64Array(6) };
    f.q = o.q; f.frame = this.book.frame; f.epoch = this.book.epoch; f.pose.set(this.book.pose);
    slot.inflight.push(f);
    slot.lastIssue = this.book.frame;
    o.slot = null;
    this.book.noteIssued();
  }

  private abandonOpen(del = true): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    const q = this.openRec.q;
    this.openRec.slot = null;
    if (!this.gl || !del) return;
    try { this.gl.endQuery(this.gl.ANY_SAMPLES_PASSED_CONSERVATIVE); } catch { /* nothing to end */ }
    try { this.gl.deleteQuery(q); } catch { /* gone */ }
  }

  private freeIdle(): void {
    const gl = this.gl;
    const cutoff = this.book.frame - IDLE_FREE_FRAMES;
    for (const [key, s] of this.slots) {
      if (s.lastIssue > cutoff) continue;
      if (gl) { for (const f of s.inflight) { try { gl.deleteQuery(f.q); } catch { /* gone */ } } for (const q of s.ring) { try { gl.deleteQuery(q); } catch { /* gone */ } } }
      this.slots.delete(key);
      this.book.forget(key);
    }
  }

  /** Delete every query this manager made (in flight and idle) and forget the slots. */
  private releaseAll(): void {
    const gl = this.gl;
    if (gl) for (const s of this.slots.values()) { for (const f of s.inflight) { try { gl.deleteQuery(f.q); } catch { /* gone */ } } for (const q of s.ring) { try { gl.deleteQuery(q); } catch { /* gone */ } } }
    this.slots.clear();
  }

  dispose(): void {
    this.abandonOpen();
    this.releaseAll();
  }
}

// ---- The read-cost probe (dreamweave-web #407) ------------------------------------------------------------------------------------------

/** Probe: trials, calls per trial, and the dearest read (microseconds per call, best trial) at which the query rule still pays. */
export const READ_PROBE_TRIALS = 3;
export const READ_PROBE_CALLS = 20;
/** Larger single trials tried while the clock reads zero (a coarse or hardened clock cannot see 20 cheap reads): 80, 320, 1280 reads. A clock that still reads zero is unknown, so no manager. */
export const READ_PROBE_SIZES: readonly number[] = [READ_PROBE_CALLS, 80, 320, 1280];
export const READ_COST_LIMIT_US = 25;

/**
 * Whether reading a query's state is cheap in this browser (Firefox: it is not). Chromium answers `getQueryParameter` from shared memory (about 0.1 us a call); Firefox makes a
 * synchronous round trip to its graphics process for each one (about 110 us measured on the three build's manager: 2 ms a frame at 10 doorways), while the rule saves about 0.5 ms
 * at the town view. The probe times READ_PROBE_CALLS reads of a fresh, ended query, READ_PROBE_TRIALS times, and keeps the BEST trial, so one late frame or garbage collection
 * cannot turn the rule off. A clock that reads zero over 20 reads is tried over 80, 320 and 1280; one that still reads zero is unknown and counts as dear. A throw is unknown too, but leaves the rule as it was (null).
 *
 * Returns null when the probe could not run (no query could be made, another query was open, the context is lost, a call threw): the caller treats that as cheap and must not remember it.
 */
export function probeQueryReadCost(gl: QueryGL, now: () => number = () => performance.now()): boolean | null {
  let q: unknown = null;
  try {
    if ((gl as { isContextLost?: () => boolean }).isContextLost?.() === true) return null;
    if (gl.getQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, gl.CURRENT_QUERY) || gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY)) return null;
    q = gl.createQuery();
    if (q === null || q === undefined) return null;
    gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, q);
    gl.endQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
    let best = Infinity, calls = READ_PROBE_CALLS;
    for (let s = 0; s < READ_PROBE_SIZES.length && !(best > 0 && best < Infinity); s++) {
      calls = READ_PROBE_SIZES[s];
      best = Infinity;
      const trials = s === 0 ? READ_PROBE_TRIALS : 1;
      for (let t = 0; t < trials; t++) {
        const t0 = now();
        for (let i = 0; i < calls; i++) gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE);
        best = Math.min(best, now() - t0);
      }
    }
    if (!(best > 0)) return false; // the clock saw nothing even over the largest trial (a hardened Firefox rounds to 100 ms): cost unknown, so treated as dear (no manager)
    return (best * 1000) / calls <= READ_COST_LIMIT_US;
  } catch {
    return null;
  } finally {
    try { if (q !== null && q !== undefined) gl.deleteQuery(q); } catch { /* gone */ }
  }
}

const readsCheapByContext = new WeakMap<object, boolean>();
/** The probe, run until it gives an answer, then once per context: a probe that could not run is treated as cheap and not remembered. */
export function doorwayQueryReadsCheap(gl: QueryGL & object, now?: () => number): boolean {
  const known = readsCheapByContext.get(gl);
  if (known !== undefined) return known;
  const v = probeQueryReadCost(gl, now);
  if (v === null) return true;
  readsCheapByContext.set(gl, v);
  return v;
}

/** The manager for a context: with the GL only where a query read is cheap (dear = a manager that does nothing, so every doorway stays open), unless `forced`. */
export function chooseDoorwayQueries(gl: QueryGL & object, forced: boolean, probe: (gl: QueryGL & object) => boolean = doorwayQueryReadsCheap): DoorwayQueries {
  return new DoorwayQueries(forced || probe(gl) ? gl : null);
}
