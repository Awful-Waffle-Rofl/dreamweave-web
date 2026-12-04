/**
 * DreamWeave: a server position correction never carries a remote creature into our character or into
 * another creature (BUG.remote-correction-walks-through-bodies).
 *
 * Owner report (2026-12-03): "Enemies running towards you seem to rubberband, and occasionally walk through
 * each other or the character. This allowed me to attack from visually being inside the enemy."
 *
 * Why it happened. A remote creature's own motion (its run, its sticky) goes through the transition and is
 * stopped by bodies (world/RemoteTransition.ts), but a step of the InterpolationManager - the move toward a
 * received position (world/RemotePhysics.ts InterpolationManager.adjustOffset) - was not collided at all,
 * on the reasoning that it heads for a place the server's own transition reached. That holds for the static
 * world, which both sides share, and not for bodies: the server places a chaser against ITS view of our
 * character, which is our last AutonomousPosition (sent at most once a second while we move,
 * network/MovementSync.ts TIME_BETWEEN_POSITION_EVENTS_MS) plus the network delay. When we run at a creature
 * and stop, the server's copy runs on toward where we were, through where we now stand, and every 0.2 s
 * position of that run is interpolated to. While the creature is sticky to us its StickyManager step
 * replaces the interpolation and holds it 0.3 m off our cylinder; the next attack (any MovementEvent
 * unsticks, MovementManager::unpack_movement) frees the interpolation, which then drags it into us.
 *
 * What retail does (the behaviour matched here):
 *  - the InterpolationManager's offset is the object's offset for that frame, and every offset of an active
 *    object goes through CPhysicsObj::transition (UpdateObjectInternal @ 005156b0), bodies included: AC:Unreal
 *    ACEWorldEntityActor.cpp:1746-1747 ("Retail applies interpolation offset before CTransition collision")
 *    and ACERemoteMovementReplayTests.cpp:851-867 (a correction into a wall is held there, then resynchronizes);
 *  - a node the object cannot reach fails its progress check and blips (InterpolationManager::UseTime) with
 *    CPhysicsObj::SetPositionSimple(pos, sliding = 1). A sliding SetPosition is a placement that may slide:
 *    CheckPositionInternal keeps PlacementAllowsSliding only with the Slide flag, and FindPlacementPos then
 *    searches outward for a spot whose spheres collide with nothing (ACE's port of the same code:
 *    ACE.Server/Physics/PhysicsObj.cs:338-345 and Transition.cs:345-380). A blip therefore lands beside a
 *    body rather than inside it (pushOutOfBodies; and a blip from a body it touches is first stopped at that
 *    body, BLIP_CONTACT_MARGIN, so it never lands on our far side).
 *
 * Scope: a non-player creature's correction, against bodies only (our character and creatures - what the
 * server's copy cannot have seen where we draw them). An interpolated step is still not run through the static
 * world's transition, so a correction whose path our collision world disagrees with is not newly stopped there;
 * remote players' corrections are unchanged (contactMoverOf).
 *
 * Model: each body is the vertical cylinder of its blocking sphere (a creature's blockRadius, our character's
 * body-sphere radius) from its feet to its height; the mover is its transition sphere radius
 * (RemoteBodyShape.sphereRadius) over its own height. A move that would go deeper into a body stops at
 * contact and slides along it; a move out of an overlap is free.
 */
import { ItemType, ObjectDescriptionFlag } from '@ac/shared';
import { moverBlockedBy, REMOTE_TRANSITION_RANGE } from '../../world/RemoteTransition.js';
import type { ServerObject, ServerObjectManager } from '../../world/ServerObjectManager.js';

/** A body a correction must not go into: AC axes, feet at z. */
export interface ContactBody { x: number; y: number; z: number; radius: number; height: number }

/** The moving object: its sphere radius and its vertical extent. */
export interface ContactMover { radius: number; z: number; height: number }

export interface Planar { x: number; y: number }

/** How far outside a body a placement lands (m), so the next step does not start touching. */
export const PLACEMENT_CLEARANCE = 0.01;
/** Passes over the bodies (a move or a placement pushed off one body can meet a second). */
const PASSES = 3;
const EPS = 1e-6;
/**
 * A mover this close to a body's surface (or inside it) is in contact: its move may not go inward. At exactly
 * contact distance the "first touch" root of a move from outside is 0 or slightly negative in floating point,
 * which skipped the body and let the move enter by a full step.
 */
const CONTACT_EPS = 1e-9;
/**
 * A blip's path is clamped only against the bodies the mover is touching, or nearly (within this many metres of
 * contact), where it starts: a chaser held at us whose server copy has run past us does not jump through us,
 * whatever the jump's length, while a long jump (the fail-count snap, a node past the blip distance) is not
 * stopped short by a body somewhere on its line. Elsewhere only the landing spot is kept out of the bodies.
 */
export const BLIP_CONTACT_MARGIN = 0.5;
/** How long a creature grid taken from the world serves the contact queries before it is taken again (ms). */
const CANDIDATES_TTL_MS = 100;
/** The creature grid's cell size (m). */
const GRID_CELL = 8;
/**
 * How far a creature may have moved since the grid was taken and still be found (m): 30 m/s over the grid's
 * 100 ms life, well past a run (12 m/s at run rate 1.5) or a charge. A creature that jumped farther (a blip, a
 * teleport) is found again at the next grid, at most CANDIDATES_TTL_MS later.
 */
const GRID_SLACK = 3;

function overlapsVertically(m: ContactMover, b: ContactBody): boolean {
  return m.z < b.z + b.height && b.z < m.z + m.height;
}

/** The unit vector from c toward p, or toward `fallback` when p is at c (null if both are). */
function outward(c: Planar, p: Planar, fallback: Planar): Planar | null {
  for (const q of [p, fallback]) {
    const dx = q.x - c.x, dy = q.y - c.y;
    const l = Math.hypot(dx, dy);
    if (l > EPS) return { x: dx / l, y: dy / l };
  }
  return null;
}

/**
 * Clamp the planar move `from` -> `to` against `bodies`: a move that enters a body stops where it first
 * touches and slides on along the body's surface (the inward part of the rest of the move is dropped); a move
 * that starts inside a body may not go deeper or across it, but may move along or out. `blocked` = the move was
 * changed.
 */
export function clampMoveToBodies(
  from: Planar, to: Planar, mover: ContactMover, bodies: readonly ContactBody[],
): { x: number; y: number; blocked: boolean } {
  let t = { x: to.x, y: to.y };
  let blocked = false;
  for (let pass = 0; pass < PASSES; pass++) {
    let changed = false;
    for (const b of bodies) {
      if (!overlapsVertically(mover, b)) continue;
      const R = mover.radius + b.radius;
      const dFrom = Math.hypot(from.x - b.x, from.y - b.y);
      const dTo = Math.hypot(t.x - b.x, t.y - b.y);
      if (dFrom < R + CONTACT_EPS) {
        // Already overlapping: the move loses its part toward the body's centre (it may slide along or move
        // out, never deeper and never across), and stays no nearer than it started.
        const n = outward(b, from, t);
        if (!n) continue;
        let mx = t.x - from.x, my = t.y - from.y;
        const into = mx * n.x + my * n.y;
        if (into < -EPS) { mx -= n.x * into; my -= n.y * into; blocked = changed = true; }
        t = { x: from.x + mx, y: from.y + my };
        if (Math.hypot(t.x - b.x, t.y - b.y) < dFrom - EPS) {
          const m = outward(b, t, from)!;
          t = { x: b.x + m.x * dFrom, y: b.y + m.y * dFrom };
          blocked = changed = true;
        }
        continue;
      }
      // From outside: the first touch along the segment (|from + s (t - from) - c| = R, smallest s in [0, 1]).
      const dx = t.x - from.x, dy = t.y - from.y;
      const fx = from.x - b.x, fy = from.y - b.y;
      const a = dx * dx + dy * dy;
      if (a < EPS * EPS) continue;
      const bq = 2 * (fx * dx + fy * dy);
      const cq = fx * fx + fy * fy - R * R;
      const disc = bq * bq - 4 * a * cq;
      if (disc < 0) continue;
      const s = (-bq - Math.sqrt(disc)) / (2 * a);
      if (s < 0 || s > 1) continue;
      const hit = { x: from.x + dx * s, y: from.y + dy * s };
      const n = outward(b, hit, from)!;
      // The rest of the move, less its part into the body: a slide along the contact.
      let rx = dx * (1 - s), ry = dy * (1 - s);
      const into = rx * n.x + ry * n.y;
      if (into < 0) { rx -= n.x * into; ry -= n.y * into; }
      t = { x: hit.x + rx, y: hit.y + ry };
      // The slide follows the tangent; keep it on the surface, not inside the curve.
      const dt = Math.hypot(t.x - b.x, t.y - b.y);
      if (dt < R) {
        const m = outward(b, t, hit)!;
        t = { x: b.x + m.x * R, y: b.y + m.y * R };
      }
      blocked = changed = true;
    }
    if (!changed) break;
  }
  return { x: t.x, y: t.y, blocked };
}

/**
 * A blip's sliding placement (SetPositionSimple(pos, 1)) from where the mover stands (`from`) to `at`, kept
 * beside the bodies: it never crosses one (the straight path is clamped as a move is, so it stops at the first
 * body in the way, on the mover's side), and a spot still inside a body (the mover already overlapped it) is
 * moved out to that body's nearest surface point. `moved` = it was changed.
 *
 * Retail's placement starts from the target alone (as ACE's port of FindPlacementPos reads), so its blip can
 * land on the far side of a body. Here
 * the side is the mover's: a creature pressed against our character whose node lies just past our centre, or
 * beyond us (the server's copy ran on through where we stand), would otherwise blip through us, a 1.8-2.3 m
 * jump in the chase replay (tests/verify-dreamweave-remote-body-contact.ts).
 */
export function placeBesideBodies(
  at: Planar, from: Planar, mover: ContactMover, bodies: readonly ContactBody[],
): { x: number; y: number; moved: boolean } {
  const c = clampMoveToBodies(from, at, mover, bodies);
  const r = pushOutOfBodies(c, from, mover, bodies);
  return { x: r.x, y: r.y, moved: c.blocked || r.moved };
}

/**
 * `p` moved out of every body it overlaps, to that body's nearest surface point (along the line from the body's
 * centre to `p`; toward `from` when `p` is the centre itself). A long blip's placement, and the last step of a
 * short one's.
 */
export function pushOutOfBodies(
  p0: Planar, from: Planar, mover: ContactMover, bodies: readonly ContactBody[],
): { x: number; y: number; moved: boolean } {
  let p = { x: p0.x, y: p0.y };
  let moved = false;
  for (let pass = 0; pass < PASSES; pass++) {
    let changed = false;
    for (const b of bodies) {
      if (!overlapsVertically(mover, b)) continue;
      const R = mover.radius + b.radius;
      if (Math.hypot(p.x - b.x, p.y - b.y) >= R - EPS) continue;
      const n = outward(b, p, from) ?? { x: 1, y: 0 };
      p = { x: b.x + n.x * (R + PLACEMENT_CLEARANCE), y: b.y + n.y * (R + PLACEMENT_CLEARANCE) };
      moved = changed = true;
    }
    if (!changed) break;
  }
  return { x: p.x, y: p.y, moved };
}

/**
 * The mover's contact shape: its transition sphere over its height. Null = the rule does not apply to it: no
 * spheres (it is never collided), not a creature, or another player. A remote player keeps its interpolation as
 * before: its own client moves it (client-authoritative), and a monster drawn in its path here is not where its
 * client saw it, so holding it at the monster would strand it there.
 */
export function contactMoverOf(obj: ServerObject): ContactMover | null {
  const shape = obj.transitionShape;
  const body = obj.physics;
  if (!shape || !body || !(shape.sphereRadius > 0)) return null;
  if ((obj.itemType & ItemType.Creature) === 0 || (obj.objectDescFlags & ObjectDescriptionFlag.Player) !== 0) return null;
  return { radius: shape.sphereRadius, z: body.pos.z, height: Math.max(obj.collisionHeight, shape.height, shape.sphereRadius * 2) };
}

/** The world's creatures with a blocking radius (the only objects contactBodiesNear can return, our character aside). */
export function creatureCandidates(som: ServerObjectManager): ServerObject[] {
  const out: ServerObject[] = [];
  for (const obj of som.getAllObjects().values()) {
    if ((obj.itemType & ItemType.Creature) !== 0 && obj.blockRadius > 0) out.push(obj);
  }
  return out;
}

/**
 * The bodies near `mover` (within `reach` m of `near`, plus their radius) a correction must not carry it into:
 * every other creature with a blocking radius, and our character, each only when it blocks the mover
 * (CPhysicsObj::FindObjCollisions, world/RemoteTransition.ts moverBlockedBy: no Ethereal party, players pass
 * players unless both are PK / PK-Lite). A dying creature (its death animation, ServerObjectManager.isDying)
 * is left out: it is about to be a corpse, and a chaser held off its last spot would stand off from nothing.
 * (Its own transition still collides with it: BUG.dying-creature-loses-collision.)
 */
export function contactBodiesNear(
  som: ServerObjectManager, mover: ServerObject, near: Planar, reach: number,
  candidates: readonly ServerObject[] = creatureCandidates(som),
): ContactBody[] {
  const out: ContactBody[] = [];
  const moverParty = { physicsState: mover.physics?.state ?? mover.physicsState, objectDescFlags: mover.objectDescFlags };
  for (const obj of candidates) {
    if (obj === mover || (obj.itemType & ItemType.Creature) === 0 || !(obj.blockRadius > 0)) continue;
    const p = obj.physics;
    if (!p?.inCell || !obj.mesh || obj.outOfWorld || obj.wielderId) continue;
    if (Math.hypot(p.pos.x - near.x, p.pos.y - near.y) > reach + obj.blockRadius) continue;
    if (som.isProjectile(obj.guid) || som.isDying(obj.guid)) continue;
    if (!moverBlockedBy(moverParty, { physicsState: p.state, objectDescFlags: obj.objectDescFlags })) continue;
    out.push({ x: p.pos.x, y: p.pos.y, z: p.pos.z, radius: obj.blockRadius, height: Math.max(obj.collisionHeight, obj.blockRadius * 2) });
  }
  const me = som.localPlayerPosition?.();
  if (me && me.y !== undefined) {
    const radius = me.bodySpheres?.radius ?? me.radius;
    const meParty = { physicsState: som.localPhysicsState(), objectDescFlags: som.playerDescFlags | ObjectDescriptionFlag.Player };
    if (radius > 0 && Math.hypot(me.x - near.x, me.z - near.y) <= reach + radius && moverBlockedBy(moverParty, meParty)) {
      out.push({ x: me.x, y: me.z, z: me.y, radius, height: me.height ?? radius * 2 });
    }
  }
  return out;
}

/** What ServerObjectManager asks of the edition for a remote body (ServerObjectManager.remoteBodyContact). */
export interface RemoteBodyContact {
  /** An interpolated step from `from` to `to`, clamped against the bodies; null = unchanged. */
  clampMove(obj: ServerObject, from: Planar, to: Planar): Planar | null;
  /** A blip's placement out of the bodies it would land in; null = unchanged. */
  place(obj: ServerObject, at: Planar): Planar | null;
  /** Drop the creature grid (the world was torn down). */
  reset(): void;
}

/**
 * The contact rules over a ServerObjectManager's objects and our character. `now` is the clock the creature
 * list's reuse is timed by (ms; performance.now by default).
 */
export function remoteBodyContact(som: ServerObjectManager, now: () => number = () => performance.now()): RemoteBodyContact {
  // The world's creatures in a grid, taken at most every CANDIDATES_TTL_MS, or when an object entered or left the
  // world or a body was placed (ServerObjectManager.bodyGeneration), rather than a scan of every object per
  // correcting creature per frame. A query reads the cells around it, widened by the largest blocking radius
  // and GRID_SLACK; positions and liveness are read at use.
  let cache: { grid: Map<number, ServerObject[]>; maxRadius: number; at: number; generation: number } | null = null;
  const key = (cx: number, cy: number) => cx * 65536 + cy;
  const candidates = (near: Planar, reach: number): ServerObject[] => {
    const t = now();
    const generation = som.bodyGeneration;
    if (!cache || t - cache.at > CANDIDATES_TTL_MS || t < cache.at || generation !== cache.generation) {
      const grid = new Map<number, ServerObject[]>();
      let maxRadius = 0;
      for (const obj of creatureCandidates(som)) {
        const p = obj.physics?.pos;
        if (!p) continue;
        const k = key(Math.floor(p.x / GRID_CELL), Math.floor(p.y / GRID_CELL));
        const cell = grid.get(k);
        if (cell) cell.push(obj); else grid.set(k, [obj]);
        maxRadius = Math.max(maxRadius, obj.blockRadius);
      }
      cache = { grid, maxRadius, at: t, generation };
    }
    const r = reach + cache.maxRadius + GRID_SLACK;
    const out: ServerObject[] = [];
    for (let cx = Math.floor((near.x - r) / GRID_CELL); cx <= Math.floor((near.x + r) / GRID_CELL); cx++) {
      for (let cy = Math.floor((near.y - r) / GRID_CELL); cy <= Math.floor((near.y + r) / GRID_CELL); cy++) {
        const cell = cache.grid.get(key(cx, cy));
        if (cell) for (const obj of cell) out.push(obj);
      }
    }
    return out;
  };
  // CPhysicsObj::update_object only moves an object within MAX_PHYSICS_DISTANCE of the player (as
  // ServerObjectManager.transitionFor): farther ones are not collided.
  const inRange = (obj: ServerObject): boolean => {
    const me = som.localPlayerPosition?.();
    const p = obj.physics!.pos;
    return !me || Math.hypot(me.x - p.x, me.z - p.y) <= REMOTE_TRANSITION_RANGE;
  };
  return {
    clampMove(obj, from, to) {
      const mover = contactMoverOf(obj);
      if (!mover || !inRange(obj)) return null;
      const reach = Math.hypot(to.x - from.x, to.y - from.y) + mover.radius;
      const r = clampMoveToBodies(from, to, mover, contactBodiesNear(som, obj, from, reach, candidates(from, reach)));
      return r.blocked ? { x: r.x, y: r.y } : null;
    },
    place(obj, at) {
      const mover = contactMoverOf(obj);
      if (!mover || !inRange(obj)) return null;
      const from = { x: obj.physics!.pos.x, y: obj.physics!.pos.y };
      const touchReach = mover.radius + BLIP_CONTACT_MARGIN;
      const touching = contactBodiesNear(som, obj, from, touchReach, candidates(from, touchReach));
      const c = clampMoveToBodies(from, at, mover, touching);
      const r = pushOutOfBodies(c, from, mover, contactBodiesNear(som, obj, c, mover.radius, candidates(c, mover.radius)));
      return c.blocked || r.moved ? { x: r.x, y: r.y } : null;
    },
    reset() {
      cache = null;
    },
  };
}

/** Boot hook (main.ts): the DreamWeave edition turns the rule on. */
export function wireRemoteBodyContact(enabled: boolean, som: ServerObjectManager): void {
  som.remoteBodyContact = enabled ? remoteBodyContact(som) : null;
}
