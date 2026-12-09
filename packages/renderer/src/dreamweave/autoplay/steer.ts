/**
 * DreamWeave fork, auto-play: how a route walk steers and where it counts a waypoint as reached. Pure functions (no
 * host, no clock), so the walk's decisions can be simulated at a run's real speed and tick rate (the tests do).
 *
 * Two behaviours the stock agent walk (AgentApi.walkTo) does not have, both off unless the auto profile turns them on
 * (profile.ts: DreamWeaveSteerTurn, DreamWeaveRollingRoute; RoutineEngine.start hands them to the API):
 *
 *  - Steering at the client's own turn rate. The stock walk assigns the heading it wants (AgentHost.setYaw) on every
 *    tick, so the character snaps to face each new waypoint, or the monster it runs at, in one frame. The keyboard turn
 *    (scene/CameraController.update: A / D) turns at TURN_RATE_RAD_S, 1.5 rad/s, times HOLD_RUN_TURN_FACTOR (1.5) while the hold
 *    key is Run (the default, standing or moving: the rate is 2.25 rad/s unless Shift is down); stepHeading moves the heading toward the wanted one by no more than that rate over the time since the last
 *    step. A turn of more than STEER_TURN_FIRST_DEG from standing (or STEER_STAND_DEG from a run) is made standing, W let
 *    go, as a player turns before setting off; a smaller one from a run is made as it runs, as holding W and A does.
 *
 *  - Rolling through a route's points. Each route point is its own walkTo, and a walkTo ends with the keys let go, then
 *    the next one turns on the spot and sets off: a stop at every point. A rolling leg counts the point as reached
 *    within rollingRadius (a run's reach in ROLL_LEAD_S, so the turn toward the next point is made before the point,
 *    not after it), never turns back for a point it has run by, and leaves W held for the next leg (ROLL_HOLD_MS).
 *    A dungeon tour's points roll too where the way goes on nearly straight on the same storey (legRolls), and the walk
 *    rolls such a point only while no doorway is left before it (AgentApi.walkTo straightIn).
 *
 * Both depend on the walk knowing where the body IS: AgentApi.walkTo reads the live body (AgentHost.bodyPosition), not
 * self(), which on the real host is the last position sent, about once a second (MovementSync.shouldSendPositionEvent).
 */
import { RUN_TURN_FACTOR } from '@ac/shared';

/**
 * The player's turn rate at turn speed 1 (rad/s): the TurnRight cycle's omega z in the human motion table (0x09000001, every
 * stance's cycle 0x..000d has z = -1.5: read from client_portal.dat). The body turns by the sequence's omega times the motion's
 * speed (CSequence::apply_physics @ 00524ab0). CameraController BASE_TURN_RATE and MoveToManager PLAYER_TURN_OMEGA are the same number.
 */
export const TURN_RATE_RAD_S = 1.5;
/**
 * The factor a Run hold key puts on a turn: CMotionInterp::apply_run_to_command @ 00527be0 multiplies TurnRight's speed by 1.5 when
 * the hold key is Run (HoldKey_Run = 2). CMotionInterp::adjust_motion @ 00528010 reaches it for a command sent with HoldKey_Invalid
 * through the raw state's current hold key, which is Run by default (RunAsDefaultMovement) whether or not W is held. So a player's
 * A / D turns at 2.25 rad/s (129 deg/s) standing as well as running, and at 1.5 only with the walk hold key (Shift) down.
 */
export const HOLD_RUN_TURN_FACTOR = RUN_TURN_FACTOR;
const DEG = 180 / Math.PI;

/**
 * The keyboard turn's rate (degrees per second) for the hold key: `holdRun` is the hold key being Run (the default; see
 * HOLD_RUN_TURN_FACTOR), NOT whether W is down.
 */
export const turnRateDegPerS = (holdRun: boolean): number => TURN_RATE_RAD_S * (holdRun ? HOLD_RUN_TURN_FACTOR : 1) * DEG;

/** The keyboard turn's rate (radians per second) for the hold key (turnRateDegPerS): what the camera turns the body at toward a steer target. */
export const turnRateRadPerS = (holdRun: boolean): number => TURN_RATE_RAD_S * (holdRun ? HOLD_RUN_TURN_FACTOR : 1);

/** A turn of more than this many degrees from standing is made standing: W stays up until the heading is within it. */
export const STEER_TURN_FIRST_DEG = 60;
/** Indoors (cell & 0xffff >= 0x100) a heading change of more than this many degrees is made standing, from a run too: no arcing round a doorway. */
export const STEER_INDOOR_STAND_DEG = 30;
/** Facing a cast's target (faceAtRate): done within this many degrees of it, then the heading is set exactly. */
export const FACE_WITHIN_DEG = 10;
/** Facing a cast's target on a host that turns on its own frames (AgentHost.steerYaw): the turn is finished by it, and only a residue under this many degrees is assigned. */
export const FACE_SNAP_DEG = 2;
/** Facing a cast's target gives up after this long (ms) and turns the rest at once, as the cast's own turn would. */
export const FACE_TIMEOUT_MS = 3000;
/** A turn of more than this many degrees is made standing even from a run (a run does not double back on itself in an arc). */
export const STEER_STAND_DEG = 120;
/** The time one step covers when the last one is not recent (s): the host ticks the agent about 10 times a second. */
export const STEER_NOMINAL_DT_S = 0.1;
/** A step never covers more than this (s): a long gap (a stalled frame, a new walk) is no licence to snap. */
export const STEER_MAX_DT_S = 0.5;

const wrap = (d: number): number => {
  const r = ((d % 360) + 360) % 360;
  return r > 180 ? r - 360 : r;
};

/** The seconds a steering step covers: the time since the last step, the nominal tick when there is none or it is old. */
export function steerDt(lastMs: number | null, nowMs: number): number {
  if (lastMs === null) return STEER_NOMINAL_DT_S;
  const dt = (nowMs - lastMs) / 1000;
  if (!(dt > 0) || dt > STEER_MAX_DT_S) return STEER_NOMINAL_DT_S;
  return dt;
}

/**
 * `curDeg` (compass degrees, clockwise from north) turned toward `wantDeg` by at most the turn rate over `dtS` seconds,
 * the short way round. `remaining`: the unsigned degrees still to turn after the step.
 */
export function stepHeading(curDeg: number, wantDeg: number, dtS: number, running: boolean): { deg: number; remaining: number } {
  const diff = wrap(wantDeg - curDeg);
  const most = turnRateDegPerS(running) * Math.max(0, dtS);
  if (Math.abs(diff) <= most) return { deg: ((wantDeg % 360) + 360) % 360, remaining: 0 };
  const step = Math.sign(diff) * most;
  return { deg: (((curDeg + step) % 360) + 360) % 360, remaining: Math.abs(diff) - most };
}

/**
 * Whether a steering step is a stand-turn (W let go, the turn made standing, then the run). `before`: the degrees off the
 * wanted heading before the step; `remaining`: after it. Indoors: any change over STEER_INDOOR_STAND_DEG, from a run too.
 * On the landscape: over STEER_STAND_DEG from a run, over STEER_TURN_FIRST_DEG from standing (a run already going turns
 * as it runs, as a player holding W and A does). There is a band already between the two: a turn made standing ends at 60 (landscape) and a run
 * only begins one over 120, so the keys do not go up and down near either; indoors, 30 degrees is both, and a run turning at
 * 13 degrees a tick is within it again a tick later.
 */
export function needsStandTurn(indoors: boolean, before: number, remaining: number, wasRunning: boolean): boolean {
  if (indoors) return before > STEER_INDOOR_STAND_DEG;
  return remaining > STEER_STAND_DEG || (remaining > STEER_TURN_FIRST_DEG && !wasRunning);
}

/** How far ahead of a rolling point the leg counts it as reached, in seconds of running. */
export const ROLL_LEAD_S = 0.6;
/** …and never more than this (m): a point is still a place, not a direction. */
export const ROLL_MAX_M = 8;
/** The run speed assumed (m/s) before one has been measured. */
export const ROLL_SPEED_FALLBACK_MPS = 6;
/** W stays held this long (ms) after a rolling arrival, for the next leg to take over; then the walk lets go. */
export const ROLL_HOLD_MS = 600;

/**
 * The reach (m) at which a rolling leg counts its point as reached: ROLL_LEAD_S of running, at least `within` (the
 * profile's own arrival range) and at most ROLL_MAX_M. `speedMps` <= 0: the fallback speed.
 */
export function rollingRadius(within: number, speedMps: number): number {
  const v = speedMps > 0 && Number.isFinite(speedMps) ? speedMps : ROLL_SPEED_FALLBACK_MPS;
  return Math.min(ROLL_MAX_M, Math.max(within, v * ROLL_LEAD_S));
}

/** Two route points this far apart in height or less (m) are on one storey: a rolled leg may go on to the next (AgentApi.FLOOR_APART_M). */
export const ROLL_STOREY_M = 2.5;

/** The heading change (degrees, 0-180) at `pt` on a way from `prev` through it to `next` (global metres); 0 when either leg is under 0.5 m long. */
export function routeTurnDeg(prev: { x: number; y: number }, pt: { x: number; y: number }, next: { x: number; y: number }): number {
  const ax = pt.x - prev.x, ay = pt.y - prev.y, bx = next.x - pt.x, by = next.y - pt.y;
  if (Math.hypot(ax, ay) < 0.5 || Math.hypot(bx, by) < 0.5) return 0;
  return Math.abs(wrap((Math.atan2(bx, by) - Math.atan2(ax, ay)) * DEG));
}

/**
 * Whether the leg to a route point is walked rolling (WalkOptions.rolling). `circular`: a circular route; `noDrops`: the run walks
 * with no drop and no leap (a dungeon tour); `z`, `nextZ`: the point's and the next one's height in map units (metres / 240), absent
 * on a route without heights; `turnDeg`: the heading change at the point (routeTurnDeg); `stops`: the point has steps to run (a
 * recall, a pause, a use), which are a stop. Outdoors (no heights, drops allowed) every plain point rolls. In a dungeon tour
 * (heights, no drops) a point rolls when the next one is on its storey too and the way goes on nearly straight through it (at most
 * STEER_INDOOR_STAND_DEG: a corner is a stand-turn indoors anyway, and cutting it early would aim the next leg through the wall):
 * a leg that goes on up or down stairs, or round a corner, is a stop at the point, as before. The walk itself still rolls only
 * while the way to the point is straight (AgentApi.walkTo: no doorway ahead).
 */
export function legRolls(o: { circular: boolean; noDrops: boolean; z: number | undefined; nextZ: number | undefined; turnDeg: number; stops: boolean }): boolean {
  if (!o.circular || o.stops) return false;
  if (typeof o.z !== 'number') return !o.noDrops;
  if (!o.noDrops || typeof o.nextZ !== 'number') return false;
  return Math.abs(o.nextZ - o.z) * 240 < ROLL_STOREY_M && o.turnDeg <= STEER_INDOOR_STAND_DEG;
}
