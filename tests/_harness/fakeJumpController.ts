/**
 * A stand-in for the local player's jump controller in the agent fakes (FakeHost, DungeonHost), with the frame
 * semantics of main.ts and CharacterAnimController that the agent's jump drive depends on:
 *   - the Space press is SEEN by the frame's update, at the END of the frame: the charge begins at that frame's clock
 *     (CharacterAnimController.update: _jumpChargeStart = _clock), and is a standing long jump only when no movement key
 *     was held at that frame;
 *   - the agent's per-frame hook (AgentApi.jumpFrame) runs FIRST in a frame, then the jump release is read (a Space that
 *     is up while the charge runs launches at jumpPowerAt(now) = (now - chargeStart) / chargeSeconds, or at the power
 *     the drive released at, releaseJumpAt), then update().
 * The real controller is exercised by tests/verify-agent-jump-drive.ts; this one gives the walker tests (the dungeon
 * walks, the leap fallback, the doorway ladders) frames at a real rate instead of a 100 ms page tick.
 */
import { modeVelocity, type JumpDir, type JumpMode } from '../../packages/renderer/src/agent/jumpCalc.ts';
import type { JumpControllerState, JumpLaunchInfo, JumpTouchdownInfo } from '../../packages/renderer/src/agent/jumpDrive.ts';

/** A frame every 1/60 s, as the live page draws. */
export const FRAME_MS = 1000 / 60;

const MOVE_KEYS = ['KeyW', 'KeyS', 'KeyZ', 'KeyC', 'KeyA', 'KeyD'];

/** The mode the held keys make (CameraController.stateVelocity's keys), or null when none is held. */
export function modeOfKeys(keys: ReadonlySet<string>, runIsDefault: boolean): JumpMode | null {
  const f = keys.has('KeyW'), b = keys.has('KeyS') && !f, l = keys.has('KeyZ'), r = keys.has('KeyC') && !l;
  if (!f && !b && !l && !r) return null;
  const dir = ((f ? 'F' : b ? 'B' : '') + (l ? 'L' : r ? 'R' : '')) as JumpDir;
  // The hold-run key inverts RunAsDefaultMovement (CameraController.isRunning).
  const running = runIsDefault ? !keys.has('ShiftLeft') : keys.has('ShiftLeft');
  return { dir, pace: running ? 'run' : 'walk' };
}

export class FakeJumpController {
  charging = false;
  standing = false;
  chargeStart = 0;
  private spaceDown = false;
  private releasePower: number | null = null;
  private wasDown = false;
  /** The frame time the controller last ran at, ms. */
  now = 0;
  launches = 0;
  launch: JumpLaunchInfo | null = null;
  touchdown: JumpTouchdownInfo | null = null;
  private seq = 0;

  constructor(private readonly o: {
    chargeSeconds: () => number;
    keys: () => ReadonlySet<string>;
    airborne: () => boolean;
    body: () => { x: number; y: number; z: number } | null;
  }) {}

  /** The host's key(): only Space matters here. */
  space(down: boolean): void { this.spaceDown = down; }

  power(nowMs: number): number {
    if (!this.charging) return 0;
    return Math.min(1, Math.max(0, (nowMs - this.chargeStart) / (this.o.chargeSeconds() * 1000)));
  }

  state(nowMs: number): JumpControllerState {
    return {
      charging: this.charging, standing: this.charging && this.standing, power: this.power(nowMs),
      ...(this.charging ? { chargeStartMs: this.chargeStart } : {}),
      airborne: this.o.airborne(), body: this.o.body(), launch: this.launch, touchdown: this.touchdown,
    };
  }

  /** Every cancel (Escape). */
  cancel(): void { this.charging = false; this.standing = false; this.releasePower = null; }

  /** CharacterAnimController.releaseJumpAt. */
  releaseAt(power: number, nowMs: number): number | null {
    return this.charging ? (this.releasePower = Math.max(0, Math.min(power, this.power(nowMs)))) : null;
  }

  noteTouchdown(t: number, at: { x: number; y: number; z: number } | null, impactVz: number): void {
    this.touchdown = { seq: ++this.seq, t, at, impactVz };
  }

  /**
   * The jump release of a frame at `nowMs` (after the agent's hook), then the controller's update. `launch` is called with the
   * power the release launches at and whether the charge was standing; it returns what to record of the launch's velocity.
   */
  frame(nowMs: number, launch: (power: number, standing: boolean) => { local: { x: number; y: number; z: number }; at?: JumpLaunchInfo['at'] } | null): void {
    this.now = nowMs;
    if (this.charging && !this.spaceDown) {
      const power = Math.max(0.001, this.releasePower ?? this.power(nowMs));
      this.releasePower = null;
      const wasStanding = this.standing;
      this.charging = false;
      this.standing = false;
      const l = launch(power, wasStanding);
      if (l) { this.launches++; this.launch = { seq: ++this.seq, t: nowMs, power, standing: wasStanding, local: l.local, at: l.at ?? this.o.body() }; }
    }
    if (this.spaceDown && !this.wasDown && !this.charging) {
      this.charging = true;
      this.chargeStart = nowMs;
      const keys = this.o.keys();
      this.standing = !this.o.airborne() && !MOVE_KEYS.some((k) => keys.has(k));
    }
    if (this.spaceDown) this.releasePower = null;
    this.wasDown = this.spaceDown;
  }
}

/** The local launch velocity (x right, y forward) of the keys held: jumpCalc.modeVelocity at run rate 1. */
export function localLaunch(keys: ReadonlySet<string>, runIsDefault: boolean): { side: number; forward: number } {
  const mode = modeOfKeys(keys, runIsDefault);
  return mode ? modeVelocity(mode, 1) : { side: 0, forward: 0 };
}
