/**
 * BUG.camera-through-server-objects - the third-person camera boom meets the
 * server's world objects (doors, gates, chests, statues, signs, a missile in
 * flight), not only the landblock's own geometry.
 *
 * Retail: SmartBox::update_viewer @ 00453ce0 sweeps the 0.3 m viewer sphere
 * (CTransition, IsViewer | PathClipped | FreeRotate | PerfectClip) from the
 * pivot to the sought position, and CPhysicsObj::FindObjCollisions @ 0050f050
 * tests it against every object in the cells it crosses: a creature or player
 * collidee returns OK for an IsViewer mover (ACE PhysicsObj.cs:402), an
 * Ethereal one is never an obstruction, and any other blocks by its part BSPs
 * at the current animation frame (PhysicsState HasPhysicsBSP), else its
 * CylSpheres, else its Spheres. DungeonCollision.getCameraDistance and
 * TerrainCollision only know the static landblock, so before this the camera
 * clipped through every placed object.
 *
 * ServerObjectManager.getViewerBlockersNear is the retail filter (the part
 * that decides WHO blocks); this module is the sweep itself: each blocker is
 * registered through addCreatureObstacles - the movement step's own shapes,
 * partFrames included, so an open door is its swung leaf - in a private
 * DungeonCollision kept per object, and the viewer sphere is swept along the
 * boom against it.
 */
import { addCreatureObstacles, type CreatureBlocker } from '../world/CreatureCollision.js';
import { DungeonCollision } from '../world/DungeonCollision.js';
import type { ObjectPhysicsModel } from '../world/ObjectCollision.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';
import { PhysicsState } from '@ac/shared';

/** The retail filter's producer (ServerObjectManager.getViewerBlockersNear). */
export interface ViewerBlockerSource {
  getViewerBlockersNear(wx: number, wz: number, reach: number, out?: CreatureBlocker[], endX?: number, endZ?: number): CreatureBlocker[];
}

export interface ViewerObjectSweep {
  /**
   * The boom length (m along the boom) after the server objects' clip:
   * `min(clipped, the distance the viewer sphere's centre first touches an
   * object)`, floored at 0.5 like DungeonCollision.getCameraDistance. `pivot`
   * is THREE world; (behindX, behindY up, behindZ) the boom's direction;
   * `soughtDist` the requested length and `clipped` what the landblock's own
   * geometry already left of it (only that much is swept).
   */
  clip(
    source: ViewerBlockerSource, pivot: { x: number; y: number; z: number },
    behindX: number, behindY: number, behindZ: number, soughtDist: number, clipped: number,
  ): number;
  /** Drop an object's cached collision (it was deleted). */
  forget(guid: number): void;
  /** Cached objects (diagnostics, tests). */
  readonly size: number;
}

/** How far past the viewer sphere and the farthest boom end a blocker is looked for (m): its own size. */
const REACH_MARGIN = 2;
/** The bisection that places the contact inside the sweep's last step (the step is at most the sphere radius, 0.3 m). */
const REFINE_ITERATIONS = 6;
/** The point probe's step along the boom (m): only its direction matters (faces turned away from the move are skipped). */
const PROBE_STEP = 1e-3;
const MIN_BOOM = 0.5;
/** A cache entry not used for this many clips is dropped (a camera that left the object behind). */
const STALE_AFTER = 1200;
const PRUNE_EVERY = 256;

interface Entry {
  sig: number[];
  collision: DungeonCollision | null;
  /** Radius (m) around the object's origin holding all its collision at this pose; Infinity = unknown. */
  bound: number;
  used: number;
}

function sphereRadiusOf(gfx: { physicsBSP?: { rootNode?: unknown } | null } | null): number {
  const s = (gfx?.physicsBSP?.rootNode as { sphere?: { origin: { x: number; y: number; z: number }; radius: number } } | undefined)?.sphere;
  return s ? Math.hypot(s.origin.x, s.origin.y, s.origin.z) + s.radius : Infinity;
}

/**
 * A radius around the blocker's origin that holds every shape addCreatureObstacles
 * registers for it (the shape set it picks: part BSPs when HasPhysicsBSP, else CylSpheres, else Spheres).
 */
function boundOf(b: CreatureBlocker, model: ObjectPhysicsModel): number {
  const scale = b.scale || 1;
  let r = 0;
  if ((b.physicsState & PhysicsState.HasPhysicsBSP) !== 0 && model.hasPhysicsBSP) {
    model.parts.forEach((p, i) => {
      if (!p.gfx?.physicsBSP || p.gfx.physicsPolygons.size === 0) return;
      const o = (b.partFrames?.[i] ?? p.frame).origin;
      r = Math.max(r, Math.hypot(o.x, o.y, o.z) * scale + sphereRadiusOf(p.gfx) * (p.defaultScale?.z ?? 1) * scale);
    });
    return r;
  }
  if (model.cylSpheres.length > 0) {
    for (const c of model.cylSpheres) r = Math.max(r, (Math.hypot(c.origin.x, c.origin.y, c.origin.z) + Math.hypot(c.radius, c.height)) * scale);
    return r;
  }
  for (const s of model.spheres) r = Math.max(r, (Math.hypot(s.origin.x, s.origin.y, s.origin.z) + s.radius) * scale);
  return r;
}

/** Fill `out` with the blocker's pose as numbers: everything the built collision depends on. */
function poseOf(b: CreatureBlocker, out: number[]): number {
  let n = 0;
  out[n++] = b.setupId; out[n++] = b.physicsState; out[n++] = b.scale;
  out[n++] = b.worldX; out[n++] = b.worldY; out[n++] = b.worldZ;
  out[n++] = b.quat.w; out[n++] = b.quat.x; out[n++] = b.quat.y; out[n++] = b.quat.z;
  const f = b.partFrames;
  if (f) {
    for (let i = 0; i < f.length; i++) {
      const p = f[i];
      if (!p) { out[n++] = NaN; continue; }
      out[n++] = p.origin.x; out[n++] = p.origin.y; out[n++] = p.origin.z;
      out[n++] = p.orientation.w; out[n++] = p.orientation.x; out[n++] = p.orientation.y; out[n++] = p.orientation.z;
    }
  }
  return n;
}

function samePose(sig: number[], scratch: number[], n: number): boolean {
  if (sig.length !== n) return false;
  for (let i = 0; i < n; i++) {
    const a = sig[i], c = scratch[i];
    if (a !== c && !(a !== a && c !== c)) return false;
  }
  return true;
}

export function createViewerObjectSweep(physics: (setupId: number) => ObjectPhysicsModel | null): ViewerObjectSweep {
  const cache = new Map<number, Entry>();
  const blockers: CreatureBlocker[] = [];
  const scratch: number[] = [];
  let clips = 0;
  const r = DungeonCollision.VIEWER_SPHERE_RADIUS;

  /** The pose's cached collision, built (or rebuilt after a move / a door swing) on a miss. */
  function entryFor(b: CreatureBlocker): Entry {
    const n = poseOf(b, scratch);
    let e = cache.get(b.guid);
    if (e && samePose(e.sig, scratch, n)) { e.used = clips; return e; }
    const epoch = datMissEpoch();
    let collision: DungeonCollision | null = null;
    const model = physics(b.setupId);
    let bound = Infinity;
    if (model) {
      collision = new DungeonCollision();
      if (addCreatureObstacles(collision, [b], physics).length === 0) collision = null;
      else bound = boundOf(b, model);
    }
    e = { sig: scratch.slice(0, n), collision, bound, used: clips };
    // RELEASE.dat-streaming - a model built across a streamed miss (its GfxObj physics BSP not resident yet)
    // is not kept: the next clip builds it again instead of letting the camera pass through until the object moves.
    if (noDatMissSince(epoch)) cache.set(b.guid, e); else cache.delete(b.guid);
    return e;
  }

  /** Metres along the boom (unit `d` from `p`) to the sphere's first contact with `e`, within [0, limit], or `limit` when clear. */
  function contact(
    e: Entry, b: CreatureBlocker, p: { x: number; y: number; z: number },
    dx: number, dy: number, dz: number, limit: number,
  ): number {
    const coll = e.collision;
    if (!coll) return limit;
    // The boom's stretch inside the object's bound sphere (+ the viewer sphere): nothing outside it can touch.
    let s0 = 0, s1 = limit;
    if (e.bound !== Infinity) {
      const rr = e.bound + r + 0.05;
      const ox = p.x - b.worldX, oy = p.y - b.worldY, oz = p.z - b.worldZ;
      const bq = ox * dx + oy * dy + oz * dz;
      const disc = bq * bq - (ox * ox + oy * oy + oz * oz - rr * rr);
      if (disc < 0) return limit;
      const root = Math.sqrt(disc);
      s0 = Math.max(0, -bq - root);
      s1 = Math.min(limit, -bq + root);
      if (s1 <= s0) return limit;
    }
    const from = { x: p.x + dx * s0, y: p.y + dy * s0, z: p.z + dz * s0 };
    const hit = coll.sweepSphere(from, { x: p.x + dx * s1, y: p.y + dy * s1, z: p.z + dz * s1 }, r);
    if (!hit) return limit;
    // sweepSphere tests at steps of at most the radius and reports the last free step; place the contact inside the next one
    // (retail's PerfectClip finds it exactly), so the camera does not creep in 0.3 m jumps as the player turns.
    const len = s1 - s0;
    const step = len / Math.max(1, Math.ceil(len / r));
    let lo = s0 + hit.t * len;
    let hi = Math.min(limit, lo + step);
    for (let i = 0; i < REFINE_ITERATIONS; i++) {
      const mid = (lo + hi) / 2;
      const c = { x: p.x + dx * mid, y: p.y + dy * mid, z: p.z + dz * mid };
      const touched = coll.sweepSphere(c, { x: c.x + dx * PROBE_STEP, y: c.y + dy * PROBE_STEP, z: c.z + dz * PROBE_STEP }, r);
      if (touched) hi = mid; else lo = mid;
    }
    return lo;
  }

  return {
    clip(source, pivot, behindX, behindY, behindZ, soughtDist, clipped) {
      const len = Math.sqrt(behindX * behindX + behindY * behindY + behindZ * behindZ);
      if (len < 0.001 || !(clipped > 0)) return clipped;
      clips++;
      const dx = behindX / len, dy = behindY / len, dz = behindZ / len;
      const reach = soughtDist + r + REACH_MARGIN;
      source.getViewerBlockersNear(pivot.x, pivot.z, reach, blockers, pivot.x + dx * soughtDist, pivot.z + dz * soughtDist);
      let best = clipped;
      for (const b of blockers) {
        const found = contact(entryFor(b), b, pivot, dx, dy, dz, best);
        if (found < best) best = found;
      }
      blockers.length = 0;
      if (clips % PRUNE_EVERY === 0) {
        for (const [guid, e] of cache) if (clips - e.used > STALE_AFTER) cache.delete(guid);
      }
      return best < clipped ? Math.min(clipped, Math.max(best, MIN_BOOM)) : clipped;
    },
    forget(guid) { cache.delete(guid); },
    get size() { return cache.size; },
  };
}
