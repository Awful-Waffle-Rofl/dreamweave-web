/**
 * AGENT.leap-advances-route: which landings of a doorway route's leap count (owner ruling, 2026-12-22: "Accept any
 * landing that advances the current route"; never one that leads backwards or onto a different route).
 *
 * A leap's aim is one point past the far lip, but a strong jumper flies past it. A landing counts when the body, at rest
 * after its slide:
 *   - is within LEAP_NEAR_ROUTE_M, seen from above, of the route from the take-off across the gap and on;
 *   - reaches a route point on the far side by a STRAIGHT walk (straightWalk, on that point's level), which is also what
 *     ties the spot to the route: a corridor beside it with a wall or a detour between is refused;
 *   - leaves at least LEAP_GAIN_M less to go from there than from the take-off.
 * "To go" is the plan distance along the route: to one point, then every segment after it. No point past the next drop
 * or leap counts (those have still to be taken). The walker goes on from the point that leaves the least, so an
 * overshoot past one or two doorways carries on forward (leapWalkOn).
 */
import { straightWalk, type NavPoint, type NavProbe } from './navPlanner.js';

/** A landing farther than this from the route ahead, seen from above, is not on it (m). */
export const LEAP_NEAR_ROUTE_M = 5;
/** A landing must leave at least this much less to go than the take-off did (m). */
export const LEAP_GAIN_M = 1;
/** Route points farther than this from the landing are not tried (m). */
export const LEAP_LOOK_M = 15;
/** A take-off this much farther from the leap's point than the gap is wide is not at its near lip (m). */
const LEAP_AIM_SLACK_M = 3.5;
/** Two ways on within this of each other are the same length (m): the farther route point is taken. */
const LEAP_SAME_M = 0.5;

export interface LeapRoutePoint { x: number; y: number; z?: number; drop?: number; leap?: number }

export interface LeapAdvance {
  /**
   * The index, in the route given, of the point to walk to from a body at rest at `rest` after a jump from `takeoff`
   * (the route's length: the goal itself), or null when the landing does not take the route on.
   */
  (takeoff: NavPoint, rest: NavPoint): number | null;
  /** What the answers depend on besides the two spots (the route), for a search's signature. */
  readonly key: string;
  /** Where a jump for it is aimed: the leap's own point past the far lip, from take-offs no farther than `within` m. */
  readonly aim?: { x: number; y: number; within: number };
}

const planDist = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, a.y - b.y);

function segmentDist(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x, dy = b.y - a.y, l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

/**
 * The rule for one leap: `route` from the leap's own point (route[0]) on, `goal` the walk's goal after it (left out
 * when it has no height: a walk to it could not be told from one to the floor under it).
 */
export function makeLeapAdvance(probe: NavProbe, route: ReadonlyArray<LeapRoutePoint>, goal: LeapRoutePoint | null): LeapAdvance {
  const points: LeapRoutePoint[] = [...route, ...(goal && goal.z !== undefined ? [goal] : [])].map((p) => ({ ...p }));
  let last = 0;
  while (last + 1 < points.length && points[last + 1].drop === undefined && points[last + 1].leap === undefined) last++;
  const after: number[] = new Array(points.length).fill(0);
  for (let i = points.length - 2; i >= 0; i--) after[i] = after[i + 1] + planDist(points[i], points[i + 1]);
  const walks = new Map<string, boolean>();
  const straight = (rest: NavPoint, i: number): boolean => {
    const k = `${Math.round(rest.x * 4)},${Math.round(rest.y * 4)},${Math.round(rest.z * 2)},${i}`;
    let v = walks.get(k);
    if (v === undefined) walks.set(k, (v = straightWalk(probe, rest, points[i])));
    return v;
  };
  const advance = (takeoff: NavPoint, rest: NavPoint): number | null => {
    if (!points.length) return null;
    const before = planDist(takeoff, points[0]) + after[0];
    let off = segmentDist(rest, takeoff, points[0]);
    for (let i = 0; i < last; i++) off = Math.min(off, segmentDist(rest, points[i], points[i + 1]));
    if (off > LEAP_NEAR_ROUTE_M) return null;
    let best: number | null = null, bestLeft = Infinity;
    for (let i = last; i >= 0; i--) {
      const d = planDist(rest, points[i]), left = d + after[i];
      if (d > LEAP_LOOK_M || left > before - LEAP_GAIN_M || left >= bestLeft - LEAP_SAME_M) continue;
      if (straight(rest, i)) { best = i; bestLeft = left; }
    }
    return best;
  };
  const far = points[0];
  return Object.assign(advance, {
    key: points.map((p) => `${Math.round(p.x * 2)}:${Math.round(p.y * 2)}`).join(';'),
    ...(far?.leap !== undefined ? { aim: { x: far.x, y: far.y, within: far.leap + LEAP_AIM_SLACK_M } } : {}),
  });
}

/**
 * The route left after a leap's landing took it on to point `flown`: the points flown past are dropped, and the point
 * walked to next carries no leap mark (the body is across: the walker must not look for that leap again from here).
 */
export function leapWalkOn<T extends { leap?: number }>(route: ReadonlyArray<T>, flown: number): T[] {
  const left = route.slice(flown);
  if (left[0]?.leap !== undefined) left[0] = { ...left[0], leap: undefined };
  return left;
}

/**
 * The verdict on a landed jump of a leap leg: judged by where the body came to rest (the rule), whatever its first
 * touchdown was against the planned one. `advance` null (not a leap's jump): the touchdown's own verdict.
 */
export function judgeLeapLanding(onTargetByTouchdown: boolean, advance: LeapAdvance | null, takeoff: NavPoint, rest: NavPoint): { onTarget: boolean; flown: number | null } {
  if (!advance) return { onTarget: onTargetByTouchdown, flown: null };
  const flown = advance(takeoff, rest);
  return { onTarget: flown !== null, flown };
}
