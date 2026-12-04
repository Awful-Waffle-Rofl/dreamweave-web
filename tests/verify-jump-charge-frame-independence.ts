/**
 * BUG.jump-charge-frame-dependent — jump power bar must fill by elapsed
 * wall-clock time, not by update() call count, so charge speed is the same
 * at any framerate.
 *
 * ACE ground truth (client-side only — ACE server has no charge timer):
 *  - acclient-decompiled.c:353426-353467 ClientCombatSystem::GetPowerBarLevel
 *    — fill = (now - buildStartTime) / duration, clamped [0,1].
 *  - acclient-decompiled.c:353595-353613 GetJumpPowerLevel — calls
 *    GetPowerBarLevel directly (jump shares the attack power-bar timer).
 *  - duration is ATTACK_POWERUP_TIME (1.0s) normally, or
 *    DUAL_WIELD_POWERUP_TIME (0.8s) when current_style is dual-wield —
 *    both extracted as IEEE-754 doubles from acclient.exe's .rdata section
 *    (.rdata+0x3cfc8 / +0x3cfd0) via the retail PDB's global symbol records.
 */
import { describe, it, expect } from 'vitest';
import { CharacterAnimController, MIN_JUMP_EXTENT } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { MotionStance } from '../packages/renderer/src/animation/MotionCommands.js';

function makeController() {
  const mm = {
    queueAction: () => {},
    setStanceFromId: () => {},
    changeStyle: () => true,
    requestMotion: () => {},
    removeLinkAnimations: () => {},
    setForwardMotion: () => {},
    isPlayingAction: false,
    styleKey: 0,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new CharacterAnimController(mm as any);
}

function noInput(overrides: Partial<Record<string, boolean>> = {}) {
  return {
    isJumpHeld: false,
    isMovingForward: false,
    isMovingBackward: false,
    isStrafingLeft: false,
    isStrafingRight: false,
    isTurningLeft: false,
    isTurningRight: false,
    isRunning: false,
    ...overrides,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe('BUG.jump-charge-frame-dependent — elapsed-time jump charge', () => {
  it('reaches the same power after the same elapsed real time at different framerates', () => {
    // 30 fps: 15 frames of dt=1/30 = 0.5s elapsed
    const cac30 = makeController();
    cac30.update(0, noInput({ isJumpHeld: true })); // edge-detect start (dt=0 so no charge yet)
    for (let i = 0; i < 15; i++) cac30.update(1 / 30, noInput({ isJumpHeld: true }));

    // 144 fps: 72 frames of dt=1/144 = 0.5s elapsed
    const cac144 = makeController();
    cac144.update(0, noInput({ isJumpHeld: true }));
    for (let i = 0; i < 72; i++) cac144.update(1 / 144, noInput({ isJumpHeld: true }));

    expect(cac30.jumpPower).toBeCloseTo(0.5, 6);
    expect(cac144.jumpPower).toBeCloseTo(0.5, 6);
  });

  it('caps at full power after ATTACK_POWERUP_TIME (1.0s) and does not overshoot', () => {
    const cac = makeController();
    cac.update(0, noInput({ isJumpHeld: true }));
    for (let i = 0; i < 200; i++) cac.update(1 / 144, noInput({ isJumpHeld: true }));
    expect(cac.jumpPower).toBe(1.0);
  });

  it('uses the shorter DUAL_WIELD_POWERUP_TIME (0.8s) duration in dual-wield stance', () => {
    const cac = makeController();
    cac.setStance(MotionStance.DualWieldCombat);
    cac.update(0, noInput({ isJumpHeld: true }));
    for (let i = 0; i < 12; i++) cac.update(1 / 30, noInput({ isJumpHeld: true })); // 0.4s elapsed
    // 0.4s / 0.8s duration == 0.5 power (would be 0.4 under the 1.0s single-weapon duration)
    expect(cac.jumpPower).toBeCloseTo(0.5, 6);
  });

  // GetPowerBarLevel measures from the build start (the CommenceJump press),
  // so the frame that first sees the key held carries no charge: its dt is
  // time that passed BEFORE the press was seen. The game loop never passes
  // dt = 0 on that frame, so a low frame rate or a hitch at the press would
  // otherwise pre-fill the bar (a 0.2 s frame = a fifth of the bar).
  it('does not count the press frame dt as charge (elapsed is measured from the press)', () => {
    const cac = makeController();
    cac.update(0.2, noInput({ isJumpHeld: true })); // press seen after a 0.2 s frame
    expect(cac.jumpCharging).toBe(true);
    expect(cac.jumpPower).toBe(0);
    cac.update(0.25, noInput({ isJumpHeld: true }));
    expect(cac.jumpPower).toBeCloseTo(0.25, 6);
  });

  it('reaches the same power for the same time since the press, whatever the press frame dt', () => {
    const at60 = makeController();
    at60.update(1 / 60, noInput({ isJumpHeld: true }));
    for (let i = 0; i < 30; i++) at60.update(1 / 60, noInput({ isJumpHeld: true })); // 0.5 s held
    const at10 = makeController();
    at10.update(1 / 10, noInput({ isJumpHeld: true }));
    for (let i = 0; i < 5; i++) at10.update(1 / 10, noInput({ isJumpHeld: true })); // 0.5 s held
    expect(at60.jumpPower).toBeCloseTo(0.5, 6);
    expect(at10.jumpPower).toBeCloseTo(0.5, 6);
  });

  // The frame loop in main.ts reads the release (triggerJump) and the bar
  // BEFORE animController.update(dt): retail DoJump reads now - build start at
  // the release, so the release frame's time must count. Frames land at
  // k / fps; the key is seen held from frame `pressFrame` and seen released
  // at frame pressFrame + fps (exactly 1.0 s later).
  function holdInFrameLoop(fps: number, holdFrames: number, pressFrameDt = 1 / fps, readBar = false) {
    const cac = makeController();
    const pressFrame = 3;
    let released: number | null = null;
    let barAtRelease = -1;
    for (let k = 0; k <= pressFrame + holdFrames; k++) {
      // The frame before the press may have been a long one (a hitch).
      const now = k < pressFrame ? k / fps : (k - pressFrame) / fps + (pressFrame - 1) / fps + pressFrameDt;
      const prev = k === 0 ? 0 : k - 1 < pressFrame ? (k - 1) / fps : (k - 1 - pressFrame) / fps + (pressFrame - 1) / fps + pressFrameDt;
      const held = k >= pressFrame && k < pressFrame + holdFrames;
      const input = noInput({ isJumpHeld: held });
      if (cac.jumpCharging && !held) {
        if (readBar) barAtRelease = cac.jumpPowerAt(now);
        released = cac.triggerJump(input, now);
      }
      cac.update(now - prev, input, now);
    }
    return { released, barAtRelease };
  }

  for (const fps of [144, 60, 30, 10]) {
    it(`a 1.0 s hold in the frame loop launches at full power at ${fps} fps`, () => {
      expect(holdInFrameLoop(fps, fps).released).toBeCloseTo(1.0, 9);
    });
    it(`a 1.0 s hold in the frame loop shows a full bar at the release at ${fps} fps`, () => {
      expect(holdInFrameLoop(fps, fps, 1 / fps, true).barAtRelease).toBeCloseTo(1.0, 9);
    });
  }

  it('a hitch on the press frame does not pre-fill the charge in the frame loop', () => {
    // 30 frames at 60 fps = 0.5 s held, the frame before the press took 0.2 s.
    const { released } = holdInFrameLoop(60, 30, 0.2);
    expect(released).toBeCloseTo(0.5, 9);
  });

  it('a one-frame tap launches with one frame of charge; a zero-elapsed release floors at MIN_JUMP_EXTENT', () => {
    const { released } = holdInFrameLoop(60, 1);
    expect(released).toBeCloseTo(1 / 60, 9);
    const cac = makeController();
    cac.update(0.016, noInput({ isJumpHeld: true }), 5);
    expect(cac.triggerJump(noInput(), 5)).toBe(MIN_JUMP_EXTENT);
  });

  it('does not charge while jump is not held', () => {
    const cac = makeController();
    for (let i = 0; i < 30; i++) cac.update(1 / 30, noInput());
    expect(cac.jumpPower).toBe(0);
    expect(cac.jumpCharging).toBe(false);
  });
});
