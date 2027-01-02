/**
 * AGENT.walk-drops-jumps — the jumps and drops walk_to plans, flown with the
 * client's own jump physics.
 *
 * A player can't walk off a ledge: CTransition::edge_slide @ 0050b3d0 /
 * SPHEREPATH::precipice_slide @ 0050cc80 slide an EdgeSlide body (every
 * player, ACE PhysicsGlobals.DefaultState) along the edge of the floor it
 * stands on (OutdoorMovement.precipiceStep). Getting down a level, across a
 * gap or up onto a platform is a jump: the agent stands at the take-off,
 * faces the way, and makes a standing long jump (the charge started with no
 * movement key held, the forward key pressed during it — CMotionInterp
 * standing_longjump), so the body leaves from exactly where the plan said.
 *
 * The launch is the client's: get_leave_ground_velocity @ 005280c0 = the
 * held keys' get_state_velocity @ 00527d50 (RunForward × run_anim_speed ×
 * run rate, or WalkForward × walk_anim_speed at a walk) with z =
 * get_jump_v_z @ 00527aa0 → CACQualities::InqJumpVelocity @ 00592980 =
 * sqrt(MovementSystem::GetJumpHeight @ 006b09b0 (load, Jump skill, extent)
 * × 19.6). The extent is the charge time over ATTACK_POWERUP_TIME (1 s;
 * ClientCombatSystem::GetJumpPowerLevel @ 0056b050). The host supplies the
 * launch for the player's own skill and load (AgentHost.jumpLaunch).
 *
 * The flight is the client's too: frame by frame through the host's
 * navFlight, which runs the same code as the player's own jump
 * (player/AirborneFrame.ts over world/AirborneBody.ts: one 3-D sweep, so a
 * ceiling, a wall and the floor are one mechanism).
 *
 * Fall damage is the server's, and the two server families differ
 * (AGENT.fall-damage-per-era, 2026-10-16). Both bill the landing's
 * EnvCollisionProfile velocity z (CPhysicsObj::report_environment_collision
 * @ 00512fc0 hands the client's own weenie only the profile;
 * ACCWeenieObject::DoCollision @ 0058c3a0 does no damage), never |v|:
 *   ratio = −(jV + v.z + 4.5) / jV, damage only when ratio > 0.
 * - ACE / ClassicACE (end of retail, the ClassicACE Dark Majesty worlds):
 *   Player_Move.cs:247 HandleFallingDamage, jV fixed at 11.25434 ("TODO:
 *   figure out how to scale this better"), damage = ratio × 87.293810,
 *   scaled by the bludgeon resistance and rounded (TakeDamage_Falling). No
 *   damage under 15.754 m/s (a 12.66 m fall).
 * - GDLE family (the AC1999 server, GDL-Classic Classic Dereth / Seedsow,
 *   GDLE end-of-retail worlds): CWeenieObject::DoCollision(EnvCollisionProfile)
 *   in Server/Source/WeenieObject.cpp, jV = the player's own full-power
 *   InqJumpVelocity(1.0) = sqrt(19.6 × GetJumpHeight(load, Jump, 1)) (2.62 m/s
 *   floor), damage = (int)(ratio × 40), unmitigated. A Jump-85 character
 *   (jV 5.26) takes damage past 9.76 m/s, a 4.9 m fall: the AC1999 start
 *   dungeon's 7.8 m drop landed at −12.55 m/s for 21 of 25 health
 *   ([FALLDMG] ratio=0.530 damage=21, 2026-10-16), where the ACE curve the
 *   planner then used said 0.
 * The planner estimates each landing FALL_SPEED_MARGIN faster than it flies it
 * (the server's tick lands ~2% fast) and keeps it within fallBudget.
 */
import type { NavPoint } from './navPlanner.js';
import type { JumpDir } from './jumpCalc.js';
import { losesContact, PLAYER_STEP_DOWN_HEIGHT } from '../world/fallPhysics.js';
import { coastQuantum, landingGroundVelocity } from '../player/LandingCoast.js';

/** A flying body between two frames. Agent global metres and m/s, z up; z = feet. */
export interface FlightState {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  /** The first frame of a jump: the body leaves the floor it stands on (a fall off an edge does not). */
  takeOff?: boolean;
}

/** One airborne frame's outcome. */
export interface FlightStep extends FlightState {
  /** Where the feet came down, on the frame that ends the flight; null while it stays in the air. */
  touch: NavPoint | null;
  /** That frame only: the ground under the body at its end, after what was left of the frame ran as coast. */
  ground: number | null;
  /** It came down on terrain too steep to stand on, and slides away. */
  slid: boolean;
  /** Vertical speed into whatever was hit this frame (floor, wall or roof), 0 for none. */
  impact: number;
  /** The velocity the landing left on the standing body. */
  coast: { x: number; y: number } | null;
}

/**
 * BUG.planner-live-jump-gap — one flight's body in the client's own frame physics (player/AirborneFrame.plannedFlight),
 * with one set of collision services (one sliding normal kept from frame to frame, as the live frame's
 * movementServices.slide is).
 */
export interface FlightBody {
  /** One airborne frame of `dt` s. */
  air(body: FlightState, dt: number): FlightStep;
  /**
   * One grounded frame of the landing's coast (calc_friction, the collided move, the edge slide, a wall's bounce): the
   * body standing at `from` carrying `v` (m/s) for `dt` s; where it ends, the ground found under it (null: none) and
   * the velocity left (null: stopped).
   */
  coast(from: NavPoint, v: { x: number; y: number }, dt: number): { x: number; y: number; z: number | null; v: { x: number; y: number } | null };
  /** The body's StepDownHeight: a coast that finds its floor more than this below leaves the ground (losesContact). */
  stepDown: number;
}

/** What the planner needs from the client to fly a jump. All heights are feet heights (agent global metres, z up). */
export interface JumpKit {
  /** The walkable floor at (x, y) at or below `fromZ` (+ 5 cm), or null when there is none. */
  floor(x: number, y: number, fromZ: number): number | null;
  /** One airborne transition: the body with its feet at `from.z` moved by (dx, dy) through the collision world; where it ends. */
  airStep(from: NavPoint, dx: number, dy: number): { x: number; y: number };
  /**
   * A standing long jump charged to `power` (0..1): the launch velocity of the keys it holds, m/s: `forward` along the facing
   * (negative backward), `side` to its right (absent: 0) and `up`; `walk` = the walking pace (not the Shift key:
   * AgentApi.paceShift maps it); `dir` the jump's mode (absent: forward; JumpMode's eight directions or 'none', straight up).
   */
  launch(power: number, walk: boolean, dir?: JumpDir): { forward: number; up: number; side?: number };
  /** Seconds of holding the jump key to charge it fully (ATTACK_POWERUP_TIME; 0.8 s in dual wield). */
  chargeSeconds: number;
  /**
   * BUG.planner-live-jump-gap — a fresh body for one flight in the live frame's physics (the host's navFlight). Absent:
   * one built from `airStep` and `floor` (a point body: a fresh sliding normal each step, the floor under a point, a
   * coast that meets no walls; the tests' floor plans).
   */
  flight?(): FlightBody;
  /** The server's fall-damage formula (ACE's when absent). */
  fall?: FallModel;
}

/** A planned jump: from the take-off along `dir`, charged `holdMs`, landing at `to`. */
export interface JumpSpec {
  from: NavPoint;
  to: NavPoint;
  /** Unit direction to face (agent global x east, y north). */
  dir: { x: number; y: number };
  power: number;
  /** How long to hold the jump key, ms (power × the charge time). */
  holdMs: number;
  /** A walking jump (shorter); the agent holds the hold-run key for it as RunAsDefaultMovement says (AgentApi.paceShift). */
  walk: boolean;
  /** The jump's mode when it is not a forward one (jumpCalc's eight directions, or straight up); absent: forward. */
  mode?: JumpDir;
  /** Unit direction to FACE when it is not `dir` (a sidestep or backward jump travels `dir` facing another way); absent: `dir`. */
  facing?: { x: number; y: number };
  /** Seconds in the air. */
  flight: number;
  /** Seconds from the launch until the landing's coast has stopped the body at `to` (flight when it never coasts). */
  settle?: number;
  /** Where the feet first came down (`to` is where the coast after it stops the body). */
  touch?: NavPoint;
  /** The fall damage the planner counts on for the landing (expectedFallDamage, before resistances). */
  damage: number;
  /**
   * A route's leap, planned under the rule that its landing takes the route on (leapAdvance): checked again from where
   * the body stands before take-off (takeoffJump), and judged by where it comes to rest (judgeLeapLanding).
   */
  onward?: boolean;
}

/** The human body's height, m (DungeonCollision.PLAYER_HEIGHT, Setup 0x02000001): the point body's head. */
const BODY_HEIGHT = 1.835;
/** ACE PhysicsGlobals.Gravity. */
export const GRAVITY = 9.8;
/** The fall-damage formula of the server the player is on (see the header). */
export interface FallModel {
  /** 'ace': ACE / ClassicACE; 'gdle': GDLE-family servers (the AC1999 server, GDL-Classic, GDLE). */
  server: 'ace' | 'gdle';
  /** The ratio's jump velocity, m/s: ACE's fixed 11.25434, or the player's own full-power jump (GDLE). */
  jumpVelocity: number;
  /** Damage per unit of overspeed ratio: ACE 87.293810, GDLE 40. */
  scale: number;
}
/** HandleFallingDamage's leeway, m/s (both families). */
const FALL_LEEWAY = 4.5;
/** ACE Player_Move.cs HandleFallingDamage (ClassicACE's is the same). */
export const ACE_FALL_MODEL: FallModel = Object.freeze({ server: 'ace', jumpVelocity: 11.25434, scale: 87.29381 });
/** The GetJumpHeight floor's velocity: sqrt(19.6 × 0.35), m/s (MovementSystem::GetJumpHeight). */
const GDLE_MIN_JUMP_VELOCITY = Math.sqrt(19.6 * 0.35);

/** GDLE's DoCollision for a player whose full-power jump leaves the ground at `fullJumpUp` m/s (InqJumpVelocity(1.0)). */
export function gdleFallModel(fullJumpUp: number): FallModel {
  return { server: 'gdle', jumpVelocity: Math.max(GDLE_MIN_JUMP_VELOCITY, fullJumpUp), scale: 40 };
}

/** The model for a server family, with the player's full-power jump velocity (used by GDLE only). */
export function fallModelFor(server: 'ace' | 'gdle', fullJumpUp: number): FallModel {
  return server === 'gdle' ? gdleFallModel(fullJumpUp) : ACE_FALL_MODEL;
}

/** The server's damage for landing at vertical speed `vz` (m/s, negative = down), before ACE's bludgeon resistance. */
export function fallDamage(vz: number, model: FallModel = ACE_FALL_MODEL): number {
  const ratio = -(model.jumpVelocity + vz + FALL_LEEWAY) / model.jumpVelocity;
  if (!(ratio > 0)) return 0;
  // GDLE: int damage = overSpeedRatio * 40.0 (truncated); ACE rounds only after the resistance.
  return model.server === 'gdle' ? Math.trunc(ratio * model.scale) : ratio * model.scale;
}

/**
 * How much faster than the flight's own landing speed the planner bills it, m/s. The server's
 * tick lands about 2% fast (the 1999 server: a max jump modelled at −5.76 landed at −5.89; the
 * 7.8 m drop modelled at −12.53 landed at −12.55), and GDLE bills ~7.6 health per m/s at jV 5.26.
 */
export const FALL_SPEED_MARGIN = 0.4;

/** The damage the planner counts on for a landing at `vz`: the server's at FALL_SPEED_MARGIN faster. */
export function expectedFallDamage(vz: number, model: FallModel = ACE_FALL_MODEL): number {
  return vz < 0 ? fallDamage(vz - FALL_SPEED_MARGIN, model) : 0;
}

/** The damage the planner counts on for stepping off a ledge `h` metres high (no upward speed). */
export function dropDamage(h: number, model: FallModel = ACE_FALL_MODEL): number {
  return expectedFallDamage(-Math.sqrt(2 * GRAVITY * Math.max(0, h)), model);
}

/**
 * The fall damage the agent will take on a planned drop or jump: at most half the health it has now,
 * with a quarter more for a bludgeon vulnerability (ACE's TakeDamage_Falling scales by the bludgeon
 * resistance). A landing never leaves it below 60% of the health it had: a full-health character
 * never risks more than 40% of it; a hurt one less.
 */
export function fallBudget(health: { current: number; max: number }): number {
  return Math.max(0, health.current * 0.5) / 1.25;
}

/** The highest ledge a step off costs (by the planner's estimate) no more than `budget` of fall damage. */
export function safeDropHeight(budget: number, model: FallModel = ACE_FALL_MODEL): number {
  // ACE: below ~12 m (12.66 m less the margin) a fall does no damage at all; GDLE: from 2.6 m to ~11 m by Jump and load.
  const speed = model.jumpVelocity + FALL_LEEWAY + (Math.max(0, budget) / model.scale) * model.jumpVelocity - FALL_SPEED_MARGIN;
  return speed > 0 ? (speed * speed) / (2 * GRAVITY) : 0;
}

/**
 * Where a flight ends: the body at rest after the landing's coast (x, y, z), the hardest landing on the way (vz, m/s;
 * a coast off a narrow landing falls and lands again), when it first touched down (`t`, `touch`) and when it stopped
 * (`settle`).
 */
export interface Landing extends NavPoint {
  vz: number;
  t: number;
  /** Where the feet first met a walkable. */
  touch: NavPoint;
  /** Where a wall turned the body before that: between these the flight is a straight line seen from above. */
  bends: NavPoint[];
  /** Seconds from the launch until the coast stopped. */
  settle: number;
}

/**
 * The frame the flight is driven in: main.ts's usual one, 60 a second, which is the rate its landing coast runs at. In the
 * air the length does not matter: the flight body steps at 1/30 s by itself (player/AirborneFrame.ts AIR_STEP_S), as the
 * player's own jump does at every frame rate.
 */
const FLIGHT_DT = 1 / 60;

/**
 * A flight body from a kit's point hooks (no host navFlight): airStep sideways, gravity integrated exactly (ACE
 * PhysicsObj.cs:1854 UpdatePositionInternal), the floor under a point, a floor over the head stopping the rise; the
 * coast moved by airStep from the feet.
 */
function pointFlightBody(kit: Pick<JumpKit, 'floor' | 'airStep'>): FlightBody {
  return {
    air: (s, dt) => {
      const m = kit.airStep({ x: s.x, y: s.y, z: s.z }, s.vx * dt, s.vy * dt);
      let z = s.z + s.vz * dt - (GRAVITY / 2) * dt * dt;
      let vz = s.vz - GRAVITY * dt;
      const over = vz > 0 ? kit.floor(m.x, m.y, z + BODY_HEIGHT) : null;
      if (over !== null && over > s.z + BODY_HEIGHT / 2 && over < z + BODY_HEIGHT) { z = over - BODY_HEIGHT; vz = 0; }
      const ground = kit.floor(m.x, m.y, s.z);
      const landed = ground !== null && z <= ground;
      return {
        x: m.x, y: m.y, z: landed ? ground : z,
        vx: landed ? 0 : s.vx, vy: landed ? 0 : s.vy, vz: landed ? 0 : vz,
        touch: landed ? { x: m.x, y: m.y, z: ground } : null,
        ground: landed ? ground : null,
        slid: false,
        impact: landed ? vz : 0,
        coast: landed && (s.vx || s.vy) ? { x: s.vx, y: s.vy } : null,
      };
    },
    coast: (from, v, dt) => {
      const q = coastQuantum({ x: v.x, z: v.y }, dt);
      const to = q.dx || q.dz ? kit.airStep(from, q.dx, q.dz) : from;
      return { x: to.x, y: to.y, z: kit.floor(to.x, to.y, from.z), v: q.velocity ? { x: q.velocity.x, y: q.velocity.z } : null };
    },
    stepDown: PLAYER_STEP_DOWN_HEIGHT,
  };
}

/**
 * Fly the body from `from` (standing, feet at from.z) with launch velocity (vx, vy, vz), frame by frame in main.ts's
 * order (BUG.planner-live-jump-gap; tests/_harness/liveFrames.ts is the same order over real cells): the airborne
 * sweep while it is in the air; after the landing the coast that friction stops (calc_friction), the body falling
 * again when the coast carries it off its floor. Returns where it comes to rest, or null when it never does within
 * `maxSeconds`, falls more than `maxFall` metres or comes down on terrain it cannot stand on. The billed speed is the
 * hardest hit on the way, walls and roofs included: the server reports falling damage on any environment hit.
 */
export function simulateFlight(kit: Pick<JumpKit, 'floor' | 'airStep' | 'flight'>, from: NavPoint, vx: number, vy: number, vz: number, opts: { maxSeconds?: number; maxFall?: number } = {}): Landing | null {
  const maxT = opts.maxSeconds ?? 6;
  const maxFall = opts.maxFall ?? 60;
  const body = kit.flight ? kit.flight() : pointFlightBody(kit);
  const dt = FLIGHT_DT;
  let flying: FlightState | null = { x: from.x, y: from.y, z: from.z, vx, vy, vz, takeOff: true };
  let x = from.x, y = from.y, t = 0;
  let lastGround = from.z;
  let coast: { x: number; y: number } | null = null;
  let touch: NavPoint | null = null, touchT = 0, worst = 0;
  const bends: NavPoint[] = [];
  while (t < maxT) {
    const px = x, py = y;
    let ground: number | null = lastGround;
    t += dt;
    if (flying) {
      const r: FlightStep = body.air(flying, dt);
      worst = Math.min(worst, r.impact);
      x = r.x; y = r.y;
      if (r.slid) return null;
      if (!r.touch) {
        const off = Math.abs(r.vx - flying.vx) + Math.abs(r.vy - flying.vy) + Math.abs(x - px - flying.vx * dt) + Math.abs(y - py - flying.vy * dt);
        if (!touch && off > 1e-6) bends.push({ x, y, z: r.z });
        flying = r;
        if (from.z - r.z > maxFall) return null;
        continue;
      }
      flying = null;
      coast = r.coast;
      lastGround = r.touch.z;
      ground = r.ground;
      if (!touch) { touch = r.touch; touchT = t; }
    } else if (coast) {
      const c = body.coast({ x, y, z: lastGround }, coast, dt);
      x = c.x; y = c.y; ground = c.z; coast = c.v;
    }
    if (ground === null || losesContact(lastGround, ground, body.stepDown)) {
      // The coast carried the body off its floor: it falls from there with what it carried (losesContact).
      flying = { x, y, z: lastGround, vx: (x - px) / dt, vy: (y - py) / dt, vz: 0 };
      coast = null;
      continue;
    }
    lastGround = ground;
    if (!coast && touch) return { x, y, z: lastGround, vz: worst, t: touchT, touch, bends, settle: t };
  }
  return null;
}

/** How far round a landing it must not drop away (m): about the body's radius (0.48), so no part of it hangs over a drop. */
export const LANDING_MARGIN_M = 0.45;
/** A drop beside a landing deeper than this makes it an edge (m). */
const LANDING_EDGE_DROP_M = 1;

/**
 * Whether a landing spot holds the body: eight points LANDING_MARGIN_M out round it, none over a drop of
 * more than a metre. A landing on a pylon's lip or a ledge's rim slides
 * the body off (CTransition::edge_slide only holds it while it walks): the dam at 42.3N 78.35W, planned
 * as a 4.8 m drop, became a 28 m fall and 47 damage (2026-10-11).
 */
export function stableLanding(kit: Pick<JumpKit, 'floor'>, at: NavPoint): boolean {
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4;
    const f = kit.floor(at.x + LANDING_MARGIN_M * Math.cos(a), at.y + LANDING_MARGIN_M * Math.sin(a), at.z + 0.5);
    // No floor at all there is a wall's footing or the world's edge, not a drop: only a floor found far below is.
    if (f !== null && f < at.z - LANDING_EDGE_DROP_M) return false;
  }
  return true;
}

/**
 * Whether the body first came down on its floor clear of the edge: its middle over that floor and no drop within
 * LANDING_MARGIN_M round it (stableLanding at the touchdown; BUG.planner-live-jump-gap). The live frame's ground is
 * the body's (getBodyFloorHeight: any floor under its sphere), so a jump that comes down a few tenths short of a far
 * lip lands on the lip's edge and the coast carries it on; that holds only by the width of the sphere at one frame
 * rate, so the walk never counts on it (the doll dungeon's 10 m rift: Arcanist's jumps touched down 0.46 m short of
 * the far lip, 0.37 m down its edge, or 0.27 m past it at full charge, then coasted 4 m onto the floor).
 */
export function touchdownOnFloor(kit: Pick<JumpKit, 'floor'>, l: Pick<Landing, 'touch'>): boolean {
  const f = kit.floor(l.touch.x, l.touch.y, l.touch.z + 0.5);
  return f !== null && Math.abs(f - l.touch.z) < 0.25 && stableLanding(kit, l.touch);
}

/** How far round a planned touchdown an edge is looked for (m): a landing with a drop this close is a bounded surface (a platform, a ledge top). */
export const EDGE_SCAN_M = 3;
/** Floors within this of the surface's height are the same surface (m). */
const SURFACE_Z_TOL_M = 0.25;

/**
 * Whether the planned touchdown is on a bounded surface: a drop of more than a metre within EDGE_SCAN_M of it in some direction
 * (a platform, a ledge top, a landing whose far edge is a drop). On such a surface the edge holds the player (a player never
 * slides off a ledge), so the jump is judged by `touchdownOnSurface`; open flat ground has no edge and keeps the point error.
 */
export function boundedSurface(kit: Pick<JumpKit, 'floor'>, touch: NavPoint): boolean {
  for (let k = 0; k < 16; k++) {
    const a = (k * Math.PI) / 8;
    for (let r = 0.5; r <= EDGE_SCAN_M + 1e-9; r += 0.5) {
      const f = kit.floor(touch.x + r * Math.cos(a), touch.y + r * Math.sin(a), touch.z + 0.5);
      if (f !== null && f < touch.z - LANDING_EDGE_DROP_M) return true;
    }
  }
  return false;
}

/**
 * Whether the actual touchdown is on the surface the plan aimed at: the floor under it is the planned surface's height, the body's
 * feet are on it, and the floor holds that height all the way along the line from the planned touchdown to it (so a touchdown
 * past the edge, or on another platform across a gap, is not on it).
 */
export function touchdownOnSurface(kit: Pick<JumpKit, 'floor'>, planned: NavPoint, actual: NavPoint): boolean {
  const f = kit.floor(actual.x, actual.y, actual.z + 0.5);
  if (f === null || Math.abs(f - planned.z) > SURFACE_Z_TOL_M || Math.abs(actual.z - f) > SURFACE_Z_TOL_M) return false;
  const d = Math.hypot(actual.x - planned.x, actual.y - planned.y);
  const n = Math.max(1, Math.ceil(d / 0.25));
  for (let i = 1; i < n; i++) {
    const g = kit.floor(planned.x + ((actual.x - planned.x) * i) / n, planned.y + ((actual.y - planned.y) * i) / n, planned.z + 0.5);
    if (g === null || Math.abs(g - planned.z) > SURFACE_Z_TOL_M) return false;
  }
  return true;
}

/** Open ground (no edge near the planned touchdown): a touchdown this near the planned point is on plan (m horizontal, m in z). */
export const TOUCH_TOL_M = 0.75;
export const TOUCH_TOL_Z_M = 0.5;

export interface LandingVerdict {
  /** 'surface': the planned touchdown has an edge near it, so on target = the touchdown is on that surface; 'point': open ground, on target = near the planned point. */
  rule: 'surface' | 'point';
  onTarget: boolean;
  /** The touchdown against the planned touchdown, m: a measurement on both rules. */
  errH: number;
  errZ: number;
  /** The slide from the touchdown to the rest, m: its own figure, never part of the verdict. */
  slideM: number;
}

/**
 * Judges a landed jump. The body slides after touching down on open ground, so the rest says nothing about the jump: the FIRST
 * ground contact is compared with the planned touchdown (the end of the flight, JumpSpec.touch). A bounded target (a platform,
 * a ledge top) holds the player at its edge, so it is on target when the touchdown is on that surface, the error only a measurement.
 * `kit` null (no floor to ask) judges by the point. `touchdown` null (a host that keeps no touchdown record): the rest stands in for it.
 */
export function judgeLanding(kit: Pick<JumpKit, 'floor'> | null, planTouch: NavPoint, touchdown: NavPoint | null, rest: NavPoint): LandingVerdict {
  const at = touchdown ?? rest;
  const errH = Math.hypot(at.x - planTouch.x, at.y - planTouch.y);
  const errZ = at.z - planTouch.z;
  const slideM = Math.hypot(rest.x - at.x, rest.y - at.y, rest.z - at.z);
  const bounded = !!kit && !!touchdown && boundedSurface(kit, planTouch);
  // On a bounded target, being on the surface passes; so does a touchdown that is near the planned point (a slope or stairs puts the
  // floor under a touchdown 0.6 m downhill 0.35 m lower than the planned one, which is not a miss).
  const nearPoint = errH < TOUCH_TOL_M && Math.abs(errZ) < TOUCH_TOL_Z_M;
  const onTarget = bounded ? touchdownOnSurface(kit!, planTouch, at) || nearPoint : nearPoint;
  return { rule: bounded ? 'surface' : 'point', onTarget, errH, errZ, slideM };
}

/** The charge powers tried, gentlest first. */
const POWERS = [0.15, 0.3, 0.45, 0.6, 0.75, 0.9, 1];
/**
 * The charges tried for a route's leap: from a tap up, in small steps. What a leap needs is a low arc: one that goes
 * under the top of the far doorway and still reaches its floor, which for a strong jumper is a tap (Jump 15230 rises
 * 3.1 m at 0.15, into the wall over a 3 m doorway; 0.4 m at 0.02) and for others a window about 0.1 wide. The jump drive
 * holds the direction keys on the frame that sees the charge and releases at the exact power (jumpDrive.ts), so a tap
 * launches at the run like any other.
 */
export const LEAP_POWERS: readonly number[] = [0.02, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.45, 0.6, 0.75, 0.9, 1];
/** The headings a leap is tried at, degrees from the line to its point past the far lip, the line itself first. */
export const LEAP_FAN_DEG: readonly number[] = [0, 4, -4, 8, -8];
/**
 * A jump must land the same way from this far (m) short of or past its take-off along the jump (BUG.planner-live-jump-gap):
 * the walk's body stands within about this of the planned spot when it jumps. Mountain Keep's 7.1 m leap planned for
 * Arcanist from (89.6, −64.5) came down on the far lip's edge from where her body really stood, and into the pit.
 */
export const TAKEOFF_SLOP_M = 0.15;
/**
 * The speed a launch carries along the travel direction (the horizontal vector's length), and the direction to FACE for
 * it to travel `u`: the launch vector is `forward` ahead and `side` to the right of the facing, so the facing is `u`
 * turned back by the vector's angle from ahead. A forward launch faces `u`; the result then has no `facing`.
 */
function launchAlong(l: { forward: number; side?: number }, u: { x: number; y: number }, dir: JumpDir | undefined): { speed: number; extra: Pick<JumpSpec, 'mode' | 'facing'> } {
  const side = l.side ?? 0;
  const speed = Math.hypot(side, l.forward);
  if (!dir || dir === 'F') return { speed, extra: {} };
  const phi = Math.atan2(side, l.forward);
  const c = Math.cos(phi), sn = Math.sin(phi);
  return { speed, extra: { mode: dir, facing: { x: u.x * c - u.y * sn, y: u.x * sn + u.y * c } } };
}

/** One flight of a jump from `from` along unit `u`, taken off `shift` m farther along (never into a wall it stands against). */
function flyJump(kit: JumpKit, from: NavPoint, u: { x: number; y: number }, power: number, walk: boolean, mode: JumpDir, shift = 0): Landing | null {
  const l = kit.launch(power, walk, mode);
  const { speed } = launchAlong(l, u, mode);
  const moved = shift ? kit.airStep({ x: from.x, y: from.y, z: from.z + 0.05 }, u.x * shift, u.y * shift) : from;
  const at = { x: moved.x, y: moved.y, z: from.z };
  return simulateFlight(kit, at, u.x * speed, u.y * speed, l.up);
}

/**
 * The variations a jump must hold under: the take-off a little short of or past the spot. None for the charge: the drive
 * releases at the planned power itself (jumpDrive.ts `releaseAt`), and the launch reads that number through the same skill,
 * load and formula as the plan, whatever the frame rate. The allowance of 0.05 there was made up for a release read off
 * the next frame's bar: three frames at 60 a second, half a frame at 10.
 */
const TAKEOFF_SLOPS: readonly number[] = [-TAKEOFF_SLOP_M, TAKEOFF_SLOP_M];

/** Whether the caller takes a leg of a flight, to `to` from `via` (jumpOptions' `accept`). */
export type LegAccept = (to: NavPoint, via: NavPoint) => boolean;

/** Whether every leg of a flight from `from` is accepted: each straight stretch of it, then the coast. */
function legsAccepted(from: NavPoint, l: NavPoint & Pick<Landing, 'bends' | 'touch'>, accept: LegAccept): boolean {
  const legs = [from, ...l.bends, l.touch, l];
  return legs.every((q, i) => i === 0 || accept(q, legs[i - 1]));
}

/** Whether every variation of the jump comes to rest where `passes` accepts, within the damage budget. */
function jumpHolds(kit: JumpKit, from: NavPoint, u: { x: number; y: number }, power: number, walk: boolean, mode: JumpDir, maxDamage: number, passes: (rest: NavPoint) => boolean): boolean {
  return TAKEOFF_SLOPS.every((shift) => {
    const o = flyJump(kit, from, u, power, walk, mode, shift);
    return !!o && expectedFallDamage(o.vz, kit.fall) <= maxDamage && passes(o);
  });
}

/**
 * The jump to take now that the body stands at `here` for `planned`: re-aimed from exactly here (reaimJump), else the
 * plan as it was. A leap planned under the route rule (`onward`) is never flown unchecked: it is taken only as a jump
 * that, with its variations, comes to rest where `passes` accepts from here (the planned one, else one re-aimed); null
 * otherwise. `accept` is jumpOptions': a jump re-aimed from here is asked leg by leg as the plan was, and a plan that now
 * flies through a disk (an NPC walked into it since, or the body stands a little aside) is not jumped: one not flown from
 * here (it comes down nowhere) is asked along the legs it was planned on.
 */
export function takeoffJump(kit: JumpKit, here: NavPoint, planned: JumpSpec, maxDamage: number, passes: ((rest: NavPoint) => boolean) | null, accept?: LegAccept): JumpSpec | null {
  if (!planned.onward) {
    const aimed = reaimJump(kit, here, planned, maxDamage, accept);
    if (aimed || !accept) return aimed ?? planned;
    // A flight from here that comes down nowhere says nothing of where it goes: the plan's own legs are asked.
    const as = flyJump(kit, here, planned.dir, planned.power, planned.walk, planned.mode ?? 'F') ?? { ...planned.to, bends: [], touch: planned.touch ?? planned.to };
    return legsAccepted(here, as, accept) ? planned : null;
  }
  if (!passes) return null;
  const mode = planned.mode ?? 'F';
  const leap = (along: { x: number; y: number }, powers: readonly number[], deg = 0): JumpSpec | undefined => {
    const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    return jumpOptions(kit, here, { x: along.x * c - along.y * s, y: along.x * s + along.y * c },
      { maxDamage, max: 1, passes, powers, dirs: [mode], walks: [planned.walk], ...(accept ? { accept } : {}) })[0];
  };
  // The planned charge, at where it first came down; then the way it was planned (a wall may have turned it on the way).
  const touch = planned.touch ?? planned.to;
  const over = { x: touch.x - here.x, y: touch.y - here.y };
  const again = leap(over, [planned.power]) ?? leap(planned.dir, [planned.power]);
  if (again) return { ...again, onward: true };
  const aimed = reaimJump(kit, here, planned, maxDamage, accept);
  const nominal = aimed && flyJump(kit, here, aimed.dir, aimed.power, aimed.walk, mode);
  if (aimed && nominal && passes(nominal) && jumpHolds(kit, here, aimed.dir, aimed.power, aimed.walk, mode, maxDamage, passes)) return { ...aimed, onward: true };
  // From this spot another charge or heading may hold where that one does not.
  for (const deg of LEAP_FAN_DEG) {
    const other = leap(planned.dir, LEAP_POWERS, deg);
    if (other) return { ...other, onward: true };
  }
  return null;
}

/**
 * The jumps from `from` facing `dir` that land somewhere new: walking jumps first, then
 * running ones, each from the gentlest charge up. Kept only when the landing deals at most
 * `maxDamage` and a slightly shorter or longer charge lands on the same floor. At most `max`.
 */
/**
 * `accept`: a leg the caller may take, to `to` from `via` (the take-off, then each spot a wall turned the body at, then the touchdown for the coast after it; navPlanner: none through a portal's or an NPC's disk); a refused one is no option, and the search goes on.
 * `passes`: where the body may come to rest (a route's leap, leapAdvance). Only a jump whose own rest and every variation's passes is an option, in place of "lands within 1.5 m of itself".
 * `powers`, `walks`: the charges and the paces tried (POWERS; a walk, then a run).
 */
export function jumpOptions(kit: JumpKit, from: NavPoint, dir: { x: number; y: number }, opts: { maxDamage: number; max?: number; minDistance?: number; accept?: LegAccept; passes?: (rest: NavPoint) => boolean; dirs?: readonly JumpDir[]; powers?: readonly number[]; walks?: readonly boolean[] }): JumpSpec[] {
  const out: JumpSpec[] = [];
  const max = opts.max ?? 3;
  const minDistance = opts.minDistance ?? 0.6;
  const n = Math.hypot(dir.x, dir.y) || 1;
  const u = { x: dir.x / n, y: dir.y / n };
  // The modes tried, forward alone by default: `dir` is the way the body TRAVELS, so a sidestep or backward mode turns the facing.
  const dirs = opts.dirs ?? ['F'];
  for (const jd of dirs) for (const walk of opts.walks ?? [true, false]) {
    for (const power of opts.powers ?? POWERS) {
      const to = flyJump(kit, from, u, power, walk, jd);
      // The flight itself must carry the body (a hop whose coast does the moving is a walk, for the walk's probe).
      if (!to || Math.hypot(to.touch.x - from.x, to.touch.y - from.y) < minDistance) continue;
      if (opts.accept && !legsAccepted(from, to, opts.accept)) continue;
      const damage = expectedFallDamage(to.vz, kit.fall);
      if (damage > opts.maxDamage) continue;
      if (!stableLanding(kit, to) || !touchdownOnFloor(kit, to)) continue;
      if (out.some((o) => Math.hypot(o.to.x - to.x, o.to.y - to.y) < 1 && Math.abs(o.to.z - to.z) < 0.5)) continue;
      // ...and when the body takes off a little short of or past the planned spot (the walk stops within a step of it).
      const steady = opts.passes
        ? opts.passes(to) && jumpHolds(kit, from, u, power, walk, jd, opts.maxDamage, opts.passes)
        : TAKEOFF_SLOPS.every((shift) => {
          const o = flyJump(kit, from, u, power, walk, jd, shift);
          return !!o && Math.abs(o.z - to.z) < 0.5 && Math.hypot(o.x - to.x, o.y - to.y) < 1.5 && expectedFallDamage(o.vz, kit.fall) <= opts.maxDamage;
        });
      if (!steady) continue;
      out.push({ from, to: { x: to.x, y: to.y, z: to.z }, dir: u, power, holdMs: Math.round(power * kit.chargeSeconds * 1000), walk, ...launchAlong(kit.launch(power, walk, jd), u, jd).extra, flight: to.t, settle: to.settle, touch: to.touch, damage });
      if (out.length >= max) return out;
    }
  }
  return out;
}

/**
 * Re-aim a planned jump from where the body really stands: the charge (same walk / run) whose landing
 * is nearest the planned one, on its floor. Null when none lands there (re-plan).
 */
export function reaimJump(kit: JumpKit, here: NavPoint, plan: JumpSpec, maxDamage: number, accept?: LegAccept): JumpSpec | null {
  const dir = { x: plan.to.x - here.x, y: plan.to.y - here.y };
  const d = Math.hypot(dir.x, dir.y);
  if (d < 0.1) return null;
  const u = { x: dir.x / d, y: dir.y / d };
  let best: JumpSpec | null = null;
  let bestErr = Infinity;
  for (let power = 0.15; power <= 1.0001; power += 0.025) {
    const l = kit.launch(power, plan.walk, plan.mode);
    const along = launchAlong(l, u, plan.mode);
    const to = simulateFlight(kit, here, u.x * along.speed, u.y * along.speed, l.up);
    if (!to || Math.abs(to.z - plan.to.z) > 0.5 || expectedFallDamage(to.vz, kit.fall) > maxDamage || !stableLanding(kit, to) || !touchdownOnFloor(kit, to)) continue;
    if (accept && !legsAccepted(here, to, accept)) continue;
    const err = Math.hypot(to.x - plan.to.x, to.y - plan.to.y);
    if (err < bestErr) { bestErr = err; best = { from: here, to: { x: to.x, y: to.y, z: to.z }, dir: u, power, holdMs: Math.round(power * kit.chargeSeconds * 1000), walk: plan.walk, ...along.extra, flight: to.t, settle: to.settle, touch: to.touch, damage: expectedFallDamage(to.vz, kit.fall) }; }
  }
  return best && bestErr < 1.5 ? best : null;
}

/** Whether a planned jump is a drop (lands more than a step down) rather than a jump across or up. */
export const isDrop = (j: Pick<JumpSpec, 'from' | 'to'>): boolean => j.to.z < j.from.z - 1;
