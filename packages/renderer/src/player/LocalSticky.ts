/**
 * Our own character's StickyManager: the retail sticky that a melee swing (and a charge's arrival) puts the
 * player on, so it faces its target and closes to it for the swing.
 *
 * Retail gives every physics object, the player included, a PositionManager whose StickyManager runs inside
 * CPhysicsObj::UpdatePositionInternal @ 00512c30 (PositionManager::adjust_offset @ 00555190):
 *
 *  - MovementManager::unpack_movement @ 00524440 first unsticks the object (CPhysicsObj::unstick_from_object),
 *    and for a MovementType 0 movement that carries a sticky guid (ACE DoSwingMotion sets StickToObject + the
 *    target on every swing) calls CPhysicsObj::stick_to_object @ 005127e0 with it, the target's radius from its
 *    part array. CPhysics::SetObjectMovement @ 00509690 skips only AUTONOMOUS movements for the player, so the
 *    server's swing sticks our own character too.
 *  - MoveToManager::BeginNextNode @ 00529cb0: a MoveTo whose params carry Sticky (0x80; ACE's charge) ends with
 *    PositionManager::StickTo on the top-level target (MoveToHost.stickTo).
 *  - StickyManager::StickTo @ 00555710 sets the timeout ONCE (now + 1 s); StickyManager::UseTime @ 00555610
 *    unsticks when it passes. CMotionInterp::MotionDone @ 00527ec0 unsticks when an Action-class motion
 *    (0x10000000; a swing) at the head of the pending motions completes. Every unstick also cancels the MoveTo
 *    (StickyManager::UnStick @ 00555400).
 *  - StickyManager::adjust_offset @ 00555430, each frame: the frame's offset becomes a step toward the target's
 *    live position to a 0.3 m cylinder gap (no z), at most 5 x get_max_speed x dt (15 m/s with no max speed),
 *    and a heading set to face the target (the whole difference: a snap, not a turn).
 *
 * The StickyManager itself is the one remote objects use (world/RemotePhysics.ts); this module is only its
 * host over our character and the conversion of its offset into a heading change and a world move. The move is
 * the caller's to carry through the player's own collision (main.ts: OutdoorMovement.stepMoveToMotion), so the
 * position reaches the server through the ordinary position events (network/MovementSync.ts).
 *
 * DreamWeave note: the sticky's slide moves the player during a swing. That is server-ordered movement, like the
 * charge MoveTo, not animation root motion: dreamweave/world/actionRootMotion.ts (attack animations never move
 * the player) is untouched (owner ruling, 2026-12-03, PR #166).
 */
import { StickyManager, type PhysPosition, type PositionHost } from '../world/RemotePhysics.js';
import { identityFrame, rotateVector, type SeqV3 } from '../animation/SequenceFrame.js';
import { headingOfQuat, headingOfVector, quatForHeading, yawForHeading } from '../world/Heading.js';

export interface LocalStickyHost {
  /** The player's position (AC world axes: x east, y north, z up). */
  position(): SeqV3;
  /** The player's compass heading (degrees, clockwise from north). */
  heading(): number;
  /** CPhysicsObj::GetRadius. */
  radius(): number;
  /** CMotionInterp::get_max_speed (the run speed at the player's run rate). */
  maxSpeed(): number;
  /** A target's position (AC world axes) and radius (null when unknown). */
  target(id: number): { pos: SeqV3; radius: number } | null;
  /** CPhysicsObj::cancel_moveto (StickyManager::UnStick cancels the player's MoveTo). */
  cancelMoveTo(): void;
  /** Timer::cur_time, seconds. */
  now(): number;
}

/** One frame of sticky: the heading change (degrees, clockwise) and the world move (AC axes, metres). */
export interface LocalStickyStep {
  turn: number;
  dx: number;
  dy: number;
}

/** What main.ts's frame does with one LocalStickyStep (applyStickStep). */
export interface LocalStickyMove {
  /** The player's yaw after the heading snap (radians; yaw grows with the compass heading). */
  yaw: number;
  /** The yaw to slide along (OutdoorMovement.stepMoveToMotion's direction): the step's own direction. */
  moveYaw: number;
  /** The slide speed (m/s) that covers the step in `dt`; 0 = no slide this frame. */
  speed: number;
}

/**
 * One frame's sticky step as the player's yaw and a collided slide: the heading change (degrees, clockwise)
 * turns the yaw by the same angle, and the world move (toward the target, or away when it stands inside the
 * 0.3 m gap: StickyManager::adjust_offset @ 00555430's negative step) becomes a direction and the speed
 * that covers it in `dt`. stepMoveToMotion carries it through collision and leaves an airborne body in place.
 */
export function applyStickStep(step: LocalStickyStep, yaw: number, dt: number): LocalStickyMove {
  const turned = yaw + (step.turn * Math.PI) / 180;
  const slide = Math.hypot(step.dx, step.dy);
  if (slide <= 1e-6 || !(dt > 0)) return { yaw: turned, moveYaw: turned, speed: 0 };
  return { yaw: turned, moveYaw: yawForHeading(headingOfVector(step.dx, step.dy)), speed: slide / dt };
}

export class LocalPlayerSticky {
  readonly sticky: StickyManager;

  constructor(private readonly host: LocalStickyHost) {
    const self = this;
    const positionHost: PositionHost = {
      position: (): PhysPosition => ({ cell: 0, pos: host.position(), orient: quatForHeading(host.heading()) }),
      setPositionSimple: () => true, // the local sticky never blips: nothing to place, so placed OK
      setHeading: () => {},
      hasContact: () => true,
      adjustedMaxSpeed: () => host.maxSpeed(),
      maxSpeed: () => host.maxSpeed(),
      radius: () => host.radius(),
      stickyTargetPosition: (id) => host.target(id)?.pos ?? null,
      cancelMoveTo: () => host.cancelMoveTo(),
      stickyObjectId: () => self.sticky.targetId,
    };
    this.sticky = new StickyManager(positionHost);
  }

  /** The object the player is stuck to (0 = none). */
  get targetId(): number {
    return this.sticky.targetId;
  }

  /** PositionManager::StickTo (MoveToManager::BeginNextNode's hand-off): stick with the radius given. */
  stickTo(id: number, radius: number): void {
    this.sticky.stickTo(id >>> 0, radius, this.host.now());
  }

  /** CPhysicsObj::stick_to_object @ 005127e0: an unknown object is ignored; the radius is the target's own. */
  stickToObject(id: number): void {
    const t = this.host.target(id >>> 0);
    if (!t) return;
    this.stickTo(id, t.radius);
  }

  /** CPhysicsObj::unstick_from_object. */
  unstick(): void {
    this.sticky.unStick();
  }

  /**
   * StickyManager::adjust_offset @ 00555430 for one frame of `dt` seconds (the target report first,
   * HandleUpdateTarget @ 00555780). Null when the player is not stuck (or the target has not been reported).
   */
  step(dt: number): LocalStickyStep | null {
    this.sticky.updateTarget();
    const offset = identityFrame();
    if (!this.sticky.adjustOffset(offset, dt)) return null;
    // Frame::combine(m_position, offset): the origin is rotated by the frame's orientation before the turn.
    const world = rotateVector(quatForHeading(this.host.heading()), offset.origin);
    let turn = headingOfQuat(offset.orientation);
    if (turn > 180) turn -= 360;
    return { turn, dx: world.x, dy: world.y };
  }

  /** StickyManager::UseTime @ 00555610: the 1 s timeout. */
  useTime(): void {
    this.sticky.useTime(this.host.now());
  }
}
