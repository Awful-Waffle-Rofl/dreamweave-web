/**
 * Auto Play P3 NS4: the whole-route planner core. A standalone module: nothing calls it yet (walkTo is wired to it in a later step).
 *
 * The walker plans the COMPLETE path to the next action target before it moves. Walking, door, jump, drop and leap legs are
 * all edges of ONE search (Level A: nodes are the start, the target, the doorways, and where a jump lands), ranked by time in
 * seconds from navCost.ts, so a short reliable hop up a ledge can beat a long walk round by the stairs.
 *
 * It is a lazy search (LazySP): edges are costed OPTIMISTICALLY first, the best path found, then the verifier (injected: the
 * live collision probes, in a later step) checks that path's edges in order. A refused edge goes into the AttemptMemory and the
 * search runs again without it; an edge the verifier re-costs keeps its new cost; the loop ends when the best path's near end is
 * verified. Only the near end is checked (VERIFY_AHEAD_M past the first non-walk leg): the rest stays chosen and priced with
 * `verified: false`, to be verified while walking.
 *
 * Everything the search reads is injected: the graph (PlanGraph; cellPlanGraph in routePlannerCells.ts builds one from a
 * CellGraph), the verifier, the locked doors, the attempt memory and the clock. It reads no host, no DOM and no timer, and
 * `step(budgetMs, now)` runs in slices so a frame can afford it.
 *
 * WIRING PRECONDITION (the step that wires walkTo to this): a steep sill (cellPath.sillClass 'steep', 0.6 to 1.01 m up) keeps its WALK edge
 * priced as a plain walk beside the hop, so the verifier MUST refuse a walk up such a sill, or the plan climbs it on foot. Beyond the
 * verified window, and with no verifier at all, such a doorway is planned as a walk. The planner does not know the rule; the verifier owns it.
 * Likewise a hop up a sill is priced with no ceiling or far-limit check (no `headroom`/`maxDistance` to solveJump): the verifier does that
 * check against the real collision.
 *
 * Knowledge rules (owner, 2026-12-20): a refusal lives in the AttemptMemory of ONE attempt (one action on one target) and is
 * thrown away with it; nothing crosses attempts. A locked door the server reported is world state, not memory: it comes in
 * as `lockedDoors`.
 */
import { Heap } from './navPlanner.js';
import type { NavPoint, NavStep } from './navPlanner.js';
import type { JumpSpec } from './jumpPlan.js';
import type { PlanLeg, RoutePlan } from './routePlan.js';
import { MISS_COST_S } from './navCost.js';

/** The most nodes one search run may expand (Level A). */
export const MAX_LEVEL_A_NODES = 5000;
/** The most times the search runs again after a refusal or a re-cost, one attempt. */
export const MAX_LAZY_RERUNS = 16;
/** The most verifier calls one plan may make. */
export const MAX_VERIFIER_CALLS = 4000;
/** The longest a plan may take on the injected clock, ms. */
export const PLAN_WALL_MS = 8000;
/** How far past the first jump, drop, leap or door the plan is verified before the walk starts, metres of path. */
export const VERIFY_AHEAD_M = 30;
/** A jump's take-off position is remembered to this grid, metres. */
export const TAKEOFF_GRID_M = 0.3;

export type EdgeKind = PlanLeg['kind'];

/** Where a jump, drop or leap takes off and lands: the memory key reads these, and the verifier aims from them. */
export interface EdgeJump { takeoff: NavPoint; landing: NavPoint; /** 'F-run', 'drop', 'leap'... */ mode: string }

/** An edge out of a node, as the graph prices it OPTIMISTICALLY (the verifier may raise it). */
export interface EdgeCandidate {
  kind: EdgeKind;
  to: string;
  /** Seconds, optimistic, including `missRisk * MISS_COST_S` and any damage price. */
  costS: number;
  /** The chance this edge fails (the miss term of costS). */
  missRisk?: number;
  damage?: number;
  /** A door leg: the doorway's key (cellPath.doorKey for a CellGraph) and the Use target. */
  doorKey?: string;
  doorGuid?: number;
  /**
   * A WALK edge only: when the verifier refuses it, refuse every walk that carries the same `refuseInto` for the attempt, not just this edge.
   * The graph sets it where one refusal really is about the destination seen from one side (a walk up a steep sill: every approach to the
   * doorway from that cell fails alike), and names the side in the value (`<node>@<cell>`), so the way back down is not refused with it.
   * Any other walk is refused per edge: a creature on one line says nothing of the other ways to the same node.
   */
  refuseInto?: string;
  jump?: EdgeJump;
}

/** The Level A graph the search runs over. Pure: it answers from data. */
export interface PlanGraph {
  start: string;
  goal: string;
  /**
   * The fastest the body covers ground, m/s: the search's heuristic speed and the floor of any re-cost (no edge is cheaper than its
   * horizontal distance over this). The graph that priced the edges supplies it, so the two cannot disagree.
   */
  runMps: number;
  point(node: string): NavPoint;
  edgesFrom(node: string): EdgeCandidate[];
}

export interface PlanEdge extends EdgeCandidate {
  from: string;
  fromPt: NavPoint;
  toPt: NavPoint;
  /** The AttemptMemory key. */
  key: string;
}

/** What the verifier says of an edge. `ok: false` refuses it for this attempt. `costS` replaces the cost; else `pHit` re-prices the miss term. */
export interface EdgeVerdict { ok: boolean; costS?: number; spec?: JumpSpec; pHit?: number; path?: NavStep[] }

/** Refused edges of ONE attempt (one action on one target). Create it with the attempt, drop it with the attempt. */
export class AttemptMemory {
  private readonly refused = new Set<string>();
  refuse(key: string): void { this.refused.add(key); }
  has(key: string): boolean { return this.refused.has(key); }
  get size(): number { return this.refused.size; }
  keys(): string[] { return [...this.refused]; }
}

const sector8 = (dx: number, dy: number): number => (((Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) % 8) + 8) % 8);
const grid = (v: number): number => Math.round(v / TAKEOFF_GRID_M);

/**
 * The AttemptMemory key of an edge: a door by its doorway (refused both ways, from every approach), a jump, drop or leap by its take-off
 * (to TAKEOFF_GRID_M), the 8-sector direction of the flight, the landing (same grid and floor band of 2 m of height) and the mode, a walk by its
 * nodes (from the start node: the start POINT on the grid, since the start moves between re-plans of one attempt).
 * A walk whose graph set `refuseInto` is refused under that wider key instead (EdgeCandidate.refuseInto).
 */
export function edgeKey(kind: EdgeKind, from: string, c: Pick<EdgeCandidate, 'to' | 'doorKey' | 'jump'>, fromPt: NavPoint, toPt: NavPoint, isStart = false): string {
  if (c.doorKey !== undefined) return `door:${c.doorKey}`;
  if (kind === 'walk' || kind === 'door') return isStart ? `walk:@${grid(fromPt.x)},${grid(fromPt.y)}>${c.to}` : `walk:${from}>${c.to}`;
  const t = c.jump?.takeoff ?? fromPt, l = c.jump?.landing ?? toPt;
  return `${kind}:${grid(t.x)},${grid(t.y)}:${sector8(l.x - t.x, l.y - t.y)}>${grid(l.x)},${grid(l.y)}:${Math.floor(l.z / 2)}:${c.jump?.mode ?? kind}`;
}

/** The memory key of a scoped walk refusal (EdgeCandidate.refuseInto). */
export const intoKey = (scope: string): string => `into:${scope}`;

export interface PlannerLimits { maxNodes: number; maxReruns: number; maxVerifierCalls: number; wallMs: number; verifyAheadM: number }
export const DEFAULT_LIMITS: Readonly<PlannerLimits> = Object.freeze({
  maxNodes: MAX_LEVEL_A_NODES, maxReruns: MAX_LAZY_RERUNS, maxVerifierCalls: MAX_VERIFIER_CALLS, wallMs: PLAN_WALL_MS, verifyAheadM: VERIFY_AHEAD_M,
});

export interface RoutePlannerOptions {
  /** Checks one edge (live collision probes, in the wiring step). Absent: every edge passes as priced. */
  verify?: (edge: PlanEdge) => EdgeVerdict;
  /** This attempt's refusals. Absent: a fresh, empty one. */
  memory?: AttemptMemory;
  /**
   * Doorway keys the server reported locked: world state, so they outlive an attempt (the caller owns the set). For a CellGraph the key is
   * `${a}:${b}` of the two cells with the smaller id first: build it with cellPath.doorKey(a, b). A fake graph names its own keys.
   */
  lockedDoors?: ReadonlySet<string>;
  target?: RoutePlan['target'];
  epoch?: number;
  limits?: Partial<PlannerLimits>;
}

export type CutoffWhy = 'nodes' | 'reruns' | 'verifier' | 'wall';
export type PlanOutcome =
  | { status: 'ok'; plan: RoutePlan }
  /** No path exists given the refusals and the locked doors. */
  | { status: 'none' }
  | { status: 'cutoff'; why: CutoffWhy };

interface Verdict { costS: number; spec?: JumpSpec; path?: NavStep[]; missRisk?: number }

export class RoutePlanner {
  private readonly lim: PlannerLimits;
  readonly memory: AttemptMemory;
  private readonly locked: ReadonlySet<string>;
  private readonly cache = new Map<string, PlanEdge[]>();
  private readonly verdicts = new Map<string, Verdict>();
  private out: PlanOutcome | null = null;
  private began: number | null = null;
  // The search run.
  private phase: 'search' | 'verify' = 'search';
  private open = new Heap();
  private ids = new Map<string, number>();
  private names: string[] = [];
  private g: number[] = [];
  private via: Array<PlanEdge | null> = [];
  private closed: boolean[] = [];
  private expanded = 0;
  // The verify pass.
  private path: PlanEdge[] = [];
  private horizon = 0;
  private startCum: number[] = [];
  private vIdx = 0;
  private changed = false;
  /** Searches run so far, and verifier calls made (counters the caps read; exposed for the caller's log). */
  searches = 0;
  verifierCalls = 0;

  constructor(private readonly graph: PlanGraph, private readonly o: RoutePlannerOptions) {
    this.lim = { ...DEFAULT_LIMITS, ...o.limits };
    this.memory = o.memory ?? new AttemptMemory();
    this.locked = o.lockedDoors ?? new Set<string>();
    this.beginSearch();
  }

  /** The finished outcome, or null while the plan is still being made. */
  get result(): PlanOutcome | null { return this.out; }

  /**
   * Work for about `budgetMs` of `now()` (at least one unit of work, so a zero budget still progresses), then return: the outcome when the
   * plan is done, null when it needs another slice. The plan wall (limits.wallMs) counts from the first call on the same clock.
   */
  step(budgetMs: number, now: () => number): PlanOutcome | null {
    if (this.out) return this.out;
    const t0 = now();
    if (this.began === null) this.began = t0;
    for (;;) {
      if (this.phase === 'search') this.searchUnit(); else this.verifyUnit();
      if (this.out) return this.out;
      const t = now();
      if (t - this.began > this.lim.wallMs) return this.finish({ status: 'cutoff', why: 'wall' });
      if (t - t0 >= budgetMs) return null;
    }
  }

  /** Run to the end on a clock that never advances (the unsliced answer). */
  solve(): PlanOutcome {
    for (;;) { const r = this.step(Infinity, () => 0); if (r) return r; }
  }

  private finish(o: PlanOutcome): PlanOutcome { this.out = o; return o; }

  private edgesOf(node: string): PlanEdge[] {
    let list = this.cache.get(node);
    if (!list) {
      const fromPt = this.graph.point(node);
      list = this.graph.edgesFrom(node).map((c): PlanEdge => {
        const toPt = this.graph.point(c.to);
        return { ...c, from: node, fromPt, toPt, key: edgeKey(c.kind, node, c, fromPt, toPt, node === this.graph.start) };
      });
      this.cache.set(node, list);
    }
    return list;
  }

  /**
   * The verdict cache key: a cost and a verified mark belong to ONE approach (its from-node), though a door's or hop's memory key is
   * shared by every approach to it (an approach from further away walks further).
   */
  private vk(e: PlanEdge): string { return `${e.from}|${e.key}`; }

  private costOf(e: PlanEdge): number { return this.verdicts.get(this.vk(e))?.costS ?? e.costS; }

  private idOf(name: string): number {
    let id = this.ids.get(name);
    if (id === undefined) { id = this.names.length; this.ids.set(name, id); this.names.push(name); this.g.push(Infinity); this.via.push(null); this.closed.push(false); }
    return id;
  }

  private h(name: string): number {
    const p = this.graph.point(name), q = this.graph.point(this.graph.goal);
    return Math.hypot(q.x - p.x, q.y - p.y) / this.graph.runMps;
  }

  private beginSearch(): void {
    this.searches++;
    this.phase = 'search';
    this.open = new Heap();
    this.ids = new Map(); this.names = []; this.g = []; this.via = []; this.closed = [];
    this.expanded = 0;
    const s = this.idOf(this.graph.start);
    this.g[s] = 0;
    this.open.push(s, this.h(this.graph.start));
  }

  /** One A* expansion. */
  private searchUnit(): void {
    if (this.open.size === 0) { this.finish({ status: 'none' }); return; }
    const id = this.open.pop();
    if (this.closed[id]) return;
    const name = this.names[id];
    if (name === this.graph.goal) { this.beginVerify(id); return; }
    this.closed[id] = true;
    if (++this.expanded > this.lim.maxNodes) { this.finish({ status: 'cutoff', why: 'nodes' }); return; }
    for (const e of this.edgesOf(name)) {
      if (e.doorKey !== undefined && this.locked.has(e.doorKey)) continue;
      if (this.memory.has(e.key) || (e.refuseInto !== undefined && this.memory.has(intoKey(e.refuseInto)))) continue;
      const c = this.costOf(e);
      if (!Number.isFinite(c)) continue;
      const tid = this.idOf(e.to);
      if (this.closed[tid]) continue;
      const ng = this.g[id] + c;
      if (ng < this.g[tid]) { this.g[tid] = ng; this.via[tid] = e; this.open.push(tid, ng + this.h(e.to)); }
    }
  }

  private beginVerify(goalId: number): void {
    const path: PlanEdge[] = [];
    for (let id = goalId; this.via[id]; id = this.ids.get(this.via[id]!.from)!) path.unshift(this.via[id]!);
    this.path = path;
    const len = (e: PlanEdge): number => Math.hypot(e.toPt.x - e.fromPt.x, e.toPt.y - e.fromPt.y);
    // The verified window: up to the first jump, drop, leap or door, plus verifyAheadM of path past it (30 m of walking when
    // the route has none).
    let cum = 0, horizon = this.lim.verifyAheadM;
    for (const e of path) {
      cum += len(e);
      if (e.kind !== 'walk') { horizon = cum + this.lim.verifyAheadM; break; }
    }
    this.horizon = horizon;
    this.startCum = [];
    cum = 0;
    for (const e of path) { this.startCum.push(cum); cum += len(e); }
    this.vIdx = 0; this.changed = false;
    this.phase = 'verify';
  }

  /** One verifier call, or the end of the pass. */
  private verifyUnit(): void {
    // Edges already verified (an earlier pass) are skipped; the pass ends at the horizon.
    while (this.vIdx < this.path.length && this.startCum[this.vIdx] < this.horizon && this.verdicts.has(this.vk(this.path[this.vIdx]))) this.vIdx++;
    if (this.vIdx < this.path.length && this.startCum[this.vIdx] >= this.horizon) this.vIdx = this.path.length;
    if (this.vIdx >= this.path.length) {
      if (!this.changed) { this.finish({ status: 'ok', plan: this.buildPlan() }); return; }
      this.rerun();
      return;
    }
    if (this.verifierCalls >= this.lim.maxVerifierCalls) { this.finish({ status: 'cutoff', why: 'verifier' }); return; }
    const e = this.path[this.vIdx];
    this.verifierCalls++;
    const v: EdgeVerdict = this.o.verify ? this.o.verify(e) : { ok: true };
    // Per edge, unless the graph scoped this walk's refusal (refuseInto).
    if (!v.ok) { this.memory.refuse(e.kind === 'walk' && e.refuseInto !== undefined ? intoKey(e.refuseInto) : e.key); this.rerun(); return; }
    const base = e.costS - (e.missRisk ?? 0) * MISS_COST_S;
    const missRisk = v.pHit !== undefined ? Math.min(1, Math.max(0, 1 - v.pHit)) : e.missRisk;
    // No edge is cheaper than its distance at top speed, whatever the verifier says: the search's heuristic needs that.
    const floorS = Math.hypot(e.toPt.x - e.fromPt.x, e.toPt.y - e.fromPt.y) / this.graph.runMps;
    const costS = Math.max(floorS, v.costS ?? (v.pHit !== undefined ? base + (missRisk ?? 0) * MISS_COST_S : e.costS));
    this.verdicts.set(this.vk(e), { costS, spec: v.spec, path: v.path, missRisk });
    if (Math.abs(costS - e.costS) > 1e-9) this.changed = true;
    this.vIdx++;
  }

  private rerun(): void {
    if (this.searches - 1 >= this.lim.maxReruns) { this.finish({ status: 'cutoff', why: 'reruns' }); return; }
    this.beginSearch();
  }

  private buildPlan(): RoutePlan {
    const legs: PlanLeg[] = this.path.map((e): PlanLeg => {
      const v = this.verdicts.get(this.vk(e));
      const leg: PlanLeg = { kind: e.kind, from: e.fromPt, to: e.toPt, costS: this.costOf(e), verified: v !== undefined };
      if (v?.spec) leg.jump = v.spec;
      if (v?.path) leg.path = v.path;
      if (e.doorGuid !== undefined) leg.doorGuid = e.doorGuid;
      const risk = v?.missRisk ?? e.missRisk;
      if (risk !== undefined) leg.missRisk = risk;
      if (e.damage !== undefined) leg.damage = e.damage;
      return leg;
    });
    const p = this.graph.point(this.graph.goal);
    return { epoch: this.o.epoch ?? 0, target: this.o.target ?? { x: p.x, y: p.y, z: p.z }, legs, totalS: legs.reduce((t, l) => t + l.costS, 0), doneIdx: 0 };
  }
}
