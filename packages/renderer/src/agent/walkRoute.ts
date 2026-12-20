/**
 * Auto Play P3 F28: the agent walker's planned route as plain data, for the in-world route overlay
 * (dreamweave/autoplay/AgentRouteOverlay.ts). A read-only mirror: AgentApi.walkTo calls `observe` each tick with the
 * arrays it already holds (its collision-checked legs and its doorway route) and `landed` when a jump or drop comes
 * down; nothing here is read back by the walker, so the walk behaves exactly as before.
 *
 * The tracker is OFF until something switches it on (`setEnabled(true)`): main.ts does that only in the agent test
 * bundle (DW_AGENT_BUILD), so a player's walk costs one boolean test per tick and records nothing. A snapshot is a
 * fresh immutable object, built only when the legs, the route or the landings change (a re-plan puts new arrays in
 * place, which is what clears the old route), so a steady tick allocates nothing.
 *
 * Points are agent global metres (x east, y north, z up). A NaN z means "the ground there" (the overlay resolves it).
 */
import type { NavStep } from './navPlanner.js';
import { GRAVITY, isDrop } from './jumpPlan.js';
import type { RoutePlan } from './routePlan.js';

export interface WalkRoutePoint { x: number; y: number; z: number }

/** One stretch of the route: a walk, a jump or a drop. `fromBody`: a walk that starts where the body is now (the overlay uses its live place). */
export interface WalkRouteSegment {
  readonly kind: 'walk' | 'jump' | 'drop';
  readonly a: WalkRoutePoint;
  readonly b: WalkRoutePoint;
  readonly fromBody: boolean;
  /** A stretch the walker has not searched yet: a straight line through the route's remaining doorways to the goal (drawn sparser). */
  readonly ahead: boolean;
  /** A jump or drop: how high the arc rises above the straight line from `a` to `b`, metres (from the flight time). */
  readonly lift: number;
}
/** A doorway the route passes; `leap` a running jump across a floorless cell, `drop` a floor opening the route falls through. */
export interface WalkRouteDoorway extends WalkRoutePoint { readonly leap: boolean; readonly drop: boolean }
/** Where a jump or drop really came down, and the landing it planned. `off`: it landed off the plan. */
export interface WalkRouteLanding { readonly at: WalkRoutePoint; readonly plan: WalkRoutePoint; readonly off: boolean; readonly kind: 'jump' | 'drop' }

/** The jump bench's rings for the current jump (jumpBench.ts): the take-off spot, the planned touchdown with its tolerance, and where the last few jumps really came down. */
export interface WalkRouteBench {
  readonly source: WalkRoutePoint | null;
  readonly target: WalkRoutePoint | null;
  /** The target ring's radius: the touchdown tolerance, m. */
  readonly tolM: number;
  readonly landings: ReadonlyArray<{ readonly at: WalkRoutePoint; readonly ok: boolean }>;
}

export interface WalkRouteSnapshot {
  /** The tracker's switch (a snapshot with it off is empty). */
  readonly enabled: boolean;
  /** A walk is under way. */
  readonly active: boolean;
  /** Grows with every change of what is drawn. */
  readonly epoch: number;
  readonly segments: ReadonlyArray<WalkRouteSegment>;
  readonly doorways: ReadonlyArray<WalkRouteDoorway>;
  /** The portals the walk is going to use (the walk's own goal when it enters a portal). */
  readonly portals: ReadonlyArray<WalkRoutePoint>;
  readonly landings: ReadonlyArray<WalkRouteLanding>;
  /** Where the line ahead was cut at WALK_ROUTE_MAX_AHEAD_M (the route goes on past it), or null when the line reaches the goal. */
  readonly aheadEnd: WalkRoutePoint | null;
  /**
   * The landblock id (0xXXYY0000) the route was planned in, when the walker said (observe's `frame`). A dungeon's cells sit
   * at local coordinates outside 0..192 m (landblock 0x8A02 reaches y -74), so the overlay trusts the points of a route
   * planned in the viewer's own landblock without the 0..192 test.
   */
  readonly frame?: number;
  /** The bench's rings; absent (or null) when no bench round is drawing. Drawn without a walk under way. */
  readonly bench?: WalkRouteBench | null;
}

/** The bench keeps this many touchdown markers (the spread of the last few jumps). */
export const WALK_ROUTE_BENCH_LANDINGS_KEPT = 6;

/** The last few landings kept (oldest dropped). */
export const WALK_ROUTE_LANDINGS_KEPT = 4;
/** At most this many legs, doorways and portals are carried (a far route is planned a stretch at a time anyway). */
export const WALK_ROUTE_MAX_LEGS = 24;
export const WALK_ROUTE_MAX_DOORWAYS = 16;
/** A walk stretch to a take-off shorter than this is not drawn (the body is on it). */
const MIN_WALK_M = 0.3;
const MIN_LIFT_M = 0.3, MAX_LIFT_M = 6;
/** The unsearched stretch beyond the legs is carried only this far (metres of line, counted from its first point: the body's own distance to it is not known here), and a goal that moved less than this is the same goal. */
export const WALK_ROUTE_MAX_AHEAD_M = 120;
const GOAL_SAME_M = 0.5;

/** The doorway-route step as the walker holds it (AgentApi's RouteStep, structurally). */
export interface WalkRouteStepLike { x: number; y: number; z?: number; drop?: number; landing?: number; leap?: number }

const OFF: WalkRouteSnapshot = Object.freeze({ enabled: false, active: false, epoch: 0, segments: [], doorways: [], portals: [], landings: [], aheadEnd: null });

const liftOf = (flightS: number): number => Math.min(MAX_LIFT_M, Math.max(MIN_LIFT_M, (GRAVITY * flightS * flightS) / 8));
const pt = (x: number, y: number, z: number | undefined): WalkRoutePoint => ({ x, y, z: z === undefined ? NaN : z });

export class WalkRouteTracker {
  private on = false;
  private walkSeq = 0;
  private live = false;
  private epochN = 0;
  private snap: WalkRouteSnapshot = OFF;
  private landings: WalkRouteLanding[] = [];
  // What the snapshot was last built from (a change in any of these rebuilds it).
  private legsRef: ReadonlyArray<NavStep> | null = null;
  private legsLen = -1;
  private legsHead: NavStep | undefined;
  private routeRef: ReadonlyArray<WalkRouteStepLike> | null = null;
  private routeLen = -1;
  private routeHead: WalkRouteStepLike | undefined;
  private frame: number | undefined;
  private portal: WalkRoutePoint | null = null;
  private goal: WalkRoutePoint | null = null;
  private planRef: RoutePlan | null = null;
  private planEpoch = -1;
  private planDone = -1;
  private planLen = -1;
  private dirty = true;
  private benchSource: WalkRoutePoint | null = null;
  private benchTarget: WalkRoutePoint | null = null;
  private benchTol = 0;
  private benchLandings: Array<{ at: WalkRoutePoint; ok: boolean }> = [];
  private benchOn = false;
  private benchSnap: WalkRouteBench | null = null;

  get enabled(): boolean { return this.on; }
  setEnabled(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    this.dirty = true;
    this.rebuild();
  }

  /** A walk starts: forgets the last walk's route and landings. Returns the walk's token (pass it to the other calls). */
  begin(): number {
    this.walkSeq++;
    this.live = true;
    this.landings = [];
    this.legsRef = null; this.legsLen = -1; this.legsHead = undefined;
    this.routeRef = null; this.routeLen = -1; this.routeHead = undefined;
    this.frame = undefined;
    this.portal = null; this.goal = null;
    this.planRef = null; this.planEpoch = -1; this.planDone = -1; this.planLen = -1;
    this.dirty = true;
    this.rebuild();
    return this.walkSeq;
  }

  /** The walk ended (or was replaced): nothing is drawn. A stale token (an older walk's cleanup after a newer walk began) is ignored. */
  end(token: number): void {
    if (token !== this.walkSeq || !this.live) return;
    this.live = false;
    this.legsRef = null; this.routeRef = null; this.planRef = null;
    this.dirty = true;
    this.rebuild();
  }

  /**
   * Each walk tick: the legs and the doorway route the walker holds now, the walk's goal, and whether the goal is a portal it
   * enters. A straight leg has no searched legs (the walker steers at its aim), so the route is also drawn as a straight line
   * from the body through the doorways still ahead to the goal. Rebuilds the snapshot only when something changed (a re-plan
   * assigns new arrays; a leg or doorway passed shortens them; the goal moved).
   *
   * A MOVING goal (a follow of a walking player or monster) moves more than GOAL_SAME_M between most ticks, so the snapshot is
   * rebuilt on most of them: one small object graph per walk tick (no more than the walker's own per-tick work), and only while
   * the agent test bundle has the overlay on. A steady goal (a place, a door, a portal, a standing NPC) rebuilds nothing.
   * `frame`: the landblock id the route is planned in (the snapshot carries it; see WalkRouteSnapshot.frame).
   */
  observe(token: number, legs: ReadonlyArray<NavStep>, route: ReadonlyArray<WalkRouteStepLike>, goal: { x: number; y: number; z?: number } | null = null, goalIsPortal = false, frame?: number): void {
    if (!this.on || token !== this.walkSeq || !this.live) return;
    const g = this.goal;
    const goalSame = goal === null ? g === null : g !== null && Math.abs(goal.x - g.x) < GOAL_SAME_M && Math.abs(goal.y - g.y) < GOAL_SAME_M;
    const wantPortal = goal !== null && goalIsPortal;
    const same = legs === this.legsRef && legs.length === this.legsLen && legs[0] === this.legsHead
      && route === this.routeRef && route.length === this.routeLen && route[0] === this.routeHead
      && goalSame && wantPortal === (this.portal !== null) && frame === this.frame;
    if (same && !this.dirty) return;
    this.planRef = null;
    this.legsRef = legs; this.legsLen = legs.length; this.legsHead = legs[0];
    this.routeRef = route; this.routeLen = route.length; this.routeHead = route[0];
    this.frame = frame;
    this.goal = goal ? pt(goal.x, goal.y, goal.z) : null;
    this.portal = wantPortal ? this.goal : null;
    this.dirty = true;
    this.rebuild();
  }

  /**
   * Each walk tick (the planner's feed): the complete route plan. Walk legs become walk dots, door legs walk dots plus a doorway
   * ring at the door, jump, drop and leap legs a jump arc; an unverified leg is drawn as `ahead` (the dim line). The window starts
   * at `doneIdx` and is cut at WALK_ROUTE_MAX_AHEAD_M of line. A new `epoch`, a new `doneIdx` or a different leg count re-lays
   * the snapshot out; the same plan seen again allocates nothing. A later `observe` takes over from the plan.
   */
  observePlan(token: number, plan: RoutePlan): void {
    if (!this.on || token !== this.walkSeq || !this.live) return;
    if (plan === this.planRef && plan.epoch === this.planEpoch && plan.doneIdx === this.planDone && plan.legs.length === this.planLen && !this.dirty) return;
    this.planRef = plan; this.planEpoch = plan.epoch; this.planDone = plan.doneIdx; this.planLen = plan.legs.length;
    this.legsRef = null; this.routeRef = null;
    this.goal = pt(plan.target.x, plan.target.y, plan.target.z);
    this.portal = null;
    this.dirty = true;
    this.rebuild();
  }

  /** A jump or drop came down: `plan` is the landing it planned, `at` where the body is. Kept (the last few) until the walk ends. */
  landed(token: number, kind: 'jump' | 'drop', plan: WalkRoutePoint, at: WalkRoutePoint, off: boolean): void {
    if (!this.on || token !== this.walkSeq || !this.live) return;
    this.landings.push({ kind, plan: { x: plan.x, y: plan.y, z: plan.z }, at: { x: at.x, y: at.y, z: at.z }, off });
    while (this.landings.length > WALK_ROUTE_LANDINGS_KEPT) this.landings.shift();
    this.dirty = true;
    this.rebuild();
  }

  /**
   * A bench row starts: the take-off spot and (when known) the planned touchdown with its tolerance radius. Clears the last row's source and target
   * rings and keeps the touchdown markers (the last WALK_ROUTE_BENCH_LANDINGS_KEPT). Ignored while the tracker is off.
   */
  benchRow(source: WalkRoutePoint, target: WalkRoutePoint | null, tolM: number): void {
    if (!this.on) return;
    this.benchOn = true;
    this.benchSource = { x: source.x, y: source.y, z: source.z };
    this.benchTarget = target ? { x: target.x, y: target.y, z: target.z } : null;
    this.benchTol = tolM;
    this.benchRebuild();
  }

  /** The planned touchdown of the row under way, once it is known (the first jump has no plan until it has launched). */
  benchPlan(target: WalkRoutePoint): void {
    if (!this.on || !this.benchOn) return;
    this.benchTarget = { x: target.x, y: target.y, z: target.z };
    this.benchRebuild();
  }

  /** Where the jump really came down; `ok` = within the tolerance of the target (green), else red. */
  benchLanded(at: WalkRoutePoint, ok: boolean): void {
    if (!this.on || !this.benchOn) return;
    this.benchLandings.push({ at: { x: at.x, y: at.y, z: at.z }, ok });
    while (this.benchLandings.length > WALK_ROUTE_BENCH_LANDINGS_KEPT) this.benchLandings.shift();
    this.benchRebuild();
  }

  /** The bench is over: nothing of it is drawn. */
  benchEnd(): void {
    if (!this.benchOn) return;
    this.benchOn = false;
    this.benchSource = null; this.benchTarget = null; this.benchLandings = [];
    this.benchRebuild();
  }

  private benchRebuild(): void {
    this.benchSnap = this.benchOn ? { source: this.benchSource, target: this.benchTarget, tolM: this.benchTol, landings: this.benchLandings.slice() } : null;
    this.dirty = true;
    this.rebuild();
  }

  /** What to draw now (the same object until something changes). */
  snapshot(): WalkRouteSnapshot { return this.snap; }

  /** The walk's snapshot, with the bench's rings added when a bench round is drawing. */
  private rebuild(): void {
    if (!this.dirty) return;
    this.build();
    if (this.on && this.benchSnap) this.snap = { ...this.snap, enabled: true, bench: this.benchSnap };
  }

  private build(): void {
    if (!this.dirty) return;
    this.dirty = false;
    if (!this.on) { this.snap = OFF; return; }
    this.epochN++;
    if (this.live && this.planRef) { this.snap = this.buildPlan(this.planRef); return; }
    if (!this.live || !this.legsRef || !this.routeRef) {
      this.snap = { enabled: true, active: this.live, epoch: this.epochN, segments: [], doorways: [], portals: this.portal ? [this.portal] : [], landings: this.live ? this.landings.slice() : [], aheadEnd: null, ...this.frameField() };
      return;
    }
    const segments: WalkRouteSegment[] = [];
    let prev: WalkRoutePoint | null = null; // null: the body
    const n = Math.min(this.legsRef.length, WALK_ROUTE_MAX_LEGS);
    for (let i = 0; i < n; i++) {
      const leg = this.legsRef[i];
      const j = leg.jump;
      if (j) {
        const a = pt(j.from.x, j.from.y, j.from.z), b = pt(j.to.x, j.to.y, j.to.z);
        if (prev === null) segments.push({ kind: 'walk', a, b: a, fromBody: true, ahead: false, lift: 0 });
        else if (Math.hypot(prev.x - a.x, prev.y - a.y) > MIN_WALK_M) segments.push({ kind: 'walk', a: prev, b: a, fromBody: false, ahead: false, lift: 0 });
        segments.push({ kind: isDrop(j) ? 'drop' : 'jump', a, b, fromBody: false, ahead: false, lift: liftOf(j.flight) });
        prev = b;
      } else {
        const b = pt(leg.x, leg.y, leg.z);
        segments.push(prev === null ? { kind: 'walk', a: b, b, fromBody: true, ahead: false, lift: 0 } : { kind: 'walk', a: prev, b, fromBody: false, ahead: false, lift: 0 });
        prev = b;
      }
    }
    // Beyond the legs: the doorways still ahead (the legs end at the first, when there are legs) and the goal, as straight lines.
    // The line stops at WALK_ROUTE_MAX_AHEAD_M: the stretch that crosses it is clipped there and `aheadEnd` marks the cut.
    let aheadM = 0;
    let aheadEnd: WalkRoutePoint | null = null;
    const ahead = (to: WalkRoutePoint): void => {
      if (aheadEnd !== null) return;
      const len = prev === null ? NaN : Math.hypot(to.x - prev.x, to.y - prev.y);
      if (prev !== null && !(len > MIN_WALK_M)) return;
      let end = to;
      if (prev !== null && aheadM + len > WALK_ROUTE_MAX_AHEAD_M) {
        const t = Math.max(0, (WALK_ROUTE_MAX_AHEAD_M - aheadM) / len);
        end = { x: prev.x + (to.x - prev.x) * t, y: prev.y + (to.y - prev.y) * t, z: Number.isFinite(prev.z) && Number.isFinite(to.z) ? prev.z + (to.z - prev.z) * t : to.z };
        aheadEnd = end;
      }
      segments.push(prev === null ? { kind: 'walk', a: end, b: end, fromBody: true, ahead: true, lift: 0 } : { kind: 'walk', a: prev, b: end, fromBody: false, ahead: true, lift: 0 });
      aheadM += Number.isFinite(len) ? len : 0;
      prev = end;
    };
    for (let i = n > 0 ? 1 : 0; i < Math.min(this.routeRef.length, WALK_ROUTE_MAX_DOORWAYS); i++) {
      const r = this.routeRef[i];
      ahead(pt(r.x, r.y, r.drop !== undefined && r.landing !== undefined ? r.landing : r.z));
    }
    if (this.goal && !this.portal) ahead(this.goal);
    else if (this.portal) ahead(this.portal);
    const doorways: WalkRouteDoorway[] = [];
    const m = Math.min(this.routeRef.length, WALK_ROUTE_MAX_DOORWAYS);
    for (let i = 0; i < m; i++) {
      const r = this.routeRef[i];
      const z = r.drop !== undefined && r.landing !== undefined ? r.landing : r.z;
      doorways.push({ x: r.x, y: r.y, z: z === undefined ? NaN : z, leap: r.leap !== undefined, drop: r.drop !== undefined });
    }
    this.snap = { enabled: true, active: true, epoch: this.epochN, segments, doorways, portals: this.portal ? [this.portal] : [], landings: this.landings.slice(), aheadEnd, ...this.frameField() };
  }

  private frameField(): { frame?: number } { return this.frame === undefined ? {} : { frame: this.frame }; }

  private buildPlan(plan: RoutePlan): WalkRouteSnapshot {
    const segments: WalkRouteSegment[] = [];
    const doorways: WalkRouteDoorway[] = [];
    let prev: WalkRoutePoint | null = null; // null: the body
    let lineM = 0;
    let aheadEnd: WalkRoutePoint | null = null;
    /** Adds a walk stretch to `to`; returns false once the line is cut at the limit. */
    const walkTo = (to: WalkRoutePoint, ahead: boolean): boolean => {
      if (prev === null) { segments.push({ kind: 'walk', a: to, b: to, fromBody: true, ahead, lift: 0 }); prev = to; return true; }
      const len = Math.hypot(to.x - prev.x, to.y - prev.y);
      if (!(len > MIN_WALK_M)) return true;
      if (lineM + len > WALK_ROUTE_MAX_AHEAD_M) {
        const t = Math.max(0, (WALK_ROUTE_MAX_AHEAD_M - lineM) / len);
        const end = { x: prev.x + (to.x - prev.x) * t, y: prev.y + (to.y - prev.y) * t, z: Number.isFinite(prev.z) && Number.isFinite(to.z) ? prev.z + (to.z - prev.z) * t : to.z };
        segments.push({ kind: 'walk', a: prev, b: end, fromBody: false, ahead, lift: 0 });
        aheadEnd = end;
        return false;
      }
      segments.push({ kind: 'walk', a: prev, b: to, fromBody: false, ahead, lift: 0 });
      lineM += len; prev = to;
      return true;
    };
    const last = Math.min(plan.legs.length, Math.max(0, plan.doneIdx) + WALK_ROUTE_MAX_LEGS);
    for (let i = Math.max(0, plan.doneIdx); i < last; i++) {
      const leg = plan.legs[i];
      const ahead = !leg.verified;
      const from = pt(leg.from.x, leg.from.y, leg.from.z), to = pt(leg.to.x, leg.to.y, leg.to.z);
      if (leg.kind === 'walk' || leg.kind === 'door') {
        if (prev === null && !walkTo(from, ahead)) return this.planSnap(segments, doorways, aheadEnd); // the body marker sits at the leg's start
        if (leg.path && leg.path.length > 0) {
          for (const s of leg.path) if (!walkTo(pt(s.x, s.y, s.z), ahead)) return this.planSnap(segments, doorways, aheadEnd);
        } else if (!walkTo(to, ahead)) return this.planSnap(segments, doorways, aheadEnd);
        if (leg.kind === 'door') doorways.push({ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2, z: (from.z + to.z) / 2, leap: false, drop: false });
      } else {
        if (!walkTo(from, ahead)) break;
        const drop = leg.kind === 'drop' || (leg.kind !== 'leap' && isDrop(leg));
        const flightS = leg.jump ? leg.jump.flight : drop ? Math.sqrt((2 * Math.max(0, leg.from.z - leg.to.z)) / GRAVITY) : 0.8;
        segments.push({ kind: drop ? 'drop' : 'jump', a: from, b: to, fromBody: false, ahead, lift: liftOf(flightS) });
        prev = to;
      }
    }
    return this.planSnap(segments, doorways, aheadEnd);
  }

  private planSnap(segments: WalkRouteSegment[], doorways: WalkRouteDoorway[], aheadEnd: WalkRoutePoint | null): WalkRouteSnapshot {
    return { enabled: true, active: true, epoch: this.epochN, segments, doorways, portals: [], landings: this.landings.slice(), aheadEnd };
  }
}
