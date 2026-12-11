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
 * that decides WHO blocks); this module is the sweep itself. Every blocker is
 * registered through addCreatureObstacles - the movement step's own shapes,
 * partFrames included, so an open door is its swung leaf - and the viewer
 * sphere is swept along the boom against it:
 *
 *  - a part-BSP object (a door, a gate, a statue) keeps one DungeonCollision
 *    in ITS OWN frame (origin, identity heading), keyed on what shapes it
 *    (Setup, state, scale, part frames), and the boom is carried into that
 *    frame: moving or turning it only changes the transform;
 *  - a CylSphere / Sphere object (a missile in flight, a chest, a sign) is
 *    registered in one shared scratch collision for the sweep and removed
 *    again: its cylinders stay upright in the WORLD whatever its heading
 *    (CylSphere.IntersectsSphere), so they cannot be carried in a local frame.
 *
 * An object the viewer sphere already overlaps at the pivot is skipped, as
 * DungeonCollision.getCameraDistance keeps maxDist for a pivot inside a
 * scenery cylinder: there is no sensible place to pull the camera back to.
 */
import { addCreatureObstacles, type CreatureBlocker } from '../world/CreatureCollision.js';
import { DungeonCollision, type CollisionKey } from '../world/DungeonCollision.js';
import type { ObjectPhysicsModel } from '../world/ObjectCollision.js';
import { CAMERA_MIN_BOOM } from './RetailCamera.js';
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
   * object)`, floored at CAMERA_MIN_BOOM (retail has no minimum). `pivot`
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

/**
 * The camera step's composition: the landblock's clip (`landDist`, from DungeonCollision / the surface sweep), then the
 * server objects'. No manager (not in the world yet), or a boom too short to sweep (first person), leaves it unchanged.
 */
export function boomDistanceWithObjects(
  sweep: ViewerObjectSweep, source: ViewerBlockerSource | null | undefined, pivot: { x: number; y: number; z: number },
  behindX: number, behindY: number, behindZ: number, soughtDist: number, landDist: number,
): number {
  if (!source || !(soughtDist > 0.01)) return landDist;
  return sweep.clip(source, pivot, behindX, behindY, behindZ, soughtDist, landDist);
}

/** How far past the viewer sphere and the farthest boom end a blocker is looked for (m): its own size. */
const REACH_MARGIN = 2;
/** The bisection that places the contact inside the sweep's last step (the step is at most the sphere radius, 0.3 m). */
const REFINE_ITERATIONS = 6;
/** The point probe's step along the boom (m): only its direction matters (faces turned away from the move are skipped). */
const PROBE_STEP = 1e-3;
/** A cache entry not used for this many clips is dropped (a camera that left the object behind). */
const STALE_AFTER = 1200;
const PRUNE_EVERY = 256;
const IDENTITY = { w: 1, x: 0, y: 0, z: 0 };

interface Entry {
  sig: number[];
  collision: DungeonCollision | null;
  keys: CollisionKey[];
  /** Radius (m) around the object's origin holding all its collision; Infinity = unknown. */
  bound: number;
  used: number;
}

function sphereRadiusOf(gfx: { physicsBSP?: { rootNode?: unknown } | null } | null): number {
  const s = (gfx?.physicsBSP?.rootNode as { sphere?: { origin: { x: number; y: number; z: number }; radius: number } } | undefined)?.sphere;
  return s ? Math.hypot(s.origin.x, s.origin.y, s.origin.z) + s.radius : Infinity;
}

/** Does addCreatureObstacles register this blocker's part BSPs (rather than its CylSpheres / Spheres)? */
function usesBsp(b: CreatureBlocker, model: ObjectPhysicsModel): boolean {
  return (b.physicsState & PhysicsState.HasPhysicsBSP) !== 0 && model.hasPhysicsBSP;
}

/**
 * A radius around the blocker's origin that holds every shape addCreatureObstacles
 * registers for it (the shape set it picks: part BSPs when HasPhysicsBSP, else CylSpheres, else Spheres).
 */
function boundOf(b: CreatureBlocker, model: ObjectPhysicsModel): number {
  const scale = b.scale || 1;
  let r = 0;
  if (usesBsp(b, model)) {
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

/** Fill `out` with what shapes a part-BSP blocker, as numbers: its pose is not part of it (the collision is in its own frame). */
function shapeOf(b: CreatureBlocker, out: number[]): number {
  let n = 0;
  out[n++] = b.setupId; out[n++] = b.physicsState; out[n++] = b.scale;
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

function sameShape(sig: number[], scratch: number[], n: number): boolean {
  if (sig.length !== n) return false;
  for (let i = 0; i < n; i++) {
    const a = sig[i], c = scratch[i];
    if (a !== c && !(a !== a && c !== c)) return false;
  }
  return true;
}

/** Rotate THREE vector (x, y, z) by the conjugate of the AC quaternion `q` (THREE (x, y, z) = AC (x, z, y)); the object's world -> local. */
function toLocal(q: { w: number; x: number; y: number; z: number }, x: number, y: number, z: number, out: { x: number; y: number; z: number }): void {
  // AC vector a = (x, z, y); u = -(q.x, q.y, q.z) (the conjugate); v' = a + w t + u x t, t = 2 u x a.
  const ax = x, ay = z, az = y;
  const ux = -q.x, uy = -q.y, uz = -q.z;
  const tx = 2 * (uy * az - uz * ay), ty = 2 * (uz * ax - ux * az), tz = 2 * (ux * ay - uy * ax);
  const rx = ax + q.w * tx + (uy * tz - uz * ty);
  const ry = ay + q.w * ty + (uz * tx - ux * tz);
  const rz = az + q.w * tz + (ux * ty - uy * tx);
  out.x = rx; out.y = rz; out.z = ry;
}

export function createViewerObjectSweep(physics: (setupId: number) => ObjectPhysicsModel | null): ViewerObjectSweep {
  const cache = new Map<number, Entry>();
  const blockers: CreatureBlocker[] = [];
  const scratch: number[] = [];
  /** Shared by every CylSphere / Sphere blocker: registered for its sweep, removed after. */
  let shapes: DungeonCollision | null = null;
  let clips = 0;
  const r = DungeonCollision.VIEWER_SPHERE_RADIUS;
  const lp = { x: 0, y: 0, z: 0 };
  const ld = { x: 0, y: 0, z: 0 };

  /** The part-BSP blocker's collision in its own frame, built on a first sight and re-registered only when its shape changes (a door swinging). */
  function entryFor(b: CreatureBlocker, model: ObjectPhysicsModel | null, epoch: number): Entry {
    const n = shapeOf(b, scratch);
    let e = cache.get(b.guid);
    if (e && sameShape(e.sig, scratch, n)) { e.used = clips; return e; }
    const collision = e?.collision ?? new DungeonCollision();
    for (const k of e?.keys ?? []) collision.removeKey(k);
    const own = { ...b, worldX: 0, worldY: 0, worldZ: 0, quat: IDENTITY };
    const keys = model ? addCreatureObstacles(collision, [own], physics) : [];
    e = { sig: scratch.slice(0, n), collision: keys.length > 0 ? collision : null, keys, bound: model && keys.length > 0 ? boundOf(b, model) : Infinity, used: clips };
    // RELEASE.dat-streaming - a model built across a streamed miss (its GfxObj physics BSP not resident yet)
    // is not kept: the next clip builds it again instead of letting the camera pass through until the object moves.
    if (noDatMissSince(epoch)) cache.set(b.guid, e); else cache.delete(b.guid);
    return e;
  }

  /** contact's scratch points (the sweep's ends, and a probe's): a clip never nests, so one set is enough. */
  const sweepFrom = { x: 0, y: 0, z: 0 };
  const sweepTo = { x: 0, y: 0, z: 0 };
  const probeFrom = { x: 0, y: 0, z: 0 };
  const probeTo = { x: 0, y: 0, z: 0 };
  /** The viewer sphere `s` m along the boom from `p`, moved a millimetre further, meets something it moves into. */
  function touchedAt(
    coll: DungeonCollision, p: { x: number; y: number; z: number }, dx: number, dy: number, dz: number, s: number,
  ): boolean {
    const c = probeFrom, e = probeTo;
    c.x = p.x + dx * s; c.y = p.y + dy * s; c.z = p.z + dz * s;
    e.x = c.x + dx * PROBE_STEP; e.y = c.y + dy * PROBE_STEP; e.z = c.z + dz * PROBE_STEP;
    return coll.sweepSphereScratch(c, e, r) !== null;
  }

  /**
   * Metres along the boom (unit `d` from `p`, both in the collision's frame) to the sphere's first contact with `coll`,
   * within [0, limit], or `limit` when clear. `bound` is the radius around (cx, cy, cz) holding all the collision.
   */
  function contact(
    coll: DungeonCollision, bound: number, cx: number, cy: number, cz: number,
    p: { x: number; y: number; z: number }, dx: number, dy: number, dz: number, limit: number,
  ): number {
    // The boom's stretch inside the object's bound sphere (+ the viewer sphere): nothing outside it can touch.
    let s0 = 0, s1 = limit;
    if (bound !== Infinity) {
      const rr = bound + r + 0.05;
      const ox = p.x - cx, oy = p.y - cy, oz = p.z - cz;
      const bq = ox * dx + oy * dy + oz * dz;
      const disc = bq * bq - (ox * ox + oy * oy + oz * oz - rr * rr);
      if (disc < 0) return limit;
      const root = Math.sqrt(disc);
      s0 = Math.max(0, -bq - root);
      s1 = Math.min(limit, -bq + root);
      if (s1 <= s0) return limit;
    }
    const from = sweepFrom, to = sweepTo;
    from.x = p.x + dx * s0; from.y = p.y + dy * s0; from.z = p.z + dz * s0;
    to.x = p.x + dx * s1; to.y = p.y + dy * s1; to.z = p.z + dz * s1;
    // The sweep's result is the collision's scratch, overwritten by the next sweep (touchedAt's): read `t` now.
    const hit = coll.sweepSphereScratch(from, to, r);
    if (!hit) return limit;
    const hitT = hit.t;
    // Already overlapping at the pivot: skip (getCameraDistance's cylinder rule), do not floor the boom.
    if (s0 === 0 && hitT === 0 && touchedAt(coll, p, dx, dy, dz, 0)) return limit;
    // sweepSphere tests at steps of at most the radius and reports the last free step; place the contact inside the next one
    // (retail's PerfectClip finds it exactly), so the camera does not creep in 0.3 m jumps as the player turns.
    const len = s1 - s0;
    const step = len / Math.max(1, Math.ceil(len / r));
    let lo = s0 + hitT * len;
    let hi = Math.min(limit, lo + step);
    for (let i = 0; i < REFINE_ITERATIONS; i++) {
      const mid = (lo + hi) / 2;
      if (touchedAt(coll, p, dx, dy, dz, mid)) hi = mid; else lo = mid;
    }
    return lo;
  }

  /** One blocker's contact distance along the boom (world pivot / direction), or `limit`. */
  function contactWith(b: CreatureBlocker, pivot: { x: number; y: number; z: number }, dx: number, dy: number, dz: number, limit: number): number {
    // The miss epoch is read before the first lookup, so a miss that lookup notes also keeps the entry out of the cache.
    const epoch = datMissEpoch();
    const model = physics(b.setupId);
    if (!model) return limit;
    if (usesBsp(b, model)) {
      const e = entryFor(b, model, epoch);
      if (!e.collision) return limit;
      toLocal(b.quat, pivot.x - b.worldX, pivot.y - b.worldY, pivot.z - b.worldZ, lp);
      toLocal(b.quat, dx, dy, dz, ld);
      return contact(e.collision, e.bound, 0, 0, 0, lp, ld.x, ld.y, ld.z, limit);
    }
    const coll = shapes ??= new DungeonCollision();
    const keys = addCreatureObstacles(coll, [b], physics);
    try {
      if (keys.length === 0) return limit;
      return contact(coll, boundOf(b, model), b.worldX, b.worldY, b.worldZ, pivot, dx, dy, dz, limit);
    } finally {
      for (const k of keys) coll.removeKey(k);
    }
  }

  return {
    clip(source, pivot, behindX, behindY, behindZ, soughtDist, clipped) {
      const len = Math.sqrt(behindX * behindX + behindY * behindY + behindZ * behindZ);
      if (len < 0.001 || !(clipped > 0)) return clipped;
      clips++;
      const dx = behindX / len, dy = behindY / len, dz = behindZ / len;
      // Only the stretch the landblock left is swept, so only objects near it are candidates.
      const span = Math.min(soughtDist, clipped);
      source.getViewerBlockersNear(pivot.x, pivot.z, span + r + REACH_MARGIN, blockers, pivot.x + dx * span, pivot.z + dz * span);
      let best = clipped;
      for (const b of blockers) {
        const found = contactWith(b, pivot, dx, dy, dz, best);
        if (found < best) best = found;
      }
      blockers.length = 0;
      if (clips % PRUNE_EVERY === 0) {
        for (const [guid, e] of cache) if (clips - e.used > STALE_AFTER) cache.delete(guid);
      }
      return best < clipped ? Math.min(clipped, Math.max(best, CAMERA_MIN_BOOM)) : clipped;
    },
    forget(guid) { cache.delete(guid); },
    get size() { return cache.size; },
  };
}
