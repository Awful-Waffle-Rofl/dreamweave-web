/**
 * DreamWeave fork, auto-play Patrol: where a circular route goes on after a fight (owner 2026-12-07: "sometimes the nav will
 * flip back and go in reverse despite not finishing the full route").
 *
 * The first version went on from the route point NEAREST the character (RoutineEngine.setNearestWaypoint). A fight pulls the
 * character off the line, and the nearest point is as often the one it has just run by as the one ahead: the patrol then turned
 * round and walked back to it, the lap run backwards for a stretch. A second version put the character on the nearest LEG by
 * its straight chord; on a dungeon tour, whose legs are 15-40 m and wind through doorways, the chord is not where the body walks,
 * and a replay over real tours resumed at the wrong point 42% of the time (a later one, which skips its coverage, or an earlier
 * one, which turns round).
 *
 * Now there is no search. A walk stopped by a hit or a monster does not advance the route (RoutineEngine.visitPoint), so after the
 * fight `nav.i` IS the point the run was heading for: the way on is to walk to it again, which can neither skip a point nor go
 * against the route. Geometry is a last resort, for a character carried far off the route (further than offRouteM of each leg
 * next to `next`): then the nearer of those two legs, and the forward one on a tie, never a leg further round.
 *
 * Far off is measured against the leg, not a fixed distance: offRouteM(leg) = max(OFF_ROUTE_MIN_M, OFF_ROUTE_CHORD_FACTOR x the
 * leg's chord length). A tour leg winds through doorways, so the body on its real path is far from its chord, and the longer the
 * chord the further the path can stray (replayed over real dungeon tours: the chord-to-path deviation was 20 m at the 90th
 * percentile and 49 m at the 99th, past the 30 m this first used).
 */
import { ROLL_STOREY_M } from './steer.ts';

/** The least a leg's off-route distance is (m), however short its chord. */
export const OFF_ROUTE_MIN_M = 50;
/** A leg's off-route distance is at least this many times its chord length (a longer leg can wind further from it). */
export const OFF_ROUTE_CHORD_FACTOR = 1.5;
/** How far (m) from the leg `a`-`b`, measured to its chord, the character may be and still count as on the route: max(OFF_ROUTE_MIN_M, OFF_ROUTE_CHORD_FACTOR x chord). */
export const offRouteM = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
  Math.max(OFF_ROUTE_MIN_M, OFF_ROUTE_CHORD_FACTOR * Math.hypot(b.x - a.x, b.y - a.y));
/** The forward leg wins only when nearer by more than this (m): a tie keeps the point the run was heading for. */
export const RESUME_SLACK_M = 0.5;

/** The distance (m) from point `p` to the segment `a`-`b`. */
export function distToSegment(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const abx = b.x - a.x, aby = b.y - a.y;
  const len2 = abx * abx + aby * aby;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2)) : 0;
  return Math.hypot(p.x - (a.x + t * abx), p.y - (a.y + t * aby));
}

/**
 * The index of the point a circular route goes on to after an interruption: `next` (nav.i, the point the run was heading for),
 * unless the character is further than offRouteM from both the leg that ends at it and the leg that leaves it, and nearer the
 * second by more than RESUME_SLACK_M: then the far end of that leg (`next + 1`). With heights (`zs`: metres per point, `me.z`) the
 * forward leg is passed over when both its ends are more than a storey off the character's height. A point without coordinates
 * (null) in either leg leaves `next`.
 */
export function forwardResumeIndex(
  points: ReadonlyArray<{ x: number; y: number } | null>, next: number, me: { x: number; y: number; z?: number },
  zs?: ReadonlyArray<number | null | undefined>,
): number {
  const n = points.length;
  if (n < 2) return n === 1 ? 0 : next;
  const at = ((next % n) + n) % n;
  const prev = (at + n - 1) % n, after = (at + 1) % n;
  const a = points[prev], b = points[at], c = points[after];
  if (!a || !b || !c) return at;
  const dCur = distToSegment(me, a, b), dFwd = distToSegment(me, b, c);
  if (dCur <= offRouteM(a, b) || dFwd <= offRouteM(b, c)) return at;
  const storey = (i: number): boolean => { const z = zs?.[i]; return typeof z !== 'number' || typeof me.z !== 'number' || Math.abs(z - me.z) <= ROLL_STOREY_M; };
  if (!storey(at) && !storey(after)) return at;
  return dFwd < dCur - RESUME_SLACK_M ? after : at;
}
