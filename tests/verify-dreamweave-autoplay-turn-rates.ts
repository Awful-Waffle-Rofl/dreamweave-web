/**
 * DreamWeave fork, auto-play: the turn rates are the retail client's (owner ruling 2026-12-09: "navigation turns should match retail
 * speed, turn-for-action as well").
 *
 * Retail, from the decompiled client (build 11.4186; cite as `Name @ addr`):
 *  - The body turns by the sequence's omega times the motion's speed: CSequence::apply_physics @ 00524ab0 rotates the frame by
 *    omega * quantum. The human motion table's (0x09000001) TurnRight cycle carries omega z = -1.5 in every stance (read from
 *    client_portal.dat), so TurnRight at speed 1 is 1.5 rad/s; TurnLeft is adjusted into TurnRight at speed -1
 *    (CMotionInterp::adjust_motion @ 00528010).
 *  - A Run hold key multiplies TurnRight's speed by 1.5: CMotionInterp::apply_run_to_command @ 00527be0. adjust_motion reaches it for a
 *    command with HoldKey_Invalid through the raw state's current hold key, which is Run by default whether or not W is held, so a
 *    player's A / D turns at 1.5 x 1.5 = 2.25 rad/s (128.9 deg/s) standing and running, and 1.5 rad/s (85.9 deg/s) with Shift down.
 *  - A server MoveTo / TurnTo turn goes through the same two functions: MoveToManager::BeginTurnToHeading @ 00529b90 sends TurnRight /
 *    TurnLeft at the move's speed (MovementParameters::speed, read from the wire by MovementParameters::UnPackNet @ 0052ac50;
 *    HoldKey_Invalid, the constructor's @ 00524380), and HandleTurnToHeading @ 0052a0c0 snaps onto the heading once it is passed.
 *    So the server's turn is 1.5 rad/s x speed x 1.5 (Run hold key). The body is not turned in one step unless a StickyManager
 *    (StickyManager::adjust_offset @ 00555430) sets the heading to face its target, which retail does as a whole-difference snap.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { PLAYER_TURN_RATE_RAD_S, RUN_TURN_FACTOR } from '@ac/shared';
import { AgentApi, compassToYaw, yawToCompass } from '../packages/renderer/src/agent/AgentApi.ts';
import { mapCoordsText } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { HOLD_RUN_TURN_FACTOR, TURN_RATE_RAD_S, turnRateDegPerS, turnRateRadPerS } from '../packages/renderer/src/dreamweave/autoplay/steer.ts';
import { MoveToManager, MoveFlag, PLAYER_TURN_OMEGA, defaultMovementParams, type MoveToHost } from '../packages/renderer/src/controllers/MoveToManager.js';
import { serverMoveBodyStep, serverMoveTurning, wireServerTurnGate } from '../packages/renderer/src/player/ServerMoveBody.js';
import { adjustMotion, applyInterpretedMotion, removeInterpretedMotion, readyMotion, HoldKey } from '../packages/renderer/src/world/RemoteMotion.js';
import { headingForYaw } from '../packages/renderer/src/world/Heading.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { TerrainCollision } from '../packages/shared/src/physics/TerrainCollision.js';
import { WaterMap } from '../packages/shared/src/physics/WaterMap.js';
import type { MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { FakeHost, HOLTBURG } from './_harness/agentFake.ts';

const OX = ((HOLTBURG >>> 24) & 0xff) * 192;
const OY = ((HOLTBURG >>> 16) & 0xff) * 192;
const FRAME_S = 1 / 60;

describe('the retail numbers the auto-play steer is built on', () => {
  it('TurnRight omega 1.5 rad/s (motion table 0x09000001) and the Run hold key x1.5 (apply_run_to_command @ 00527be0)', () => {
    expect(PLAYER_TURN_RATE_RAD_S).toBe(1.5);
    expect(TURN_RATE_RAD_S).toBe(PLAYER_TURN_RATE_RAD_S); // one shared constant (the keyboard turn's BASE_TURN_RATE is it too)
    expect(PLAYER_TURN_OMEGA).toBe(PLAYER_TURN_RATE_RAD_S);
    expect(HOLD_RUN_TURN_FACTOR).toBe(1.5);
    expect(RUN_TURN_FACTOR).toBe(1.5);
  });
  it('the rates: 2.25 rad/s (128.9 deg/s) with the Run hold key, 1.5 rad/s (85.9 deg/s) with the walk hold key', () => {
    expect(turnRateRadPerS(true)).toBeCloseTo(2.25, 12);
    expect(turnRateRadPerS(false)).toBeCloseTo(1.5, 12);
    expect(turnRateDegPerS(true)).toBeCloseTo(128.9, 1);
    expect(turnRateDegPerS(false)).toBeCloseTo(85.94, 2);
  });
});

describe('the steer rate is the keyboard turn the player has (one shared rate)', () => {
  let c: CameraController;
  let now = 100;
  beforeEach(() => { c = new CameraController(new THREE.PerspectiveCamera()); c.frameRate.push(FRAME_S); now = 100; c.clock = () => now; });
  const frame = (): void => { now += FRAME_S; c.update(FRAME_S); };

  it.each([[false, true], [true, false]])('A held for a second turns what turnRateRadPerS says (Shift down: %s, Run hold key: %s)', (shift, holdRun) => {
    c.playerYaw = 0;
    if (shift) c.simulateKeyDown('ShiftLeft');
    c.simulateKeyDown('KeyA');
    for (let i = 0; i < 60; i++) frame();
    expect(Math.abs(c.playerYaw)).toBeCloseTo(turnRateRadPerS(holdRun), 6);
  });

  it.each([true, false])('a steer target at turnRateRadPerS(%s), renewed as the agent does, turns the same per frame as the key does', (holdRun) => {
    c.playerYaw = 0;
    for (let i = 0; i < 60; i++) { if (i % 6 === 0) c.steerYawToward(3, turnRateRadPerS(holdRun)); frame(); }
    expect(c.playerYaw).toBeCloseTo(turnRateRadPerS(holdRun), 6);
  });
});

describe('the walk steers at the hold key\'s rate, standing as well as running', () => {
  let host: FakeHost;
  let api: AgentApi;
  let cam: CameraController;
  let rates: number[];
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    cam = new CameraController(new THREE.PerspectiveCamera());
    cam.frameRate.push(FRAME_S);
    cam.clock = () => host.t / 1000;
    rates = [];
    (host as unknown as { steerYaw: (y: number | null, r?: number) => void }).steerYaw = (y, r = 0) => { if (y !== null) { rates.push(r); cam.steerYawToward(y, r); } };
    host.setYaw = (y: number) => { cam.clearYawSteer(); cam.playerYaw = y; host.me.yaw = y; };
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  /** A walk to a point 90 degrees off the heading: made standing (W up), so the first part is a stand-turn. Frames until W goes back down. */
  async function standTurn(): Promise<number[]> {
    api.steerTurns = true;
    host.me.x = 96; host.me.y = 96;
    cam.playerYaw = host.me.yaw = compassToYaw(0);
    void api.walkTo(mapCoordsText({ x: OX + 96 + 40, y: OY + 96 }), { within: 2 });
    const heads: number[] = [0];
    for (let f = 1; f <= 12; f++) {
      host.t += 1000 * FRAME_S; cam.update(FRAME_S); host.me.yaw = cam.playerYaw;
      if (f % 6 === 0) { vi.advanceTimersByTime(100); api.tick(); await Promise.resolve(); await Promise.resolve(); }
      heads.push(yawToCompass(host.me.yaw));
      if (f >= 7 && f <= 12) expect(host.keys.has('KeyW')).toBe(false); // really a stand-turn: W up after the first tick
    }
    return heads;
  }
  const maxStep = (h: number[]): number => Math.max(...h.slice(1).map((v, i) => Math.abs((((v - h[i]) % 360) + 540) % 360 - 180)));
  const pressKey = (code: string, down: boolean): void => (api as unknown as { key(c: string, d: boolean): void }).key(code, down);
  const steerRate = (): number => {
    rates.length = 0;
    (api as unknown as { steerToward: (w: number, n: number, c: number) => unknown }).steerToward(90, host.now(), 0);
    return rates[0];
  };

  it('Run hold key (the default), standing: every steer asks 2.25 rad/s and the body turns 2.15 deg a frame', async () => {
    const heads = await standTurn();
    expect(rates.length).toBeGreaterThan(0);
    for (const r of rates) expect(r).toBeCloseTo(2.25, 12);
    expect(maxStep(heads)).toBeCloseTo(turnRateDegPerS(true) * FRAME_S, 6);
  });

  it('the rate follows the hold key: Run (default, no Shift) 2.25; Shift down with the default on (walk key) 1.5; the option off, no Shift 1.5, with Shift 2.25', () => {
    api.steerTurns = true;
    expect(steerRate()).toBeCloseTo(2.25, 12);
    pressKey('ShiftLeft', true);
    expect(steerRate()).toBeCloseTo(1.5, 12);
    pressKey('ShiftLeft', false);
    (host as unknown as { runDefault: boolean }).runDefault = false;
    expect(steerRate()).toBeCloseTo(1.5, 12);
    pressKey('ShiftLeft', true);
    expect(steerRate()).toBeCloseTo(2.25, 12);
  });
});

/**
 * A server TurnTo / MoveTo turn of our own character (the turn-for-action: facing a target to use it, attack it or open a corpse),
 * run in main.ts's frame order on the real controllers: CameraController.update, MoveToManager.useTime, serverMoveBodyStep (the turn
 * leg), then serverTurnedBody. The host's hold key is the player's own (Run by default), as main.ts's playerMoveToManager builds it.
 */
describe('a server turn-for-action turns at 1.5 rad/s x the wire speed x the Run hold key, a frame at a time', () => {
  const services = (): MovementServices => {
    const terrain = new TerrainCollision();
    terrain.setLandblock(10, 10, { heights: new Array(81).fill(10), blockX: 10, blockY: 10 });
    return { dungeonCollision: null, outdoorCollision: new DungeonCollision(), terrain, water: new WaterMap(), creatureObstacles: null, defaultPlayerRadius: DungeonCollision.PLAYER_RADIUS, edgeSlide: true, stepDownHeight: 1.5 };
  };

  function rig(holdKeyNow: number) {
    const cam = new CameraController(new THREE.PerspectiveCamera());
    cam.frameRate.push(FRAME_S);
    let now = 100;
    cam.clock = () => now;
    const st = readyMotion();
    const pending = { value: false };
    // main.ts: cameraController.serverMoveActive = serverTurnRunning (serverMoveTurning over playerMoveTo and its motion)
    cam.serverMoveActive = () => serverMoveTurning(mgr.isMovingTo(), st);
    const adjusted = (cmd: number, speed: number, hk: number) => adjustMotion(cmd, speed, hk, holdKeyNow, 1.635);
    const host: MoveToHost = {
      position: () => ({ x: 0, y: 0, z: 0 }),
      heading: () => headingForYaw(cam.playerYaw),
      setHeading: (h) => { cam.serverTurnedBody((Math.atan2(-Math.sin((h * Math.PI) / 180), -Math.cos((h * Math.PI) / 180)))); },
      radius: () => 0.5, height: () => 1.8,
      doMotion: (cmd, speed, hk) => { const a = adjusted(cmd, speed, hk); applyInterpretedMotion(st, a.motion, a.speed); return 0; },
      stopMotion: (cmd, speed, hk) => { removeInterpretedMotion(st, adjusted(cmd, speed, hk).motion); return 0; },
      stopCompletely: () => { Object.assign(st, readyMotion()); },
      motionsPending: () => pending.value, hasContact: () => true, target: () => null, now: () => now,
    };
    const mgr = new MoveToManager(host);
    /** One page frame; `steer` (rad/s) is an agent steer target the agent renewed this frame. Returns the heading change, degrees. */
    const frame = (steer?: { yaw: number; rate: number }): number => {
      const before = cam.playerYaw;
      now += FRAME_S;
      if (steer) cam.steerYawToward(steer.yaw, steer.rate);
      cam.update(FRAME_S);
      if (mgr.isMovingTo()) {
        mgr.useTime();
        if (mgr.isMovingTo()) {
          const body = serverMoveBodyStep({ st, sequenced: true, yaw: cam.playerYaw, physDt: FRAME_S, state: { x: 0, z: 0, floorY: 10, inDungeon: false, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0 }, steps: [FRAME_S], services: services() });
          cam.serverTurnedBody(body.yaw);
        }
      }
      return (((cam.playerYaw - before) * 180) / Math.PI);
    };
    return { cam, mgr, frame, st, pending };
  }
  const turnTo = (r: ReturnType<typeof rig>, compass: number, speed: number): void => {
    r.mgr.turnToHeading({ ...defaultMovementParams(), flags: MoveFlag.StopCompletely, speed, desiredHeading: compass });
  };

  it.each([1, 1.5, 3])('wire speed %s: every frame turns 1.5 x speed x 1.5 rad/s x dt; only the last may be shorter (the snap onto the heading)', (speed) => {
    const r = rig(HoldKey.Run);
    r.cam.playerYaw = 0; // yaw 0 faces compass heading 180: a turn to heading 10 is 170 degrees right
    turnTo(r, 10, speed);
    const perFrame = turnRateDegPerS(true) * speed * FRAME_S;
    const steps: number[] = [];
    for (let i = 0; i < 400 && r.mgr.isMovingTo(); i++) steps.push(Math.abs(r.frame()));
    expect(r.mgr.isMovingTo()).toBe(false);
    expect(steps.length).toBeGreaterThan(Math.floor(170 / perFrame) - 2);
    // No frame turns more than one frame's worth of the retail rate: no jump (the ServerMoveBody turn leg + HandleTurnToHeading's snap).
    for (const d of steps) expect(d).toBeLessThanOrEqual(perFrame + 1e-6);
    for (const d of steps.slice(0, -1)) expect(d).toBeCloseTo(perFrame, 6);
    expect(headingForYaw(r.cam.playerYaw)).toBeCloseTo(10, 6);
  });

  it('the hold key matters as in retail: the walk hold key turns at 1.5 x speed, not 2.25 x speed', () => {
    const r = rig(HoldKey.None);
    r.cam.playerYaw = 0;
    turnTo(r, 10, 1);
    expect(Math.abs(r.frame())).toBeCloseTo(turnRateDegPerS(false) * FRAME_S, 6);
  });

  it('an agent steer target renewed during the server turn does not add to it (the server turn is the one in charge)', () => {
    const r = rig(HoldKey.Run);
    r.cam.playerYaw = 0;
    turnTo(r, 10, 1);
    const perFrame = turnRateDegPerS(true) * FRAME_S;
    const steps: number[] = [];
    for (let i = 0; i < 400 && r.mgr.isMovingTo(); i++) steps.push(Math.abs(r.frame(i % 6 === 0 ? { yaw: Math.PI * 0.95, rate: turnRateRadPerS(true) } : undefined)));
    for (const d of steps) expect(d).toBeLessThanOrEqual(perFrame + 1e-6);
  });

  it('a server move that turns nothing (waiting on the player\'s motions: no turn command up) leaves the steer in charge: the agent still turns the body', () => {
    const r = rig(HoldKey.Run);
    r.cam.playerYaw = 0;
    // BeginTurnToHeading @ 00529b90 returns without a turn command while motions are pending (a stop link, a swing): the move is active, nothing turns.
    r.pending.value = true;
    turnTo(r, 10, 1);
    expect(r.mgr.isMovingTo()).toBe(true);
    expect(r.st.turn).toBe(0);
    // Renewed every frame: serverTurnedBody (the MoveTo block's heading write) drops a target after the frame it turns, as on origin/main.
    for (let i = 0; i < 60; i++) r.frame({ yaw: 2, rate: turnRateRadPerS(true) });
    expect(r.mgr.isMovingTo()).toBe(true);
    expect(r.st.turn).toBe(0);
    expect(r.cam.playerYaw).toBeCloseTo(2, 6);
  });

  it('serverMoveTurning: only a running move with its turn command up', () => {
    expect(serverMoveTurning(true, { turn: 0x6500000d })).toBe(true);
    expect(serverMoveTurning(true, { turn: 0 })).toBe(false);
    expect(serverMoveTurning(false, { turn: 0x6500000d })).toBe(false);
  });

  it('wireServerTurnGate (main.ts\'s wiring): the camera\'s gate reads our character\'s manager and motion live', () => {
    const cam = new CameraController(new THREE.PerspectiveCamera());
    const motion = readyMotion();
    let moveTo: { isMovingTo(): boolean } | null = null; // the manager does not exist yet when main.ts wires the camera
    wireServerTurnGate(cam, () => moveTo, motion);
    expect(cam.serverMoveActive).not.toBeNull();
    expect(cam.serverMoveActive!()).toBe(false);
    let moving = true;
    moveTo = { isMovingTo: () => moving };
    expect(cam.serverMoveActive!()).toBe(false); // active but no turn command
    motion.turn = 0x6500000d;
    expect(cam.serverMoveActive!()).toBe(true);
    moving = false;
    expect(cam.serverMoveActive!()).toBe(false);
  });
});
