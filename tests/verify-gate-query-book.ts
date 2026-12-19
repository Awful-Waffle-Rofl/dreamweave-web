/**
 * The hidden-doorway rule's verdicts (world-geom gateQuery.ts): hysteresis, "unknown means open", and the bounds on a stale hide (a fast camera, an old answer, a gap, a cut, a
 * doorway nobody answers for). A simulated clock only: a frame is one `beginFrame`, nothing waits.
 */
import { describe, expect, it } from 'vitest';
import { GateQueryBook as ClockBook, gateKeyOfLandblockId, buildingGateKey as keyOf } from '@ac/world-geom';
import {
  CUT_METRES, EVIDENCE_METRES, FAST_DEGREES, FAST_METRES, GateQueryBook, HIDE_AFTER_ZEROS, MAX_AGE_FRAMES, WATCHDOG_FRAMES, WATCHDOG_ISSUED, buildingGateKey,
} from '@ac/world-geom';

/** A camera pose: position, then a unit view direction turned `yawDeg` about the up axis. */
function pose(x = 0, yawDeg = 0): number[] {
  const a = (yawDeg * Math.PI) / 180;
  return [x, 0, 0, Math.sin(a), 0, -Math.cos(a)];
}

const KEY = buildingGateKey(0x0102, 3, 1);

/** One frame: the camera, then the doorway probed (noted) as the renderer's cull does. */
function step(b: GateQueryBook, cam: number[], keys: number[] = [KEY]): void {
  b.beginFrame(cam);
  for (const k of keys) b.note(k);
}

/** An answer to a query issued this frame (as the GL layer stamps it), delivered `later` frames on. */
function issueAt(b: GateQueryBook): { frame: number; epoch: number; pose: number[] } {
  return { frame: b.frame, epoch: b.epoch, pose: Array.from(b.pose) };
}

/** Two zeros in a row, each from a query issued one frame before it is read, on a still camera: the doorway is hidden. */
function hideIt(b: GateQueryBook, cam = pose()): void {
  for (let i = 0; i < HIDE_AFTER_ZEROS; i++) {
    step(b, cam);
    const q = issueAt(b);
    step(b, cam);
    b.answer(KEY, q.frame, q.epoch, q.pose, 0);
  }
}

describe('hidden-doorway verdicts: unknown means open', () => {
  it('a doorway nobody has answered for is open, and so is a key the book never saw', () => {
    const b = new GateQueryBook();
    step(b, pose());
    expect(b.hidden(KEY)).toBe(false);
    expect(b.hidden(12345)).toBe(false);
  });

  it('one zero answer is not enough: HIDE_AFTER_ZEROS in a row hide it, and a nonzero answer reopens it at once', () => {
    const b = new GateQueryBook();
    step(b, pose());
    const q1 = issueAt(b);
    step(b, pose());
    b.answer(KEY, q1.frame, q1.epoch, q1.pose, 0);
    expect(b.hidden(KEY)).toBe(false);
    const q2 = issueAt(b);
    step(b, pose());
    b.answer(KEY, q2.frame, q2.epoch, q2.pose, 0);
    expect(b.hidden(KEY)).toBe(true);
    // a sample comes back: open at once, and the zero count starts over
    const q3 = issueAt(b);
    step(b, pose());
    b.answer(KEY, q3.frame, q3.epoch, q3.pose, 5);
    expect(b.hidden(KEY)).toBe(false);
    const q4 = issueAt(b);
    step(b, pose());
    b.answer(KEY, q4.frame, q4.epoch, q4.pose, 0);
    expect(b.hidden(KEY)).toBe(false);
  });
});

describe('hidden-doorway verdicts: the stale hide is bounded', () => {
  it('a fast camera hides nothing that frame (a move of FAST_METRES or a turn of FAST_DEGREES between two frames), and the hide returns when it settles', () => {
    const b = new GateQueryBook();
    hideIt(b);
    expect(b.hidden(KEY)).toBe(true);
    step(b, pose(FAST_METRES + 0.01));
    expect(b.hidden(KEY)).toBe(false); // too fast a move
    expect(b.stats.fastFrames).toBe(1);
    step(b, pose(FAST_METRES + 0.01));
    expect(b.hidden(KEY)).toBe(true); // still within the evidence pose of the zero, now still: the hide is back
    step(b, pose(FAST_METRES + 0.01, FAST_DEGREES + 1));
    expect(b.hidden(KEY)).toBe(false); // too fast a turn (the turn is also past the evidence pose, so the doorway reopened for good)
    expect(b.stats.fastFrames).toBe(2);
  });

  it('a hidden doorway reopens when the camera leaves the pose of its zero (EVIDENCE_METRES), though no single step was fast', () => {
    const b = new GateQueryBook();
    hideIt(b);
    let x = 0;
    for (let i = 0; i < 4; i++) { x += EVIDENCE_METRES / 3; step(b, pose(x)); } // 4 steps of a quarter-metre: never fast, but 1 m from the pose of the zero
    expect(b.hidden(KEY)).toBe(false);
    expect(b.stats.reopenedMoved).toBe(1);
    step(b, pose(x));
    expect(b.hidden(KEY)).toBe(false); // it stays open until two NEW zeros arrive
  });

  it('a zero from a query issued where the camera no longer is does not count (and clears the zeros before it)', () => {
    const b = new GateQueryBook();
    step(b, pose());
    const q1 = issueAt(b);
    step(b, pose());
    b.answer(KEY, q1.frame, q1.epoch, q1.pose, 0); // one valid zero
    const q2 = issueAt(b);
    step(b, pose(0.3)); step(b, pose(0.6)); step(b, pose(0.9)); // the camera walks 0.9 m away from where q2 was issued
    b.answer(KEY, q2.frame, q2.epoch, q2.pose, 0);
    expect(b.stats.droppedMoved).toBe(1);
    expect(b.hidden(KEY)).toBe(false);
    // the first zero is gone: one more zero, issued where the camera is, is the FIRST of a new run
    const q3 = issueAt(b);
    step(b, pose(0.9));
    b.answer(KEY, q3.frame, q3.epoch, q3.pose, 0);
    expect(b.hidden(KEY)).toBe(false);
  });

  it('an answer read more than MAX_AGE_FRAMES after its draw is dropped: the view it describes is gone', () => {
    const b = new GateQueryBook();
    step(b, pose());
    const old = issueAt(b);
    for (let i = 0; i <= MAX_AGE_FRAMES; i++) step(b, pose());
    b.answer(KEY, old.frame, old.epoch, old.pose, 0);
    expect(b.stats.droppedStale).toBe(1);
    expect(b.stats.results).toBe(0);
    hideIt(b);
    expect(b.hidden(KEY)).toBe(true); // the control: answers of the same age bracket (one frame) count
  });

  it('a hidden doorway nobody answers for MAX_AGE_FRAMES reopens, though the camera never moved', () => {
    const b = new GateQueryBook();
    hideIt(b);
    expect(b.hidden(KEY)).toBe(true);
    for (let i = 0; i < MAX_AGE_FRAMES; i++) step(b, pose());
    expect(b.hidden(KEY)).toBe(true); // exactly MAX_AGE_FRAMES since the last answer: still inside the bound
    step(b, pose());
    expect(b.hidden(KEY)).toBe(false);
    expect(b.stats.expired).toBe(1);
  });

  it('a doorway not probed for a frame (off screen) forgets what it knew, and answers issued before the gap are dropped', () => {
    const b = new GateQueryBook();
    hideIt(b);
    expect(b.hidden(KEY)).toBe(true);
    step(b, pose(), []); // not probed this frame
    step(b, pose()); // back: the gap is noticed here
    expect(b.hidden(KEY)).toBe(false);
    // an answer issued before the gap is about a view the doorway was not in
    const b2 = new GateQueryBook();
    step(b2, pose());
    const before = issueAt(b2);
    step(b2, pose(), []);
    step(b2, pose());
    b2.answer(KEY, before.frame, before.epoch, before.pose, 0);
    expect(b2.stats.droppedGap).toBe(1);
  });

  it('a camera cut (a jump of CUT_METRES) clears every verdict and drops the answers in flight', () => {
    const b = new GateQueryBook();
    hideIt(b);
    step(b, pose());
    const inFlight = issueAt(b);
    step(b, pose(CUT_METRES + 1));
    expect(b.hidden(KEY)).toBe(false);
    expect(b.stats.resets).toBe(1);
    b.answer(KEY, inFlight.frame, inFlight.epoch, inFlight.pose, 0);
    expect(b.stats.droppedEpoch).toBe(1);
    expect(b.hidden(KEY)).toBe(false);
  });

  it('a reset (a resize, a preset change) clears the verdicts the same way', () => {
    const b = new GateQueryBook();
    hideIt(b);
    b.reset();
    expect(b.hidden(KEY)).toBe(false);
    expect(b.epoch).toBe(1);
  });
});

describe('hidden-doorway verdicts: the watchdog', () => {
  it('queries issued and not one answer ever read latches the rule off for the session', () => {
    const b = new GateQueryBook();
    hideIt(b);
    expect(b.hidden(KEY)).toBe(true);
    for (let i = 0; i < WATCHDOG_ISSUED; i++) b.noteIssued();
    for (let i = 0; i < WATCHDOG_FRAMES + 1; i++) step(b, pose());
    expect(b.stats.watchdog).toBe(true);
    expect(b.live).toBe(false);
    expect(b.hidden(KEY)).toBe(false);
    hideIt(b);
    expect(b.hidden(KEY)).toBe(false); // latched: later answers hide nothing either
  });

  it('answers that DO come back keep it alive (the control)', () => {
    const b = new GateQueryBook();
    for (let i = 0; i < WATCHDOG_ISSUED; i++) b.noteIssued();
    b.noteRead();
    for (let i = 0; i < WATCHDOG_FRAMES + 1; i++) step(b, pose());
    expect(b.stats.watchdog).toBe(false);
    expect(b.live).toBe(true);
  });

  it('too few queries issued do not trip it (a quiet field is not silence)', () => {
    const b = new GateQueryBook();
    for (let i = 0; i < WATCHDOG_ISSUED - 1; i++) b.noteIssued();
    for (let i = 0; i < WATCHDOG_FRAMES + 1; i++) step(b, pose());
    expect(b.stats.watchdog).toBe(false);
  });
});

describe('doorway keys', () => {
  it('pack block, building and portal into one int32, and refuse an index that does not fit a byte', () => {
    expect(buildingGateKey(0x0102, 3, 1)).toBe(((0x0102 << 16) | (3 << 8) | 1) | 0);
    expect(buildingGateKey(0x8102, 0, 0)).toBeLessThan(0); // a block with x >= 0x80: the packed int32 key is negative, and is a key (only -1 is the sentinel)
    expect(buildingGateKey(0x8102, 0, 0)).not.toBe(buildingGateKey(0x0102, 0, 0)); // block x and x + 0x80 are different doorways
    const k = buildingGateKey(0xce94, 5, 7);
    expect([k >>> 16, (k >>> 8) & 255, k & 255]).toEqual([0xce94, 5, 7]);
    expect(buildingGateKey(0xffff, 255, 255)).toBe(-1); // collides with the no-key sentinel: such a doorway is never keyed, so never judged
    expect(buildingGateKey(0x0102, 256, 0)).toBe(-1);
    expect(buildingGateKey(0x0102, 0, 256)).toBe(-1);
    expect(buildingGateKey(0x0102, -1, 0)).toBe(-1);
    expect(new Set([buildingGateKey(1, 2, 3), buildingGateKey(1, 3, 2), buildingGateKey(2, 2, 3)]).size).toBe(3);
  });
});

describe('doorway key join (acgl2 loader and host streamer share one id) and the book clock', () => {
  it('both sides build the key from the landblock id: x and y are the top two bytes, and a swapped x / y is a different doorway', () => {
    const id = ((0xce << 24) | (0x94 << 16) | 0xffff) >>> 0; // the id a block loaded as (x 0xCE, y 0x94)
    expect(gateKeyOfLandblockId(id, 3, 1)).toBe(keyOf(0xce94, 3, 1));
    expect(gateKeyOfLandblockId(id, 3, 1)).not.toBe(gateKeyOfLandblockId(((0x94 << 24) | (0xce << 16) | 0xffff) >>> 0, 3, 1));
    expect(gateKeyOfLandblockId(id, 3, 1)).toBeLessThan(0); // x >= 0x80
    expect(gateKeyOfLandblockId(0xffffffff, 255, 255)).toBe(-1); // the sentinel: never keyed
  });

  it('frames that file no probe and read no answer (a background tick, a frame the host did not draw) never hide anything, however many pass', () => {
    const b = new ClockBook();
    const k = keyOf(0x0102, 3, 1);
    for (let i = 0; i < 500; i++) b.beginFrame([0, 0, 0, 0, 0, -1]);
    expect(b.hidden(k)).toBe(false);
    expect(b.hiddenCount()).toBe(0);
  });
});
