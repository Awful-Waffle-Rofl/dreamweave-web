/**
 * AUTO-PLAY.jump-drive - the agent's jump, driven closed-loop from the frame the game itself runs.
 *
 * The old drive (AgentApi.leap) put its keys in through setTimeout: Space at 0 ms, W at 60 ms, Space up after the
 * planned hold. The game measures a hold from the frame that SAW the press to the frame that saw the release
 * (CharacterAnimController: _jumpChargeStart .. jumpPowerAt(now), ClientCombatSystem::GetPowerBarLevel), so at a low
 * frame rate the power was quantised and inflated, and when no frame landed inside the 60 ms gap W was already down
 * when the charge began: the charge was not a standing long jump (CMotionInterp::charge_jump @ 005281c0 sets
 * standing_longjump only when no movement command is held) and the body ran during it.
 *
 * This drive reads the controller instead of a clock. One call to `frame(now)` per rendered frame (main.ts, before the
 * jump release is read), with that frame's own time:
 *   1. let go of every movement key and Space, one frame to be seen;
 *   2. press Space; wait until the controller reports the charge, and that it is a STANDING charge. A charge that is
 *      not (a key was still down) is cancelled, Space let go, and tried again (`maxAttempts`);
 *   3. only then press the mode's direction keys (and the walk modifier);
 *   4. on the first frame where the controller's own power-bar level has reached the target power, let go of Space as of
 *      the moment it passed it (`releaseAt`): the bar is a function of time alone, so the power launched is the target
 *      whatever the frame rate. Released at the frame's own level, a tap planned at 0.02 flew at 0.10 at 10 frames a
 *      second and came down in the pit;
 *   5. on the launch, let go of the direction keys (the velocity is taken at the release);
 *   6. the jump has LANDED when the controller reports a touchdown, and it is DONE when the body is on the ground and
 *      its speed has settled (the landing's coast over). The wall-clock `ceilingMs` is only an outer safety.
 * Nothing here reads a timer: the phases advance on frames, so a test steps it with a simulated clock at any frame
 * interval. Every jump leaves a JumpRecord (planned and actual) for the walker's trace and the agent API's ring buffer.
 *
 * Keys of a mode (`modeKeys`): forward W, back S, sidestep Z (left) / C (right), a diagonal presses both; the walk
 * pace is the hold-run key (Shift with RunAsDefaultMovement on, no Shift with it off: AgentApi.paceShift). The velocity
 * each combination gives is get_state_velocity @ 00527d50 (CameraController.stateVelocity); jumpCalc.modeVelocity is
 * the same function, and tests/verify-agent-jump-drive.ts holds the two together.
 */
import { JUMP_MODES, type JumpDir, type JumpMode } from './jumpCalc.js';

/** A point in agent global metres, z = feet. */
export interface JumpPoint { x: number; y: number; z: number }

/** The launch the controller made (main.ts records it at the release: the frame loop's triggerJump branch). */
export interface JumpLaunchInfo {
  /** Counts launches, so a new one is told from the last. */
  seq: number;
  /** The frame time of the release, ms. */
  t: number;
  /** The extent triggerJump returned (the power the jump really used). */
  power: number;
  /** Whether the charge was a standing long jump when it was released. */
  standing: boolean;
  /** The launch velocity, player-local m/s: x right, y forward, z up. */
  local: { x: number; y: number; z: number };
  jumpSkill?: number;
  burden?: number;
  runRate?: number;
  /** Where the body left the ground. */
  at?: JumpPoint | null;
}

/** The first frame the body was down again (main.ts records it where the frame loop lands the body). */
export interface JumpTouchdownInfo {
  seq: number;
  t: number;
  at: JumpPoint | null;
  /** Vertical speed at the touchdown, m/s (negative: down). */
  impactVz: number;
}

/** What the drive reads of the local player's jump controller, at one frame (AgentHost.jumpState). */
export interface JumpControllerState {
  /** The controller has seen the Space press and is charging. */
  charging: boolean;
  /** The charge is a standing long jump (CharacterAnimController.standingLongJump). */
  standing: boolean;
  /** The controller's own power-bar level at this frame's time, 0..1 (jumpPowerAt). */
  power: number;
  /** The frame time the charge began, ms (the frame that saw the press). */
  chargeStartMs?: number;
  /** The body is off the ground (isPlayerAirborne). */
  airborne: boolean;
  /** The body, now (not the last position the server was sent). */
  body: JumpPoint | null;
  launch?: JumpLaunchInfo | null;
  touchdown?: JumpTouchdownInfo | null;
  /** Why the last charge ended and when (CharacterAnimController.lastChargeEnd): a cancel's name, or `released`. Read to say why `charging` dropped. */
  chargeEnd?: { why: string; atMs: number } | null;
}

/** What the drive needs of its host. */
export interface JumpDriveIO {
  /** Press or let go of a key as the agent does (AgentApi.key). */
  key(code: string, down: boolean): void;
  state(nowMs: number): JumpControllerState;
  /** Cancel the charge without a jump (CharacterAnimController.cancelJumpCharge, retail's Escape). */
  cancelCharge(): void;
  /**
   * The release made this frame is of the moment the bar read `power` (CharacterAnimController.releaseJumpAt). Returns the
   * power it will launch with; null when the host cannot, and the release is read off this frame's bar.
   */
  releaseAt(power: number, nowMs: number): number | null;
  /** Whether the hold-run key is down for a pace (AgentApi.paceShift). */
  paceShift(walk: boolean): boolean;
}

/** The planned side of a record: a JumpSpec's numbers. */
export interface JumpPlanned {
  power: number;
  holdMs: number;
  from?: JumpPoint;
  to?: JumpPoint;
  /** Where the feet first come down (the end of the flight); `to` is where the coast after it stops the body. Absent: `to` stands for both. */
  touch?: JumpPoint;
  flight?: number;
  settle?: number;
  walk?: boolean;
}

export type JumpOutcome =
  | 'landed'
  /** The ceiling ended it with the body on the ground (the speed never settled). */
  | 'ceiling'
  /** The ceiling ended it with the body still in the air. */
  | 'ceiling-airborne'
  | 'not-standing'
  | 'no-charge'
  | 'charge-lost'
  | 'no-launch'
  /** The body moved further in one frame than a jump can carry it (a teleport, a portal, a death recall): the drive let go and ended. */
  | 'teleport'
  | 'aborted';

export interface JumpRecord {
  seq: number;
  mode: JumpMode;
  /** The power asked for. */
  target: number;
  planned: JumpPlanned | null;
  /** Frame time the drive first ran, ms. */
  startedAt: number;
  /** Charges begun (a non-standing one is cancelled and made again). */
  attempts: number;
  retries: Array<{ at: number; why: string; detail?: string }>;
  /** When Space went down / up and the direction keys went down, ms on the frame clock. */
  spaceDownAt: number | null;
  keysDownAt: number | null;
  spaceUpAt: number | null;
  /** The frame the controller says the charge began, and the frame that launched. */
  pressFrameAt: number | null;
  releaseFrameAt: number | null;
  /** Whether the charge that was launched was standing (read at the press). */
  standingAtPress: boolean | null;
  /** The power-bar level at the release frame (what the release saw), and the extent the launch used. */
  powerAtRelease: number | null;
  powerUsed: number | null;
  posAtPress: JumpPoint | null;
  posAtRelease: JumpPoint | null;
  launch: JumpLaunchInfo | null;
  touchdown: { t: number; at: JumpPoint | null; impactVz: number | null } | null;
  /**
   * The highest z the body reached between the release and the touchdown (feet, agent metres), read from the frames the drive saw:
   * a frame lands between two samples, so a slow frame rate reads the true peak low by up to g * dt^2 / 8 (0.3 mm at 60 fps, 7.7 cm at 4 fps). Null until a frame was seen in the air.
   */
  peakZ: number | null;
  /** Where the body came to rest after the coast, and when. */
  rest: JumpPoint | null;
  restAt: number | null;
  /** The actual first-contact touchdown against the planned one (`planned.touch`, else `planned.to`), m; null until both are known. The verdict reads this, not the rest. */
  touchError: { horizontal: number; dz: number; dist: number } | null;
  /** The slide from the touchdown to the rest, m (separate from the touchdown error); null until both are known. */
  slideM: number | null;
  /** The walker's verdict: judged by the touchdown being on a bounded target surface, or by the point error on open ground. */
  verdict: { rule: 'surface' | 'point'; onTarget: boolean } | null;
  outcome: JumpOutcome | null;
  /** The frame intervals the drive saw, ms: the largest and the last (a low frame rate shows here). */
  maxFrameMs: number;
}

const WALK_KEYS: Readonly<Record<JumpDir, readonly string[]>> = Object.freeze({
  none: [],
  F: ['KeyW'], B: ['KeyS'], L: ['KeyZ'], R: ['KeyC'],
  FL: ['KeyW', 'KeyZ'], FR: ['KeyW', 'KeyC'], BL: ['KeyS', 'KeyZ'], BR: ['KeyS', 'KeyC'],
});

/** Every key the drive may hold. */
export const JUMP_KEYS: readonly string[] = ['KeyW', 'KeyS', 'KeyZ', 'KeyC', 'ShiftLeft'];

/**
 * The keys that hold a mode: its direction keys, then the hold-run key when the pace needs it (`paceShift`). The
 * standing jump straight up holds none. Backward and sidestep scale with the hold-run key like forward does (a run is
 * scaled by the run rate, a walk is not), so the pace key goes with every direction.
 */
export function modeKeys(mode: JumpMode, paceShift: (walk: boolean) => boolean): string[] {
  const dirs = WALK_KEYS[mode.dir];
  if (dirs.length === 0) return [];
  return paceShift(mode.pace === 'walk') ? [...dirs, 'ShiftLeft'] : [...dirs];
}

/** The mode a forward jump at a pace is (the walker's planned jumps are forward unless a mode says otherwise). */
export function forwardMode(walk: boolean): JumpMode {
  return JUMP_MODES.find((m) => m.dir === 'F' && m.pace === (walk ? 'walk' : 'run'))!;
}

export function modeLabel(mode: JumpMode): string {
  return mode.dir === 'none' ? 'straight up' : `${mode.dir} ${mode.pace}`;
}

export interface JumpDriveOptions {
  mode: JumpMode;
  /** The power to release at, 0..1. */
  power: number;
  planned?: JumpPlanned;
  /** Charges tried before giving up on a non-standing one (default 3). */
  maxAttempts?: number;
  /** Frame time after the start at which the drive is ended whatever the body is doing, ms. */
  ceilingMs: number;
  /** How long the controller may take to report the charge after the press, ms (default 1500). */
  pressTimeoutMs?: number;
  /** How long after the release the launch may take to show, ms (default 600). */
  launchTimeoutMs?: number;
  /** How much longer than the ceiling a body still in the air is waited for, ms (default 8000). */
  airExtraMs?: number;
}

type Phase = 'armed' | 'clear' | 'press' | 'charge' | 'released' | 'air' | 'rest' | 'done';

/** Speed under which the body is at rest, m/s (a coast's last tail is a few cm/s), measured over REST_WINDOW_MS. */
const REST_SPEED = 0.1;
/** More than this HORIZONTALLY in one frame is not a jump (a flight covers a few metres a frame at the slowest frame rates we test); a long fall across a frame hitch moves the body far in z alone, so z is not counted: a teleport, a portal or a recall. */
const TELEPORT_M = 20;
const REST_WINDOW_MS = 100;

export class JumpDrive {
  private phase: Phase = 'armed';
  /** The body at the previous frame, for the teleport check. */
  private prevBody: JumpPoint | null = null;
  readonly record: JumpRecord;
  private readonly keys: string[];
  private pressAt = 0;
  private clearAt = 0;
  private releasedAt = 0;
  private launchedAt = 0;
  private sawAir = false;
  private baseLaunchSeq = 0;
  private baseTouchSeq = 0;
  private lastFrame: number | null = null;
  private sample: { t: number; p: JumpPoint } | null = null;
  private speed = Infinity;
  private heldKeys = false;
  private spaceHeld = false;
  private onDone: Array<(r: JumpRecord) => void> = [];

  constructor(private readonly io: JumpDriveIO, private readonly o: JumpDriveOptions, seq: number) {
    this.keys = modeKeys(o.mode, (w) => io.paceShift(w));
    this.record = {
      seq, mode: o.mode, target: o.power, planned: o.planned ?? null, startedAt: 0, attempts: 0, retries: [],
      spaceDownAt: null, keysDownAt: null, spaceUpAt: null, pressFrameAt: null, releaseFrameAt: null, standingAtPress: null,
      powerAtRelease: null, powerUsed: null, posAtPress: null, posAtRelease: null, launch: null, touchdown: null,
      peakZ: null, rest: null, restAt: null, touchError: null, slideM: null, verdict: null, outcome: null, maxFrameMs: 0,
    };
  }

  get done(): boolean { return this.phase === 'done'; }
  /** The controller says the body is in the air (or the drive has not landed it yet). */
  get inAir(): boolean { return this.phase === 'released' || this.phase === 'air'; }
  /** Run `fn` when the drive ends (at once when it already has). */
  whenDone(fn: (r: JumpRecord) => void): void {
    if (this.phase === 'done') fn(this.record); else this.onDone.push(fn);
  }

  /** Let go of everything the drive holds and end it. */
  abort(now: number, why: JumpOutcome = 'aborted'): void {
    if (this.phase === 'done') return;
    this.finish(now, why);
  }

  private setKey(code: string, down: boolean): void {
    if (code === 'Space') this.spaceHeld = down;
    this.io.key(code, down);
  }
  private letGoOfKeys(): void {
    for (const k of JUMP_KEYS) this.io.key(k, false);
    this.heldKeys = false;
  }
  private finish(now: number, outcome: JumpOutcome): void {
    if (this.phase === 'done') return;
    // Ending before the release (a ceiling, a teleport, a lost charge): letting Space go alone would LAUNCH the jump, so the charge is cancelled first.
    // A host that throws while the keys go up must not leave the drive half ended: it still ends, and its waiters are told.
    try {
      if (this.spaceHeld && (this.phase === 'press' || this.phase === 'charge')) this.io.cancelCharge();
      if (this.spaceHeld) this.setKey('Space', false);
      this.letGoOfKeys();
    } catch (e) { console.warn(`[AC:Agent] jump drive: letting go threw: ${String((e as Error)?.message ?? e)}`); }
    const rr = this.record;
    const planTouch = rr.planned?.touch ?? rr.planned?.to;
    const td = rr.touchdown?.at ?? null;
    if (td && planTouch) {
      const horizontal = Math.hypot(td.x - planTouch.x, td.y - planTouch.y);
      const dz = td.z - planTouch.z;
      rr.touchError = { horizontal, dz, dist: Math.hypot(horizontal, dz) };
    }
    if (td && rr.rest) rr.slideM = Math.hypot(rr.rest.x - td.x, rr.rest.y - td.y, rr.rest.z - td.z);
    rr.outcome = outcome;
    this.phase = 'done';
    for (const f of this.onDone.splice(0)) f(this.record);
  }
  private fail(now: number, why: JumpOutcome): void { this.finish(now, why); }

  private track(now: number, body: JumpPoint | null): void {
    if (!body) { this.speed = Infinity; this.sample = null; return; }
    if (!this.sample) { this.sample = { t: now, p: body }; this.speed = Infinity; return; }
    const dt = now - this.sample.t;
    if (dt < REST_WINDOW_MS) return;
    this.speed = (Math.hypot(body.x - this.sample.p.x, body.y - this.sample.p.y, body.z - this.sample.p.z) * 1000) / dt;
    this.sample = { t: now, p: body };
  }

  private retry(now: number, why: JumpOutcome, detail?: string): void {
    this.io.cancelCharge();
    this.setKey('Space', false);
    this.letGoOfKeys();
    this.record.retries.push(detail === undefined ? { at: now, why } : { at: now, why, detail });
    if (this.record.attempts >= (this.o.maxAttempts ?? 3)) { this.fail(now, why); return; }
    this.phase = 'clear';
    this.clearAt = now;
  }

  /** One rendered frame at `now` ms (that frame's own clock, the one the controller's power bar reads). */
  frame(now: number): void {
    if (this.phase === 'done') return;
    const s = this.io.state(now);
    const r = this.record;
    if (this.lastFrame !== null) r.maxFrameMs = Math.max(r.maxFrameMs, now - this.lastFrame);
    this.lastFrame = now;
    this.track(now, s.body);
    // The peak: the frames between the release and the touchdown (the launch frame itself counts, it is the first one up).
    if (s.body && (this.phase === 'released' || this.phase === 'air') && (r.peakZ === null || s.body.z > r.peakZ)) r.peakZ = s.body.z;
    const prev = this.prevBody;
    this.prevBody = s.body;
    if (prev && s.body && Math.hypot(s.body.x - prev.x, s.body.y - prev.y) > TELEPORT_M) {
      r.rest = s.body; r.restAt = now;
      this.finish(now, 'teleport');
      return;
    }
    if (this.phase === 'armed') {
      r.startedAt = now;
      this.baseLaunchSeq = s.launch?.seq ?? 0;
      this.baseTouchSeq = s.touchdown?.seq ?? 0;
      // Nothing held while the charge begins; the controller sees it released on the next frame.
      this.setKey('Space', false);
      this.letGoOfKeys();
      if (s.charging) this.io.cancelCharge();
      this.phase = 'clear';
      this.clearAt = now;
      return;
    }
    const age = now - r.startedAt;
    if (age > this.o.ceilingMs) {
      if (!s.airborne) { r.rest = s.body; r.restAt = now; this.finish(now, 'ceiling'); return; }
      if (age > this.o.ceilingMs + (this.o.airExtraMs ?? 8000)) { r.rest = s.body; r.restAt = now; this.finish(now, 'ceiling-airborne'); return; }
    }
    switch (this.phase) {
      case 'clear': {
        if (now <= this.clearAt) return;
        // On the ground and not already charging; a coast from an earlier landing is waited out (bounded).
        if (s.airborne || s.charging) return;
        if (this.speed > REST_SPEED && now - this.clearAt < 1500) return;
        this.setKey('Space', true);
        r.spaceDownAt = now;
        r.attempts++;
        this.pressAt = now;
        this.phase = 'press';
        return;
      }
      case 'press': {
        if (s.charging) {
          r.pressFrameAt = s.chargeStartMs ?? now;
          r.standingAtPress = s.standing;
          r.posAtPress = s.body;
          if (!s.standing) { this.retry(now, 'not-standing'); return; }
          for (const k of this.keys) this.io.key(k, true);
          this.heldKeys = this.keys.length > 0;
          r.keysDownAt = now;
          this.phase = 'charge';
          this.charge(now, s);
          return;
        }
        if (now - this.pressAt > (this.o.pressTimeoutMs ?? 1500)) this.retry(now, 'no-charge');
        return;
      }
      case 'charge': this.charge(now, s); return;
      case 'released': {
        const l = s.launch;
        if (l && l.seq > this.baseLaunchSeq) { this.launched(now, s, l); return; }
        if (s.airborne) { this.launched(now, s, null); return; }
        if (now - this.releasedAt > (this.o.launchTimeoutMs ?? 600)) this.fail(now, 'no-launch');
        return;
      }
      case 'air': {
        if (s.airborne) this.sawAir = true;
        const td = s.touchdown;
        if (td && td.seq > this.baseTouchSeq && td.t >= this.launchedAt) {
          r.touchdown = { t: td.t, at: td.at, impactVz: td.impactVz };
          this.enterRest(now, s);
          return;
        }
        // A host that keeps no touchdown record: the body is down once it has been seen up.
        if (!s.airborne && !td && (this.sawAir || now - this.launchedAt > 400)) {
          r.touchdown = { t: now, at: s.body, impactVz: null };
          this.enterRest(now, s);
        }
        return;
      }
      case 'rest': {
        if (s.airborne) { this.sample = null; this.speed = Infinity; return; }
        if (this.speed < REST_SPEED) {
          r.rest = s.body; r.restAt = now;
          this.finish(now, 'landed');
        }
        return;
      }
      default: return;
    }
  }

  private charge(now: number, s: JumpControllerState): void {
    const r = this.record;
    if (!s.charging) {
      const end = s.chargeEnd ? `${s.chargeEnd.why} at ${Math.round(s.chargeEnd.atMs)} ms (frame ${Math.round(now)} ms)` : 'no reason recorded by the controller';
      // The controller ended the charge on its own and the jump went (the key was seen up, so it released at the power it had): the launch is the record, not a loss.
      // Only a release or a launch counts: a cancel (an attack request, a server takeover, a refused release) is a loss even when the body is in the air for another reason.
      // A `released` that predates this attempt's press is a leftover of an earlier charge (the controller keeps the last end), not this one.
      if ((s.chargeEnd?.why === 'released' && s.chargeEnd.atMs >= (r.pressFrameAt ?? 0)) || (s.launch && s.launch.seq > this.baseLaunchSeq)) {
        r.spaceUpAt = now;
        // The launch's own power: by this frame the trigger has zeroed the controller's power bar, so `s.power` would record 0.
        r.powerAtRelease = s.launch?.power ?? null;
        r.posAtRelease = s.body;
        r.retries.push({ at: now, why: 'released-early', detail: end });
        this.releasedAt = now;
        this.phase = 'released';
        return;
      }
      // The charge was dropped (a cancel, a server takeover, a refused jump): say why and try again, like no-charge.
      this.retry(now, 'charge-lost', end);
      return;
    }
    // The first frame whose power-bar level has reached the target: the release the controller will see this frame, made
    // when the bar read the target.
    if (s.power + 1e-9 < this.o.power) return;
    r.powerAtRelease = this.io.releaseAt(this.o.power, now) ?? s.power;
    this.setKey('Space', false);
    r.spaceUpAt = now;
    r.posAtRelease = s.body;
    this.releasedAt = now;
    this.phase = 'released';
  }

  private launched(now: number, s: JumpControllerState, l: JumpLaunchInfo | null): void {
    const r = this.record;
    r.launch = l;
    r.releaseFrameAt = l?.t ?? now;
    r.powerUsed = l?.power ?? null;
    // The launch velocity was taken at the release: the keys can go.
    this.letGoOfKeys();
    this.launchedAt = l?.t ?? now;
    this.sawAir = s.airborne;
    this.phase = 'air';
    // A host that makes the touchdown in the same frame as the launch's record: judged on the next call.
  }

  private enterRest(now: number, s: JumpControllerState): void {
    this.phase = 'rest';
    this.sample = s.body ? { t: now, p: s.body } : null;
    this.speed = Infinity;
  }
}

/** The ring buffer of the jumps made, newest last (AgentApi.jumpRecords). */
export class JumpLog {
  private readonly rows: JumpRecord[] = [];
  seq = 0;
  constructor(private readonly cap = 32) {}
  add(r: JumpRecord): void { this.rows.push(r); if (this.rows.length > this.cap) this.rows.shift(); }
  list(): readonly JumpRecord[] { return this.rows; }
  last(): JumpRecord | null { return this.rows[this.rows.length - 1] ?? null; }
}

const p1 = (n: number): string => n.toFixed(1);
const pt = (p: JumpPoint | null | undefined): string => (p ? `(${p1(p.x)}, ${p1(p.y)}, z ${p1(p.z)})` : '(?)');

/**
 * The one line a jump leaves in the walker's trace: what was planned, then what happened. Read it left to right: the
 * charge (standing or not, the frames it ran at, the power released against the target), the launch (the local velocity,
 * the skill, burden and run rate it read), the touchdown, and where the body came to rest against the planned landing.
 */
export function jumpLine(r: JumpRecord): string {
  const pl = r.planned;
  const t0 = r.spaceDownAt ?? r.startedAt;
  const rel = (t: number | null | undefined): string => (t === null || t === undefined ? '?' : `${Math.round(t - t0)}`);
  const planned = pl
    ? `planned ${pl.walk === undefined ? '' : pl.walk ? 'walk ' : 'run '}power ${pl.power.toFixed(2)} hold ${Math.round(pl.holdMs)} ms${pl.from ? ` from ${pt(pl.from)}` : ''}${pl.to ? ` to ${pt(pl.to)}` : ''}${pl.flight !== undefined ? ` flight ${pl.flight.toFixed(2)} s` : ''}${pl.settle !== undefined ? ` settle ${pl.settle.toFixed(2)} s` : ''}`
    : `planned power ${r.target.toFixed(2)}`;
  const l = r.launch;
  const used = r.powerUsed;
  const over = used === null ? '' : ` (${used - r.target >= 0 ? '+' : ''}${(used - r.target).toFixed(3)})`;
  const actual = [
    `${r.attempts} charge${r.attempts === 1 ? '' : 's'}${r.retries.length ? ` (retried: ${r.retries.map((x) => (x.detail ? `${x.why} [${x.detail}]` : x.why)).join(', ')})` : ''}, ${r.standingAtPress === null ? 'no charge seen' : r.standingAtPress ? 'standing' : 'NOT standing'}`,
    `Space down +0 ms, direction keys +${rel(r.keysDownAt)} ms, Space up +${rel(r.spaceUpAt)} ms, press frame +${rel(r.pressFrameAt)} ms, release frame +${rel(r.releaseFrameAt)} ms (worst frame ${Math.round(r.maxFrameMs)} ms)`,
    `power at release ${r.powerAtRelease === null ? '?' : r.powerAtRelease.toFixed(3)}, used ${used === null ? '?' : used.toFixed(3)} vs target ${r.target.toFixed(3)}${over}`,
    `press ${pt(r.posAtPress)} release ${pt(r.posAtRelease)}`,
    l ? `launch local (${p1(l.local.x)}, ${p1(l.local.y)}, ${p1(l.local.z)}) m/s, skill ${l.jumpSkill ?? '?'}, burden ${l.burden === undefined ? '?' : l.burden.toFixed(2)}, run rate ${l.runRate === undefined ? '?' : l.runRate.toFixed(2)}` : 'no launch record',
    r.touchdown ? `touchdown ${pt(r.touchdown.at)} +${rel(r.touchdown.t)} ms, impact vz ${r.touchdown.impactVz === null ? '?' : r.touchdown.impactVz.toFixed(1)}` : 'no touchdown',
    `rest ${pt(r.rest)}${r.restAt !== null ? ` +${rel(r.restAt)} ms` : ''}`,
  ].join('; ');
  const te = r.touchError;
  const slide = r.slideM === null ? '' : `, slid ${r.slideM.toFixed(2)} m to rest`;
  // The touchdown error leads the line: the first ground contact against the planned touchdown, then the slide as its own figure.
  const head = te ? `touchdown ${te.horizontal.toFixed(2)} m off the planned touchdown (z ${te.dz >= 0 ? '+' : ''}${te.dz.toFixed(2)} m)${slide}` : `touchdown error ?${slide}`;
  return `jump #${r.seq} ${modeLabel(r.mode)} ${r.outcome ?? 'running'}: ${head} | ${planned} | actual ${actual}`;
}
