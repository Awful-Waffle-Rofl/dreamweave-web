/**
 * The client's local route planner: a way from where the body stands to a point, round the bodies standing on it (NPCs, vendors, players,
 * monsters) and the static geometry the client's own movement collision knows (walls, pillars, props, door frames).
 *
 * One module for every walker that has a goal in the same landblock or dungeon: Auto Fight's melee approach (AgentApi.attack, VtMacro) and the
 * route follower's walk legs (travelHost.ts) call it before they set off, so a straight line that is blocked is never the first thing tried.
 *
 * What it reuses, and adds nothing to:
 *  - navPlanner.ts: `straightWalk` (a straight walk arrives, tested leg by leg with the probe) and `planPath` (A* over a grid, every edge an
 *    edge the probe walks). The probe is host.navProbe, the client's own movement collision (OutdoorMovement.stepPlayerMovement and the
 *    cell/environment collision), so walls and props are not guessed.
 *  - portalAvoid.ts: `avoidDisks`, the probe wrapper that stops a walk at the rim of a floor disk. Creature bodies are disks, exactly as
 *    the walk planner's own NPC disks are (AgentApi.walkTo npcDisks): they block a body as walls do (CPhysicsObj::FindObjCollisions) and
 *    they are not in the collision the probe walks.
 *
 * What it adds: the decision (direct, around or none), the waypoints (the grid path with the points a straight walk can skip taken out), and a
 * replan rule (LocalPlanCache). Pure: no host, no clock but the one passed in, so a fake world drives it.
 */
import { planPath, straightWalk, type NavPoint, type NavProbe } from './navPlanner.js';
import { avoidDisks, type AvoidDisk } from './portalAvoid.js';

/** A body on the floor to keep out of: centre, radius (its own plus the walker's, so a walker's centre may not enter it), height. */
export interface PlanBody extends AvoidDisk {
  guid?: number;
  label?: string;
  /** Stands where it is (an NPC, a vendor): never a pack-mate that moves aside or comes at you, so it is an obstacle even beside an attack's goal. */
  fixed?: boolean;
}

/** The goal's floor: a body standing within this of the goal (m, beyond its radius) is the goal's own and is left out. */
export const GOAL_BODY_SLACK_M = 0.5;
/** How far beyond the start-to-goal box the grid search may wander (m). */
export const LOCAL_MARGIN_M = 12;
/** The grid search's budget: points expanded before it says there is no way. */
export const LOCAL_MAX_NODES = 4000;
/** Grid spacing (m): under the body's diameter, so a gap the body fits through is not skipped. */
export const LOCAL_SPACING_M = 0.6;
/** A planned detour is replanned when the goal has moved this far (m). */
export const REPLAN_GOAL_M = 1.5;
/** ... or when a body has moved this far (m), or one appeared or left. */
export const REPLAN_BODY_M = 0.75;
/** A body's disk may not swallow the walker's own start: it is cut back to this far short of the walker (m). */
const START_CLEAR_M = 0.05;

export type LocalPlan =
  /** Nothing in the way: a straight walk arrives. */
  | { kind: 'direct' }
  /** The straight line is blocked; `waypoints` go round (the goal last). `blockers` are the bodies on the straight line, `staticBlock` a wall or prop. */
  | { kind: 'around'; waypoints: NavPoint[]; blockers: PlanBody[]; staticBlock: boolean }
  /** Blocked and no way found within the search's box: the caller falls back (a sidestep, another target). */
  | { kind: 'none'; blockers: PlanBody[]; staticBlock: boolean };

export interface LocalPlanInput {
  /** The client's movement collision (host.navProbe); absent: no static geometry is known and only the bodies count. */
  probe?: NavProbe | undefined;
  from: NavPoint;
  goal: { x: number; y: number; z?: number };
  bodies: ReadonlyArray<PlanBody>;
  /** How near the goal ends the walk (m). Default the grid spacing. */
  within?: number;
  /**
   * `own` (the default, a walk TO a place or a body): a body whose disk reaches within GOAL_BODY_SLACK_M of the goal is the goal's own (the
   * one being walked to) and is left out. `obstacles` (an attack: the goal is the target, and the target itself is not in `bodies`): a FIXED
   * body (an NPC or vendor) is an obstacle however near the goal it stands, even one whose disk holds the goal (the Training Master 1 m from
   * the Sparring Golem). A body that moves (a monster, a player: a pack-mate beside the target) still counts as the goal's own there, as it
   * always did: it comes at you or steps aside, and detouring round every neighbour of a target would delay every attack on a pack.
   */
  goalBodies?: 'own' | 'obstacles';
}

/** The probe of a world with no collision data: every step arrives (only the bodies then block). */
export const openProbe: NavProbe = (from, to) => ({ x: to.x, y: to.y, z: from.z });

function segDist(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** The bodies the plan reckons with: not the goal's own, and none swallowing the walker (a body pressed against one is cut back, so the planner can leave it). */
export function bodiesFor(from: NavPoint, goal: { x: number; y: number }, bodies: ReadonlyArray<PlanBody>, goalBodies: 'own' | 'obstacles' = 'own'): PlanBody[] {
  const out: PlanBody[] = [];
  for (const b of bodies) {
    if ((goalBodies === 'own' || !b.fixed) && Math.hypot(goal.x - b.x, goal.y - b.y) < b.r + GOAL_BODY_SLACK_M) continue;
    const d = Math.hypot(from.x - b.x, from.y - b.y);
    out.push(d < b.r ? { ...b, r: Math.max(0.05, d - START_CLEAR_M) } : b);
  }
  return out;
}

/** The bodies a straight walk from `from` to `goal` passes through (the line comes within a body's radius of its centre), on the walker's floor. */
export function bodiesOnLine(from: NavPoint, goal: { x: number; y: number }, bodies: ReadonlyArray<PlanBody>): PlanBody[] {
  return bodies.filter((b) => Math.abs(b.z - from.z) <= (b.span ?? 3) && segDist(b, from, goal) < b.r);
}

/** The grid path with every point a straight walk (the same probe) can skip taken out: the corners to walk to, the goal last. */
export function simplify(probe: NavProbe, from: NavPoint, path: ReadonlyArray<NavPoint>): NavPoint[] {
  const pts = path.slice(0, 80);
  const out: NavPoint[] = [];
  let cur = from;
  let i = 0;
  while (i < pts.length) {
    let j = pts.length - 1;
    while (j > i && !straightWalk(probe, cur, pts[j]!)) j--;
    out.push(pts[j]!);
    cur = pts[j]!;
    i = j + 1;
  }
  return out;
}

/** The plan from `from` to `goal`. */
export function planLocal(inp: LocalPlanInput): LocalPlan {
  const raw = inp.probe ?? openProbe;
  const { from, goal } = inp;
  const bodies = bodiesFor(from, goal, inp.bodies, inp.goalBodies);
  const blockers = bodiesOnLine(from, goal, bodies);
  const staticBlock = inp.probe ? !straightWalk(raw, from, goal) : false;
  if (!blockers.length && !staticBlock) return { kind: 'direct' };
  const wrapped = avoidDisks(raw, () => bodies);
  const within = Math.max(inp.within ?? LOCAL_SPACING_M, LOCAL_SPACING_M);
  const r = planPath(wrapped, from, goal, { spacing: LOCAL_SPACING_M, margin: LOCAL_MARGIN_M, within, maxNodes: LOCAL_MAX_NODES });
  if (r.status !== 'found') return { kind: 'none', blockers, staticBlock };
  const waypoints = simplify(wrapped, from, r.path);
  return waypoints.length ? { kind: 'around', waypoints, blockers, staticBlock } : { kind: 'direct' };
}

/** What a plan was made from: the goal, and each body's place, to tell whether a replan is due. */
interface Made { goal: { x: number; y: number }; bodies: Array<{ x: number; y: number; guid?: number }>; plan: LocalPlan }

/**
 * Keeps a plan until the world it was made in has changed: the goal moved REPLAN_GOAL_M, a body moved REPLAN_BODY_M, or one came or left. A
 * `direct` plan is re-read the same way, so a body that steps onto the line is found at the next look.
 */
export class LocalPlanCache {
  private made: Made | null = null;

  plan(inp: LocalPlanInput): LocalPlan {
    const m = this.made;
    if (m && this.same(m, inp)) return m.plan;
    const plan = planLocal(inp);
    this.made = { goal: { x: inp.goal.x, y: inp.goal.y }, bodies: inp.bodies.map((b) => ({ x: b.x, y: b.y, ...(b.guid !== undefined ? { guid: b.guid } : {}) })), plan };
    return plan;
  }

  reset(): void { this.made = null; }

  private same(m: Made, inp: LocalPlanInput): boolean {
    if (Math.hypot(m.goal.x - inp.goal.x, m.goal.y - inp.goal.y) >= REPLAN_GOAL_M) return false;
    if (m.bodies.length !== inp.bodies.length) return false;
    return inp.bodies.every((b, i) => Math.hypot(b.x - m.bodies[i]!.x, b.y - m.bodies[i]!.y) < REPLAN_BODY_M && b.guid === m.bodies[i]!.guid);
  }
}

/** A short text of what stood in the way, for the walker's log. */
export function blockersText(plan: LocalPlan): string {
  if (plan.kind === 'direct') return 'nothing in the way';
  const names = plan.blockers.map((b) => b.label ?? 'a body');
  return [...names, ...(plan.staticBlock ? ['a wall or prop'] : [])].join(', ') || 'something';
}
