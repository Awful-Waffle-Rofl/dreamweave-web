/**
 * DreamWeave: the local player faces its melee target through the attack chain and follows it if it moves
 * (dreamweave/combat/meleeFacing.ts).
 *
 * Owner report (2026-12-03): "Melee attacking an enemy allows you to attack despite not facing the enemy. Retail
 * will always face directly at the target, and follow it if it moves." ACE turns the player only when an attack
 * starts in range (a TurnToObject), and swings every repeat in place with no turn, while nothing on this client
 * turned our own character outside a server MoveTo / TurnTo.
 *
 * Driven through the real AttackRequestController (what counts as an engaged attack) and the real MoveToManager
 * (a server TurnTo owns the heading until it ends), with a simulated player whose heading the tracker turns.
 */
import { describe, it, expect } from 'vitest';
import {
  MELEE_FACING_MAX_GAP, MELEE_FACING_TOLERANCE_DEG, MELEE_FACING_TURN_RATE,
  MeleeFacingTracker, attackEngaged, meleeFacingTurn, signedHeadingDelta, yawTurnAdapter, type MeleeFacingDeps,
} from '../packages/renderer/src/dreamweave/combat/meleeFacing.js';
import { AttackRequestController, type AttackRequestDeps } from '../packages/renderer/src/controllers/AttackRequest.js';
import {
  MoveToManager, defaultMovementParams, PLAYER_TURN_OMEGA, type MoveToHost,
} from '../packages/renderer/src/controllers/MoveToManager.js';
import {
  adjustMotion, applyInterpretedMotion, removeInterpretedMotion, readyMotion, HoldKey,
} from '../packages/renderer/src/world/RemoteMotion.js';
import { headingFromTo, headingForYaw, yawForHeading } from '../packages/renderer/src/world/Heading.js';
import type { SeqV3 } from '../packages/renderer/src/animation/SequenceFrame.js';

const DT = 1 / 60;
const TARGET = 0x80001234;
const OTHER = 0x80005678;
const SELF = 0x50000001;
const DEG = 180 / Math.PI;

/** The angle (degrees, 0..180) between the player's heading and the bearing to `pos` (default: the first target). */
const offTarget = (w: World, pos: SeqV3 = w.target!.pos) => Math.abs(signedHeadingDelta(w.heading, headingFromTo(w.pos, pos)));

interface World {
  now: number;
  pos: SeqV3;
  heading: number;
  target: { pos: SeqV3; radius: number } | null;
  /** A second creature (OTHER), due south of the player. */
  other: { pos: SeqV3; radius: number };
  /** The selection: what getTarget answers (the attack key attacks it). */
  selected: number;
  dying: boolean;
  inMelee: boolean;
  enabled: boolean;
  autoRepeat: boolean;
  serverSteering: boolean;
  playerSteering: boolean;
  grounded: boolean;
  sent: number;
  ar: AttackRequestController;
  deps: MeleeFacingDeps;
  tracker: MeleeFacingTracker;
  frame(): number;
}

function world(over: Partial<Pick<World, 'heading' | 'autoRepeat'>> = {}): World {
  const w = {
    now: 0,
    pos: { x: 100, y: 100, z: 0 },
    heading: over.heading ?? 0,
    target: { pos: { x: 101, y: 100, z: 0 }, radius: 0.5 },
    other: { pos: { x: 100, y: 98.5, z: 0 }, radius: 0.5 },
    selected: TARGET,
    dying: false,
    inMelee: true,
    enabled: true,
    autoRepeat: over.autoRepeat ?? true,
    serverSteering: false,
    playerSteering: false,
    grounded: true,
    sent: 0,
  } as World;
  const arDeps: AttackRequestDeps = {
    now: () => w.now,
    getTarget: () => w.selected,
    isAttackable: () => true,
    inReadyPosition: () => true,
    combatMode: () => (w.inMelee ? 'melee' : null),
    currentStyle: () => 0,
    sliderPower: () => 0.5,
    autoRepeat: () => w.autoRepeat,
    // main.ts: initiateMeleeAttack -> sendMeleeAttack, which latches the target it sends at.
    sendAttack: (_mode, target) => { w.sent++; w.tracker.noteAttackSent(target); },
    setPowerBarLevel: () => {},
    showError: () => {},
    sendCancelAttack: () => {},
    autoTarget: () => false,
    lastAttacker: () => 0,
    objectPresent: () => true,
    selectObject: () => {},
    selectNextCompassItem: () => {},
  };
  w.ar = new AttackRequestController(arDeps);
  // The same wiring main.ts gives the tracker, against the simulated world. The player's yaw goes through the
  // shipped yawTurnAdapter, as in main.ts; w.heading reads it back.
  let yaw = yawForHeading(w.heading);
  const turn = yawTurnAdapter(() => yaw, (v) => { yaw = v; });
  Object.defineProperty(w, 'heading', {
    get: () => turn.playerHeading(),
    set: (h: number) => { yaw = yawForHeading(h); },
  });
  w.deps = {
    enabled: () => w.enabled,
    inMelee: () => w.inMelee,
    attackEngaged: () => attackEngaged(w.ar, w.autoRepeat),
    playerGuid: () => SELF,
    target: (id) => {
      if (id === TARGET) return w.target && !w.dying ? w.target : null;
      if (id === OTHER) return w.other;
      if (id === SELF) return { pos: w.pos, radius: 0.5 };
      return null;
    },
    playerPosition: () => w.pos,
    playerRadius: () => 0.5,
    ...turn,
    serverSteering: () => w.serverSteering,
    playerSteering: () => w.playerSteering,
    grounded: () => w.grounded,
  };
  w.frame = () => {
    w.now += DT;
    w.ar.useTime();
    return w.tracker.update(DT);
  };
  w.tracker = new MeleeFacingTracker(w.deps);
  return w;
}

/** Press and release the attack key once the bar passes the slider: the attack goes out. */
function attack(w: World): void {
  w.ar.setRequestedAttackHeight('medium');
  for (let i = 0; i < 40; i++) { w.now += DT; w.ar.useTime(); }
  w.ar.endAttackRequest();
}

function runFrames(w: World, seconds: number, each?: () => void): void {
  for (let i = 0; i < Math.round(seconds / DT); i++) { each?.(); w.frame(); }
}

describe('melee facing: the turn step', () => {
  it('turns the short way, across north, never past the goal', () => {
    expect(signedHeadingDelta(350, 10)).toBeCloseTo(20, 9);
    expect(signedHeadingDelta(10, 350)).toBeCloseTo(-20, 9);
    expect(signedHeadingDelta(0, 180)).toBe(180);
    const step = MELEE_FACING_TURN_RATE * DT * DEG;
    expect(meleeFacingTurn(350, 10, DT)).toBeCloseTo(step, 9);
    expect(meleeFacingTurn(10, 350, DT)).toBeCloseTo(-step, 9);
    expect(meleeFacingTurn(0, 1.5, 1)).toBeCloseTo(1.5, 9); // a small gap closes exactly
    expect(meleeFacingTurn(0, MELEE_FACING_TOLERANCE_DEG / 2, DT)).toBe(0);
    expect(meleeFacingTurn(0, 90, 0)).toBe(0);
  });
  it('turns at the player turn rate with the run factor (2.25 rad/s)', () => {
    expect(MELEE_FACING_TURN_RATE).toBeCloseTo(PLAYER_TURN_OMEGA * 1.5, 9);
  });
});

describe('melee facing: the attack chain', () => {
  it('a sent attack turns a player facing away onto the target, at the turn rate', () => {
    const w = world({ heading: 270 }); // target due east (90), player faces west
    attack(w);
    expect(w.sent).toBeGreaterThan(0);
    const turned = w.frame();
    expect(Math.abs(turned)).toBeCloseTo(MELEE_FACING_TURN_RATE * DT * DEG, 6);
    runFrames(w, 180 / (MELEE_FACING_TURN_RATE * DEG) + 0.2);
    expect(offTarget(w)).toBeLessThanOrEqual(MELEE_FACING_TOLERANCE_DEG);
  });

  it('repeat swings follow a target that walks around the player (the in-range Continue sends no turn)', () => {
    const w = world({ heading: 90 });
    attack(w);
    // The server swings and queues the next swing (AttackDone 0): the repeat chain runs on with no TurnTo.
    w.ar.handleAttackDone(0);
    expect(w.ar.repeatAttacking).toBe(true);
    // The target circles the player at 1 m, a quarter turn per second, for three seconds.
    let angle = Math.PI / 2;
    let worst = 0;
    runFrames(w, 3, () => {
      angle += (Math.PI / 2) * DT;
      w.target!.pos = { x: w.pos.x + Math.sin(angle), y: w.pos.y + Math.cos(angle), z: 0 };
      worst = Math.max(worst, offTarget(w));
    });
    // A quarter turn per second is well under the 129 deg/s tracking rate: it never falls more than a frame behind.
    expect(worst).toBeLessThan(2);
    expect(offTarget(w)).toBeLessThanOrEqual(MELEE_FACING_TOLERANCE_DEG + 1.6);
  });

  it('stops tracking once the chain ends (AttackDone with ActionCancelled)', () => {
    const w = world({ heading: 90 });
    attack(w);
    w.ar.handleAttackDone(0x36);
    expect(attackEngaged(w.ar, w.autoRepeat)).toBe(false);
    w.target!.pos = { x: 100, y: 99, z: 0 }; // now due south
    runFrames(w, 1);
    expect(w.heading).toBeCloseTo(90, 6);
  });

  it('a key held to build the bar is not engaged yet: nothing turns before the attack is sent', () => {
    const w = world({ heading: 270 });
    w.ar.setRequestedAttackHeight('medium');
    expect(w.ar.attackRequestInProgress).toBe(true);
    expect(attackEngaged(w.ar, w.autoRepeat)).toBe(false);
    w.frame();
    expect(w.heading).toBeCloseTo(270, 6);
  });

  it('without Repeat Attacks, a single swing is tracked only until its AttackDone', () => {
    const w = world({ heading: 270, autoRepeat: false });
    attack(w);
    expect(attackEngaged(w.ar, false)).toBe(true);
    w.frame();
    expect(Math.abs(signedHeadingDelta(270, w.heading))).toBeGreaterThan(1);
    w.ar.handleAttackDone(0);
    const h = w.heading;
    w.frame();
    expect(w.heading).toBe(h);
  });
});

describe('melee facing: who owns the heading', () => {
  const engaged = (heading = 270) => { const w = world({ heading }); attack(w); return w; };

  it('nothing turns outside melee, in another edition, or for a gone / dying target', () => {
    for (const block of [
      (w: World) => { w.inMelee = false; },
      (w: World) => { w.enabled = false; },
      (w: World) => { w.target = null; },
      (w: World) => { w.dying = true; },
    ]) {
      const w = engaged();
      block(w);
      runFrames(w, 0.5);
      expect(w.heading).toBeCloseTo(270, 6);
    }
  });

  it('the player steering, a server MoveTo / TurnTo, or being airborne each hold the tracker off', () => {
    for (const block of [
      (w: World) => { w.playerSteering = true; },
      (w: World) => { w.serverSteering = true; },
      (w: World) => { w.grounded = false; },
    ]) {
      const w = engaged();
      block(w);
      runFrames(w, 0.5);
      expect(w.heading).toBeCloseTo(270, 6);
    }
  });

  it('a target past the reacquire distance is not tracked', () => {
    const w = engaged();
    w.target!.pos = { x: w.pos.x + MELEE_FACING_MAX_GAP + 1 + 0.1, y: w.pos.y, z: 0 }; // gap 15.1 m after both radii
    runFrames(w, 0.5);
    expect(w.heading).toBeCloseTo(270, 6);
    w.target!.pos = { x: w.pos.x + MELEE_FACING_MAX_GAP + 1 - 0.1, y: w.pos.y, z: 0 };
    w.frame();
    expect(Math.abs(signedHeadingDelta(270, w.heading))).toBeGreaterThan(1);
  });

  it('hands off with a real server TurnToObject: the MoveToManager turns first, the tracker after it ends', () => {
    const w = engaged(200); // 110 deg left of the target (due east): a real turn, not the 180 deg edge
    const st = readyMotion();
    let t = 0;
    const host: MoveToHost = {
      position: () => w.pos,
      heading: () => w.heading,
      setHeading: (h) => { w.heading = h; },
      radius: () => 0.5,
      height: () => 1.8,
      doMotion: (cmd, speed, hk) => { const a = adjustMotion(cmd, speed, hk, HoldKey.None, 1); applyInterpretedMotion(st, a.motion, a.speed); return 0; },
      stopMotion: (cmd, speed, hk) => { removeInterpretedMotion(st, adjustMotion(cmd, speed, hk, HoldKey.None, 1).motion); return 0; },
      stopCompletely: () => { Object.assign(st, readyMotion()); },
      motionsPending: () => false,
      hasContact: () => true,
      target: (id) => (id === TARGET && w.target ? { ...w.target, height: 1.8 } : null),
      now: () => t,
    };
    const mgr = new MoveToManager(host);
    w.deps.serverSteering = () => mgr.isMovingTo();
    mgr.turnToObject(TARGET, { ...defaultMovementParams() });
    expect(mgr.isMovingTo()).toBe(true);
    let trackerTurnedDuringServerTurn = 0;
    let frames = 0;
    for (let i = 0; i < 600 && mgr.isMovingTo(); i++) {
      frames++;
      mgr.useTime();
      if (st.turn) w.heading = w.heading + PLAYER_TURN_OMEGA * st.turnSpeed * DT * DEG;
      t += DT;
      trackerTurnedDuringServerTurn += Math.abs(w.frame());
    }
    expect(mgr.isMovingTo()).toBe(false);
    expect(frames).toBeGreaterThan(30); // the server turn took real time
    expect(trackerTurnedDuringServerTurn).toBe(0);
    expect(offTarget(w)).toBeLessThanOrEqual(MELEE_FACING_TOLERANCE_DEG);
    // The target steps to the player's north: the server sends no turn for a repeat, the tracker follows.
    w.target!.pos = { x: w.pos.x, y: w.pos.y + 1, z: 0 };
    runFrames(w, 1);
    expect(offTarget(w)).toBeLessThanOrEqual(MELEE_FACING_TOLERANCE_DEG);
  });
});

describe('melee facing: the latched attack target (review F1)', () => {
  it('a selection change mid-swing does not turn the player off the creature it is still hitting', () => {
    const w = world({ heading: 90 }); // facing TARGET (due east)
    attack(w);
    w.ar.handleAttackDone(0); // the repeat runs on
    // The player selects the second creature (due south): CancelAttack goes out, but the server finishes the swing
    // it started and its AttackDone is still owed (attackInProgress / the pending response stay set).
    w.selected = OTHER;
    w.ar.onSelectionChanged(OTHER);
    w.ar.handleCommenceAttack();
    expect(attackEngaged(w.ar, w.autoRepeat)).toBe(true);
    runFrames(w, 1);
    expect(offTarget(w)).toBeLessThanOrEqual(MELEE_FACING_TOLERANCE_DEG);
    expect(offTarget(w, w.other.pos)).toBeGreaterThan(80);
  });

  it('Auto Target jumping to the next creature before the killing swing lands keeps the player on the old one', () => {
    const w = world({ heading: 90 });
    attack(w);
    w.selected = OTHER; // AutoTarget / a click selected the next creature; no new attack was sent
    runFrames(w, 1);
    expect(offTarget(w)).toBeLessThanOrEqual(MELEE_FACING_TOLERANCE_DEG);
  });

  it('the next attack, sent at the new selection, moves the latch to it', () => {
    const w = world({ heading: 90 });
    attack(w);
    w.ar.handleAttackDone(0x36); // the chain ends
    w.frame();
    expect(w.tracker.latchedTarget).toBe(0);
    w.selected = OTHER;
    attack(w);
    expect(w.tracker.latchedTarget).toBe(OTHER);
    runFrames(w, 2);
    expect(offTarget(w, w.other.pos)).toBeLessThanOrEqual(MELEE_FACING_TOLERANCE_DEG);
  });

  it('an attack sent at a new target while the old chain is still engaged re-latches to it', () => {
    const w = world({ heading: 90 });
    attack(w);
    w.ar.handleAttackDone(0);
    w.ar.handleCommenceAttack(); // the server's next swing at TARGET is in progress
    w.frame();
    expect(w.tracker.latchedTarget).toBe(TARGET);
    // A click attack (main.ts sendAttackAction -> initiateMeleeAttack -> sendMeleeAttack) goes out at OTHER
    // outside the attack request, while the old chain's flags are still set.
    w.selected = OTHER;
    w.tracker.noteAttackSent(OTHER);
    expect(attackEngaged(w.ar, w.autoRepeat)).toBe(true);
    runFrames(w, 2);
    expect(w.tracker.latchedTarget).toBe(OTHER);
    expect(offTarget(w, w.other.pos)).toBeLessThanOrEqual(MELEE_FACING_TOLERANCE_DEG);
  });

  it('a reset of the attack request releases the latch', () => {
    const w = world({ heading: 270 });
    attack(w);
    w.ar.reset();
    w.frame();
    expect(w.tracker.latchedTarget).toBe(0);
    expect(w.heading).toBeCloseTo(270, 6);
  });

  it('our own character is never a facing target (no turn toward north from a zero bearing)', () => {
    const w = world({ heading: 270 });
    w.selected = SELF;
    attack(w);
    expect(w.sent).toBeGreaterThan(0);
    runFrames(w, 1);
    expect(w.heading).toBeCloseTo(270, 6);
  });
});

describe('melee facing: the yaw adapter (review F2)', () => {
  it('a +20 deg turn raises the compass heading by 20, across the 0/360 seam too', () => {
    for (const start of [0, 45, 180, 350, 355]) {
      let yaw = yawForHeading(start);
      const a = yawTurnAdapter(() => yaw, (v) => { yaw = v; });
      expect(a.playerHeading()).toBeCloseTo(start % 360, 6);
      a.turnPlayer(20);
      expect(signedHeadingDelta(start, headingForYaw(yaw))).toBeCloseTo(20, 6);
      expect(a.playerHeading()).toBeCloseTo((start + 20) % 360, 6);
      a.turnPlayer(-35);
      expect(signedHeadingDelta(start, a.playerHeading())).toBeCloseTo(-15, 6);
    }
  });
});
