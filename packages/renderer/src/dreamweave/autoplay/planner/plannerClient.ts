/**
 * DreamWeave fork, auto-play planning worker, page side: Patrol's dungeon tour and the route ribbon's legs planned in a
 * dedicated Web Worker (plannerCore.ts), with the main thread as the fallback (the veilBake.ts shape).
 *
 * Fallback. A page with no Worker, a constructor that throws, `onerror`, `onmessageerror`, a worker that answers `failed`
 * or with something that is not what was asked, a worker that stays silent past `timeoutMs`, or a page that cannot read
 * the dat bytes the worker asks for: the worker is terminated and NOT tried again this session (`disabled` stays set,
 * also across a logout), and every request pending at that moment, and every later one, is answered by the main thread's
 * own function exactly as before the worker existed (the tour: `local`, the caller's closure over main's cell graph;
 * the legs: `null`, which tells the ribbon to plan them itself, a few milliseconds a frame, as it always did). Each
 * request settles exactly once.
 *
 * Request ids. Every request carries one; a reply for an id no longer pending (answered by the fallback, stale after a
 * stop, or after a dispose) is ignored.
 *
 * Dat bytes. The worker misses what it does not hold and asks (`need`); the page answers with COPIES posted with no
 * transfer list. A buffer main's dat source returned is never transferred: a resident source may hand back its cached
 * ArrayBuffer, and a transfer would detach it.
 */
import { AUTO_COPY } from '../copy.js';
import type { Vec3 } from '../../../agent/cellPath.js';
import type { RemoteLegsAnswer } from '../routePath.js';
import type { PlannerPoint, PlannerReply, PlannerRequest, TourPlan } from './protocol.js';

/** How long the worker may take over one request before it is terminated and the main thread plans instead (ms). */
export const PLANNER_TIMEOUT_MS = 30_000;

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
}

export interface PlannerClientDeps {
  /** A started worker, or null when the page has none. May throw. */
  makeWorker(): PlannerWorkerLike | null;
  dats: PlannerDats;
  /** The region's LandHeightTable (what main.ts hands loadCellGraph), or null. */
  landHeightTable(): Float32Array | null;
  /** Default PLANNER_TIMEOUT_MS. */
  timeoutMs?: number;
}

export const defaultMakeWorker = (): PlannerWorkerLike | null => (typeof Worker === 'undefined'
  ? null
  : new Worker(new URL('./planner.worker.ts', import.meta.url), { type: 'module', name: 'dw-autoplay-planner' }) as unknown as PlannerWorkerLike);

export interface TourArgs { landblock: number; cell: number; start: Vec3; portals: Vec3[] }
export interface LegsArgs { landblock: number; lbX: number; lbY: number; points: ReadonlyArray<PlannerPoint> }
/** One flat x, y, z polyline per leg; `notReady` when the landblock's graph is not complete yet (ask again later); null when the main thread plans. */
export type LegsAnswer = RemoteLegsAnswer;
/** What a ribbon update asks the planner for (main.ts hands it the client). */
export interface RemoteLegs { available(): boolean; legs(args: LegsArgs): Promise<LegsAnswer> }

/** The refusal a request dropped on the way out carries (nobody reads it: the controller no longer wants the plan). */
const DROPPED: TourPlan = { refused: AUTO_COPY.patrolTourIncomplete };

interface Pending {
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

  constructor(private readonly deps: PlannerClientDeps) {}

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
      this.pending.set(req, { fallback: () => settle(local), drop: () => settle(() => DROPPED), isStale, timer: this.timeout(req) });
      this.listenFor(req, 'tour', (m) => settle(() => m.plan));
      this.send({ type: 'tour', req, landblock: args.landblock, cell: args.cell, start: args.start, portals: args.portals });
    });
  }

  /** Every leg of a route: the worker's polylines, `notReady`, or null (the worker is gone: the ribbon plans them itself). */
  legs(args: LegsArgs): Promise<LegsAnswer> {
    const w = this.ensureWorker();
    if (!w) return Promise.resolve(null);
    return new Promise<LegsAnswer>((resolve) => {
      const req = ++this.seq;
      let done = false;
      const settle = (answer: LegsAnswer): void => { if (done) return; done = true; this.clear(req); resolve(answer); };
      this.pending.set(req, { fallback: () => settle(null), drop: () => settle({ notReady: true }), timer: this.timeout(req) });
      this.listenFor(req, 'legs', (m) => {
        if (m.polylines === null) settle({ notReady: true });
        else if (m.polylines.length !== args.points.length) this.fail(); // not one polyline per leg: not what was asked
        else settle({ legs: m.polylines });
      });
      this.send({ type: 'legs', req, landblock: args.landblock, lbX: args.lbX, lbY: args.lbY, points: args.points.map((p) => ({ x: p.x, y: p.y, z: p.z })) });
    });
  }

  /** Forget a landblock's graph in the worker (no effect once the worker is gone). */
  drop(landblock: number): void {
    if (this.worker) this.send({ type: 'drop', landblock });
  }

  /**
   * The session ended (logout): the worker is terminated and any request still pending is dropped. The next request starts a
   * new worker, unless one failed (`available()` stays false for the page's life).
   */
  dispose(): void {
    const w = this.worker;
    this.worker = null;
    this.listeners.clear();
    if (w) { w.onmessage = null; w.onerror = null; w.onmessageerror = null; try { w.terminate(); } catch { /* already gone */ } }
    for (const [req, p] of [...this.pending]) { if (p.timer) clearTimeout(p.timer); this.pending.delete(req); p.drop(); }
  }

  // ------------------------------------------------------------------------------------------------ internals

  /** Per request: what to do with the worker's answer of one type; anything else for a pending request is a bad reply. */
  private readonly listeners = new Map<number, { type: PlannerReply['type']; on(m: PlannerReply): void }>();

  private listenFor<T extends 'tour' | 'legs'>(req: number, type: T, on: (m: Extract<PlannerReply, { type: T }>) => void): void {
    this.listeners.set(req, { type, on: on as (m: PlannerReply) => void });
  }

  private timeout(req: number): ReturnType<typeof setTimeout> {
    return setTimeout(() => { if (this.pending.has(req)) this.fail(); }, this.deps.timeoutMs ?? PLANNER_TIMEOUT_MS);
  }

  /** Takes `req` out of the books (its timer, its listener); a later reply for it is ignored. */
  private clear(req: number): void {
    const p = this.pending.get(req);
    if (p?.timer) clearTimeout(p.timer);
    this.pending.delete(req);
    this.listeners.delete(req);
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
    w.onmessage = (e) => this.onReply(e.data);
    w.onerror = () => this.fail();
    w.onmessageerror = () => this.fail();
    try { w.postMessage({ type: 'init', landHeightTable: this.deps.landHeightTable() }); } catch { this.fail(); return null; }
    return w;
  }

  private onReply(m: PlannerReply | undefined): void {
    if (!m || typeof m !== 'object') { this.fail(); return; }
    const p = this.pending.get(m.req);
    if (!p) { return; } // a reply for a request nobody waits on (answered by the fallback, dropped, disposed): ignored
    if (p.isStale?.()) { this.send({ type: 'cancel', req: m.req }); p.drop(); return; }
    if (m.type === 'failed') { this.fail(); return; }
    if (m.type === 'need') { this.answerNeed(m); return; }
    const l = this.listeners.get(m.req);
    if (!l || l.type !== m.type) { this.fail(); return; } // not what was asked
    if (m.type === 'tour' && !(m.plan && typeof m.plan === 'object' && ('route' in m.plan || 'refused' in m.plan))) { this.fail(); return; }
    l.on(m);
  }

  /** The files the worker misses, as copies (no transfer list: a buffer main's source returned must stay attached to it). */
  private answerNeed(m: Extract<PlannerReply, { type: 'need' }>): void {
    try {
      const cell = m.cell.map((id): [number, ArrayBuffer | null] => [id, this.deps.dats.cell(id)]);
      const portal = m.portal.map((id): [number, ArrayBuffer | null] => [id, this.deps.dats.portal(id)]);
      this.worker?.postMessage({ type: 'bytes', req: m.req, cell, portal });
    } catch { this.fail(); }
  }

  /** The worker failed: end it for the session and answer every pending request from the main thread. */
  private fail(): void {
    this.disabled = true;
    const w = this.worker;
    this.worker = null;
    if (w) { w.onmessage = null; w.onerror = null; w.onmessageerror = null; try { w.terminate(); } catch { /* already gone */ } }
    for (const [req, p] of [...this.pending]) {
      if (p.timer) clearTimeout(p.timer);
      this.pending.delete(req);
      this.listeners.delete(req);
      p.fallback();
    }
  }
}
