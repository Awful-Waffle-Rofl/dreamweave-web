/**
 * Keyframe pose blend (presentation only) - a planted foot stays planted under the smoothed body.
 *
 * Retail draws each part at the WHOLE keyframe floor(frame_number) and moves the body at the same
 * instant (CSequence::update_internal @ 005255d0, get_curr_animframe @ 00524970), so a planted foot
 * stays still. The web client draws the body smoothly between whole-frame steps (StepSmoother:
 * drawn = simulated - (1 - phase) * lastStep), so a pose frozen on the keyframe made a planted foot
 * glide forward up to one step and snap back each keyframe. AnimationPlayer.getPartTransforms now
 * returns interpolate(pose[prev], pose[f], stepPhase), prev = the keyframe before f in play direction
 * (the pose last drawn at a node's first frame), so pose and drawn body move together.
 *
 * The unit tests drive a synthetic Animation; the foot-lock tests drive the real human motion table
 * (0x09000001, NonCombat RunForward 0x03000002) through the same CameraController -> localSequenceStep
 * -> StepSmoother path main.ts uses, at 144 and 60 Hz, and measure a foot part's drawn world position.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import type { Animation } from '@ac/dat-parser/file-types/Animation.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { AnimationPlayer, poseBlendEnabled, poseBlendStats, setPoseBlend } from '../packages/renderer/src/animation/AnimationPlayer.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { localSequenceStep } from '../packages/renderer/src/player/LocalSequenceStep.js';
import { StepSmoother, updateLocalStepLag } from '../packages/renderer/src/animation/StepSmoother.js';

const HAVE_DAT = existsSync(DAT_PATHS.portal);
const HUMAN = 0x09000001;

/** Rotation about +z by `a` radians. */
const rotZ = (a: number) => ({ w: Math.cos(a / 2), x: 0, y: 0, z: Math.sin(a / 2) });

/** A synthetic animation: `n` frames of `parts` parts; part p at frame k has origin (k + 10p, 2k, -k) and yaw 0.5k + p. */
function makeAnim(n: number, parts = 2, bias = 0): Animation {
  const partFrames = [];
  for (let k = 0; k < n; k++) {
    const frames: Frame[] = [];
    for (let p = 0; p < parts; p++) {
      frames.push({ origin: { x: k + 10 * p + bias, y: 2 * k, z: -k }, orientation: rotZ(0.5 * k + p + bias) });
    }
    partFrames.push({ frames, hooks: [] });
  }
  return { id: 0x03ffff00 + n, numFrames: n, numParts: parts, partFrames, posFrames: [] } as unknown as Animation;
}

/** A player on `anim` positioned at frame `f` + `p` (forward, rate 1 fps so the maths is exact). */
function playerAt(anim: Animation, f: number, p: number, rate = 1): AnimationPlayer {
  const pl = new AnimationPlayer();
  pl.play(anim, 0, -1, rate, 1, true);
  pl.update((f + p) / rate);
  return pl;
}

const copy = (frames: Frame[]): Frame[] => frames.map((fr) => JSON.parse(JSON.stringify(fr)) as Frame);

function expectPose(got: Frame[], want: Frame[], digits = 9): void {
  expect(got.length).toBe(want.length);
  for (let i = 0; i < want.length; i++) {
    expect(got[i].origin.x).toBeCloseTo(want[i].origin.x, digits);
    expect(got[i].origin.y).toBeCloseTo(want[i].origin.y, digits);
    expect(got[i].origin.z).toBeCloseTo(want[i].origin.z, digits);
    // A quaternion and its negative are the same rotation.
    const g = got[i].orientation, w = want[i].orientation;
    const s = g.w * w.w + g.x * w.x + g.y * w.y + g.z * w.z < 0 ? -1 : 1;
    expect(g.w).toBeCloseTo(s * w.w, digits);
    expect(g.x).toBeCloseTo(s * w.x, digits);
    expect(g.y).toBeCloseTo(s * w.y, digits);
    expect(g.z).toBeCloseTo(s * w.z, digits);
  }
}

/** What the blend should be: origin lerp, orientation slerp (about one axis: the angle lerps). */
function expected(anim: Animation, prev: number, f: number, t: number): Frame[] {
  return anim.partFrames[f].frames.map((b, p) => {
    const a = anim.partFrames[prev].frames[p];
    const angle = (1 - t) * (0.5 * prev + p) + t * (0.5 * f + p);
    return {
      origin: { x: a.origin.x + (b.origin.x - a.origin.x) * t, y: a.origin.y + (b.origin.y - a.origin.y) * t, z: a.origin.z + (b.origin.z - a.origin.z) * t },
      orientation: rotZ(angle),
    };
  });
}

afterEach(() => { setPoseBlend(true); });

describe('pose blend - AnimationPlayer.getPartTransforms between keyframes', () => {
  const anim = makeAnim(6);

  it('is on by default', () => {
    expect(poseBlendEnabled()).toBe(true);
  });

  it('phase 0 is exactly the previous keyframe, the midpoint is halfway, and it approaches the keyframe as phase -> 1', () => {
    expectPose(playerAt(anim, 3, 0).getPartTransforms(), anim.partFrames[2].frames);
    expectPose(playerAt(anim, 3, 0.5).getPartTransforms(), expected(anim, 2, 3, 0.5));
    expectPose(playerAt(anim, 3, 0.25).getPartTransforms(), expected(anim, 2, 3, 0.25));
    expectPose(playerAt(anim, 3, 0.999).getPartTransforms(), anim.partFrames[3].frames, 2);
    const near = playerAt(anim, 3, 0.999).getPartTransforms();
    expect(near[0].origin.x).toBeGreaterThan(anim.partFrames[2].frames[0].origin.x + 0.99 * (anim.partFrames[3].frames[0].origin.x - anim.partFrames[2].frames[0].origin.x));
  });

  it('several frames stepped in one tick: prev is still the frame immediately before f', () => {
    const pl = new AnimationPlayer();
    pl.play(anim, 0, -1, 1, 1, true);
    pl.update(4.5); // 0 -> 4.5 in one update
    expectPose(pl.getPartTransforms(), expected(anim, 3, 4, 0.5));
  });

  it('a negative framerate blends from f+1 (the keyframe before f in play direction)', () => {
    const pl = new AnimationPlayer();
    pl.play(anim, 0, -1, -1, 1, true); // starts on the last frame (5) at the top of its interval
    pl.update(1.5); // frame_number 5.9998 -> 4.4998: f = 4, interval fraction .4998 elapsed -> phase .5002
    expect(pl.currentFrameIndex).toBe(4);
    const phase = pl.stepPhase as number;
    expect(phase).toBeCloseTo(0.5, 3);
    expectPose(pl.getPartTransforms(), expected(anim, 5, 4, phase));
    // At the very top of a reverse interval the pose is the frame it just left (f + 1).
    const top = new AnimationPlayer();
    top.play(anim, 0, -1, -1, 1, true);
    top.update(1 + 1e-9);
    expect(top.currentFrameIndex).toBe(4);
    expectPose(top.getPartTransforms(), anim.partFrames[5].frames, 3); // the node starts at high + 1 - F_EPSILON, 0.0002 into frame 4's interval
  });

  it('framerate 0 (nothing stepping) returns the whole keyframe exactly', () => {
    const pl = new AnimationPlayer();
    pl.play(anim, 2, 4, 0, 1, true);
    expect(pl.stepPhase).toBeNull();
    pl.update(0.5);
    expect(pl.getPartTransforms()).toEqual(anim.partFrames[2].frames);
    // And nothing playing: the keyframe the stopped node holds.
    const done = new AnimationPlayer();
    done.play(anim, 0, -1, 1, 1, false);
    done.update(10);
    expect(done.isPlaying).toBe(false);
    expect(done.getPartTransforms()).toEqual(anim.partFrames[5].frames);
  });

  it('switch off reproduces the whole keyframe exactly (a fresh copy, as before the blend)', () => {
    setPoseBlend(false);
    const pl = playerAt(anim, 3, 0.6);
    const a = pl.getPartTransforms();
    expect(a).toEqual(anim.partFrames[3].frames);
    expect(a).not.toBe(anim.partFrames[3].frames);
    expect(pl.getPartTransforms()).not.toBe(a);
    expect(a[0]).toBe(anim.partFrames[3].frames[0]); // the dat's own Frames, untouched
    setPoseBlend(true);
    expect(pl.getPartTransforms()[0].origin.x).not.toBe(anim.partFrames[3].frames[0].origin.x);
  });

  it('a loop wrap blends from the node\'s last frame, not a frame outside it', () => {
    const pl = new AnimationPlayer();
    pl.play(anim, 0, -1, 1, 1, true);
    pl.update(6.25); // past frame 5: wraps onto frame 0 with the overshoot
    expect(pl.currentFrameIndex).toBe(0);
    expectPose(pl.getPartTransforms(), expected(anim, 5, 0, 0.25));
  });

  it('a node boundary blends from the pose last DRAWN, then from the node\'s own frames', () => {
    const other = makeAnim(5, 2, 100);
    const pl = new AnimationPlayer();
    pl.play(anim, 0, -1, 1, 1, true);
    pl.update(3.5);
    const drawn = copy(pl.getPartTransforms()); // frame 3 at 0.5: blend(2, 3, .5)
    expectPose(drawn, expected(anim, 2, 3, 0.5));
    pl.play(other, 0, -1, 1, 1, true);
    pl.update(0.25);
    // First frame of the new node: from what was last drawn to the node's frame 0.
    const mix = (a: Frame[], b: Frame[], t: number) => a.map((x, i) => x.origin.x + (b[i].origin.x - x.origin.x) * t);
    expect(pl.getPartTransforms().map((f) => f.origin.x)).toEqual(
      mix(drawn, other.partFrames[0].frames, 0.25).map((v) => expect.closeTo(v, 9)),
    );
    // One frame later the node blends from its own previous frame.
    pl.update(1);
    expect(pl.currentFrameIndex).toBe(1);
    expectPose(pl.getPartTransforms(), (() => {
      const e = other.partFrames[1].frames, s = other.partFrames[0].frames, t = 0.25;
      return e.map((b, i) => ({
        origin: { x: s[i].origin.x + (b.origin.x - s[i].origin.x) * t, y: s[i].origin.y + (b.origin.y - s[i].origin.y) * t, z: s[i].origin.z + (b.origin.z - s[i].origin.z) * t },
        orientation: rotZ((1 - t) * (0.5 * 0 + i + 100) + t * (0.5 * 1 + i + 100)),
      }));
    })());
  });

  it('two play() calls before a draw (a link then its cycle in one tick) keep the same start pose', () => {
    const pl = new AnimationPlayer();
    pl.play(anim, 0, -1, 1, 1, true);
    pl.update(2.5);
    const drawn = copy(pl.getPartTransforms());
    pl.play(makeAnim(3, 2, 50), 0, -1, 1, 1, true);
    pl.play(makeAnim(4, 2, 70), 0, -1, 1, 1, true);
    pl.update(0.5);
    const got = pl.getPartTransforms();
    const target = makeAnim(4, 2, 70).partFrames[0].frames;
    expect(got[0].origin.x).toBeCloseTo((drawn[0].origin.x + target[0].origin.x) / 2, 9);
  });

  it('a first-ever node (nothing drawn yet) shows its keyframe, with no blend from nothing', () => {
    const pl = new AnimationPlayer();
    pl.play(anim, 0, -1, 1, 1, true);
    pl.update(0.5);
    expect(pl.getPartTransforms()).toEqual(anim.partFrames[0].frames);
  });

  it('the shorter rotation path is taken (a negated quaternion is the same rotation)', () => {
    const a = makeAnim(2, 1);
    const q = rotZ(0.2);
    a.partFrames[0].frames[0].orientation = { w: 1, x: 0, y: 0, z: 0 };
    a.partFrames[1].frames[0].orientation = { w: -q.w, x: -q.x, y: -q.y, z: -q.z };
    const o = playerAt(a, 1, 0.5).getPartTransforms()[0].orientation;
    const s = Math.sign(o.w) || 1;
    expect(s * o.w).toBeCloseTo(Math.cos(0.05), 9);
    expect(s * o.z).toBeCloseTo(Math.sin(0.05), 9);
  });

  it('getKeyframeTransforms is the whole keyframe, a fresh array, whatever the blend does', () => {
    const pl = playerAt(anim, 3, 0.5);
    const k = pl.getKeyframeTransforms();
    expect(k).toEqual(anim.partFrames[3].frames);
    expect(pl.getKeyframeTransforms()).not.toBe(k);
    pl.getPartTransforms();
    expect(pl.getKeyframeTransforms()).toEqual(anim.partFrames[3].frames);
  });
});

/** A copy of `a` with one Both-direction hook on frame `frame`. */
function withHook(a: Animation, frame: number): Animation {
  const partFrames = a.partFrames.map((pf, k) => ({ frames: pf.frames, hooks: k === frame ? [{ direction: 0 }] : [] }));
  return { ...a, partFrames } as unknown as Animation;
}

describe('pose blend - the cache is invalidated by every state change', () => {
  const anim = makeAnim(6);

  /** Run `script` on a player twice, once with a hook that draws (a PhysicsScriptPlayer part lookup) and once without; the final poses must match. */
  function drawInHookMatchesPlain(script: (pl: AnimationPlayer, anim: Animation) => void): void {
    const run = (draws: boolean): Frame[] => {
      const a = withHook(makeAnim(8), 1);
      const pl = new AnimationPlayer();
      if (draws) pl.onHook(() => { pl.getPartTransforms(); });
      script(pl, a);
      return copy(pl.getPartTransforms());
    };
    expectPose(run(true), run(false));
  }

  it('a hook that draws mid-update (partOrMaterialize -> frameOf) does not leave a half-updated pose cached: a looping node', () => {
    drawInHookMatchesPlain((pl, a) => {
      pl.play(a, 0, -1, 1, 1, true);
      pl.update(0.5);
      pl.getPartTransforms();
      pl.update(3.1); // frame 0.5 -> 3.6; the frame-1 hook draws before the update's atEntry change lands
    });
  });

  it('... and a non-looping node that ends inside the same update does not stay frozen on the previous node\'s pose', () => {
    drawInHookMatchesPlain((pl, a) => {
      pl.play(makeAnim(8, 2, 100), 0, -1, 1, 1, true);
      pl.update(0.5);
      pl.getPartTransforms();
      pl.play(a, 0, -1, 1, 1, false);
      pl.update(20); // the hook on frame 1 draws, then the node ends and stops playing
      expect(pl.isPlaying).toBe(false);
    });
  });

  it('setSpeed re-derives the pose (the mirrored phase and previous frame)', () => {
    const pl = playerAt(anim, 3, 0.25);
    expectPose(copy(pl.getPartTransforms()), expected(anim, 2, 3, 0.25));
    pl.setSpeed(-1);
    // Same frame number 3.25 played backwards: 0.75 of the way through the interval, coming from frame 4.
    expect(pl.stepPhase).toBeCloseTo(0.75, 9);
    expectPose(pl.getPartTransforms(), expected(anim, 4, 3, 0.75));
  });

  it('pause shows the exact keyframe and resume the blend again', () => {
    const pl = playerAt(anim, 3, 0.25);
    expectPose(copy(pl.getPartTransforms()), expected(anim, 2, 3, 0.25));
    pl.pause();
    expect(pl.getPartTransforms()).toEqual(anim.partFrames[3].frames);
    pl.resume();
    expectPose(pl.getPartTransforms(), expected(anim, 2, 3, 0.25));
  });

  it('stop() then play() starts the new node on its first frame with no blend from the stopped node', () => {
    const other = makeAnim(5, 2, 100);
    const pl = playerAt(anim, 3, 0.5);
    pl.getPartTransforms();
    pl.stop();
    expect(pl.getPartTransforms()).toEqual([]);
    pl.play(other, 0, -1, 1, 1, true);
    pl.update(0.5);
    expect(pl.getPartTransforms()).toEqual(other.partFrames[0].frames);
  });
});

describe('pose blend - cost: no allocation after warm-up, one blend per pose change', () => {
  it('reuses one array and its Frames, blends once per change however many callers ask, and stays flat over 10000 ticks', () => {
    const anim = makeAnim(24, 34);
    const pl = new AnimationPlayer();
    pl.play(anim, 0, -1, 30, 1.45, true);
    pl.update(0.01);
    const first = pl.getPartTransforms();
    const frame0 = first[0], frameLast = first[33];
    const computes0 = poseBlendStats.computes;
    // Many callers in one tick (applyPartTransforms, an attachment's frameOf, ...): one blend.
    for (let i = 0; i < 5; i++) expect(pl.getPartTransforms()).toBe(first);
    expect(poseBlendStats.computes).toBe(computes0);
    // 10000 ticks at 144 Hz: the same array and Frame objects every time, one blend per tick, every part once.
    const parts0 = poseBlendStats.partsBlended;
    let blended = 0;
    for (let i = 0; i < 10000; i++) {
      pl.update(1 / 144);
      const got = pl.getPartTransforms();
      expect(got).toBe(first);
      expect(got[0]).toBe(frame0);
      expect(got[33]).toBe(frameLast);
      pl.getPartTransforms();
      blended++;
    }
    expect(poseBlendStats.computes - computes0).toBe(blended);
    // Parts blended: 34 per tick except the ticks sitting exactly on a keyframe (phase 0 copies).
    expect(poseBlendStats.partsBlended - parts0).toBeLessThanOrEqual(blended * 34);
    expect(poseBlendStats.partsBlended - parts0).toBeGreaterThan(blended * 34 * 0.9);
  });
});

/**
 * The foot-lock tests: the human run cycle on the real motion table, driven the way main.ts drives the local player.
 */
interface RunRow {
  /** Forward distance of the SIMULATED body (what retail draws) and of the DRAWN body (StepSmoother), metres. */
  simAlong: number;
  drawAlong: number;
  /** Retail keyframe index and the nodeEpoch (a new node starts a new interval). */
  frame: number;
  epoch: number;
  /** Per part: forward (AC +y) origin of the DRAWN pose and of the retail keyframe pose. */
  drawnY: number[];
  keyY: number[];
}

function driveRun(portal: ReturnType<typeof openDat>, hz: number, runRate: number, seconds: number): RunRow[] {
  const mm = new MotionManager(portal);
  mm.loadMotionTable(HUMAN);
  mm.setDefaultStance(1);
  const anim = new CharacterAnimController(mm);
  anim.runRate = runRate;
  const cam = new CameraController(new THREE.PerspectiveCamera());
  cam.runRate = runRate;
  cam.sequenceStep = (dt, st) => localSequenceStep({ motionManager: mm, update: (d, m) => mm.update(d, m) }, dt, st);
  const smoother = new StepSmoother();
  const player = mm.animationPlayer;
  cam.handleKeyDown('KeyW');
  const sim = new THREE.Vector3();
  const rows: RunRow[] = [];
  const dt = 1 / hz;
  for (let i = 0; i < Math.round(hz * seconds); i++) {
    const before = sim.clone();
    const prevCam = cam.camera.position.clone();
    cam.update(dt);
    sim.x += cam.camera.position.x - prevCam.x;
    sim.z += cam.camera.position.z - prevCam.z;
    const lag = updateLocalStepLag(smoother, {
      steps: player.takeSteps(), phase: player.stepPhase, epoch: player.nodeEpoch, sequenceDriven: true,
      before: { x: before.x, y: 0, z: before.z }, after: { x: sim.x, y: 0, z: sim.z }, dt,
    });
    anim.update(dt, cam);
    // The player runs along -z (forward = AC +y in the object's own frame); heading never changes in this run.
    rows.push({
      simAlong: -sim.z, drawAlong: -(sim.z - lag.z), frame: player.currentFrameIndex, epoch: player.nodeEpoch,
      drawnY: mm.getPartTransforms().map((f) => f.origin.y), keyY: mm.getKeyframeTransforms().map((f) => f.origin.y),
    });
  }
  return rows;
}

/**
 * How far a part's DRAWN world position strays from where retail has it, over the keyframe intervals in
 * which retail holds it still (its world position equals the previous keyframe's: the planted foot).
 * World forward = body forward + the part's forward origin (object space; the heading is constant).
 */
function plantedFootDrift(rows: RunRow[], part: number, fromRow: number): { intervals: number; maxDrift: number; maxSnap: number } {
  let intervals = 0, maxDrift = 0, maxSnap = 0;
  let prevRetail: number | null = null; // retail world position of the previous interval's keyframe
  let curKey = '';
  let retail = 0;
  let prevDrawn = NaN, inPlanted = false;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const key = `${r.epoch}:${r.frame}`;
    if (key !== curKey) {
      if (curKey !== '') prevRetail = retail;
      curKey = key;
      retail = r.simAlong + r.keyY[part];
      inPlanted = false;
      if (prevRetail !== null && Math.abs(retail - prevRetail) < 0.004) { inPlanted = true; if (i >= fromRow) intervals++; }
    }
    const drawn = r.drawAlong + r.drawnY[part];
    if (i >= fromRow && inPlanted) {
      maxDrift = Math.max(maxDrift, Math.abs(drawn - retail));
      // The frame-to-frame snap: the planted foot should not move in the world at all.
      if (!Number.isNaN(prevDrawn)) maxSnap = Math.max(maxSnap, Math.abs(drawn - prevDrawn));
    }
    prevDrawn = inPlanted ? drawn : NaN;
  }
  return { intervals, maxDrift, maxSnap };
}

describe.skipIf(!HAVE_DAT)('pose blend - the planted foot of the human run cycle (0x09000001, RunForward)', () => {
  let portal: ReturnType<typeof openDat>;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });
  // Parts 4 and 8 are the feet (the lowest parts: z about 0 in the run frames).
  const FEET = [4, 8];

  for (const hz of [144, 60]) {
    it(`at ${hz} Hz the planted foot drifts far less with the blend on than off`, () => {
      const res: Record<string, { intervals: number; maxDrift: number; maxSnap: number }> = {};
      for (const on of [false, true]) {
        setPoseBlend(on);
        const rows = driveRun(portal, hz, 1.5, 4);
        const from = Math.round(hz * 1.5); // past the start-up link
        for (const foot of FEET) res[`${on ? 'on' : 'off'}${foot}`] = plantedFootDrift(rows, foot, from);
      }
      if (process.env.POSE_BLEND_REPORT) console.log(`pose blend ${hz} Hz`, JSON.stringify(res));
      for (const foot of FEET) {
        const off = res[`off${foot}`], on = res[`on${foot}`];
        expect(off.intervals).toBeGreaterThanOrEqual(4); // the cycle does plant a foot: this measures something
        expect(on.intervals).toBe(off.intervals);
        // Off: the foot glides with the drawn body for up to one step (0.1333 m/frame at 45 fps) and snaps back.
        expect(off.maxDrift).toBeGreaterThan(0.08);
        // On: pose and body move together.
        expect(on.maxDrift).toBeLessThan(0.02);
        expect(on.maxDrift).toBeLessThan(off.maxDrift / 5);
        expect(on.maxSnap).toBeLessThan(off.maxSnap / 5);
      }
    });
  }

  it('the blended pose never shows a frame the body has not reached: at each render frame it lies between the previous and current keyframe', () => {
    setPoseBlend(true);
    const rows = driveRun(portal, 144, 1.5, 3);
    // Within a keyframe interval a part's drawn forward origin moves monotonically from the previous keyframe's toward this one's.
    let checked = 0;
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1], b = rows[i];
      if (a.epoch !== b.epoch || a.frame !== b.frame || a.drawnY.length === 0) continue;
      const d0 = b.drawnY[4] - a.drawnY[4];
      const toward = b.keyY[4] - a.drawnY[4];
      if (Math.abs(toward) > 1e-6) expect(d0 * toward).toBeGreaterThanOrEqual(-1e-9);
      checked++;
    }
    expect(checked).toBeGreaterThan(100);
  });
});
