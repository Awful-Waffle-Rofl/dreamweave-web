/**
 * RynthLink client: Rynth's movement (design "Movement"). What Rynth wants held is kept apart from what has been put
 * into CameraController, and reconciled every frame:
 *  - a window blur lets go of every key without saying so, so each tick presses the wanted keys again (a key still down
 *    is no new press);
 *  - a cast's StopCompletely leaves the keys down and the body still: only a new KEY / AUTORUN frame starts it again;
 *  - the player always wins: while they hold or press a movement control, and for RESUME_MS after, Rynth's keys are let
 *    go, its jump is dropped and nothing of the player's is ever released;
 *  - with the gate closed or the character dead, everything is let go and forgotten.
 * A JUMP is driven by agent/jumpDrive.ts, stepped from tick(), so tick() runs before the frame reads the jump release.
 */
import { compassToYaw } from '../../agent/AgentApi.js';
import { JumpDrive, type JumpControllerState, type JumpDriveIO } from '../../agent/jumpDrive.js';
import type { JumpDir, JumpMode } from '../../agent/jumpCalc.js';
import type { CameraController, MovementEventSource } from '../../scene/CameraController.js';
import { isPlayerTakeover } from '../autoplay/takeover.js';
import type { GateState, RynthFrame } from './contracts.js';

/** How long after the player last held or pressed a movement control Rynth's keys come back. */
const RESUME_MS = 1000;
/** The jump drive's outer safety. */
const JUMP_CEILING_MS = 15_000;
/** At or under these speeds (m/s) a jump's keys are a walk's; the allowance covers the f32 wire. */
const WALK_FORWARD = 3.12;
const WALK_BACKWARD = 2.03;
const SPEED_SLACK = 0.01;

const RUN_FORWARD = 0x44000007;
const READY = 0x41000003;
const MOTION_KEYS: ReadonlyMap<number, string> = new Map([
  [0x45000005, 'KeyW'], [RUN_FORWARD, 'KeyW'], [0x45000006, 'KeyS'], [0x6500000d, 'KeyD'], [0x6500000e, 'KeyA'],
  [0x6500000f, 'KeyC'], [0x65000010, 'KeyZ'],
]);
/** The controls that mean the player is moving. Shift alone moves nothing, but is never released while they hold it. */
const PLAYER_CODES = ['KeyW', 'KeyS', 'KeyA', 'KeyD', 'KeyZ', 'KeyC', 'Space'];
/** Whose run flag counts when several keys are wanted: forward / back, then sidestep, then turn. */
const RUN_ORDER = ['KeyW', 'KeyS', 'KeyZ', 'KeyC', 'KeyA', 'KeyD'];

export interface MovementDeps {
  /** Press or let go of a key as the agent does (CameraController.simulateKeyDown / Up with 'agent'). */
  key(code: string, down: boolean): void;
  /** A physical key or mouse button of the player's holds this code (CameraController.isCodeHeldElsewhere). */
  playerHolds(code: string): boolean;
  /** The body is doing this key's motion (controllerMoving). */
  moving(code: string): boolean;
  /** The player's mouse-run, which is no key (CameraController.mouseRunHeld). */
  mouseRunning(): boolean;
  autoRunning(): boolean;
  /** Source 'synthetic_autorun', which is not a player takeover. */
  toggleAutoRun(): void;
  /** Retail's Stop Moving, as the agent. */
  stopMoving(): void;
  setYaw(yaw: number): void;
  runIsDefault(): boolean;
  jump: { state(nowMs: number): JumpControllerState; cancelCharge(): void; releaseAt(power: number, nowMs: number): number | null };
  gate(): GateState;
  dead(): boolean;
  onFaced(): void;
  /** Rynth may put one more control down now (a rate window). Letting go is never counted. Absent: no limit. */
  admit?(): boolean;
  /** The same for STOP's Stop Moving, counted apart so that repeated STOPs cannot use up the presses. */
  admitStop?(): boolean;
}

export interface Movement {
  frame(f: RynthFrame): void;
  tick(nowMs: number): void;
  /** Let go of everything and forget every want (link loss, disconnect, a closed gate). */
  releaseAll(): void;
  /** Every movement event's source (CameraController.onMovementEvent). */
  noteSource(s: MovementEventSource): void;
}

/** Whether the controller's body is doing what a movement code asks. */
export function controllerMoving(c: Pick<CameraController, 'isMovingForward' | 'isMovingBackward' | 'isTurningLeft' | 'isTurningRight' | 'isStrafingLeft' | 'isStrafingRight'>, code: string): boolean {
  switch (code) {
    case 'KeyW': return c.isMovingForward;
    case 'KeyS': return c.isMovingBackward;
    case 'KeyA': return c.isTurningLeft;
    case 'KeyD': return c.isTurningRight;
    case 'KeyZ': return c.isStrafingLeft;
    case 'KeyC': return c.isStrafingRight;
    default: return false;
  }
}

/** The jump mode of a JUMP frame's velocity (the character's frame: x right, y ahead). */
function jumpMode(vx: number, vy: number): JumpMode {
  const f = vy > SPEED_SLACK, b = vy < -SPEED_SLACK, r = vx > SPEED_SLACK, l = vx < -SPEED_SLACK;
  const dir = (((f ? 'F' : b ? 'B' : '') + (r ? 'R' : l ? 'L' : '')) || 'none') as JumpDir;
  const walk = (f && vy <= WALK_FORWARD + SPEED_SLACK) || (b && -vy <= WALK_BACKWARD + SPEED_SLACK);
  return { dir, pace: walk ? 'walk' : 'run' };
}

export function createMovement(deps: MovementDeps): Movement {
  /** Wanted keys and each one's run flag, the latest asked for last. */
  const wanted = new Map<string, boolean>();
  let wantAutoRun = false;
  /** Keys asked for again since the last reconcile: pressed anew if their motion has stopped. */
  const again = new Set<string>();
  /** Keys Rynth put down and has not let go of. */
  const applied = new Set<string>();
  /** Rynth switched autorun on. Stays true when something else stops it, so ticks do not switch it back. */
  let autoApplied = false;
  let drive: JumpDrive | null = null;
  let jumps = 0;
  let now = 0;
  let playerAt = -Infinity;
  let playerPressed = false;

  const down = (code: string): void => {
    deps.key(code, true);
    applied.add(code);
  };
  const admit = (): boolean => deps.admit?.() ?? true;
  /** A want put into the controller: over the limit it stays wanted and a later tick presses it. */
  const press = (code: string): void => { if (applied.has(code) || admit()) down(code); };
  /** A STOP came over the limit: its Stop Moving is still owed. */
  let stopOwed = false;
  const up = (code: string): void => {
    if (!applied.delete(code)) return;
    // The player holds it too: it is theirs now.
    if (!deps.playerHolds(code)) deps.key(code, false);
  };

  const io: JumpDriveIO = {
    key: (code, on) => { if (on) down(code); else up(code); },
    state: (t) => deps.jump.state(t),
    // A charge the player is holding Space on is theirs to release.
    cancelCharge: () => { if (!deps.playerHolds('Space')) deps.jump.cancelCharge(); },
    releaseAt: (power, t) => (deps.playerHolds('Space') ? null : deps.jump.releaseAt(power, t)),
    paceShift: (walk) => walk === deps.runIsDefault(),
  };

  /** Let go of everything Rynth holds; the wants stay. */
  const letGo = (): void => {
    // A jump first: ending the drive cancels a charge it began, so letting Space go launches nothing.
    drive?.abort(now);
    drive = null;
    for (const code of [...applied]) up(code);
    if (autoApplied && deps.autoRunning()) deps.toggleAutoRun();
    autoApplied = false;
  };

  /** The player is on a movement control now (an autorun Rynth did not switch on is theirs). */
  const playerActive = (): boolean => playerPressed || PLAYER_CODES.some((c) => deps.playerHolds(c)) || deps.mouseRunning()
    || (!autoApplied && deps.autoRunning());

  /** Whether the player has the body; lets go of Rynth's side when they do. */
  const playerHasControl = (): boolean => {
    if (playerActive()) playerAt = now;
    if (now - playerAt >= RESUME_MS) return false;
    letGo();
    return true;
  };

  const releaseAll = (): void => {
    wanted.clear();
    again.clear();
    wantAutoRun = false;
    stopOwed = false;
    letGo();
  };

  const closed = (): boolean => deps.gate() !== 'open' || deps.dead();

  /** Bring the controller to what is wanted. */
  const apply = (): void => {
    const ranAuto = deps.autoRunning();
    for (const code of [...applied]) if (code !== 'ShiftLeft' && !wanted.has(code)) up(code);
    const first = RUN_ORDER.find((c) => wanted.has(c));
    if (first !== undefined && wanted.get(first) !== deps.runIsDefault()) press('ShiftLeft');
    else up('ShiftLeft');
    for (const code of wanted.keys()) {
      if (again.has(code) && applied.has(code) && !deps.moving(code)) up(code);
      press(code);
    }
    again.clear();
    // A forward or backward press of ours switched autorun off: it is wanted back.
    if (ranAuto && !deps.autoRunning()) autoApplied = false;
    if (wantAutoRun) {
      if (autoApplied) return;
      if (!deps.autoRunning()) {
        if (!admit()) return;
        deps.toggleAutoRun();
      }
      autoApplied = true;
    } else if (autoApplied) {
      if (deps.autoRunning()) deps.toggleAutoRun();
      autoApplied = false;
    }
  };

  /** Stop Moving would also stop the key the player holds, and their autorun. */
  const stop = (): void => {
    if (!stopOwed) return;
    if (playerActive()) stopOwed = false;
    else if (deps.admitStop?.() ?? true) { stopOwed = false; deps.stopMoving(); }
  };

  const reconcile = (): void => {
    if (!playerHasControl() && !drive) apply();
  };

  const keyFrame = (motion: number, on: boolean, run: boolean): void => {
    if (motion === READY) {
      wanted.delete('KeyW');
      wanted.delete('KeyS');
      return;
    }
    const code = MOTION_KEYS.get(motion);
    if (!code) return;
    wanted.delete(code);
    if (!on) return;
    wanted.set(code, motion === RUN_FORWARD || run);
    again.add(code);
    // As in the client, a forward or backward press turns the run lock off.
    if (code === 'KeyW' || code === 'KeyS') wantAutoRun = false;
  };

  return {
    frame(f) {
      if (closed()) { releaseAll(); return; }
      switch (f.kind) {
        case 'key':
          keyFrame(f.motion >>> 0, f.down, f.run);
          reconcile();
          return;
        case 'autorun':
          wantAutoRun = f.on;
          if (f.on && !deps.autoRunning()) autoApplied = false;
          reconcile();
          return;
        case 'stop': {
          releaseAll();
          stopOwed = true;
          stop();
          return;
        }
        case 'face':
          // Not while the player is steering.
          if (playerHasControl()) return;
          deps.setYaw(compassToYaw(f.degrees));
          deps.onFaced();
          return;
        case 'jump':
          // Counted too: STOP and JUMP in turns would press a jump's keys without end.
          if (drive || playerHasControl() || !admit()) return;
          letGo();
          drive = new JumpDrive(io, { mode: jumpMode(f.vx, f.vy), power: f.extent, ceilingMs: JUMP_CEILING_MS }, ++jumps);
          return;
        default:
          return;
      }
    },
    tick(nowMs) {
      now = nowMs;
      if (playerActive()) playerAt = now;
      playerPressed = false;
      if (closed()) { releaseAll(); return; }
      if (playerHasControl()) return;
      // A want made since the STOP stands: stopping now would undo it.
      if (wanted.size || wantAutoRun || drive) stopOwed = false;
      stop();
      if (drive) {
        // A blur, or a Space tap between two frames, lets the drive's keys go, and a charge with Space up launches at once.
        for (const code of applied) down(code);
        drive.frame(nowMs);
        if (!drive.done) return;
        drive = null;
      }
      apply();
    },
    releaseAll,
    noteSource(s) {
      // Only noted here: this runs inside the controller's key handler, so the release waits for the next tick.
      if (!isPlayerTakeover(s)) return;
      playerPressed = true;
      // Their autorun toggle makes the run lock theirs, on or off.
      if (s === 'autorun') autoApplied = false;
    },
  };
}
