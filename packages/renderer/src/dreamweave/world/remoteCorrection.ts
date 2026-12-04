/**
 * DreamWeave: a remote object's position corrections follow retail's physics
 * (BUG.remote-correction-walks-through-bodies).
 *
 * Owner report (2026-12-03): "Enemies running towards you seem to rubberband, and occasionally walk through
 * each other or the character. This allowed me to attack from visually being inside the enemy."
 *
 * Why it happened. A remote creature's own motion (its run, its sticky) goes through the transition and is
 * stopped by the static world and by bodies (world/RemoteTransition.ts). A step of the InterpolationManager
 * (the move toward a received position) was not collided at all, on the reasoning that it heads for a place the
 * server's own transition reached. That holds for the static world, which both sides share, but not for bodies.
 * The server places a chaser against ITS view of our character: our last AutonomousPosition (sent at most once a
 * second while we move, network/MovementSync.ts TIME_BETWEEN_POSITION_EVENTS_MS) plus the network delay. When we
 * run at a creature and stop, the server's copy runs on toward where we were, through where we now stand, and
 * every 0.2 s position of that run is interpolated to. While the creature is sticky to us its StickyManager step
 * holds it 0.3 m off our cylinder; the next attack (any MovementEvent unsticks it) frees the interpolation, which
 * then dragged it into us.
 *
 * What retail does, and what this turns on (RemotePhysicsObject.corrections):
 *  - The interpolation offset is folded into the frame's offset (PositionManager::adjust_offset @ 00555190:
 *    interpolation, then sticky, then constraint) and goes through CPhysicsObj::transition @ 00512dc0 like any
 *    other offset (CPhysicsObj::UpdateObjectInternal @ 005156b0): the static world and every object the mover
 *    collides with (CObjCell::find_obj_collisions @ 0052b750 -> CPhysicsObj::FindObjCollisions @ 0050f050,
 *    world/RemoteTransition.ts moverBlockedBy), with their real shapes. A failed transition keeps the origin.
 *    Remote players' corrections included: they collide with creatures (and with players only when both are
 *    PK, both PK-Lite, or either is impenetrable). A dying creature is not exempt: nothing in that path tests
 *    death, so it blocks until the server makes it ethereal or removes it.
 *  - A node the object cannot reach fails its progress check, and after 4 failures it blips
 *    (InterpolationManager::UseTime @ 00555f20) with CPhysicsObj::SetPositionSimple @ 005162b0 (pos, 1):
 *    flags 0x1012, a placement that may slide. CTransition::find_placement_pos @ 0050ba50 tries the server's
 *    spot first; if it collides it searches rings around THAT spot (never the mover's path or side) in a fixed
 *    heading order and takes the first free one (placementOffsets). If none is free within the rings' reach,
 *    SetPosition fails, the object stays where it stands, and UseTime keeps the queue and tries again next frame.
 *    So a chaser whose server spot is clear lands there, even on our far side: retail lets it snap through us.
 *  - Each ring offset is level (a heading-only frame's +y axis: Frame::set_heading @ 00535e40,
 *    Frame::get_vector_heading @ 00535720) and reaches the candidate unchanged:
 *    find_placement_pos passes it through CTransition::adjust_offset @ 0050a370, which projects onto the
 *    contact plane or sliding normal only while one is valid, and every failed candidate before it went through
 *    CTransition::validate_placement_transition @ 0050adc0, which on a collided / adjusted / slid result of a
 *    sliding placement clears both (COLLISIONINFO::init @ 00509d60). The search itself starts with both
 *    cleared. So on sloped ground the offsets are not tilted; the ground is found per spot (step_down below).
 *  - A blip that finds no position is held for 0.1 s at the same server spot while nothing near us is created,
 *    deleted or placed (ServerObjectManager). Retail searches again every frame, and ordinary movement of the
 *    bodies around the spot can open a place within that 0.1 s, so the blip may land up to 0.1 s later than
 *    retail's would.
 *
 * Where this departs from retail, both approximations of the static-world half of a placement:
 *  - a candidate spot is tested against bodies at the server's height (spheresOverlap), and against the static
 *    world by whether a transition from the server's spot reaches it (ServerObjectManager.placementProbe), not
 *    by an at-rest insert of the spheres there (CTransition::transitional_insert);
 *  - the server's own spot is not re-tested against the static world (the INITIAL_PLACEMENT pass of
 *    CTransition::find_placement_position @ 0050c170): the server placed it there, and our sphere at rest on a
 *    floor would read as an overlap.
 * A spot off the server's is settled on the ground the transition finds (find_placement_position's step_down),
 * with its cell found again.
 */
import type { PhysPosition } from '../../world/RemotePhysics.js';
import type { ServerObject, ServerObjectManager } from '../../world/ServerObjectManager.js';

/** find_placement_pos @ 0050ba50: the rings' reach (m), halved for a sphere under SMALL_SPHERE. */
const RING_REACH = 4;
/** find_placement_pos @ 0050ba50: a sphere radius under this searches the small-sphere rings. */
const SMALL_SPHERE = 0.125;
/** find_placement_pos @ 0050ba50: the least radius the ring spacing is figured with. */
const MIN_RING_RADIUS = 0.48;
/** find_placement_pos @ 0050ba50: the pi it figures the headings with. */
const RING_PI = 3.1416;

const offsetsByRadius = new Map<number, readonly { dx: number; dy: number }[]>();

/**
 * The offsets (AC x / y, m) find_placement_pos @ 0050ba50 tries around the server's spot, in order, after the
 * spot itself. r' = max(sphere radius, 0.48) (a sphere under 0.125 m keeps its radius, and reaches 2 m on half
 * the rings); N = ceil(4 / r') rings (halved for the small sphere), spaced reach / N; ring k holds
 * 2 * ceil(k * spacing / r' * pi) headings, the first at heading 0, evenly round. A heading h points along
 * (sin h, cos h) (Frame::set_heading @ 00535e40, Frame::get_vector_heading @ 00535720): heading 0 is +y.
 */
export function placementOffsets(sphereRadius: number): readonly { dx: number; dy: number }[] {
  const cached = offsetsByRadius.get(sphereRadius);
  if (cached) return cached;
  let r = sphereRadius;
  let reach = RING_REACH;
  let small = false;
  if (r >= SMALL_SPHERE) { if (r < MIN_RING_RADIUS) r = MIN_RING_RADIUS; } else { small = true; reach = RING_REACH / 2; }
  let rings = RING_REACH / r;
  if (small) rings *= 0.5;
  const out: { dx: number; dy: number }[] = [];
  if (rings >= 1) {
    const n = Math.ceil(rings);
    const spacing = reach / n;
    const perRing = (spacing / r) * RING_PI;
    let dist = 0, acc = 0;
    for (let k = 0; k < n; k++) {
      dist += spacing;
      acc += perRing;
      const count = 2 * Math.ceil(acc);
      const step = 360 / count;
      for (let j = 0; j < count; j++) {
        const h = (j * step * Math.PI) / 180;
        out.push({ dx: dist * Math.sin(h), dy: dist * Math.cos(h) });
      }
    }
  }
  offsetsByRadius.set(sphereRadius, out);
  return out;
}

/** The farthest any placement offset reaches (m). */
function offsetsReach(offsets: readonly { dx: number; dy: number }[]): number {
  let m = 0;
  for (const o of offsets) m = Math.max(m, Math.hypot(o.dx, o.dy));
  return m;
}

/**
 * A blip's sliding placement (SetPositionSimple @ 005162b0 with sliding): the server's spot when no object is
 * in it, else the first ring spot (placementOffsets) that is free of objects and that the static world lets
 * it reach, settled on its ground; null when there is none (the blip fails and is tried again next frame).
 * The server's spot stands when nothing can be tested.
 */
export function placeCorrection(som: ServerObjectManager, obj: ServerObject, at: PhysPosition): PhysPosition | null {
  const radius = obj.transitionShape?.sphereRadius ?? 0;
  if (!(radius > 0)) return at;
  const offsets = placementOffsets(radius);
  const probe = som.placementProbe(obj, at, offsetsReach(offsets));
  if (!probe) return at;
  try {
    if (probe.bodyFree(at.pos.x, at.pos.y)) return at;
    for (const o of offsets) {
      const x = at.pos.x + o.dx, y = at.pos.y + o.dy;
      if (!probe.bodyFree(x, y)) continue;
      const spot = probe.settle(x, y);
      if (spot) return spot;
    }
    return null;
  } finally {
    probe.done();
  }
}

/** Boot hook (main.ts): the DreamWeave edition turns retail's correction rules on. */
export function wireRemoteCorrection(enabled: boolean, som: ServerObjectManager): void {
  som.setCorrectionPlacement(enabled ? (obj, at) => placeCorrection(som, obj, at) : null);
}
