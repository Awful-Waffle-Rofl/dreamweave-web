/**
 * DreamWeave fork, auto-play Patrol: where a circular route goes on after a fight (owner 2026-12-07: "sometimes the nav will
 * flip back and go in reverse despite not finishing the full route").
 *
 * The first version went on from the route point NEAREST the character (RoutineEngine.setNearestWaypoint). A fight pulls the
 * character off the line, and the nearest point is as often the one it has just run by as the one ahead: the patrol then turned
 * round and walked back to it, then on again, the lap run backwards for a stretch. Here the route is read as a line with a
 * direction: the character is put on the nearest LEG of it (point k to point k+1, the last back to the first), and goes on to
 * that leg's far end. Every leg runs the way the route goes, so the walk can never go against it; the nearest leg is judged
 * from the leg the run was on, and a leg further round only wins when it is clearly nearer (RESUME_SLACK_M).
 */

import { ROLL_STOREY_M } from './steer.ts';

/** A leg further round the loop than the one the run was on wins only when it is this many metres nearer (so a tie keeps the route's order). */
export const RESUME_SLACK_M = 0.5;

/** The distance (m) from point `p` to the segment `a`-`b`. */
export function distToSegment(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const abx = b.x - a.x, aby = b.y - a.y;
  const len2 = abx * abx + aby * aby;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2)) : 0;
  return Math.hypot(p.x - (a.x + t * abx), p.y - (a.y + t * aby));
}

/** The storey height (m): a leg with both ends further than this off the character's height is on another floor. */
const STOREY_M = ROLL_STOREY_M;

/**
 * The index of the point a circular route goes on to from `me`, never against the route's order. `next`: the point the run was
 * heading for when it was interrupted (RoutineEngine nav.i; the leg walked is next-1 to next, and a walk stopped by a hit or a
 * monster leaves it unreached, see RoutineEngine.visitPoint). Legs are tried from that one round the loop; a leg is taken over an
 * earlier one only when nearer by more than RESUME_SLACK_M. With heights (`zs`: metres per point, `me.z`) a leg whose two ends are
 * both more than a storey off the character's height is another floor's (stacked rooms, a spiral) and is not considered, unless
 * that leaves none. Returns the far end of the chosen leg; `next` itself when the route has fewer than two points.
 */
export function forwardResumeIndex(
  points: ReadonlyArray<{ x: number; y: number }>, next: number, me: { x: number; y: number; z?: number },
  zs?: ReadonlyArray<number | null | undefined>,
): number {
  const n = points.length;
  if (n < 2) return n === 1 ? 0 : next;
  const at = ((next % n) + n) % n;
  const sameStorey = (i: number): boolean => { const z = zs?.[i]; return typeof z !== 'number' || typeof me.z !== 'number' || Math.abs(z - me.z) <= STOREY_M; };
  const usable = (from: number, end: number): boolean => sameStorey(from) || sameStorey(end);
  const anyUsable = !!zs && typeof me.z === 'number' && points.some((_, k) => usable(k, (k + 1) % n));
  let bestEnd = at;
  let bestD = Infinity;
  for (let o = 0; o < n; o++) {
    const from = (((at - 1 + o) % n) + n) % n;
    const end = (from + 1) % n;
    if (anyUsable && !usable(from, end)) continue;
    const d = distToSegment(me, points[from], points[end]);
    if (d < bestD - (o === 0 ? 0 : RESUME_SLACK_M)) { bestD = d; bestEnd = end; }
  }
  return bestEnd;
}
