import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import type { Animation } from '@ac/dat-parser/file-types/Animation.js';
import type { AnimationHook, AnimationFrame } from '@ac/dat-parser/file-types/AnimationHook.js';
import { applySequencePhysics, combineFrame, subtractFrame, type SequenceMotion } from './SequenceFrame.js';

export type HookCallback = (hook: AnimationHook, frameIndex: number) => void;

/**
 * Lerp between two numbers.
 */
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Lerp between two 3D vectors.
 */
function lerpVec3(
  a: { x: number; y: number; z: number },
  b: { x: number; y: number; z: number },
  t: number,
): { x: number; y: number; z: number } {
  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    z: lerp(a.z, b.z, t),
  };
}

type Quat = { w: number; x: number; y: number; z: number };

/**
 * Spherical linear interpolation between two quaternions, written into `out`
 * (allocation-free; `out` may be `a` or `b`). Takes the shorter path.
 */
function slerpInto(out: Quat, a: Quat, b: Quat, t: number): Quat {
  slerpT[0] = t;
  return slerpIntoBuf(out, a, b, slerpT);
}

/** The interpolation parameter of `slerpInto`, as a typed-array element (a double argument to a call V8 does not inline is boxed, 16 B). */
const slerpT = new Float64Array(1);

/** `slerpInto` with t read from `tBuf[0]`: the allocation-free form `blendInto` uses once a frame. */
function slerpIntoBuf(out: Quat, a: Quat, b: Quat, tBuf: Float64Array): Quat {
  const t = tBuf[0];
  let dot = a.w * b.w + a.x * b.x + a.y * b.y + a.z * b.z;

  // If dot product is negative, negate one quaternion to take the shorter path
  let bw = b.w, bx = b.x, by = b.y, bz = b.z;
  if (dot < 0) {
    dot = -dot;
    bw = -bw; bx = -bx; by = -by; bz = -bz;
  }
  const aw = a.w, ax = a.x, ay = a.y, az = a.z;

  // If quaternions are very close, use linear interpolation
  if (dot > 0.9995) {
    let w = lerp(aw, bw, t);
    let x = lerp(ax, bx, t);
    let y = lerp(ay, by, t);
    let z = lerp(az, bz, t);
    // Normalize
    const len = Math.sqrt(w * w + x * x + y * y + z * z);
    w /= len; x /= len; y /= len; z /= len;
    out.w = w; out.x = x; out.y = y; out.z = z;
    return out;
  }

  const theta = Math.acos(dot);
  const sinTheta = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sinTheta;
  const wb = Math.sin(t * theta) / sinTheta;

  out.w = wa * aw + wb * bw;
  out.x = wa * ax + wb * bx;
  out.y = wa * ay + wb * by;
  out.z = wa * az + wb * bz;
  return out;
}

/**
 * Spherical linear interpolation between two quaternions.
 */
function slerp(a: Quat, b: Quat, t: number): Quat {
  return slerpInto({ w: 0, x: 0, y: 0, z: 0 }, a, b, t);
}

/**
 * Interpolate between two Frames (position lerp + orientation slerp).
 */
export function interpolateFrames(a: Frame, b: Frame, t: number): Frame {
  return {
    origin: lerpVec3(a.origin, b.origin, t),
    orientation: slerp(a.orientation, b.orientation, t),
  };
}

/**
 * Pose blending (presentation only). Retail draws each part at the WHOLE keyframe
 * floor(frame_number) and moves the body at the same instant, so a planted foot
 * stays put. The web client draws the body smoothly between those steps
 * (StepSmoother: drawn = simulated - (1 - phase) * lastStep), so a pose frozen on
 * the keyframe made a planted foot slide up to one step and snap back. With the
 * blend on, getPartTransforms() returns interpolate(pose[prev], pose[f], phase):
 * `prev` is the keyframe before `f` in play direction, `phase` is stepPhase. At
 * phase 0 the body is drawn where it was for frame prev, at phase -> 1 where it is
 * for frame f, so the pose and the drawn body move together and never show a frame
 * the body has not reached. Off (`setPoseBlend(false)`, `?noPoseBlend`) returns the
 * whole keyframe exactly as retail does. The simulated position, hooks and root
 * motion are not touched.
 */
let poseBlendOn = true;

/** Switch the keyframe pose blend (default on). Returns the new state. */
export function setPoseBlend(on: boolean): boolean {
  poseBlendOn = !!on;
  return poseBlendOn;
}

/** Whether getPartTransforms() blends between keyframes. */
export function poseBlendEnabled(): boolean {
  return poseBlendOn;
}

/** Operation counts for the blend (tests: work done per call, allocation-free steady state). */
export const poseBlendStats = { computes: 0, partsBlended: 0 };

/** The two frame arrays a drawn pose lies between (`AnimationPlayer.poseEnds`); both empty when the object is at rest. */
export interface PoseEnds {
  from: readonly Frame[];
  to: readonly Frame[];
}

const EMPTY_POSE: readonly Frame[] = [];
const newFrame = (): Frame => ({ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } });

/** Copy `n` frames of `src` into `dst` (growing it with preallocated Frames; no allocation once warm). */
function copyFramesInto(dst: Frame[], src: readonly Frame[], n: number): void {
  for (let i = 0; i < n; i++) {
    const d = dst[i] ?? (dst[i] = newFrame());
    const f = src[i];
    d.origin.x = f.origin.x; d.origin.y = f.origin.y; d.origin.z = f.origin.z;
    d.orientation.w = f.orientation.w; d.orientation.x = f.orientation.x;
    d.orientation.y = f.orientation.y; d.orientation.z = f.orientation.z;
  }
}

/** `F_EPSILON` — acclient.exe .rdata 0x007c84ec = 0.0002f (ACE PhysicsGlobals.EPSILON). */
export const SEQUENCE_EPSILON = 0.0002;

/** Retail's hook directions (ACE AnimationHookDir): a hook fires when its direction is Both (0) or the playing direction. */
export const HOOK_DIR_BACKWARD = -1;
export const HOOK_DIR_BOTH = 0;
export const HOOK_DIR_FORWARD = 1;

/**
 * AnimationPlayer — one animation node played the way the retail client's
 * CSequence plays it (BUG.animationplayer-loop-period-off-by-one-frame;
 * decomp `CSequence::update_internal @ 005255d0`,
 * `advance_to_next_animation @ 005252b0`, `get_curr_animframe @ 00524970`,
 * `AnimSequenceNode::get_starting_frame @ 00525c80` / `get_ending_frame @
 * 00525cb0`, `CPartArray::UpdateParts @ 005190f0`; ACE Sequence.cs:351-443):
 *
 *  - the frame number starts at the node's starting frame — low_frame for
 *    a framerate ≥ 0, high_frame + 1 − F_EPSILON for a negative one — and
 *    advances by framerate × dt (our framerate × speed);
 *  - the parts take the WHOLE frame floor(frame_number) — `get_curr_animframe`
 *    → `UpdateParts` combine it with no interpolation — so each keyframe,
 *    the last included, shows for a full 1/|rate|: an N-frame node lasts
 *    N/|rate| (a 33-frame loop at 30 fps is 1.1 s);
 *  - the node ends when floor(frame_number) passes high_frame (forward) or
 *    drops below low_frame (reverse); the overshoot carries into the next
 *    node — for a looping node, its own starting frame again;
 *  - hooks fire for each whole frame LEFT (forward: floor(old) … floor(new)−1;
 *    reverse the mirror image) with the direction filter of
 *    `CSequence::execute_hooks @ 00524830`. The frame a node ends on is
 *    clamped to its high (low) frame, so that frame's hooks never fire;
 *  - at framerate 0 the frame number never moves: the starting frame is held
 *    (the chargen rest pose, the motion tables' hold cycles).
 *
 * The retail sequence never blends between keyframes or between nodes; a
 * new node (MotionManager's next cycle / link) starts on its starting frame.
 * The playback state here (frame number, steps, hooks, root motion) is exactly
 * that. Only getPartTransforms() - the pose DRAWN - blends between keyframes
 * (see `poseBlendOn`), so the pose follows the smoothed body (StepSmoother).
 */
export class AnimationPlayer {
  private animation: Animation | null = null;
  private lowFrame = 0;
  private highFrame = 0;
  private framerate = 30;
  private speed = 1.0;
  /** CSequence::frame_number — the absolute (fractional) frame index. */
  private frameNumber = 0;
  private playing = false;
  private looping = true;
  private hookListeners: HookCallback[] = [];
  private completeCallback: (() => void) | null = null;
  private overshoot = 0;
  /** Whole frames stepped over with a root-motion sink since the last takeSteps() (MOVE.chunked-motion-judder). */
  private steps = 0;
  /** Counts play() calls: a new node restarts the step interval (MOVE.chunked-motion-judder). */
  private epoch = 0;
  /** Bumped whenever the pose can have changed (play, update, stop, speed, pause); getPartTransforms caches on it. */
  private version = 0;
  /** The pose last handed out (a reused buffer: copy it to keep it past the next change), `outLen` parts valid. */
  private readonly out: Frame[] = [];
  private outLen = 0;
  private outVersion = -1;
  /** The pose that was last drawn when the current node was put on the player: the blend's start on its first frame. */
  private readonly entry: Frame[] = [];
  private entryLen = 0;
  /** The node is still on the frame it started on (no frame stepped over, no loop wrap yet). */
  private atEntry = true;
  /**
   * Whether a stepped-over frame combines its root pos-frame into the offset (retail: always).
   * MotionManager sets it per node when a root-motion filter is installed (DreamWeave:
   * dreamweave/world/actionRootMotion.ts). The sequence velocity is applied either way.
   */
  rootPosFrames = true;

  /** Changes each time a node is put on the player (play), restarting the step interval. */
  get nodeEpoch(): number {
    return this.epoch;
  }

  /**
   * Start playing an animation from its starting frame.
   */
  play(
    animation: Animation,
    lowFrame = 0,
    highFrame = -1,
    framerate = 30,
    speed = 1.0,
    looping = true,
    onComplete?: () => void,
  ): void {
    this.animation = animation;
    this.lowFrame = lowFrame;
    this.highFrame = highFrame < 0 ? animation.numFrames - 1 : highFrame;
    this.framerate = framerate;
    this.speed = speed;
    this.looping = looping;
    this.playing = true;
    this.completeCallback = onComplete ?? null;
    this.overshoot = 0;
    this.frameNumber = this.startingFrame();
    this.epoch++;
    this.version++;
    // The new node's first frame blends from the pose last drawn (no pop between a link and a cycle).
    // Two play() calls before a draw keep the same start: `out` only changes when a pose is drawn.
    this.entryLen = this.outLen;
    copyFramesInto(this.entry, this.out, this.outLen);
    this.atEntry = true;
  }

  pause(): void {
    this.playing = false;
    this.version++;
  }

  resume(): void {
    if (this.animation) this.playing = true;
    this.version++;
  }

  stop(): void {
    this.playing = false;
    this.animation = null;
    this.frameNumber = 0;
    this.overshoot = 0;
    this.completeCallback = null;
    this.version++;
    this.outLen = 0;
    this.entryLen = 0;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get currentAnimation(): Animation | null {
    return this.animation;
  }

  /** The node's speed multiplier (signed: negative plays the node backwards). */
  get playbackSpeed(): number {
    return this.speed;
  }

  /**
   * Re-speed the playing node in place — the frame number is kept
   * (`CSequence::multiply_cyclic_animation_fr`, used by `change_cycle_speed`
   * when a same-substate request only changes the cycle's speed).
   */
  setSpeed(speed: number): void {
    this.speed = speed;
    this.version++;
  }

  /**
   * Seconds of the last `update` left over after a non-looping node ended —
   * retail hands them to the next node (`update_internal` recurses with the
   * overshoot); MotionManager plays them into the node it starts next.
   */
  get leftoverTime(): number {
    return this.overshoot;
  }

  /**
   * Register a callback for animation hooks.
   */
  onHook(callback: HookCallback): void {
    this.hookListeners.push(callback);
  }

  /**
   * Remove a hook listener.
   */
  offHook(callback: HookCallback): void {
    const idx = this.hookListeners.indexOf(callback);
    if (idx >= 0) this.hookListeners.splice(idx, 1);
  }

  /**
   * Advance playback by deltaTime seconds (`CSequence::update_internal`).
   *
   * With `motion` (DECOMP.remote-motion-no-displacement — the frame
   * `CPhysicsObj::UpdatePositionInternal @ 00512c30` passes through
   * `CPartArray::Update`): every whole frame stepped over folds its root
   * pos-frame into `motion.frame` (combine forward, subtract backward) and
   * applies the sequence velocity / omega for 1 / |framerate|; a node at
   * framerate 0 applies them for the whole elapsed time.
   */
  update(deltaTime: number, motion?: SequenceMotion): void {
    this.dtIn[0] = deltaTime;
    this.updateOwn(motion);
  }

  /** The quantum `updateFrom` / `update` hand to `updateInner` (a typed-array element: a double passed as an argument to a call V8 does not inline is boxed, 16 B). */
  private readonly dtIn = new Float64Array(1);

  /** `update(buf[i])`, and allocation-free: the quantum is read from the caller's Float64Array instead of crossing the call as a boxed number. */
  updateFrom(buf: Float64Array, i: number, motion?: SequenceMotion): void {
    this.dtIn[0] = buf[i];
    this.updateOwn(motion);
  }

  private updateOwn(motion?: SequenceMotion): void {
    if (!this.playing || !this.animation) return;
    try {
      this.updateInner(motion);
    } finally {
      // A hook or completion callback can draw (getPartTransforms) while the update is half done; the pose it
      // cached is stale once the update's last mutation (atEntry, playing, a loop wrap) lands, so invalidate after it.
      this.version++;
    }
  }

  private updateInner(motion?: SequenceMotion): void {
    let time = this.dtIn[0];
    // A looping node wraps onto itself with the overshoot; bound the loop
    // (a long frame hitch over a 1-frame node) — retail recurses unbounded.
    for (let guard = 0; guard < 10_000; guard++) {
      const rate = this.framerate * this.speed;
      if (!(time > 0)) return;
      if (rate === 0) {
        if (motion && Math.abs(time) > SEQUENCE_EPSILON) applySequencePhysics(motion.frame, motion, time, time);
        return;
      }
      const lastFrame = Math.floor(this.frameNumber);
      this.frameNumber += rate * time;
      this.version++;
      let done = false;
      let remaining = 0;
      if (rate > 0) {
        if (Math.floor(this.frameNumber) > this.highFrame) {
          const offset = Math.max(this.frameNumber - this.highFrame - 1, 0);
          remaining = Math.abs(rate) > SEQUENCE_EPSILON ? offset / rate : 0;
          this.frameNumber = this.highFrame;
          done = true;
        }
        for (let f = lastFrame; f < Math.floor(this.frameNumber); f++) {
          if (motion) this.stepMotion(motion, f, rate, time, false);
          this.executeHooks(f, HOOK_DIR_FORWARD);
        }
      } else {
        if (Math.floor(this.frameNumber) < this.lowFrame) {
          const offset = Math.min(this.frameNumber - this.lowFrame, 0);
          remaining = Math.abs(rate) > SEQUENCE_EPSILON ? offset / rate : 0;
          this.frameNumber = this.lowFrame;
          done = true;
        }
        for (let f = lastFrame; f > Math.floor(this.frameNumber); f--) {
          if (motion) this.stepMotion(motion, f, rate, time, true);
          this.executeHooks(f, HOOK_DIR_BACKWARD);
        }
      }
      if (Math.floor(this.frameNumber) !== lastFrame || done) this.atEntry = false;
      if (!done) return;
      // advance_to_next_animation @ 005252b0 leaving a backwards node
      // subtracts the frame it ends on (low_frame) and applies the physics
      // for one more frame.
      if (motion && rate < 0) this.stepMotion(motion, this.lowFrame, rate, time, true);
      if (!this.looping) {
        // The node is over: the pose holds its end frame until the owner
        // appends the next node (MotionManager's completion path).
        this.playing = false;
        this.overshoot = remaining;
        const cb = this.completeCallback;
        this.completeCallback = null;
        cb?.();
        return;
      }
      // advance_to_next_animation onto the same (first cyclic) node.
      this.frameNumber = this.startingFrame();
      if (motion) this.enterNode(motion);
      time = remaining;
    }
  }

  /**
   * `CSequence::advance_to_next_animation @ 005252b0` arriving on a node
   * that plays forwards: its starting frame's root pos-frame is combined at
   * once and the sequence physics applied for 1 / framerate (ACE
   * Sequence.advance_to_next_animation does the same). So a node's starting
   * frame moves the body on arrival AND again when it is stepped over, and
   * its last frame — the one update_internal clamps to — never does; without
   * this every link and every loop of a cycle came up one frame short
   * (BUG.local-movement-ignores-links). Only a sequence's natural advance
   * arrives this way: the first node of a fresh sequence (append_animation
   * onto an empty list, a cycle that replaced the cyclic tail) starts on its
   * starting frame with no offset.
   */
  enterNode(motion: SequenceMotion): void {
    if (!this.animation) return;
    const rate = this.framerate * this.speed;
    if (!(rate > 0)) return;
    this.stepMotion(motion, Math.floor(this.frameNumber), rate, 1, false);
  }

  /**
   * The current fractional frame position relative to lowFrame
   * (CSequence::frame_number − low_frame).
   */
  get currentFrame(): number {
    if (!this.animation) return 0;
    return this.frameNumber - this.lowFrame;
  }

  /** The whole frame on the parts (`get_curr_animframe`'s floor, kept inside the node). */
  get currentFrameIndex(): number {
    const f = Math.floor(this.frameNumber);
    return Math.min(Math.max(f, this.lowFrame), this.highFrame);
  }

  /**
   * Per-part Frames for the current playback position, as drawn. With the pose
   * blend on (default; `setPoseBlend`) this is interpolate(pose[prev], pose[f],
   * stepPhase) - see the note at `poseBlendOn`; at a framerate-0 node or with
   * nothing playing it is the whole keyframe. Off, it is the whole keyframe
   * `get_curr_animframe` returns, no interpolation.
   *
   * With the blend on the returned array and its Frames are a buffer this player
   * reuses (no allocation per call): read them before the sequence next changes,
   * and copy anything kept longer (`getKeyframeTransforms` for a retained copy).
   */
  getPartTransforms(): Frame[] {
    if (!this.animation || this.animation.numFrames === 0) return [];
    if (!poseBlendOn) {
      // Exactly the retail keyframe, as before the blend existed. The last drawn pose is forgotten.
      this.outLen = 0;
      this.outVersion = -1;
      const keyframe = this.animation.partFrames[this.currentFrameIndex];
      return keyframe ? keyframe.frames.slice() : [];
    }
    if (this.outVersion === this.version) return this.out;
    const keyframe = this.animation.partFrames[this.currentFrameIndex];
    if (!keyframe) { this.outLen = 0; this.out.length = 0; this.outVersion = -1; return []; }
    this.blendInto(keyframe.frames);
    this.outVersion = this.version;
    return this.out;
  }

  /**
   * The whole keyframe `get_curr_animframe` returns (never blended), WITHOUT a copy: the animation's own frame array for the current whole frame (empty
   * when nothing plays). Read-only and valid until the sequence next changes; the 30 Hz pose path (`AnimatedEntity.updateQuantised`) copies it into its
   * held pose, so it allocates nothing per call. `getKeyframeTransforms` is the same pose as a fresh array.
   */
  keyframePose(): readonly Frame[] {
    if (!this.animation || this.animation.numFrames === 0) return EMPTY_POSE;
    const partFrame = this.animation.partFrames[this.currentFrameIndex];
    return partFrame ? partFrame.frames : EMPTY_POSE;
  }

  /**
   * The whole keyframe `get_curr_animframe` returns (never blended), as a fresh array the caller may keep:
   * collision geometry follows the retail pose, not the drawn one.
   */
  getKeyframeTransforms(): Frame[] {
    if (!this.animation || this.animation.numFrames === 0) return [];
    const partFrame = this.animation.partFrames[this.currentFrameIndex];
    return partFrame ? partFrame.frames.slice() : [];
  }

  /**
   * Where the pose `getPartTransforms()` would hand out now lies, without computing it: each part's origin is `to[i]`'s, `from[i]`'s, or a
   * point on the line between them. Read-only and valid until the sequence next changes. Allocates nothing.
   */
  poseEnds(out: PoseEnds): void {
    const keyframe = this.keyframePose();
    out.from = keyframe;
    out.to = keyframe;
    if (!poseBlendOn || keyframe.length === 0 || !this.computePhase()) return;
    const prev = this.blendStart(keyframe);
    if (prev !== null) out.from = prev;
  }

  /** The pose the blend into `keyframe` starts from, or null (no blend). Only asked while a step phase exists. */
  private blendStart(keyframe: readonly Frame[]): readonly Frame[] | null {
    const n = keyframe.length;
    if (!this.animation) return null;
    if (this.atEntry) return this.entryLen === n ? this.entry : null;
    // The keyframe before f in play direction; past a loop's end it is the node's other end.
    const dir = this.framerate * this.speed > 0 ? 1 : -1;
    const f = this.currentFrameIndex;
    let pi = f - dir;
    if (pi < this.lowFrame || pi > this.highFrame) pi = dir > 0 ? this.highFrame : this.lowFrame;
    const pf = this.animation.partFrames[pi];
    return pf && pf.frames.length === n && pf.frames !== keyframe ? pf.frames : null;
  }

  /** Fill `out` with the pose to draw: `keyframe` blended from the previous one by the step phase. */
  private blendInto(keyframe: readonly Frame[]): void {
    const n = keyframe.length;
    const out = this.out;
    this.outLen = n;
    if (out.length > n) out.length = n;
    poseBlendStats.computes++;
    const hasPhase = this.computePhase();
    const phase = hasPhase ? this.phaseBuf[0] : 0;
    const prev = hasPhase ? this.blendStart(keyframe) : null;
    if (prev === null || !hasPhase || !(phase > 0)) {
      // No blend: the whole keyframe (phase 0 is exactly the previous pose, the entry pose at a node's start).
      copyFramesInto(out, hasPhase && phase === 0 && prev !== null ? prev : keyframe, n);
      return;
    }
    poseBlendStats.partsBlended += n;
    for (let i = 0; i < n; i++) {
      const o = out[i] ?? (out[i] = newFrame());
      const a = prev[i], b = keyframe[i];
      o.origin.x = lerp(a.origin.x, b.origin.x, phase);
      o.origin.y = lerp(a.origin.y, b.origin.y, phase);
      o.origin.z = lerp(a.origin.z, b.origin.z, phase);
      slerpIntoBuf(o.orientation, a.orientation, b.orientation, this.phaseBuf);
    }
  }

  /**
   * The root position frame (PosFrames) at the current whole frame, if the animation has them.
   */
  getRootMotion(): Frame | null {
    if (!this.animation || this.animation.posFrames.length === 0) return null;
    const pos = this.animation.posFrames[this.currentFrameIndex];
    return pos ? { ...pos } : null;
  }

  /**
   * MOVE.chunked-motion-judder — how many whole frames moved the body (each
   * `stepMotion`: a frame stepped over, or a node's starting frame on
   * arrival) since the last call, and reset the count. The body's root
   * offset only changes on these steps (update_internal).
   */
  takeSteps(): number {
    const n = this.steps;
    this.steps = 0;
    return n;
  }

  /**
   * MOVE.chunked-motion-judder — the elapsed fraction [0, 1) of the interval
   * to the next whole frame (the frame number's fraction; mirrored for a
   * node playing backwards), or null when the sequence is not stepping
   * (nothing playing, or a framerate-0 node, which moves by elapsed time).
   */
  get stepPhase(): number | null {
    return this.computePhase() ? this.phaseBuf[0] : null;
  }

  /** The phase `stepPhase` reports, in a typed-array element: a double returned from a call V8 does not inline is boxed (16 B), this is not. */
  private readonly phaseBuf = new Float64Array(1);

  /** Writes the step phase into `phaseBuf[0]` and returns true; false (null phase) when nothing is playing or the rate is 0 / not finite. */
  private computePhase(): boolean {
    if (!this.playing || !this.animation) return false;
    const rate = this.framerate * this.speed;
    if (rate === 0 || !Number.isFinite(rate)) return false;
    const f = this.frameNumber - Math.floor(this.frameNumber);
    this.phaseBuf[0] = rate > 0 ? f : Math.min(1 - f, 1 - 1e-9);
    return true;
  }

  /**
   * One stepped-over frame of `update_internal`: the frame's root pos-frame
   * (when the animation has them) and the sequence physics for 1 / rate.
   */
  private stepMotion(motion: SequenceMotion, frameIndex: number, rate: number, time: number, backward: boolean): void {
    this.steps++;
    const pos = this.rootPosFrames ? this.animation?.posFrames[frameIndex] : undefined;
    if (pos) {
      if (backward) subtractFrame(motion.frame, pos);
      else combineFrame(motion.frame, pos);
    }
    if (Math.abs(rate) > SEQUENCE_EPSILON) applySequencePhysics(motion.frame, motion, 1 / rate, time);
  }

  /** `AnimSequenceNode::get_starting_frame`: low_frame, or high_frame + 1 − F_EPSILON when playing backwards. */
  private startingFrame(): number {
    return this.framerate * this.speed >= 0 ? this.lowFrame : this.highFrame + 1 - SEQUENCE_EPSILON;
  }

  /** `CSequence::execute_hooks`: every hook on the frame whose direction is Both or `dir`. */
  private executeHooks(frameIndex: number, dir: number): void {
    if (!this.animation || this.hookListeners.length === 0) return;
    if (frameIndex < 0 || frameIndex >= this.animation.partFrames.length) return;
    for (const hook of this.animation.partFrames[frameIndex].hooks) {
      if (hook.direction !== HOOK_DIR_BOTH && hook.direction !== dir) continue;
      for (const listener of this.hookListeners) listener(hook, frameIndex);
    }
  }
}

export { slerp, lerpVec3 as lerp3 };
