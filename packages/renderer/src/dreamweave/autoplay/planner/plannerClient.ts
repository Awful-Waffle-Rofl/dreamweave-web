/**
 * DreamWeave fork, auto-play planning worker, page side: Patrol's dungeon tour and the route ribbon's legs planned in a
 * dedicated Web Worker (plannerCore.ts), with the main thread as the fallback (the veilBake.ts shape).
 *
 * Fallback. A page with no Worker, a constructor that throws, `onerror`, `onmessageerror`, a worker that answers `failed`
 * or with something that is not what was asked, a worker that stays silent past `timeoutMs`, or a page that cannot read
 * the dat bytes the worker asks for: the worker is terminated and NOT tried again this login session (`disabled`
 * stays set until `dispose()`, the logout, which gives the next login one new try), and every request pending at that moment, and every later one, is answered by the main thread's
 * own function exactly as before the worker existed (the tour: `local`, the caller's closure over main's cell graph;
 * the legs: `null`, which tells the ribbon to plan them itself, a few milliseconds a frame, as it always did). Each
 * request settles exactly once.
 *
 * Request ids. Every request carries one; a reply for an id no longer pending (answered by the fallback, stale after a
 * stop, or after a dispose) is ignored.
 *
 * Dat bytes. The worker misses what it does not hold and asks (`need`); the page answers with COPIES posted with no
 * transfer list. A buffer main's dat source returned is never transferred: a resident source may hand back its cached
 * ArrayBuffer, and a transfer would detach it. One `need` is answered in slices of at most about ANSWER_SLICE_MS of reading (and
 * SLICE_BYTES), a frame given back between them (the tour's own yield); the answer stops between slices when the request is
 * stale, settled, or the worker is gone.
 */
import { AUTO_COPY } from '../copy.js';
import type { CellGraph, Vec3 } from '../../../agent/cellPath.js';
import type { ApSpans } from '../apSpans.js';
import type { RemoteLegsAnswer } from '../legPlan.js';
import { MAX_FETCH_ROUNDS, type PlannerPoint, type PlannerReply, type PlannerRequest, type TourPlan } from './protocol.js';

/** How long the worker may stay SILENT on one request (no `need`, no slice sent) before it is terminated and the main thread plans instead (ms). */
export const PLANNER_TIMEOUT_MS = 30_000;
/** The page's own bound on one request, whatever the worker does: silence restarts do not extend it (ms). */
export const REQUEST_DEADLINE_MS = 120_000;
/** Page-side `need` bound per request: the worker's round bound plus a margin for the re-ask after an owner hand-over. */
export const NEED_MARGIN = 4;
export const MAX_NEEDS_PER_REQUEST = MAX_FETCH_ROUNDS + NEED_MARGIN;

/**
 * A macrotask hop that is not clamped like a timer: a hidden tab runs setTimeout(0) about once a second, which would stretch a
 * sliced answer of a dozen slices over the request timeout. A MessageChannel message is not throttled that way. Falls back to
 * setTimeout(0) where there is no MessageChannel.
 */
export function yieldMacrotask(): Promise<void> {
  if (typeof MessageChannel === 'undefined') return new Promise<void>((resolve) => setTimeout(resolve, 0));
  return new Promise<void>((resolve) => {
    const c = new MessageChannel();
    c.port1.onmessage = () => { c.port1.onmessage = null; c.port1.close(); resolve(); };
    c.port2.postMessage(0);
  });
}
/** The longest the page spends reading dat files for one `bytes` slice (ms): about a quarter of a 60 Hz frame. */
export const ANSWER_SLICE_MS = 4;
/** The most bytes one `bytes` slice carries (the clone is made on the page's thread too). */
export const SLICE_BYTES = 512 * 1024;

/** The slice of a Worker the client uses; tests substitute a fake. */
export interface PlannerWorkerLike {
  postMessage(msg: PlannerRequest, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((e: { data: PlannerReply }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  onmessageerror: ((e: unknown) => void) | null;
}

/** What the page can read of the dats (main.ts: the two DatDatabase). Null: the page has no such file. */
export interface PlannerDats {
  cell(id: number): ArrayBuffer | null;
  portal(id: number): ArrayBuffer | null;
  /**
   * Streamed dats only (local dat streaming): resolves once these cell ids are resident or known absent from the dat, so a
   * `need` is answered with the file and a null means the dat lacks it, never "not loaded yet". Absent on whole dats
   * (they never miss): the answer is read at once, as before. Never rejects.
   */
  ready?(cellIds: readonly number[]): Promise<void>;
}

/**
 * The page's cell graph cache, as the hand-off sees it (main.ts: agentCellGraphs). `have`: the page already holds this
 * landblock's graph. `seed`: keep a graph the worker built; called only when `have` is false and the graph is complete.
 */
export interface GraphHandOff {
  have(landblock: number): boolean;
  seed(landblock: number, graph: CellGraph): void;
}

export interface PlannerClientDeps {
  /** A started worker, or null when the page has none. May throw. */
  makeWorker(): PlannerWorkerLike | null;
  dats: PlannerDats;
  /** The region's LandHeightTable (what main.ts hands loadCellGraph), or null. */
  landHeightTable(): Float32Array | null;
  /** Default PLANNER_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Default REQUEST_DEADLINE_MS. */
  deadlineMs?: number;
  /** The ap:* span helper (main.ts: apSpans): `ap:handoff` around the handling of a received graph, `ap:need` around each answer slice. Off or absent: the functions run as they are. */
  spans?: Pick<ApSpans, 'wrap'>;
  /** The page's graph cache: with it, a tour for a landblock the page holds no graph of asks the worker to hand its graph over. */
  graphs?: GraphHandOff;
  /** Default ANSWER_SLICE_MS. */
  sliceMs?: number;
  /** The clock (default performance.now). */
  now?: () => number;
  /** Gives the frame back between answer slices (default yieldMacrotask: a MessageChannel hop, not throttled in a hidden tab). */
  yieldFrame?: () => Promise<void>;
}

export const defaultMakeWorker = (): PlannerWorkerLike | null => (typeof Worker === 'undefined'
  ? null
  : new Worker(new URL('./planner.worker.ts', import.meta.url), { type: 'module', name: 'dw-autoplay-planner' }) as unknown as PlannerWorkerLike);

export interface TourArgs { landblock: number; cell: number; start: Vec3; portals: Vec3[] }
export interface LegsArgs { landblock: number; lbX: number; lbY: number; points: ReadonlyArray<PlannerPoint> }
/** One flat x, y, z polyline per leg; `notReady` when the landblock's graph is not complete yet (ask again later); null when the main thread plans. */
export type LegsAnswer = RemoteLegsAnswer;
/** What a ribbon update asks the planner for (main.ts hands it the client). */
export interface RemoteLegs { available(): boolean; legs(args: LegsArgs, isStale?: () => boolean): Promise<LegsAnswer> }

/** The refusal a request dropped on the way out carries (nobody reads it: the controller no longer wants the plan). */
const DROPPED: TourPlan = { refused: AUTO_COPY.patrolTourIncomplete };

/** One `need` being answered: the ids still to read, and where the next slice starts. */
interface NeedState { w: PlannerWorkerLike | null; req: number; ids: Array<['cell' | 'portal', number]>; i: number }

interface Pending {
  /** The landblock the request is about: worker activity for it restarts the silence timer of every request on it. */
  lb: number;
  /** `need`s received for this request (bounded by MAX_NEEDS_PER_REQUEST). */
  needs: number;
  /** The absolute deadline (never restarted). */
  deadline: ReturnType<typeof setTimeout> | null;
  /** The main-thread answer, used when the worker fails. */
  fallback(): void;
  /** The request is no longer wanted: settles it with its dropped answer. */
  drop(): void;
  isStale?: () => boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export class PlannerClient implements RemoteLegs {
  private worker: PlannerWorkerLike | null = null;
  private disabled = false;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();

  /** The handling of a received `graph` message, and one slice of a `need` answer, each inside its ap:* span (the functions themselves when spans are off). */
  private readonly graphSpan: (m: Extract<PlannerReply, { type: 'graph' }>) => void;
  private readonly sliceSpan: (st: NeedState) => boolean;

  constructor(private readonly deps: PlannerClientDeps) {
    const wrap = deps.spans ? deps.spans.wrap : <A extends unknown[], R>(_name: string, fn: (...a: A) => R): ((...a: A) => R) => fn;
    this.graphSpan = wrap('ap:handoff', (m) => this.receiveGraph(m));
    this.sliceSpan = wrap('ap:need', (st) => this.readSlice(st));
  }

  /** False once the worker has failed this session: callers plan on the main thread. */
  available(): boolean { return !this.disabled; }

  /**
   * Patrol's dungeon plan: the worker's, or `local()` (main's graph and tour, as before the worker) when the worker is
   * unavailable or fails. `isStale` turns true once the caller no longer wants the answer.
   */
  tour(args: TourArgs, local: () => Promise<TourPlan>, isStale?: () => boolean): Promise<TourPlan> {
    const w = this.ensureWorker();
    if (!w) return local();
    return new Promise<TourPlan>((resolve, reject) => {
      const req = ++this.seq;
      let done = false;
      const settle = (run: () => Promise<TourPlan> | TourPlan): void => {
        if (done) return;
        done = true;
        this.clear(req);
        try { Promise.resolve(run()).then(resolve, reject); } catch (err) { reject(err); }
      };
      // A tour nobody wants any more is dropped, not rebuilt on the main thread (the fallback's graph build is the cost avoided).
      const lb = (args.landblock & 0xffff0000) >>> 0;
      this.pending.set(req, { lb, needs: 0, deadline: this.deadline(req), fallback: () => settle(isStale?.() ? () => DROPPED : local), drop: () => settle(() => DROPPED), isStale, timer: this.timeout(req) });
      this.listenFor(req, 'tour', (m) => settle(() => m.plan));
      const handOff = this.wantsHandOff(lb);
      if (handOff) this.handOffs.set(req, lb);
      this.send({ type: 'tour', req, landblock: args.landblock, cell: args.cell, start: args.start, portals: args.portals, ...(handOff ? { handOff: true } : {}) });
    });
  }

  /**
   * Every leg of a route: the worker's polylines, `notReady`, or null (the worker is gone: the ribbon plans them itself).
   * `isStale` turns true once the route was replaced: the request is then cancelled at the worker's next message.
   */
  legs(args: LegsArgs, isStale?: () => boolean): Promise<LegsAnswer> {
    const w = this.ensureWorker();
    if (!w) return Promise.resolve(null);
    return new Promise<LegsAnswer>((resolve) => {
      const req = ++this.seq;
      let done = false;
      const settle = (answer: LegsAnswer): void => { if (done) return; done = true; this.clear(req); resolve(answer); };
      this.pending.set(req, { lb: (args.landblock & 0xffff0000) >>> 0, needs: 0, deadline: this.deadline(req), fallback: () => settle(null), drop: () => settle({ notReady: true }), isStale, timer: this.timeout(req) });
      this.listenFor(req, 'legs', (m) => {
        if (m.polylines === null) settle({ notReady: true });
        else if (m.polylines.length !== args.points.length) this.fail(); // not one polyline per leg: not what was asked
        else settle({ legs: m.polylines });
      });
      this.send({ type: 'legs', req, landblock: args.landblock, lbX: args.lbX, lbY: args.lbY, points: args.points.map((p) => ({ x: p.x, y: p.y, z: p.z })) });
    });
  }

  /**
   * The session ended (logout): the worker is terminated, any request still pending is dropped, and a failure of this session is
   * forgiven: the next login's first request starts a new worker (a failure within a session stays sticky).
   */
  dispose(): void {
    const w = this.worker;
    this.worker = null;
    this.disabled = false;
    this.listeners.clear();
    if (w) { w.onmessage = null; w.onerror = null; w.onmessageerror = null; try { w.terminate(); } catch { /* already gone */ } }
    for (const [req, p] of [...this.pending]) { this.stopTimers(p); this.pending.delete(req); p.drop(); }
  }

  // ------------------------------------------------------------------------------------------------ internals

  /** Per request: what to do with the worker's answer of one type; anything else for a pending request is a bad reply. */
  private readonly listeners = new Map<number, { type: PlannerReply['type']; on(m: PlannerReply): void }>();

  /** The landblock each tour that asked for a hand-off waits for (cleared with the request). */
  private readonly handOffs = new Map<number, number>();
  /** Whether the worker was started with a LandHeightTable (its graphs ground the outside doorways only with one). */
  private workerHadTable = false;

  /**
   * Ask for the worker's graph only when the page holds none for the landblock, none is already on its way, and the worker's graph
   * is the one the page would build itself (both with a LandHeightTable, or both without).
   */
  private wantsHandOff(lb: number): boolean {
    const g = this.deps.graphs;
    if (!g) return false;
    try {
      if (g.have(lb)) return false;
      if (this.workerHadTable !== (this.deps.landHeightTable() !== null)) return false;
    } catch { return false; }
    for (const asked of this.handOffs.values()) if (asked === lb) return false;
    return true;
  }

  /**
   * The worker's graph for a tour that asked for it. Shape only (our own worker): complete, and for the landblock asked for;
   * anything else is a worker failure. Seeds the page's cache only if the page still holds none (a graph the page built wins).
   */
  private receiveGraph(m: Extract<PlannerReply, { type: 'graph' }>): void {
    const asked = this.handOffs.get(m.req);
    const g = m.graph as CellGraph | undefined;
    if (asked === undefined || (m.landblock >>> 0) !== asked || !g || typeof g !== 'object' || (g.landblock >>> 0) !== asked || !(g.doors instanceof Map) || g.complete === false) { this.fail(); return; }
    this.handOffs.delete(m.req);
    try { if (!this.deps.graphs!.have(asked)) this.deps.graphs!.seed(asked, g); } catch { /* the page's cache is its own business: the tour goes on */ }
  }

  private listenFor<T extends 'tour' | 'legs'>(req: number, type: T, on: (m: Extract<PlannerReply, { type: T }>) => void): void {
    this.listeners.set(req, { type, on: on as (m: PlannerReply) => void });
  }

  /**
   * Worker activity for `req` (a `need` from it, a slice to it) restarts the silence timer of EVERY pending request on its landblock:
   * a request that joined the build (single-flight) hears nothing itself while the build runs under another request's id. The
   * timeout measures silence, not the total time a build takes, so a long sliced answer is not cut off while it keeps flowing;
   * the absolute deadline (REQUEST_DEADLINE_MS) and the `need` count still bound a request that never finishes.
   */
  private touchTimeout(req: number): void {
    const lb = this.pending.get(req)?.lb;
    if (lb === undefined) return;
    for (const [r, p] of this.pending) {
      if (p.lb !== lb) continue;
      if (p.timer) clearTimeout(p.timer);
      p.timer = this.timeout(r);
    }
  }

  private deadline(req: number): ReturnType<typeof setTimeout> {
    return setTimeout(() => { if (this.pending.has(req)) this.fail(); }, this.deps.deadlineMs ?? REQUEST_DEADLINE_MS);
  }

  private stopTimers(p: Pending): void {
    if (p.timer) clearTimeout(p.timer);
    if (p.deadline) clearTimeout(p.deadline);
    p.timer = null;
    p.deadline = null;
  }

  private timeout(req: number): ReturnType<typeof setTimeout> {
    return setTimeout(() => { if (this.pending.has(req)) this.fail(); }, this.deps.timeoutMs ?? PLANNER_TIMEOUT_MS);
  }

  /** Takes `req` out of the books (its timer, its listener); a later reply for it is ignored. */
  private clear(req: number): void {
    const p = this.pending.get(req);
    if (p) this.stopTimers(p);
    this.pending.delete(req);
    this.listeners.delete(req);
    this.handOffs.delete(req);
  }

  private send(msg: PlannerRequest): void {
    try { this.worker?.postMessage(msg); } catch { this.fail(); }
  }

  /** The worker, started on first use; null (and disabled) when the page has none or it will not start. */
  private ensureWorker(): PlannerWorkerLike | null {
    if (this.worker) return this.worker;
    if (this.disabled) return null;
    let w: PlannerWorkerLike | null = null;
    try { w = this.deps.makeWorker(); } catch { w = null; }
    if (!w) { this.disabled = true; return null; }
    this.worker = w;
    // Tied to THIS worker: a message or error from one that was disposed (an earlier session) must not touch the current one.
    w.onmessage = (e) => { if (this.worker === w) this.onReply(e.data); };
    w.onerror = () => { if (this.worker === w) this.fail(); };
    w.onmessageerror = () => { if (this.worker === w) this.fail(); };
    try {
      const table = this.deps.landHeightTable();
      this.workerHadTable = table !== null;
      w.postMessage({ type: 'init', landHeightTable: table });
    } catch { this.fail(); return null; }
    return w;
  }

  private onReply(m: PlannerReply | undefined): void {
    if (!m || typeof m !== 'object') { this.fail(); return; }
    const p = this.pending.get(m.req);
    if (!p) { return; } // a reply for a request nobody waits on (answered by the fallback, dropped, disposed): ignored
    if (p.isStale?.()) { this.send({ type: 'cancel', req: m.req }); p.drop(); return; }
    if (m.type === 'graph') { this.graphSpan(m); return; }
    if (m.type === 'failed') { this.fail(); return; }
    if (m.type === 'need') {
      // The page bounds a request itself: more `need`s than a build can have rounds (plus a re-ask margin) is a worker fault.
      if (++p.needs > MAX_NEEDS_PER_REQUEST) { this.fail(); return; }
      this.touchTimeout(m.req);
      void this.answerNeed(m);
      return;
    }
    const l = this.listeners.get(m.req);
    if (!l || l.type !== m.type) { this.fail(); return; } // not what was asked
    if (m.type === 'tour' && !(m.plan && typeof m.plan === 'object' && ('route' in m.plan || 'refused' in m.plan))) { this.fail(); return; }
    l.on(m);
  }

  /**
   * The files the worker misses, as copies (no transfer list: a buffer main's source returned must stay attached to it), in slices:
   * at most ANSWER_SLICE_MS of reading (and SLICE_BYTES) per `bytes` message, a frame given back between them. Between slices the
   * answer stops when the request is stale (the worker is told to cancel it), settled, or the worker is gone.
   */
  private async answerNeed(m: Extract<PlannerReply, { type: 'need' }>): Promise<void> {
    const w = this.worker;
    const req = m.req;
    const yieldFrame = this.deps.yieldFrame ?? yieldMacrotask;
    const st: NeedState = { w, req, i: 0, ids: [...m.cell.map((id): ['cell', number] => ['cell', id]), ...m.portal.map((id): ['portal', number] => ['portal', id])] };
    try {
      if (!st.ids.length) { w?.postMessage({ type: 'bytes', req, cell: [], portal: [], last: true }); return; }
      if (this.deps.dats.ready && m.cell.length) {
        // A streamed dat answers a cell still in flight with null, which the worker records as absent: wait for the files first.
        await this.deps.dats.ready(m.cell);
        if (!this.pending.get(req) || this.worker !== w) return; // settled, failed or disposed while the cells loaded
      }
      for (;;) {
        if (this.sliceSpan(st)) return;
        await yieldFrame();
        const p = this.pending.get(req);
        if (!p || this.worker !== w) return; // settled, failed or disposed meanwhile: nobody wants the rest
        if (p.isStale?.()) { this.send({ type: 'cancel', req }); p.drop(); return; }
      }
    } catch { this.fail(); }
  }

  /** Reads and posts one slice of a `need` answer (its ap:need span); true when it was the last. */
  private readSlice(st: NeedState): boolean {
    const now = this.deps.now ?? (() => performance.now());
    const sliceMs = this.deps.sliceMs ?? ANSWER_SLICE_MS;
    const t0 = now();
    const cell: Array<[number, ArrayBuffer | null]> = [], portal: Array<[number, ArrayBuffer | null]> = [];
    let bytes = 0;
    // At least one id per slice, so the answer always advances.
    do {
      const [kind, id] = st.ids[st.i++];
      const b = kind === 'cell' ? this.deps.dats.cell(id) : this.deps.dats.portal(id);
      (kind === 'cell' ? cell : portal).push([id, b]);
      bytes += b?.byteLength ?? 0;
    } while (st.i < st.ids.length && bytes < SLICE_BYTES && now() - t0 < sliceMs);
    const last = st.i >= st.ids.length;
    st.w?.postMessage({ type: 'bytes', req: st.req, cell, portal, last });
    this.touchTimeout(st.req); // a slice went out: the worker has something to work on
    return last;
  }

  /** The worker failed: end it for the session and answer every pending request from the main thread. */
  private fail(): void {
    this.disabled = true;
    const w = this.worker;
    this.worker = null;
    if (w) { w.onmessage = null; w.onerror = null; w.onmessageerror = null; try { w.terminate(); } catch { /* already gone */ } }
    for (const [req, p] of [...this.pending]) {
      this.stopTimers(p);
      this.pending.delete(req);
      this.listeners.delete(req);
      p.fallback();
    }
  }
}
