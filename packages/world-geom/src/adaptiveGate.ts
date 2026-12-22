/**
 * The adaptive gate: the one rule a frame-time driven system (adaptive draw distance, Adaptive Degrade) routes its proposed changes through, so that what is drawn
 * does not change while the player turns the camera. Pure, three-free and allocation-free per call; the clock is `input[0]`, which the caller writes (a test writes a fake one).
 *
 * The frame's doubles (the clock and the camera heading) go in through the typed array `input`, never as call arguments: a computed double handed to a call V8 did
 * not inline is boxed (16 B), and `observe` runs every frame (packages/acgl2/README.md, allocation). The gate's own clock is the `input[0]` of the last `observe`,
 * and `decide` reads it, so both systems and the host share one time base.
 *
 * A system proposes a step, up (+1) or down (-1), each time it would take one. The gate answers whether to take it NOW:
 *  - yes, at once, when the character moved a chunk (the distance anchor's block or epoch changed) within the last ADAPTIVE_HOLD_MS: a move is the one thing the owner
 *    allows to change the picture at any time, and the grant is used up by the step it lets through;
 *  - yes, once the SAME direction has been proposed without a break for ADAPTIVE_HOLD_MS, and the camera has not been turning for ADAPTIVE_TURN_QUIET_MS;
 *  - otherwise no. A proposal that flips direction, or a tick with no proposal (`release`), starts the hold over. A turn does NOT reset the hold, it only waits: the
 *    step comes ADAPTIVE_TURN_QUIET_MS after the last turning frame.
 * A move grant commits even while the camera is turning: the owner's rule is "change only when the character moves or after a condition holds 5 s", and a move is the
 * first half of it. A turn only blocks the hold. Only YAW counts as a turn (the heading on the ground plane): looking up or down is not a turn.
 *
 * A step that commits starts the hold over, so a system that keeps proposing steps is let through one per ADAPTIVE_HOLD_MS (or one per chunk moved).
 *
 * No anchor (before login, after logout, Map View: `observe` with `active` false): the gate lets everything through, exactly as the systems behave without it.
 *
 * Emergency: neither system has a separate hard floor for a very low frame rate today (Adaptive Degrade's very-low weight and dynamic resolution's FAR_DOWN_MS
 * only size a step), so the gate has no bypass either; the slowest case pays one hold per step.
 */

/** How long a proposal must hold before it commits while standing still (the owner's 5 s), and how long a chunk move keeps its grant. */
export const ADAPTIVE_HOLD_MS = 5000;
/**
 * The camera counts as turning while its yaw changes faster than this, deg/s. 20 deg/s is a slow deliberate pan (a keyboard turn or a mouse drag is several times
 * faster; the chase camera's own settling and a held stick's drift are well under it); anything at or below it reads as the camera at rest.
 */
export const ADAPTIVE_TURN_RATE_DEG_S = 20;
/** The camera must have been below the turn rate for this long before a held proposal commits. A per-frame rate is spiky (a mouse reports in bursts), so one second spans the gaps of a continuous turn. */
export const ADAPTIVE_TURN_QUIET_MS = 1000;
/**
 * A gap between two `observe` calls longer than this (a hidden tab, portal space, a loading cover, a hitch) restarts any hold in progress: the proposals did not
 * go on through the gap, so "held for 5 s" would otherwise be false. A frame slower than 1 fps is a gap too.
 */
export const ADAPTIVE_STALL_MS = 1000;

export class AdaptiveGate {
  /** The host's per-frame doubles: [0] the clock, ms; [1] the camera heading, degrees (any range; the turn is measured the short way round; NaN keeps the last one). */
  readonly input = new Float64Array(2);
  private t = 0;
  private active = false;
  private haveBlock = false;
  private epoch = 0;
  private bx = 0;
  private by = 0;
  /** When the character last moved a chunk (-Infinity: never). */
  private moveAt = -Infinity;
  private haveYaw = false;
  private yaw = 0;
  /** When the camera was last turning faster than the threshold (-Infinity: never). */
  private turnAt = -Infinity;
  private dir = 0;
  private since = 0;
  /** Steps let through (a test reads it). */
  commits = 0;

  /**
   * Write the camera heading from its orientation quaternion [x, y, z, w] into `input[1]`: the direction of the view's forward axis (-z, `Object3D.lookAt`'s convention)
   * on the ground plane, atan2(x, z): the YAW. Pitch-only motion (looking up or down) leaves it unchanged and is not a turn. Only changes in it are read (the gate measures a rate), so the zero direction does not matter. A camera looking straight up or
   * down has no horizontal direction: the last heading stays.
   */
  setCameraQuat(q: ArrayLike<number>): void {
    const x = q[0], y = q[1], z = q[2], w = q[3];
    const fx = -2 * (x * z + w * y);
    const fz = -(1 - 2 * (x * x + y * y));
    if (fx * fx + fz * fz >= 1e-6) this.input[1] = Math.atan2(fx, fz) * (180 / Math.PI);
  }

  /**
   * Once per frame, after the camera is final and `input` holds this frame's clock and heading. `active`: the distance anchor is in use (placed and not suspended
   * by Map View). `epoch`, `bx`, `by`: the anchor's.
   */
  observe(active: boolean, epoch: number, bx: number, by: number): void {
    const nowMs = this.input[0], yawDeg = this.input[1];
    const dt = nowMs - this.t;
    if (dt > ADAPTIVE_STALL_MS) this.release(); // the proposals did not go on through a gap (hidden tab, portal, loading)
    if (this.haveYaw && dt > 0) {
      let d = yawDeg - this.yaw;
      d -= 360 * Math.floor(d / 360 + 0.5); // into [-180, 180)
      if ((d < 0 ? -d : d) * 1000 > ADAPTIVE_TURN_RATE_DEG_S * dt) this.turnAt = nowMs;
    }
    if (yawDeg === yawDeg) { this.yaw = yawDeg; this.haveYaw = true; } // a NaN yaw keeps the last one
    if (this.haveBlock && (epoch !== this.epoch || bx !== this.bx || by !== this.by)) this.moveAt = nowMs;
    this.haveBlock = true; this.epoch = epoch; this.bx = bx; this.by = by;
    this.active = active;
    this.t = nowMs;
    if (!active) this.release();
  }

  /** A tick on which the system proposed nothing: a hold in progress starts over. */
  release(): void { this.dir = 0; }

  /** Whether a proposed step, `dir` > 0 up or < 0 down (0 is no proposal and returns false), is taken now (the time of the last `observe`). A true answer is a commit: the caller takes the step. */
  decide(dir: number): boolean {
    if (!(dir > 0 || dir < 0)) { this.release(); return false; }
    if (!this.active) { this.commits++; return true; }
    const nowMs = this.t;
    const d = dir > 0 ? 1 : -1;
    if (d !== this.dir) { this.dir = d; this.since = nowMs; }
    if (nowMs - this.moveAt < ADAPTIVE_HOLD_MS) { this.moveAt = -Infinity; return this.commit(); }
    if (nowMs - this.since >= ADAPTIVE_HOLD_MS && nowMs - this.turnAt >= ADAPTIVE_TURN_QUIET_MS) return this.commit();
    return false;
  }

  private commit(): boolean {
    this.dir = 0;
    this.commits++;
    return true;
  }
}
