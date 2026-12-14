/**
 * @ac/acgl2 default-animation statics (A4.3), no dats: hand-built models and a hand-built Animation.
 *
 * What is compared with what: every expected pose in this file comes from the THREE.JS path (the renderer's old `StaticAnimationDriver` over `part_N` Object3Ds, read
 * back as position and quaternion, composed with three's `Matrix4.compose`), never from acgl2. C3-z deleted that driver, so the poses are the ones it gave, recorded at
 * origin/acgl2 f4c56d02 into tests/fixtures/acgl2-static-anim-handbuilt-golden.json (ENTRY x each part's local matrix, per step, for the four clocks below; the test
 * asserts its own clocks equal the recorded ones, so a drifted clock cannot pass against a stale pose).
 * The real-dat version of the same comparison, against frames recorded from three by tools/record-static-anim-golden.ts, is
 * tests/verify-acgl2-static-anim-dat.ts. The pacing table below is hand-derived from `CPhysicsObj::animate_static_object @ 00513df0` (the gate
 * order is in StaticAnimations.ts's header), not from the code under test.
 *
 * TransparentPart (C3-z): the part-translucency pulse of a held static is compared with tests/fixtures/acgl2-part-translucency-ramp-golden.json, the value the three.js
 * `PhysicsScriptPlayer`'s ramp held `elapsed` seconds after the hook fired, recorded at f4c56d02 by a scratch script (its description is the fixture's `source`).
 *
 * Mutation proofs (each run in a `cp -a` copy, restored by copy, and killed by the test named): `.step(dt)` replaced by `.pose()` (the golden steps);
 * the `setObjectPose` call in `update` removed (the pose-write test); a `drawnLastFrameOf` gate added to `update` (the undrawn test); the quantum test
 * `dt < quantum` removed (the pacing table); `staticStepAllowed` removed (the HUGE_QUANTUM row).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { AnimationHookType, type AnimationHook } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import { MIN_QUANTUM, PIPE_MESH_OPAQUE, StaticAnimations, animationNeedsHost, type ObjectRec } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, blockId, frame, makeRec, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { StaticDefaultAnimation } from '../packages/world-geom/src/staticAnimation.js';
import { acFrameMatrix, mul4Into } from '../packages/world-geom/src/acFrame.js';
import { allocPerFrame, describeAlloc, positiveControl, CONTROL_MIN_BYTES_PER_FRAME } from './_harness/allocProbe.ts';
import { syntheticAnim } from './_harness/worldGeomStaticAnimGrids.ts';

const PARTS = 3;
const SCALES = [{ x: 1.5, y: 0.5, z: 2 }, null, { x: 0.8, y: 0.8, z: 0.8 }];
/** The entry: a turn about Y (0.7 rad) and a place inside block (0, 0); a column-major matrix, scale 1 (what three's `Matrix4.compose` gave). */
const ENTRY = { elements: ((): number[] => {
  const c = Math.cos(0.7), sn = Math.sin(0.7);
  return [c, 0, -sn, 0, 0, 1, 0, 0, sn, 0, c, 0, 50.5, 3.25, 80.75, 1];
})() };
const RAMP_GOLD = JSON.parse(readFileSync(new URL('./fixtures/acgl2-part-translucency-ramp-golden.json', import.meta.url), 'utf8')) as { elapsed: number[]; ramps: Array<{ from: number; to: number; time: number; values: number[] }> };
const GOLD = JSON.parse(readFileSync(new URL('./fixtures/acgl2-static-anim-handbuilt-golden.json', import.meta.url), 'utf8')) as Record<string, { dts: number[]; poses: number[][][] }>;

/** syntheticAnim without hooks. */
function plainAnim(parts: number, n: number): Animation {
  const a = syntheticAnim(parts, n);
  for (const f of a.partFrames) f.hooks = [];
  return a;
}

function build(r: Rig, n = PARTS): ObjectRec {
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 });
  const chain = addChain(r, [mesh]);
  return makeRec(0x02000001, Array.from({ length: n }, () => chain), { scales: SCALES.slice(0, n) });
}

/** What three held for the object after `dts` steps of its driver (recorded): each part's world matrix per step. The clock must be the recorded one. */
function threePoses(key: string, dts: number[]): Float64Array[][] {
  expect(dts, `the clock of '${key}' is the recorded one`).toEqual(GOLD[key].dts);
  return GOLD[key].poses.map((step) => step.map((m) => Float64Array.from(m)));
}

function expectWorld(r: Rig, h: number, expected: Float64Array[], where: string): void {
  const got = new Float64Array(16);
  for (let k = 0; k < expected.length; k++) {
    expect(r.w.dyn!.partWorldInto(h, k, got), `${where}: part ${k} is posed`).toBe(true);
    for (let c = 0; c < 16; c++) expect(Math.abs(got[c] - expected[k][c]), `${where}: part ${k} element ${c}: ${got[c]} vs ${expected[k][c]}`).toBeLessThan(1e-9);
  }
}

function held(r: Rig, anim: Animation, minQuantum: number | undefined, extra: { setup?: number } = {}): { sa: StaticAnimations; h: number } {
  r.w.addBlock(blockId(0, 0));
  const sa = new StaticAnimations(r.w.dyn!, () => anim, minQuantum);
  expect(sa.tryAdd(0, extra.setup ?? 0x02000001, anim.id, build(r), ENTRY.elements)).toBe(true);
  return { sa, h: sa.handleAt(0) };
}

describe('static animations: acgl2 against the three.js driver (live)', () => {
  it('every frame, with the three.js driver\'s every-frame stepping (minQuantum 0): the part poses are three\'s, over a varied clock', () => {
    const r = rig();
    const anim = plainAnim(PARTS, 14);
    const { sa, h } = held(r, anim, 0);
    // A clock of uneven quanta (60 Hz to 5 Hz), 80 steps: the loop wraps (14 frames) several times.
    const times: number[] = [0];
    for (let k = 1; k <= 80; k++) times.push(times[k - 1] + [0.0161, 0.0333, 0.2, 0.0713, 0.0161][k % 5]);
    const dts = times.slice(1).map((t, k) => t - times[k]);
    const want = threePoses('varied', dts);
    sa.update(times[0]); // the clock starts
    expectWorld(r, h, want[0], 'build pose');
    let moved = 0;
    for (let k = 1; k < times.length; k++) {
      sa.update(times[k]);
      expectWorld(r, h, want[k], `step ${k}`);
      if (want[k][0].some((v, c) => Math.abs(v - want[k - 1][0][c]) > 1e-6)) moved++;
    }
    expect(moved, 'the animation really moves (a never-stepping layer would pass a still scene)').toBeGreaterThan(40);
    expect(sa.stats.stepped).toBe(80);
  });

  it('retail pacing: the pose follows three at the instants a quantum (1/30 s) has passed, and holds between them', () => {
    const r = rig();
    const anim = plainAnim(PARTS, 14);
    const { sa, h } = held(r, anim, undefined);
    expect(sa.minQuantum).toBe(MIN_QUANTUM);
    // 0.0161 s frames: 0.0322 < 1/30 at the second, 0.0483 >= 1/30 at the third, so (hand-derived) a step on every third update.
    const DT = 0.0161, N = 60;
    const times: number[] = [0];
    for (let k = 1; k <= N; k++) times.push(k * DT);
    const want = threePoses('pacing', times.slice(1).map((t, k) => t - times[k]));
    sa.update(times[0]);
    for (let k = 1; k <= N; k++) {
      sa.update(times[k]);
      expectWorld(r, h, want[3 * Math.floor(k / 3)], `update ${k}: the last quantum boundary is ${3 * Math.floor(k / 3)}`);
    }
    expect(sa.stats.stepped).toBe(N / 3);
    expect(sa.stats.paced).toBe(N - N / 3);
  });

  it('the gate of animate_static_object @ 00513df0, row by row (hand-derived expected steps)', () => {
    const r = rig();
    const anim = plainAnim(PARTS, 14);
    const { sa, h } = held(r, anim, undefined);
    // The expected counters after each update are written next to it (hand-derived from the gate's order).
    const t0 = 10;
    sa.update(t0);
    expect(sa.stats).toMatchObject({ stepped: 0, paced: 0, resets: 0 });
    sa.update(t0 + 0.0001); // dt 0.0001 <= F_EPSILON: update_time = now, no step
    expect(sa.stats).toMatchObject({ stepped: 0, paced: 0, resets: 1 });
    sa.update(t0 + 0.0001 + 0.02); // dt 0.02 < 1/30: held, update_time stays t0 + 0.0001
    expect(sa.stats).toMatchObject({ stepped: 0, paced: 1, resets: 1 });
    sa.update(t0 + 0.0001 + 0.034); // dt 0.034 >= 1/30 since t0 + 0.0001: STEP with 0.034 (the 0.02 accumulated, not lost)
    expect(sa.stats).toMatchObject({ stepped: 1, paced: 1, resets: 1 });
    const dt1 = (t0 + 0.0001 + 0.034) - (t0 + 0.0001);
    sa.update(t0 + 0.0001 + 0.034 + 2.5); // dt 2.5 > HUGE_QUANTUM: update_time = now, NO step
    expect(sa.stats).toMatchObject({ stepped: 1, paced: 1, resets: 2 });
    sa.update(t0 + 0.0001 + 0.034 + 2.5 + 0.04); // dt 0.04: a normal step again, the 2.5 s gap is gone
    expect(sa.stats).toMatchObject({ stepped: 2, paced: 1, resets: 2 });
    const dt2 = (t0 + 0.0001 + 0.034 + 2.5 + 0.04) - (t0 + 0.0001 + 0.034 + 2.5);
    const want = threePoses('gate', [dt1, dt2]);
    expectWorld(r, h, want[2], 'after the two real steps');
  });

  it('a static that is NOT drawn still advances (retail walks every static each quantum: no view, distance or degrade gate)', () => {
    const r = rig();
    const anim = plainAnim(PARTS, 14);
    const { sa, h } = held(r, anim, 0);
    const dts: number[] = [];
    for (let k = 0; k < 40; k++) dts.push(0.0333);
    const want = threePoses('undrawn', dts);
    // The camera looks away: nothing of the object is in the view for the whole run.
    const away = frame([60, 5, 400]); // the object (z about 80) is behind this camera (it looks toward +z)
    let t = 0;
    sa.update(t);
    for (let k = 0; k < 40; k++) {
      t += 0.0333;
      sa.update(t);
      r.w.cull(away);
      expect(r.w.dyn!.drawnLastFrameOf(h), `frame ${k}: not drawn`).toBe(false);
    }
    expectWorld(r, h, want[40], 'after 40 undrawn quanta');
    // ... and when the view turns to it, it draws at that pose.
    r.w.cull(frame([60, 5, -30]));
    expect(r.w.dyn!.drawnLastFrameOf(h)).toBe(true);
    expect(r.w.opaqueCount).toBeGreaterThan(0);
  });

  it('a drawn static is picked and marked drawn like any band object, and moves its filing with its parts', () => {
    const r = rig();
    const anim = plainAnim(PARTS, 14);
    const { sa, h } = held(r, anim, 0);
    sa.update(0);
    r.w.cull(frame([60, 5, -30]));
    expect(r.w.dyn!.drawnLastFrameOf(h)).toBe(true);
    const rows = { first: 0, count: 0 };
    expect(r.w.dyn!.rowsOf(h, rows)).toBe(true);
    expect(rows.count).toBe(PARTS);
    const first = new Float64Array(16), later = new Float64Array(16);
    expect(r.w.dyn!.partWorldInto(h, 0, first)).toBe(true);
    let t = 0;
    for (let k = 0; k < 20; k++) { t += 0.0333; sa.update(t); }
    r.w.cull(frame([60, 5, -30]));
    expect(r.w.dyn!.partWorldInto(h, 0, later)).toBe(true);
    expect(first.some((v, c) => Math.abs(v - later[c]) > 1e-6), 'the part moved').toBe(true);
    expect(r.w.dyn!.drawnLastFrameOf(h)).toBe(true);
    expect(r.w.opaqueCount).toBeGreaterThan(0);
  });
});

describe('static animations: which statics are held', () => {
  it('an animation with a hook that restyles the object stays on three (TextureVelocity), one with only a sound or a SetOmega does not', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const omega = plainAnim(PARTS, 14);
    omega.partFrames[0].hooks = [{ hookType: AnimationHookType.TextureVelocity, direction: 0, uSpeed: 1, vSpeed: 0 } as unknown as AnimationHook];
    const sound = plainAnim(PARTS, 14);
    sound.partFrames[1].hooks = [{ hookType: 1, direction: 0 } as unknown as AnimationHook];
    expect(animationNeedsHost(omega)).toBe(true);
    expect(animationNeedsHost(sound)).toBe(false);
    const spin = plainAnim(PARTS, 14);
    spin.partFrames[0].hooks = [{ hookType: AnimationHookType.SetOmega, direction: 0, axis: { x: 0, y: 0, z: 0.5 } } as unknown as AnimationHook];
    expect(animationNeedsHost(spin), 'SetOmega is applied by the layer itself').toBe(false);
    const sa = new StaticAnimations(r.w.dyn!, (id) => (id === 1 ? omega : id === 2 ? sound : null), 0);
    expect(sa.tryAdd(0, 0x02000001, 1, build(r), ENTRY.elements)).toBe(false);
    expect(sa.stats.needsHost).toBe(1);
    expect(r.w.dyn!.stats.objects).toBe(0);
    expect(sa.tryAdd(0, 0x02000001, 2, build(r), ENTRY.elements)).toBe(true);
    expect(sa.tryAdd(0, 0x02000001, 3, build(r), ENTRY.elements), 'an unreadable animation').toBe(false);
    expect(sa.stats.noAnimation).toBe(1);
    const empty = plainAnim(PARTS, 14); empty.numFrames = 0; empty.partFrames = [];
    expect(new StaticAnimations(r.w.dyn!, () => empty, 0).tryAdd(0, 0x02000001, 4, build(r), ENTRY.elements), 'an empty animation').toBe(false);
  });

  it('a full band refuses (counted) and leaves nothing half-held; removeSlot frees only that block\'s statics', () => {
    const r = rig({ dynamicParts: 8 });
    r.w.addBlock(blockId(0, 0));
    const anim = plainAnim(PARTS, 14);
    const sa = new StaticAnimations(r.w.dyn!, () => anim, 0);
    expect(sa.tryAdd(1, 0x02000001, 1, build(r), ENTRY.elements)).toBe(true);
    expect(sa.tryAdd(1, 0x02000001, 1, build(r), ENTRY.elements)).toBe(true);
    expect(sa.tryAdd(2, 0x02000002, 1, build(r), ENTRY.elements)).toBe(false); // 9 > 8 rows
    expect(sa.stats).toMatchObject({ held: 2, refused: 1 });
    expect(r.w.dyn!.stats.bandUsed).toBe(6);
    const v = sa.version;
    sa.removeSlot(3); // not held for slot 3: nothing happens
    expect(sa.version).toBe(v);
    sa.removeSlot(1);
    expect(sa.stats.held).toBe(0);
    expect(r.w.dyn!.stats.bandUsed).toBe(0);
    expect(r.w.dyn!.stats.objects).toBe(0);
    expect(sa.version).toBeGreaterThan(v);
    expect(sa.tryAdd(2, 0x02000002, 1, build(r), ENTRY.elements)).toBe(true); // the freed band is reusable
  });

  it('holds() answers by Setup and position (what the host\'s hide rule asks), and not for another Setup or place', () => {
    const r = rig();
    const anim = plainAnim(PARTS, 14);
    const { sa } = held(r, anim, 0, { setup: 0x02000abc });
    const e = ENTRY.elements;
    expect(sa.holds(0x02000abc, e[12], e[13], e[14])).toBe(true);
    expect(sa.holds(0x02000abc, e[12] + 0.00005, e[13], e[14])).toBe(true);
    expect(sa.holds(0x02000abd, e[12], e[13], e[14])).toBe(false);
    expect(sa.holds(0x02000abc, e[12] + 1, e[13], e[14])).toBe(false);
  });
});

/** `Frame::grotate @ 005357a0`, from the decompiled arithmetic, in AC space (Z up; quaternion x y z w): q' = fq * q, fq = (sin(h) o / |o|, cos h), h = |o| / 2; nothing under F_EPSILON. */
function grotate(q: number[], o: { x: number; y: number; z: number }): number[] {
  const len = Math.hypot(o.x, o.y, o.z);
  if (!(len * len >= 0.0002 * 0.0002)) return q;
  const s = Math.sin(len / 2) / len, fx = s * o.x, fy = s * o.y, fz = s * o.z, fw = Math.cos(len / 2);
  const [qx, qy, qz, qw] = q;
  return [fw * qx + fx * qw + fy * qz - fz * qy, fw * qy + fy * qw + fz * qx - fx * qz, fw * qz + fz * qw + fx * qy - fy * qx, fw * qw - fx * qx - fy * qy - fz * qz];
}

describe('static animations: SetOmega spin (Frame::grotate per step, retail)', () => {
  /** An animation with one SetOmega hook on frame 0 (fires when the loop leaves it) and the given axis later on frame 5. */
  function spinAnim(first: { x: number; y: number; z: number }, later?: { x: number; y: number; z: number }): Animation {
    const a = plainAnim(PARTS, 14);
    const hook = (axis: { x: number; y: number; z: number }) => [{ hookType: AnimationHookType.SetOmega, direction: 0, axis } as unknown as AnimationHook];
    a.partFrames[0].hooks = hook(first);
    if (later) a.partFrames[5].hooks = hook(later);
    return a;
  }
  const origin = { x: 20, y: 30, z: 4 };
  const q0 = [0.1, -0.2, 0.3, Math.sqrt(1 - 0.01 - 0.04 - 0.09)];
  const entryAc = (q: number[]): Float64Array => acFrameMatrix(origin, { x: q[0], y: q[1], z: q[2], w: q[3] });

  function run(anim: Animation, steps: number, dtSec: number): { sa: StaticAnimations; r: Rig; mats: Float64Array[] } {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const sa = new StaticAnimations(r.w.dyn!, () => anim, 0);
    expect(sa.tryAdd(0, 0x02000001, 1, build(r), entryAc(q0))).toBe(true);
    const mats: Float64Array[] = [];
    sa.update(0);
    for (let j = 1; j <= steps; j++) {
      sa.update(j * dtSec);
      const m = new Float64Array(16);
      expect(r.w.dyn!.partWorldInto(sa.handleAt(0), 0, m)).toBe(true);
      mats.push(m);
    }
    return { sa, r, mats };
  }

  /** Part 0's frame after each of `steps` steps of `dtSec` (the hookless twin of the animation: the shared stepper, proven against three elsewhere). */
  function partFrames(steps: number, dtSec: number): Float64Array[] {
    const sda = new StaticDefaultAnimation(plainAnim(PARTS, 14));
    const out: Float64Array[] = [];
    for (let j = 1; j <= steps; j++) { const f = sda.step(dtSec)[0]; out.push(acFrameMatrix(f.origin, f.orientation, SCALES[0])); }
    return out;
  }

  for (const dtSec of [0.1, 0.5, 1]) {
    it(`turns the object by |omega| per STEP about the AC axis (x, y and z all used), from the step after the hook fired, whatever the quantum (${dtSec} s); the decompiled arithmetic is the expectation`, () => {
      const omega = { x: 0.03, y: -0.02, z: 0.05 };
      const { mats, sa } = run(spinAnim(omega), 8, dtSec);
      const parts = partFrames(8, dtSec);
      for (let j = 1; j <= 8; j++) {
        let q = q0; for (let i = 0; i < j - 1; i++) q = grotate(q, omega);
        const want = mul4Into(new Float64Array(16), entryAc(q), parts[j - 1]);
        for (let c = 0; c < 16; c++) expect(Math.abs(mats[j - 1][c] - want[c]), `step ${j} element ${c}`).toBeLessThan(1e-9);
      }
      expect(sa.stats.spun).toBe(7);
    });
  }

  it('a zero axis stops the spin, a later axis replaces it, and a vector under F_EPSILON turns nothing', () => {
    const w1 = { x: 0, y: 0, z: 0.05 };
    // 0.05 s a step = exactly 1.5 frames at 30 fps (binary-exact, no rounding at a frame edge): step 1 leaves frame 0 (the w1 hook fires), so
    // steps 2, 3 and 4 spin (the spin runs before a step's hooks); step 4 reaches frame 6.0 and so also leaves frame 5 (the zero axis fires),
    // so steps 5..8 do not. Exactly three spins (the loop wraps at step 10 and re-fires the frame-0 hook, hence 8 steps here).
    const { sa } = run(spinAnim(w1, { x: 0, y: 0, z: 0 }), 8, 0.05);
    expect(sa.stats.spun, 'exactly the three spins of steps 2, 3 and 4').toBe(3);
    const tiny = run(spinAnim({ x: 0.0001, y: 0, z: 0 }), 6, 0.1);
    expect(tiny.sa.stats.spun, 'under F_EPSILON: grotate does nothing').toBe(0);
  });

  it('a clock jump past HUGE_QUANTUM does not spin', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const sa = new StaticAnimations(r.w.dyn!, () => spinAnim({ x: 0, y: 0, z: 0.05 }), 0);
    expect(sa.tryAdd(0, 0x02000001, 1, build(r), entryAc(q0))).toBe(true);
    sa.update(0); sa.update(0.1); sa.update(0.2); // hook fires in the first of these; one spin so far
    const before = sa.stats.spun;
    sa.update(5); // 4.8 s later
    expect(sa.stats.spun).toBe(before);
  });
});

describe('static animations: allocation', () => {
  it('update + cull over 12 looping statics allocates nothing once warm, and neither does the shared stepper alone (positive control in the same test)', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const anim = plainAnim(PARTS, 14);
    const sa = new StaticAnimations(r.w.dyn!, () => anim, 0);
    for (let k = 0; k < 12; k++) {
      const c = Math.cos(k * 0.4), sn = Math.sin(k * 0.4);
      const m = [c, 0, -sn, 0, 0, 1, 0, 0, sn, 0, c, 0, 20 + k * 9, 3, 60 + (k % 4) * 8, 1]; // a turn about Y and a place
      expect(sa.tryAdd(0, 0x02000001, 1, build(r), m)).toBe(true);
    }
    const f = frame([60, 5, -30]);
    // The clock is a typed-array element (a captured `let` holding a double allocates 16 B a store: README "Allocation rules").
    const clock = new Float64Array(1);
    const step = (): void => { clock[0] += 0.0161; sa.update(clock[0]); r.w.cull(f); };
    r.fake.setQuiet(true);
    for (let i = 0; i < 100; i++) step();
    const res = allocPerFrame(step, { frames: 2000 });
    // The same twelve steps through the shared stepper alone (what `update` calls and nothing else). Before the quantum and the blend phase
    // crossed as typed-array elements (AnimationPlayer.updateFrom, computePhase, slerpIntoBuf) this read 16 B a step.
    const bare = Array.from({ length: 12 }, () => new StaticDefaultAnimation(anim));
    const dt = new Float64Array(1);
    const stepper = (): void => { dt[0] = 0.0161; for (let k = 0; k < 12; k++) bare[k].stepFrom(dt, 0); };
    for (let i = 0; i < 100; i++) stepper();
    const floor = allocPerFrame(stepper, { frames: 2000 });
    expect(res.bytesPerFrame, `${describeAlloc(res)} vs the stepper alone: ${describeAlloc(floor)}`).toBeLessThan(res.noiseFloor + 1);
    expect(floor.bytesPerFrame, `the stepper alone: ${describeAlloc(floor)}`).toBeLessThan(floor.noiseFloor + 1);
    const control = positiveControl();
    expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    // the loop really stepped and really drew
    expect(sa.stats.stepped).toBeGreaterThan(1000);
    expect(r.w.dyn!.drawnLastFrameOf(sa.handleAt(0))).toBe(true);
  });
});

describe('static animations: the TransparentPart pulse (C3-z, parity with the three.js script player\'s ramp)', () => {
  /** A long animation (200 frames, 6.7 s: no loop in the test's span) whose frame 0 carries one TransparentPart hook on part `part`. A hook fires when the animation LEAVES its frame (AnimationPlayer: every whole frame left, CSequence::execute_hooks), so this one fires in the first step. */
  function pulseAnim(part: number, from: number, to: number, time: number): Animation {
    const a = plainAnim(PARTS, 200);
    a.partFrames[0].hooks = [{ hookType: AnimationHookType.TransparentPart, direction: 0, part, start: from, end: to, time } as unknown as AnimationHook];
    return a;
  }
  /** The first step (dt 0.04 s = 1.2 frames) leaves frame 0 and fires the hook: the ramp is created at the clock 0.04. */
  const FIRED_AT = 0.04;

  it('a TransparentPart animation is held (it no longer stays on a host), and only the named part moves', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const anim = pulseAnim(1, 0, 1, 2);
    expect(animationNeedsHost(anim)).toBe(false);
    const sa = new StaticAnimations(r.w.dyn!, () => anim, 0);
    expect(sa.tryAdd(0, 0x02000001, anim.id, build(r), ENTRY.elements)).toBe(true);
    expect(sa.stats.needsHost).toBe(0);
    expect(sa.holds(0x02000001, ENTRY.elements[12], ENTRY.elements[13], ENTRY.elements[14])).toBe(true);
    const h = sa.handleAt(0);
    sa.update(0); sa.update(FIRED_AT); sa.update(FIRED_AT + 1);
    expect(r.w.dyn!.partTranslucencyOf(h, 1)).toBeCloseTo(0.5, 5);
    expect(r.w.dyn!.partTranslucencyOf(h, 0)).toBe(0);
    expect(r.w.dyn!.partTranslucencyOf(h, 2)).toBe(0);
  });

  it('every recorded ramp: the value `elapsed` seconds after the hook fired is the one the three.js script player held (every-frame stepping)', () => {
    for (const ramp of RAMP_GOLD.ramps) {
      const r = rig();
      const anim = pulseAnim(1, ramp.from, ramp.to, ramp.time);
      const { sa, h } = held(r, anim, 0);
      sa.update(0);
      sa.update(FIRED_AT);
      let at = FIRED_AT;
      RAMP_GOLD.elapsed.forEach((e, i) => {
        if (e > 0) { at = FIRED_AT + e; sa.update(at); }
        const got = r.w.dyn!.partTranslucencyOf(h, 1);
        expect(Math.abs(got - ramp.values[i]), `ramp ${ramp.from} -> ${ramp.to} over ${ramp.time} s, ${e} s after the hook: ${got} vs the recorded ${ramp.values[i]}`).toBeLessThan(2e-6);
      });
    }
  });

  it('retail pacing: a ramp moves on every frame (process_hooks is not gated by the animation quantum), not only on the animation steps', () => {
    const r = rig();
    const anim = pulseAnim(1, 0, 1, 2);
    const { sa, h } = held(r, anim, undefined);
    sa.update(0);
    sa.update(FIRED_AT); // 0.04 s: a quantum has passed (1/30), the hook fires
    const stepped = sa.stats.stepped;
    sa.update(FIRED_AT + 0.01); // 0.01 s later: paced out (no step) but the ramp moves
    expect(sa.stats.stepped, 'no animation step in this frame').toBe(stepped);
    expect(r.w.dyn!.partTranslucencyOf(h, 1)).toBeCloseTo(0.01 / 2, 5);
    sa.update(FIRED_AT + 0.03); // 0.03 s since the step: still under 1/30 s
    expect(sa.stats.stepped, 'still paced out').toBe(stepped);
    expect(r.w.dyn!.partTranslucencyOf(h, 1)).toBeCloseTo(0.03 / 2, 5);
  });

  it('dropping a held static moves the last one into its place with ITS ramp: the survivor keeps pulsing on its own handle', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const a1 = pulseAnim(1, 0, 1, 2), a2 = pulseAnim(2, 1, 0, 2);
    const sa = new StaticAnimations(r.w.dyn!, (id) => (id === 1 ? a1 : a2), 0);
    expect(sa.tryAdd(0, 0x02000001, 1, build(r), ENTRY.elements)).toBe(true);
    expect(sa.tryAdd(1, 0x02000001, 2, build(r), ENTRY.elements)).toBe(true);
    const h2 = sa.handleAt(1);
    sa.update(0); sa.update(FIRED_AT);
    sa.removeSlot(0); // swap-remove: the second becomes the first
    expect(sa.handleAt(0)).toBe(h2);
    sa.update(FIRED_AT + 1);
    expect(r.w.dyn!.partTranslucencyOf(h2, 2), 'part 2: 1 -> 0 over 2 s, one second in').toBeCloseTo(0.5, 5);
    expect(r.w.dyn!.partTranslucencyOf(h2, 1), 'the dropped static\'s ramp did not travel').toBe(0);
  });

  it('a ramp that ends leaves its end value and is forgotten (a second hook starts a new one from its own start)', () => {
    const r = rig();
    const a = plainAnim(PARTS, 200);
    a.partFrames[0].hooks = [{ hookType: AnimationHookType.TransparentPart, direction: 0, part: 1, start: 0, end: 1, time: 0.5 } as unknown as AnimationHook];
    a.partFrames[60].hooks = [{ hookType: AnimationHookType.TransparentPart, direction: 0, part: 1, start: 1, end: 0, time: 0.5 } as unknown as AnimationHook];
    const { sa, h } = held(r, a, 0);
    sa.update(0); sa.update(FIRED_AT);
    sa.update(FIRED_AT + 0.6);
    expect(r.w.dyn!.partTranslucencyOf(h, 1)).toBe(1);
    sa.update(1.9); // position 57; frame 60 is left at 61 / 30 = 2.03 s
    expect(r.w.dyn!.partTranslucencyOf(h, 1)).toBe(1);
    sa.update(2.05); // the second hook fires: created at 2.05
    sa.update(2.05 + 0.25);
    expect(r.w.dyn!.partTranslucencyOf(h, 1)).toBeCloseTo(0.5, 5);
    sa.update(2.05 + 0.5);
    expect(r.w.dyn!.partTranslucencyOf(h, 1)).toBeCloseTo(0, 5);
  });
});
