/**
 * The hidden-doorway gate input (owner decision 2026-12-19): a building doorway whose polygon drew NO samples last frame (wholly behind terrain,
 * another building or its own building) keeps its gate closed this frame, so the rooms behind it are not drawn. Whole cells are dropped, like the
 * far-interior rule (buildingGates.ts `interiorLodShown`); this is NOT the per-part doorway cull (doorwayCull.ts) and shares nothing with it.
 *
 * This module is the verdict only: three-free and GL-free. The GPU side (a late proxy draw of each doorway polygon in an occlusion query, read a frame
 * or more later) is acgl2's `DoorwayQueries`, which feeds `answer()`; the gate rule reads `hidden(key)` through `SurfaceView.gateHidden`.
 * Prior art: the three.js build's rule 2 (fdf0e334 `dreamweave/world/doorwayQuery.ts`, design note 2026-12-06-doorway-occlusion-design.md).
 *
 * THE RULE IS "UNKNOWN MEANS OPEN". A result is a frame or more late, so a hide is a claim about a view that is gone; every way the evidence can be
 * missing, stale or about another view leaves the doorway OPEN (more drawn than needed, never less):
 *  - Hysteresis: HIDDEN only after HIDE_AFTER_ZEROS zero answers in a row; the first nonzero answer reopens it.
 *  - Pose: a zero counts only while the camera is within EVIDENCE_METRES / EVIDENCE_DEGREES of the pose its query was issued at, and a hidden doorway
 *    reopens when the camera leaves the pose of its latest counted zero.
 *  - Fast camera: while the camera moves or turns more than FAST_METRES / FAST_DEGREES between two frames nothing is hidden (state is kept).
 *  - Age: a doorway with no answer for MAX_AGE_FRAMES frames reopens; an answer older than that when it is read is dropped.
 *  - A gap: a doorway not probed for a frame (off screen, seen from behind) forgets its state, and answers issued before the gap are dropped.
 *  - A camera cut (a jump over CUT_METRES or a turn over CUT_DEGREES between two frames), a canvas size or pixel-ratio change (the host calls `reset()`; a preset change that moves neither is not seen), and answers in flight are dropped.
 */

/** Zero answers in a row before a doorway counts as hidden. */
export const HIDE_AFTER_ZEROS = 2;
/** An answer read more than this many frames after its draw is dropped, and a hidden doorway with no answer for this long reopens. */
export const MAX_AGE_FRAMES = 6;
/** A camera move of at least this many metres between two frames is a cut: every state clears. */
export const CUT_METRES = 3;
/** A camera turn of at least this many degrees between two frames is a cut. */
export const CUT_DEGREES = 25;
/** The camera is FAST when it moves this far (metres) or turns this far (degrees) between two frames: nothing is hidden that frame. */
export const FAST_METRES = 0.35;
export const FAST_DEGREES = 4;
/** A zero counts only while the camera is within this many metres of the pose its query was issued at (and of the pose of a hidden doorway's latest zero). */
export const EVIDENCE_METRES = 0.75;
/** ... and within this many degrees of its view direction. */
export const EVIDENCE_DEGREES = 4;
/** The watchdog: this many frames after the first query, with at least WATCHDOG_ISSUED issued and not one answer ever read, latches the rule off for the session. */
export const WATCHDOG_FRAMES = 60;
export const WATCHDOG_ISSUED = 12;

/**
 * The key of one building doorway, shared by the host's gates (`BuildingGate.queryKey`) and acgl2's doorway probes: the landblock's key ((blockX << 8) | blockY), the building's
 * index in the landblock's LandblockInfo.buildings list and the portal's index in the building's CBldPortal list, packed into one int32. -1 when the building or portal index
 * does not fit a byte (such a doorway is never judged: unknown means open).
 */
export function buildingGateKey(blockKey: number, buildingIndex: number, portalIndex: number): number {
  if (buildingIndex < 0 || buildingIndex > 255 || portalIndex < 0 || portalIndex > 255) return -1;
  return ((blockKey & 0xffff) << 16 | buildingIndex << 8 | portalIndex) | 0;
}

/**
 * The key of a doorway from the LANDBLOCK ID the block was loaded under (top two bytes = block x, y) - the one input acgl2's WorldLoader and the host's LandblockObjectStreamer both
 * build a key from, so the two cannot disagree about x and y. A key equal to -1 (block 0xffff, building 255, portal 255) is the "no key" sentinel: such a doorway is never judged.
 */
export function gateKeyOfLandblockId(landblockId: number, buildingIndex: number, portalIndex: number): number {
  return buildingGateKey((((landblockId >>> 24) & 0xff) << 8) | ((landblockId >>> 16) & 0xff), buildingIndex, portalIndex);
}

/** A camera pose: position (0..2) and unit view direction (3..5), in any one consistent space. */
export type GatePose = Float64Array;
export const newGatePose = (): GatePose => { const p = new Float64Array(6); p[5] = -1; return p; };

/** Whether two poses are within the evidence tolerance (unit directions: cosines are compared, no trig per call). */
export function poseNear(a: ArrayLike<number>, b: ArrayLike<number>, metres = EVIDENCE_METRES, degrees = EVIDENCE_DEGREES): boolean {
  const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
  if (dx * dx + dy * dy + dz * dz > metres * metres) return false;
  return a[3] * b[3] + a[4] * b[4] + a[5] * b[5] >= Math.cos((degrees * Math.PI) / 180) - 1e-12;
}

function turnedDegrees(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const c = Math.max(-1, Math.min(1, a[3] * b[3] + a[4] * b[4] + a[5] * b[5]));
  return Math.acos(c) * (180 / Math.PI);
}

interface GateState {
  zeros: number;
  hidden: boolean;
  /** The frame at which this doorway was last probed (its draw issued). */
  expectedFrame: number;
  /** The first frame of the current unbroken run of probes: answers issued before it are about a view the doorway was not in. */
  visibleSince: number;
  /** The frame of the latest answer read for it (or of its reset): silence past MAX_AGE_FRAMES reopens a hidden doorway. */
  lastAnswerFrame: number;
  /** The issue pose of the latest zero that counted, while hidden. */
  zeroPose: GatePose;
}

/** What the live reports and the tests read. */
export interface GateQueryStats {
  /** Queries issued (set by the GL layer through `noteIssued`). */
  issued: number;
  /** Answers read (set by the GL layer through `noteRead`). */
  reads: number;
  results: number;
  zeroResults: number;
  droppedStale: number;
  droppedEpoch: number;
  droppedGap: number;
  droppedMoved: number;
  reopenedMoved: number;
  expired: number;
  resets: number;
  /** Frames the camera was fast (nothing hidden). */
  fastFrames: number;
  /** The watchdog latched the rule off. */
  watchdog: boolean;
}

const newStats = (): GateQueryStats => ({
  issued: 0, reads: 0, results: 0, zeroResults: 0, droppedStale: 0, droppedEpoch: 0, droppedGap: 0, droppedMoved: 0, reopenedMoved: 0, expired: 0,
  resets: 0, fastFrames: 0, watchdog: false,
});

/** What the last gate pass did with the verdicts (the live report and the A/B meter): gates this rule closed and the cells they carried. Written by applySurfaceCellVisibility. */
export const gateQueryStats = { closedGates: 0, closedCells: 0 };

/**
 * One verdict per doorway key (an int the host and the renderer agree on: block key, building index, portal index). Allocation-free once every key has met a frame.
 * Frame order: `beginFrame` (sweep, reads the camera) -> `hidden` (the gate rule) -> `note` (the doorway is probed this frame) -> the GL layer issues -> next frame's `answer`s.
 */
export class GateQueryBook {
  readonly stats: GateQueryStats = newStats();
  hideAfter = HIDE_AFTER_ZEROS;
  private readonly states = new Map<number, GateState>();
  /** Bumped by every `reset`: an answer carries the epoch it was issued in and is dropped when it differs. */
  epoch = 0;
  frame = 0;
  private readonly cam = newGatePose();
  private readonly prevCam = newGatePose();
  private haveCam = false;
  private fast = false;
  private latched = false;
  private firstIssueFrame = -1;
  private answered = 0;

  /** Whether the rule can hide anything (false once the watchdog latched it off). */
  get live(): boolean { return !this.latched; }
  get keyCount(): number { return this.states.size; }

  /**
   * Start a frame at camera pose `cam` (position + unit view direction). A cut (jump or turn) clears every state; a fast frame hides nothing. Then every hidden
   * doorway is re-checked against the camera (it leaves the pose of its zero, or has had no answer for too long: it reopens).
   */
  beginFrame(cam: ArrayLike<number>): void {
    this.frame++;
    this.prevCam.set(this.cam);
    for (let i = 0; i < 6; i++) this.cam[i] = cam[i];
    this.fast = false;
    if (this.haveCam) {
      const dx = this.cam[0] - this.prevCam[0], dy = this.cam[1] - this.prevCam[1], dz = this.cam[2] - this.prevCam[2];
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz), turn = turnedDegrees(this.prevCam, this.cam);
      if (dist >= CUT_METRES || turn >= CUT_DEGREES) this.reset();
      else if (dist >= FAST_METRES || turn >= FAST_DEGREES) { this.fast = true; this.stats.fastFrames++; }
    }
    this.haveCam = true;
    for (const s of this.states.values()) {
      if (!s.hidden && s.zeros === 0) continue;
      if (s.hidden && !poseNear(s.zeroPose, this.cam)) { this.stats.reopenedMoved++; this.forgetState(s); continue; }
      if (this.frame - s.lastAnswerFrame > MAX_AGE_FRAMES) { this.stats.expired++; this.forgetState(s); }
    }
    if (!this.latched && this.firstIssueFrame >= 0 && this.frame - this.firstIssueFrame >= WATCHDOG_FRAMES && this.stats.issued >= WATCHDOG_ISSUED && this.answered === 0) {
      this.latched = true; this.stats.watchdog = true; this.reset();
    }
  }

  /** The GL layer issued a query this frame. */
  noteIssued(): void {
    this.stats.issued++;
    if (this.firstIssueFrame < 0) this.firstIssueFrame = this.frame;
  }

  /** The GL layer read a finished query (counted even when the answer is then dropped: the watchdog asks whether anything ever came back). */
  noteRead(): void { this.stats.reads++; this.answered++; }

  /** Whether the camera of this frame is the pose (position and direction) given: the GL layer stamps each query with it. */
  get pose(): GatePose { return this.cam; }

  private forgetState(s: GateState): void { s.zeros = 0; s.hidden = false; s.lastAnswerFrame = this.frame; }

  /** A camera cut, a canvas size or pixel-ratio change, a context restore: every state clears and the answers in flight (stamped with the old epoch) are dropped. */
  reset(): void {
    this.epoch++;
    this.stats.resets++;
    for (const s of this.states.values()) { this.forgetState(s); s.visibleSince = this.frame; }
  }

  /** The doorway `key` is probed (drawn) this frame. A gap of one or more frames without a note means it was off screen: what was known is unknown now. */
  note(key: number): void {
    let s = this.states.get(key);
    if (s === undefined) {
      s = { zeros: 0, hidden: false, expectedFrame: this.frame, visibleSince: this.frame, lastAnswerFrame: this.frame, zeroPose: newGatePose() };
      this.states.set(key, s);
      return;
    }
    if (s.expectedFrame < this.frame - 1) { this.forgetState(s); s.visibleSince = this.frame; }
    s.expectedFrame = this.frame;
  }

  /** Forget a key (its building left): its state is freed. */
  forget(key: number): void { this.states.delete(key); }

  /**
   * One answer: the query of doorway `key` issued at frame `issuedFrame` under `epoch` and camera pose `pose` counted `samples` samples (0 = none). A nonzero answer
   * reopens the doorway at once; HIDE_AFTER_ZEROS zeros in a row hide it, each zero counting only while the camera is still near the pose it was issued at.
   */
  answer(key: number, issuedFrame: number, epoch: number, pose: ArrayLike<number>, samples: number): void {
    const s = this.states.get(key);
    if (s === undefined) return;
    if (epoch !== this.epoch) { this.stats.droppedEpoch++; return; }
    if (this.frame - issuedFrame > MAX_AGE_FRAMES) { this.stats.droppedStale++; return; }
    if (issuedFrame < s.visibleSince) { this.stats.droppedGap++; return; }
    this.stats.results++;
    s.lastAnswerFrame = this.frame;
    if (samples > 0) { s.zeros = 0; s.hidden = false; return; }
    this.stats.zeroResults++;
    if (!poseNear(pose, this.cam)) { this.stats.droppedMoved++; s.zeros = 0; s.hidden = false; return; }
    s.zeros++;
    if (s.zeros >= this.hideAfter) { s.hidden = true; s.zeroPose.set(pose); }
  }

  /** The verdict the gate rule reads: this doorway is hidden (its gate stays closed). Open for an unknown key, a fast camera, a latched watchdog. */
  hidden(key: number): boolean {
    if (this.fast || this.latched) return false;
    const s = this.states.get(key);
    return s !== undefined && s.hidden;
  }

  /** How many doorways are hidden now (the live report). */
  hiddenCount(): number {
    if (this.fast || this.latched) return 0;
    let n = 0;
    for (const s of this.states.values()) if (s.hidden) n++;
    return n;
  }
}
