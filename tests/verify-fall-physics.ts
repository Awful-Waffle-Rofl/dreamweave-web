/**
 * GAP.7 — client-side falling decisions (world/fallPhysics.ts).
 *
 * ACE computes falling damage server-side (Player_Move.cs:247
 * HandleFallingDamage) from its own physics, which only integrates a fall
 * while the client reports NOT-in-contact. These tests cover the two
 * client decisions that make honest reporting possible:
 *   - losesContact: walking onto ground more than StepDownHeight below the
 *     feet transitions to falling instead of snapping down (ACE
 *     Transition.cs:462 StepDown probe depth).
 *   - the airborne flight (player/AirborneFrame.ts AirFlight): however long a
 *     frame is, the arc is flown in steps, and a fall off a ledge goes on down
 *     to the ground under the body.
 * Plus a DAT-anchored pin: PLAYER_STEP_DOWN_HEIGHT must equal the human
 * player SetupModel (0x02000001) StepDownHeight from portal.dat, not an
 * invented threshold.
 *
 * BUG.fall-detection-step-down-height-hardcoded-human — resolvePlayerStepDownHeight
 * computes the real per-character threshold (Setup.StepDownHeight * Scale.Z,
 * ACE PartArray.cs:240) instead of always using the human-only constant, so
 * non-Human heritages (Olthoi/OlthoiAcid, etc.) lose ground contact at their
 * own real step-down depth, not the Human's.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  losesContact,
  PLAYER_STEP_DOWN_HEIGHT,
  resolvePlayerStepDownHeight,
} from '../packages/renderer/src/world/fallPhysics.js';
import { AirFlight } from '../packages/renderer/src/player/AirborneFrame.js';
import { physicsQuantumSteps } from '../packages/shared/src/physics/PhysicsQuantum.js';
import { openDat } from './_harness/dat.js';
import { airPose, flySteps, openAir } from './_harness/openAir.js';

const REPO = resolve(__dirname, '..');
const PORTAL = resolve(REPO, 'dat/client_portal.dat');

describe('GAP.7 — losesContact (walk-off detection)', () => {
  it('falls when the ground drops more than StepDownHeight in one step', () => {
    expect(losesContact(44, 16)).toBe(true);                              // 28m cliff
    expect(losesContact(10, 10 - PLAYER_STEP_DOWN_HEIGHT - 0.01)).toBe(true);
  });

  it('keeps contact within the StepDownHeight probe (stairs, slopes)', () => {
    expect(losesContact(10, 10)).toBe(false);            // flat
    expect(losesContact(10, 9.5)).toBe(false);           // half-meter step down
    expect(losesContact(10, 10 - PLAYER_STEP_DOWN_HEIGHT)).toBe(false); // exactly at probe depth
    expect(losesContact(10, 12)).toBe(false);            // ascending never falls
  });

  it('never falls without a basis: null prev feet (post-teleport) or unloaded ground', () => {
    expect(losesContact(null, 0)).toBe(false);
    expect(losesContact(44, null)).toBe(false);
    expect(losesContact(null, null)).toBe(false);
  });

  it('honors a custom step-down height (scaled setups)', () => {
    expect(losesContact(10, 8, 3.0)).toBe(false);
    expect(losesContact(10, 6.9, 3.0)).toBe(true);
  });
});

describe('BUG.flow-movement-outdoor-jump-height - the airborne arc is flown in steps, however long the frame', () => {
  // A 0.35 m jump (GetJumpHeight's floor): v0 = sqrt(0.35 * 19.6), apex at v0/9.8 s.
  const v0 = Math.sqrt(0.35 * 19.6);

  /** A standing jump from level ground at 94, one call per frame or physics chunk. */
  function standingJump(steps: readonly number[]) {
    const env = openAir(94);
    const flight = new AirFlight();
    flight.takeOff(airPose(94, 0, v0), { x: 0, y: 1, z: 0 }, env);
    return flySteps(flight, env, airPose(94, 0, v0), steps);
  }

  it('a long frame (0.79 s, chunked like update_object) still reaches the apex before landing', () => {
    const steps = physicsQuantumSteps(0.79);
    expect(steps.length).toBe(4);
    const r = standingJump(steps);
    expect(r.last!.touchdown).not.toBeNull();
    // Retail MAX_QUANTUM 0.2 s: chunk boundaries at 0.2 / 0.4 s straddle the 0.267 s apex (0.328 m).
    expect(r.peak - 94).toBeGreaterThan(0.32);
    expect(r.peak - 94).toBeLessThanOrEqual(0.35 + 1e-9);
    expect(r.pose.feetY - 94).toBeCloseTo(0, 9);
    expect(r.pose.vy).toBe(0);
  });

  it('a 60 fps arc peaks at the launch height and lands after 2·v0/g', () => {
    const r = standingJump(new Array<number>(200).fill(1 / 60));
    expect(r.last!.touchdown).not.toBeNull();
    expect(r.peak - 94).toBeCloseTo(0.35, 3);
    expect(r.airtime).toBeGreaterThanOrEqual(2 * v0 / 9.8 - 1e-9);
  });

  // A landing is found at the end of a 1/30 s air step, whatever the frames: the touchdown time lies in
  // [2·v0/g, 2·v0/g + 1/30] and is the same at every frame rate.
  it('touches down at the end of the 1/30 s step that reaches the ground, the same at every frame rate', () => {
    const flight = 2 * v0 / 9.8;
    const every = (dt: number) => new Array<number>(200).fill(dt);
    const uneven = Array.from({ length: 200 }, (_, i) => [1 / 60, 1 / 47, 1 / 144, 1 / 25][i % 4]);
    const at30 = standingJump(every(1 / 30)).airtime;
    expect(at30).toBeGreaterThanOrEqual(flight - 1e-9);
    expect(at30).toBeLessThanOrEqual(flight + 1 / 30 + 1e-9);
    // Which step: the 17th. The bounds alone also hold for steps of 1/60 and 1/20 s.
    expect(at30).toBeCloseTo(17 / 30, 9);
    const others: Array<[string, readonly number[]]> = [
      ['60 fps', every(1 / 60)], ['144 fps', every(1 / 144)], ['uneven', uneven],
      ['one long frame in chunks', physicsQuantumSteps(0.79)], ['one long frame', [0.79]],
    ];
    for (const [name, steps] of others) {
      const r = standingJump(steps);
      expect(r.last!.touchdown, name).not.toBeNull();
      expect(r.airtime, name).toBeCloseTo(at30, 9);
    }
  });

  it('off a ledge the fall continues past the launch base down to the lower ground', () => {
    // Walked off (with the walk's 1 m/s: a body at complete rest does not move in its first step) at 20, ground at 18.
    const env = openAir(18);
    const flight = new AirFlight();
    const first = flySteps(flight, env, airPose(20, 1), physicsQuantumSteps(0.5));
    expect(first.last!.touchdown).toBeNull();
    expect(first.pose.feetY - 20).toBeCloseTo(-1.225, 9);
    const second = flySteps(flight, env, first.pose, physicsQuantumSteps(0.5));
    expect(second.last!.touchdown).not.toBeNull();
  });
});

describe('BUG.fall-detection-step-down-height-hardcoded-human — resolvePlayerStepDownHeight', () => {
  it('scales the real per-setup StepDownHeight by Scale.Z', () => {
    expect(resolvePlayerStepDownHeight({ stepDownHeight: 0.942 }, 1)).toBeCloseTo(0.942, 6);
    expect(resolvePlayerStepDownHeight({ stepDownHeight: 2.0 }, 1)).toBeCloseTo(2.0, 6);
    expect(resolvePlayerStepDownHeight({ stepDownHeight: 1.5 }, 2)).toBeCloseTo(3.0, 6);
  });

  it('falls back to the human default when no setup has resolved yet', () => {
    expect(resolvePlayerStepDownHeight(null, 1)).toBe(PLAYER_STEP_DOWN_HEIGHT);
    expect(resolvePlayerStepDownHeight(undefined, 1)).toBe(PLAYER_STEP_DOWN_HEIGHT);
  });

  it('an Olthoi threshold (smaller than human) makes losesContact trigger on a drop the human threshold would forgive', () => {
    const olthoiStepDown = resolvePlayerStepDownHeight({ stepDownHeight: 0.942 }, 1);
    const drop = 1.2; // between Olthoi's real 0.942 and the human 1.5 default
    expect(losesContact(10, 10 - drop, olthoiStepDown)).toBe(true);
    expect(losesContact(10, 10 - drop, PLAYER_STEP_DOWN_HEIGHT)).toBe(false);
  });

  it('an OlthoiAcid threshold (larger than human) keeps contact on a drop the human threshold would fall on', () => {
    const olthoiAcidStepDown = resolvePlayerStepDownHeight({ stepDownHeight: 2.0 }, 1);
    const drop = 1.6; // between the human 1.5 default and OlthoiAcid's real 2.0
    expect(losesContact(10, 10 - drop, olthoiAcidStepDown)).toBe(false);
    expect(losesContact(10, 10 - drop, PLAYER_STEP_DOWN_HEIGHT)).toBe(true);
  });
});

describe.skipIf(!existsSync(PORTAL))('GAP.7 — StepDownHeight is DAT ground truth', () => {
  it('PLAYER_STEP_DOWN_HEIGHT equals human player Setup 0x02000001 StepDownHeight', async () => {
    const { DatDatabase } = await import('../packages/dat-parser/src/DatDatabase');
    const { SetupModel } = await import('../packages/dat-parser/src/file-types/SetupModel');
    const db = openDat(PORTAL);
    const reader = db.getReader(0x02000001);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const setup: any = new (SetupModel as any)(reader);
    expect(setup.stepDownHeight).toBeCloseTo(PLAYER_STEP_DOWN_HEIGHT, 6);
    // Discriminating check — the sibling field must NOT match, proving we
    // read the right offset (stepUp is 0.6, not 1.5).
    expect(setup.stepUpHeight).not.toBeCloseTo(PLAYER_STEP_DOWN_HEIGHT, 2);
  });

  it('Olthoi (0x02001a21) and OlthoiAcid (0x02001a20) StepDownHeight genuinely differ from the human default', async () => {
    const { DatDatabase } = await import('../packages/dat-parser/src/DatDatabase');
    const { SetupModel } = await import('../packages/dat-parser/src/file-types/SetupModel');
    const db = openDat(PORTAL);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const olthoi: any = new (SetupModel as any)(db.getReader(0x02001a21));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const olthoiAcid: any = new (SetupModel as any)(db.getReader(0x02001a20));
    expect(olthoi.stepDownHeight).toBeCloseTo(0.942, 3);
    expect(olthoiAcid.stepDownHeight).toBeCloseTo(2.0, 3);
    expect(olthoi.stepDownHeight).not.toBeCloseTo(PLAYER_STEP_DOWN_HEIGHT, 2);
    expect(olthoiAcid.stepDownHeight).not.toBeCloseTo(PLAYER_STEP_DOWN_HEIGHT, 2);
  });
});
