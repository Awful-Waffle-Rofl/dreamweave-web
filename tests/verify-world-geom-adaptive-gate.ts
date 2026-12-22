/**
 * Distance rule P10, the pure gate (world-geom/adaptiveGate.ts): a proposed adaptive step commits when the character moved a chunk, or after the same direction held 5 s
 * with the camera not turning; a turn blocks it, a direction flip restarts the hold. Everything runs on the fake clock the test passes (no real delays).
 */
import { describe, expect, it } from 'vitest';
import {
  ADAPTIVE_HOLD_MS, ADAPTIVE_STALL_MS, ADAPTIVE_TURN_QUIET_MS, ADAPTIVE_TURN_RATE_DEG_S, AdaptiveGate,
} from '../packages/world-geom/src/adaptiveGate.js';

/** One `observe` with this frame's clock and heading written into the gate's input array. */
function obs(g: AdaptiveGate, t: number, active: boolean, epoch: number, bx: number, by: number, yawDeg: number): void {
  g.input[0] = t; g.input[1] = yawDeg;
  g.observe(active, epoch, bx, by);
}

const FRAME_MS = 100; // 10 Hz keeps the loops small; the gate reads only differences of the clock

/** A gate fed by a fake clock: the character at block (bx, by), the camera at `yaw`. */
class Rig {
  g = new AdaptiveGate();
  t = 0; yaw = 0; bx = 5; by = 5; epoch = 1; active = true;
  /** One frame: advance the clock, `turn` deg/s of camera yaw, then observe. */
  frame(turnDegPerS = 0, ms = FRAME_MS): void {
    this.t += ms; this.yaw += turnDegPerS * ms / 1000;
    obs(this.g, this.t, this.active, this.epoch, this.bx, this.by, this.yaw);
  }
  /** One frame with a proposal of `dir`; the answer. */
  propose(dir: number, turnDegPerS = 0): boolean { this.frame(turnDegPerS); return this.g.decide(dir); }
}

describe('AdaptiveGate: a chunk move commits at once', () => {
  it('a proposal waits, the character moves a block, and the very next proposal commits; the grant is used up by that one step', () => {
    const r = new Rig();
    r.frame();
    expect(r.propose(-1)).toBe(false);
    r.bx++; // the anchor block moved
    expect(r.propose(-1)).toBe(true);
    expect(r.propose(-1)).toBe(false); // the next step needs another move or a 5 s hold
    expect(r.g.commits).toBe(1);
  });

  it('a move commits while the camera is turning (a move is the thing that may change the picture)', () => {
    const r = new Rig();
    r.frame(90);
    expect(r.propose(-1, 90)).toBe(false);
    r.by--;
    expect(r.propose(-1, 90)).toBe(true);
  });

  it('a teleport (the anchor epoch advances with the block unchanged) is a move too', () => {
    const r = new Rig();
    r.frame();
    r.epoch++;
    expect(r.propose(1)).toBe(true);
  });

  it('the grant lapses: a move followed by no proposal for ADAPTIVE_HOLD_MS commits nothing later, while the camera turns', () => {
    const r = new Rig();
    r.frame();
    r.bx++;
    r.frame();
    for (let ms = 0; ms < ADAPTIVE_HOLD_MS + 500; ms += FRAME_MS) r.frame(90);
    expect(r.propose(-1, 90)).toBe(false);
  });

  it('the first observation is a baseline, not a move', () => {
    const r = new Rig();
    r.frame();
    expect(r.propose(-1)).toBe(false);
  });
});

describe('AdaptiveGate: a proposal held for 5 s commits', () => {
  it('standing still: false until the same direction has been proposed for ADAPTIVE_HOLD_MS, then true once, then another full hold', () => {
    const r = new Rig();
    r.frame();
    const t0 = r.t + FRAME_MS;
    const commits: number[] = [];
    for (let i = 0; i < 160; i++) if (r.propose(-1)) commits.push(r.t);
    expect(commits.length).toBeGreaterThanOrEqual(2);
    expect(commits[0] - t0).toBe(ADAPTIVE_HOLD_MS);
    expect(commits[1] - commits[0]).toBeGreaterThanOrEqual(ADAPTIVE_HOLD_MS);
    expect(commits[1] - commits[0]).toBeLessThanOrEqual(ADAPTIVE_HOLD_MS + FRAME_MS);
  });

  it('an up proposal holds the same way', () => {
    const r = new Rig();
    r.frame();
    let at = -1;
    for (let i = 0; i < 80 && at < 0; i++) if (r.propose(1)) at = r.t;
    expect(at).toBe(2 * FRAME_MS + ADAPTIVE_HOLD_MS); // the first proposal is the second frame
  });

  it('a proposal that flips direction restarts the hold', () => {
    const r = new Rig();
    r.frame();
    for (let ms = 0; ms < ADAPTIVE_HOLD_MS - 2 * FRAME_MS; ms += FRAME_MS) expect(r.propose(-1)).toBe(false);
    expect(r.propose(1)).toBe(false); // the flip: the hold is now for UP, from here
    const flipAt = r.t;
    let at = -1;
    for (let i = 0; i < 80 && at < 0; i++) if (r.propose(1)) at = r.t;
    expect(at - flipAt).toBe(ADAPTIVE_HOLD_MS);
  });

  it('a tick with no proposal (release) restarts the hold', () => {
    const r = new Rig();
    r.frame();
    for (let ms = 0; ms < ADAPTIVE_HOLD_MS - FRAME_MS; ms += FRAME_MS) expect(r.propose(-1)).toBe(false);
    r.frame(); r.g.release();
    const from = r.t;
    let at = -1;
    for (let i = 0; i < 80 && at < 0; i++) if (r.propose(-1)) at = r.t;
    expect(at - from).toBe(ADAPTIVE_HOLD_MS + FRAME_MS);
  });

  it('a gap in the frames (hidden tab, portal, loading) restarts the hold: 3 s proposed, the clock jumps 60 s in one observe, the next proposal does not commit', () => {
    const r = new Rig();
    r.frame();
    for (let ms = 0; ms < 3000; ms += FRAME_MS) expect(r.propose(-1)).toBe(false);
    r.frame(0, 60_000); // one observe 60 s later
    expect(r.propose(-1)).toBe(false); // without the restart the hold would read 63 s
    const from = r.t;
    let at = -1;
    for (let i = 0; i < 80 && at < 0; i++) if (r.propose(-1)) at = r.t;
    expect(at - from).toBe(ADAPTIVE_HOLD_MS); // a fresh hold from the first proposal after the gap
  });

  it('a gap of exactly ADAPTIVE_STALL_MS + 1 is a stall: 3 s proposed, one observe 1001 ms later, the hold restarts (the stall bound is the named constant, not a looser one)', () => {
    const r = new Rig();
    r.frame();
    for (let ms = 0; ms < 3000; ms += FRAME_MS) expect(r.propose(-1)).toBe(false);
    r.frame(0, ADAPTIVE_STALL_MS + 1);
    expect(r.propose(-1)).toBe(false);
    const from = r.t;
    let at = -1;
    for (let i = 0; i < 80 && at < 0; i++) if (r.propose(-1)) at = r.t;
    expect(at - from).toBe(ADAPTIVE_HOLD_MS); // 5 s from the first proposal after the gap, not 2 s from the 3 s already held
  });

  it('a gap just under ADAPTIVE_STALL_MS is not a stall: the hold goes on', () => {
    const r = new Rig();
    r.frame();
    for (let ms = 0; ms < 3000; ms += FRAME_MS) r.propose(-1);
    r.frame(0, ADAPTIVE_STALL_MS); // a slow frame
    let at = -1;
    for (let i = 0; i < 80 && at < 0; i++) if (r.propose(-1)) at = r.t;
    expect(at).toBe(2 * FRAME_MS + ADAPTIVE_HOLD_MS); // counted from the first proposal, the slow frame included
  });

  it('dir 0 is no proposal: false, and it restarts the hold', () => {
    const r = new Rig();
    r.frame();
    for (let ms = 0; ms < ADAPTIVE_HOLD_MS - FRAME_MS; ms += FRAME_MS) r.propose(-1);
    expect(r.propose(0)).toBe(false);
    expect(r.propose(-1)).toBe(false);
  });
});

describe('AdaptiveGate: a turn blocks', () => {
  it('turning the whole time: a held proposal never commits (positive control: the same run with the camera still commits at 5 s)', () => {
    const turning = new Rig(), still = new Rig();
    turning.frame(); still.frame();
    let turnedCommits = 0, stillAt = -1;
    for (let i = 0; i < 300; i++) {
      if (turning.propose(-1, 90)) turnedCommits++;
      if (still.propose(-1, 0) && stillAt < 0) stillAt = still.t;
    }
    expect(stillAt, 'control: the still camera commits').toBe(2 * FRAME_MS + ADAPTIVE_HOLD_MS);
    expect(turnedCommits).toBe(0);
  });

  it('the hold keeps counting through the turn: the step comes ADAPTIVE_TURN_QUIET_MS after the last turning frame', () => {
    const r = new Rig();
    r.frame();
    for (let ms = 0; ms < 8000; ms += FRAME_MS) expect(r.propose(-1, 90)).toBe(false);
    const turnEnd = r.t; // the last frame that turned
    let at = -1;
    for (let i = 0; i < 80 && at < 0; i++) if (r.propose(-1, 0)) at = r.t;
    expect(at - turnEnd).toBe(ADAPTIVE_TURN_QUIET_MS);
  });

  it('the threshold: a pan under ADAPTIVE_TURN_RATE_DEG_S does not block, one over it does, either way round', () => {
    for (const [rate, blocks] of [[ADAPTIVE_TURN_RATE_DEG_S * 0.9, false], [ADAPTIVE_TURN_RATE_DEG_S * 1.1, true], [350, true], [-350, true]] as const) {
      const r = new Rig();
      r.frame();
      let at = -1;
      for (let i = 0; i < 120 && at < 0; i++) if (r.propose(-1, rate)) at = r.t;
      expect(at >= 0, `rate ${rate}`).toBe(!blocks);
    }
  });

  it('the yaw is measured the short way round the 360 degree seam: a slow pan across it (1 deg/s, the heading wrapping from 359.95 to 0.05) does not read as a turn and delays nothing', () => {
    const g = new AdaptiveGate();
    obs(g, 0, true, 1, 0, 0, 355.05);
    let at = -1;
    for (let t = 100; t < 8000 && at < 0; t += 100) {
      obs(g, t, true, 1, 0, 0, (355.05 + t * 0.001) % 360); // crosses the seam at t = 5000, just before the hold completes
      if (g.decide(-1)) at = t;
    }
    expect(at).toBe(100 + ADAPTIVE_HOLD_MS);
  });

  it('a NaN yaw (looking straight down) keeps the last reading and does not count as a turn', () => {
    const r = new Rig();
    r.frame();
    let at = -1;
    for (let i = 0; i < 80 && at < 0; i++) { r.t += FRAME_MS; obs(r.g, r.t, true, 1, 5, 5, NaN); if (r.g.decide(-1)) at = r.t; }
    expect(at).toBe(2 * FRAME_MS + ADAPTIVE_HOLD_MS);
  });
});

describe('AdaptiveGate: no anchor means today\'s behaviour', () => {
  it('inactive (pre-login, logout, Map View): every proposal commits at once, turning or not, and the hold state does not carry over', () => {
    const r = new Rig();
    r.active = false;
    r.frame(90);
    for (let i = 0; i < 10; i++) expect(r.propose(i % 2 ? 1 : -1, 90)).toBe(true);
    r.active = true;
    r.frame();
    expect(r.propose(-1)).toBe(false); // the hold starts fresh once the anchor is back
  });

  it('a gate nobody has observed commits at once (the default before main.ts feeds it)', () => {
    expect(new AdaptiveGate().decide(-1)).toBe(true);
  });
});

describe('setCameraQuat: the camera heading from its quaternion', () => {
  const qy = (deg: number): number[] => { const h = deg * Math.PI / 360; return [0, Math.sin(h), 0, Math.cos(h)]; };
  const headingOf = (q: number[], g = new AdaptiveGate()): number => { g.setCameraQuat(q); return g.input[1]; };
  it('a turn of d degrees about the vertical axis changes it by d, sweeping 0..360 in 5 degree steps', () => {
    const g = new AdaptiveGate();
    let prev = headingOf(qy(0), g);
    for (let a = 5; a <= 360; a += 5) {
      const y = headingOf(qy(a), g);
      let d = y - prev; d -= 360 * Math.round(d / 360);
      expect(Math.abs(Math.abs(d) - 5), `at ${a}`).toBeLessThan(1e-9);
      prev = y;
    }
  });
  it('a pitched camera still reports its heading; straight down or up has none: the last heading stays', () => {
    const pitch = (deg: number): number[] => { const h = deg * Math.PI / 360; return [Math.sin(h), 0, 0, Math.cos(h)]; };
    expect(headingOf(pitch(30))).toBeCloseTo(headingOf([0, 0, 0, 1]), 9);
    for (const a of [90, -90]) {
      const g = new AdaptiveGate();
      g.input[1] = 123;
      g.setCameraQuat(pitch(a));
      expect(g.input[1]).toBe(123);
    }
  });
});
