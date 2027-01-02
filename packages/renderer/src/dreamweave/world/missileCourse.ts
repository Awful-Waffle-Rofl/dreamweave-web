/**
 * A flying missile's course: what of the buildings and scenery it can meet, listed once per flight.
 *
 * Without it every move of every missile searches the collision grids around it (DungeonCollision.sweepSphere). A missile
 * flies a straight ground line from its launch (gravity bends the path only up and down), so the sources whose ground
 * disc comes within reach of that line are all it can meet, each on one stretch of it. The course holds them, and a move
 * tests those whose stretch it is in (DungeonCollision.sweepListed). The answers are sweepSphere's, bit for bit.
 *
 * There are no hooks: every move checks that the course still holds (same collider, same registered sources, same radius,
 * both ends on the line and inside the listed length) and lists again from that move when it does not. A turn, a bounce
 * or a server position shows up as a move off the line. The ground (MissilePhysics.sweepHeightfield) is not listed.
 */
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import {
  SOURCE_CELL, SOURCE_CYLINDER, SOURCE_ENV_BOUNDS, SOURCE_SPHERE, type DungeonCollision, type ListedSource, type SourceList,
  type SourceSink,
} from '../../world/DungeonCollision.js';
import type { GridEntry } from '../../world/CollisionGrid.js';
import type { MissileContact, V3 } from '../../world/MissilePhysics.js';

/** On by default in DreamWeave: it changes no result, only the cost. */
export const MISSILE_COURSE_DREAMWEAVE_DEFAULT = true;

/** `?missilecourse=`. */
export const missileCourseOn: () => boolean = pagePerfSwitch('missilecourse', MISSILE_COURSE_DREAMWEAVE_DEFAULT);

/** Set the switch on a ServerObjectManager: main.ts at start-up, and acDebug.setMissileCourse in a running page (null = the page's own value). */
export function installMissileCourse(som: { missileCourse: boolean }, on: boolean | null = null): boolean {
  som.missileCourse = on ?? missileCourseOn();
  return som.missileCourse;
}

/** Since page load: courses listed, sweeps a course answered, sweeps with a course that ran sweepSphere instead. */
export const missileCourseStats = { built: 0, answered: 0, fallbacks: 0 };

/** ServerObjectManager.missileEnvironmentSweep: a MissileSweep that may be given the missile's course. */
export type EnvironmentSweep = (from: V3, to: V3, radius: number, course?: MissileCourse) => MissileContact | null;

/** A missile's sweep of the buildings and scenery (THREE axes): its course's answer when it has one, else the collider's; the same either way. */
export function sweepScenery(collider: DungeonCollision, course: MissileCourse | undefined, from: V3, to: V3, radius: number): ReturnType<DungeonCollision['sweepSphere']> {
  return course ? course.sweep(collider, from, to, radius) : collider.sweepSphere(from, to, radius);
}

/** The length of the line listed at a time (m). */
export const COURSE_RANGE = 100;
/** How far off the line a move may end and still be answered by the course (m). */
export const COURSE_LATERAL_TOLERANCE = 0.05;
/** Added to every source's reach for the float rounding between its listed disc and its own contact test (m). */
const REACH_MARGIN = 0.01;
/** Rounding slack at the line's start (m). */
const ALONG_EPSILON = 1e-6;
/** A move shorter than this along the ground gives no line to list (m). */
const MIN_GROUND_MOVE = 1e-3;
/** A course that answered fewer sweeps than this was short-lived ... */
const SHORT_LIFE = 4;
/** ... and this many short-lived ones in a row (a curving path, a world being streamed in) ... */
const SHORT_LIVES_MAX = 3;
/** ... stop the listing for this many sweeps that would have listed again. */
export const COURSE_REST_SWEEPS = 30;

export class MissileCourse implements SourceList, SourceSink {
  readonly cells: ListedSource[] = [];
  cellCount = 0;
  readonly cylinders: ListedSource[] = [];
  cylinderCount = 0;
  readonly spheres: ListedSource[] = [];
  sphereCount = 0;
  readonly rooms: ListedSource[] = [];
  roomCount = 0;
  /** Where the first listed stretch begins: a move ending short of it meets nothing. */
  private firstLo = Infinity;
  private collider: DungeonCollision | null = null;
  private sourceCount = 0;
  private sourceSeqSum = 0;
  private sourceReregistered = 0;
  private radius = NaN;
  private originX = 0;
  private originZ = 0;
  private dirX = 0;
  private dirZ = 0;
  private uses = 0;
  private shortLives = 0;
  private rest = 0;

  /** collider.sweepSphere(from, to, radius) (THREE axes): the same contact, in a new object, or null. */
  sweep(collider: DungeonCollision, from: V3, to: V3, radius: number): ReturnType<DungeonCollision['sweepSphere']> {
    if (!this.fits(collider, from, to, radius) && !(this.list(collider, from, to, radius) && this.fits(collider, from, to, radius))) {
      return this.fallBack(collider, from, to, radius);
    }
    const s0 = (from.x - this.originX) * this.dirX + (from.z - this.originZ) * this.dirZ;
    const s1 = (to.x - this.originX) * this.dirX + (to.z - this.originZ) * this.dirZ;
    const hit = (s0 > s1 ? s0 : s1) < this.firstLo ? null : collider.sweepListed(this, from, to, radius, s0, s1);
    if (hit === undefined) return this.fallBack(collider, from, to, radius);
    this.uses++;
    missileCourseStats.answered++;
    return hit ? { t: hit.t, normal: { x: hit.normal.x, y: hit.normal.y, z: hit.normal.z } } : null;
  }

  private fallBack(collider: DungeonCollision, from: V3, to: V3, radius: number): ReturnType<DungeonCollision['sweepSphere']> {
    missileCourseStats.fallbacks++;
    return collider.sweepSphere(from, to, radius);
  }

  /** Whether the listing still holds for this move. */
  private fits(collider: DungeonCollision, from: V3, to: V3, radius: number): boolean {
    return this.collider === collider && this.radius === radius
      && this.sourceCount === collider.sourceCount && this.sourceSeqSum === collider.sourceSeqSum
      && this.sourceReregistered === collider.sourceReregistered
      && this.onLine(from) && this.onLine(to);
  }

  private onLine(p: V3): boolean {
    const rx = p.x - this.originX, rz = p.z - this.originZ;
    const off = rx * this.dirZ - rz * this.dirX, along = rx * this.dirX + rz * this.dirZ;
    return off <= COURSE_LATERAL_TOLERANCE && off >= -COURSE_LATERAL_TOLERANCE && along >= -ALONG_EPSILON && along <= COURSE_RANGE;
  }

  /** List from this move: false when it gives no line, or while listing rests. */
  private list(collider: DungeonCollision, from: V3, to: V3, radius: number): boolean {
    if (this.rest > 0) { this.rest--; return false; }
    const dx = to.x - from.x, dz = to.z - from.z, ground = Math.hypot(dx, dz);
    if (!(ground >= MIN_GROUND_MOVE) || !(radius > 0)) return false;
    this.shortLives = this.collider !== null && this.uses < SHORT_LIFE ? this.shortLives + 1 : 0;
    if (this.shortLives >= SHORT_LIVES_MAX) { this.shortLives = 0; this.rest = COURSE_REST_SWEEPS; return false; }
    this.collider = collider;
    this.sourceCount = collider.sourceCount;
    this.sourceSeqSum = collider.sourceSeqSum;
    this.sourceReregistered = collider.sourceReregistered;
    this.radius = radius;
    this.originX = from.x; this.originZ = from.z;
    this.dirX = dx / ground; this.dirZ = dz / ground;
    this.cellCount = this.cylinderCount = this.sphereCount = this.roomCount = 0;
    this.firstLo = Infinity;
    this.uses = 0;
    const ex = from.x + this.dirX * COURSE_RANGE, ez = from.z + this.dirZ * COURSE_RANGE;
    const pad = radius + COURSE_LATERAL_TOLERANCE + REACH_MARGIN;
    collider.gatherSources(Math.min(from.x, ex) - pad, Math.max(from.x, ex) + pad, Math.min(from.z, ez) - pad, Math.max(from.z, ez) + pad, this);
    missileCourseStats.built++;
    return true;
  }

  /** gatherSources' receiver: keep what comes within reach of the line, with the stretch of it where it does. */
  take(kind: number, src: GridEntry, x: number, z: number, sourceRadius: number): void {
    let lo = -Infinity, hi = Infinity;
    // No disc (no bounding sphere, or a number that is not one): always tested, as the grid returns such a source always.
    if (Number.isFinite(x) && Number.isFinite(z) && sourceRadius >= 0 && sourceRadius < Infinity) {
      const rx = x - this.originX, rz = z - this.originZ;
      const off = rx * this.dirZ - rz * this.dirX, along = rx * this.dirX + rz * this.dirZ;
      const reach = sourceRadius + this.radius + COURSE_LATERAL_TOLERANCE + REACH_MARGIN;
      if (off * off > reach * reach) return;
      const half = Math.sqrt(reach * reach - off * off);
      lo = along - half; hi = along + half;
      if (hi < -ALONG_EPSILON || lo > COURSE_RANGE) return;
    }
    if (lo < this.firstLo) this.firstLo = lo;
    if (kind === SOURCE_ENV_BOUNDS) put(this.rooms, this.roomCount++, src, lo, hi);
    else if (kind === SOURCE_CELL) put(this.cells, this.cellCount++, src, lo, hi);
    else if (kind === SOURCE_CYLINDER) put(this.cylinders, this.cylinderCount++, src, lo, hi);
    else if (kind === SOURCE_SPHERE) put(this.spheres, this.sphereCount++, src, lo, hi);
  }
}

/** Write entry `at` of a pool that only grows. */
function put(pool: ListedSource[], at: number, src: GridEntry, lo: number, hi: number): void {
  const e = pool[at];
  if (e === undefined) pool.push({ src, lo, hi });
  else { e.src = src; e.lo = lo; e.hi = hi; }
}

/** One course per tracked missile, gone with it. */
const courses = new WeakMap<object, MissileCourse>();

export function courseOf(missile: object): MissileCourse {
  let course = courses.get(missile);
  if (course === undefined) courses.set(missile, course = new MissileCourse());
  return course;
}
