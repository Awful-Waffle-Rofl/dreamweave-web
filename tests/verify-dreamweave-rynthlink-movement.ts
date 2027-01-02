/**
 * RynthLink client P5: Rynth's keys on the real CameraController and its jumps on the real JumpDrive
 * (dreamweave/rynthlink/movement.ts), with the jump controller's frame semantics from _harness/fakeJumpController.ts.
 * The player is the controller's own handleKeyDown / handleKeyUp / toggleAutoRun; the clock is the rig's.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CameraController, type MovementEventSource } from '../packages/renderer/src/scene/CameraController.js';
import { agentYawHost } from '../packages/renderer/src/dreamweave/autoplay/agentYawHost.js';
import { compassToYaw } from '../packages/renderer/src/agent/AgentApi.js';
import { controllerMoving, createMovement } from '../packages/renderer/src/dreamweave/rynthlink/movement.js';
import type { GateState, RynthFrame } from '../packages/renderer/src/dreamweave/rynthlink/contracts.js';
import { FakeJumpController, FRAME_MS, localLaunch } from './_harness/fakeJumpController.js';

const FORWARD = 0x45000005;
const RUN_FORWARD = 0x44000007;
const BACKWARD = 0x45000006;
const TURN_RIGHT = 0x6500000d;
const TURN_LEFT = 0x6500000e;
const STEP_RIGHT = 0x6500000f;
const STEP_LEFT = 0x65000010;
const READY = 0x41000003;

interface Launch { keys: string[]; side: number; forward: number; power: number; standing: boolean; autoRun: boolean }

function rig(o: { runIsDefault?: boolean } = {}) {
  const cc = new CameraController();
  cc.runIsDefault = o.runIsDefault ?? true;
  const keys = (): Set<string> => cc['keys'];
  const w = {
    gate: 'open' as GateState, dead: false, t: 1000, stops: 0, faced: 0, landsAt: 0,
    launches: [] as Launch[],
  };
  const fake = new FakeJumpController({
    chargeSeconds: () => 1, keys, airborne: () => w.landsAt > 0, body: () => ({ x: 0, y: 0, z: 0 }),
  });
  const m = createMovement({
    key: (code, down) => { if (down) cc.simulateKeyDown(code, 'agent'); else cc.simulateKeyUp(code, 'agent'); },
    playerHolds: (code) => cc['isCodeHeldElsewhere'](code),
    moving: (code) => controllerMoving(cc, code),
    mouseRunning: () => cc.mouseRunHeld,
    autoRunning: () => cc.autoRun,
    toggleAutoRun: () => cc.toggleAutoRun('synthetic_autorun'),
    stopMoving: () => { w.stops++; cc.stopMoving('agent'); },
    setYaw: agentYawHost(cc).setYaw,
    runIsDefault: () => cc.runIsDefault,
    jump: { state: (now) => fake.state(now), cancelCharge: () => fake.cancel(), releaseAt: (power, now) => fake.releaseAt(power, now) },
    gate: () => w.gate,
    dead: () => w.dead,
    onFaced: () => { w.faced++; },
  });
  cc.onMovementEvent = () => m.noteSource(cc.recentMovementEventSources.at(-1)!);
  /** main.ts's frame: the movement tick first, then the jump release is read. */
  const frame = (): void => {
    w.t += FRAME_MS;
    if (w.landsAt > 0 && w.t >= w.landsAt) { w.landsAt = 0; fake.noteTouchdown(w.t, { x: 0, y: 0, z: 0 }, -3); }
    m.tick(w.t);
    fake.space(cc.isJumpHeld);
    fake.frame(w.t, (power, standing) => {
      const v = localLaunch(keys(), cc.runIsDefault);
      w.launches.push({ keys: [...keys()].sort(), side: v.side, forward: v.forward, power, standing, autoRun: cc.autoRun });
      w.landsAt = w.t + 300;
      return { local: { x: v.side, y: v.forward, z: 5 } };
    });
  };
  const run = (ms: number): void => { for (const end = w.t + ms; w.t < end;) frame(); };
  const down = (motion: number, run_ = true): void => m.frame({ kind: 'key', motion, down: true, run: run_ });
  const up = (motion: number): void => m.frame({ kind: 'key', motion, down: false, run: true });
  const autorun = (on: boolean): void => m.frame({ kind: 'autorun', on });
  const jump = (vx: number, vy: number, extent = 0.4): void => m.frame({ kind: 'jump', extent, vx, vy, vz: 4 });
  const send = (f: RynthFrame): void => m.frame(f);
  const player = {
    press: (code: string) => cc.handleKeyDown(code),
    release: (code: string) => cc.handleKeyUp(code),
    autorun: () => cc.handleKeyDown('NumLock'),
  };
  const held = (): string[] => [...keys()].sort();
  return { cc, m, fake, w, frame, run, down, up, autorun, jump, send, player, held };
}

describe('the motions', () => {
  const table: Array<[number, string, (c: CameraController) => boolean]> = [
    [FORWARD, 'KeyW', (c) => c.isMovingForward],
    [RUN_FORWARD, 'KeyW', (c) => c.isMovingForward],
    [BACKWARD, 'KeyS', (c) => c.isMovingBackward],
    [TURN_RIGHT, 'KeyD', (c) => c.isTurningRight],
    [TURN_LEFT, 'KeyA', (c) => c.isTurningLeft],
    [STEP_RIGHT, 'KeyC', (c) => c.isStrafingRight],
    [STEP_LEFT, 'KeyZ', (c) => c.isStrafingLeft],
  ];
  for (const [motion, code, moves] of table) {
    it(`0x${motion.toString(16)} holds ${code} until it is let go`, () => {
      const r = rig();
      r.down(motion);
      r.frame();
      expect(r.held()).toEqual([code]);
      expect(moves(r.cc)).toBe(true);
      r.up(motion);
      r.frame();
      expect(r.held()).toEqual([]);
      expect(moves(r.cc)).toBe(false);
    });
  }

  it('Ready lets go of forward and backward only, and an unknown motion is ignored', () => {
    const r = rig();
    r.down(FORWARD);
    r.down(BACKWARD);
    r.down(TURN_LEFT);
    r.down(0x41000099);
    r.frame();
    expect(r.held()).toEqual(['KeyA', 'KeyS', 'KeyW']);
    r.down(READY);
    r.frame();
    expect(r.held()).toEqual(['KeyA']);
  });
});

describe('walk and run', () => {
  for (const runIsDefault of [true, false]) {
    for (const run of [true, false]) {
      it(`RunAsDefaultMovement ${runIsDefault}, run ${run}: the character ${run ? 'runs' : 'walks'}, Shift only when it must be`, () => {
        const r = rig({ runIsDefault });
        r.down(FORWARD, run);
        r.frame();
        expect(r.cc.isRunning).toBe(run);
        expect(r.held().includes('ShiftLeft')).toBe(run !== runIsDefault);
        r.up(FORWARD);
        r.frame();
        expect(r.held()).toEqual([]);
      });
    }
  }

  it('run forward runs whatever its run flag says, and a walking turn does not slow a run', () => {
    const r = rig({ runIsDefault: false });
    r.down(RUN_FORWARD, false);
    r.down(TURN_LEFT, false);
    r.frame();
    expect(r.cc.isRunning).toBe(true);
  });
});

describe('keys the client let go of', () => {
  it('a window blur while Rynth runs forward: the next tick runs again', () => {
    const r = rig();
    r.down(RUN_FORWARD);
    r.run(100);
    r.cc.releaseAllKeys();
    expect(r.cc.isMovingForward).toBe(false);
    r.frame();
    expect(r.cc.isMovingForward).toBe(true);
  });

  it('a blur with Rynth on both autorun and forward keeps both', () => {
    const r = rig();
    r.down(FORWARD);
    r.frame();
    r.autorun(true);
    r.frame();
    r.cc.releaseAllKeys();
    r.frame();
    expect(r.held()).toEqual(['KeyW']);
    expect(r.cc.autoRun).toBe(true);
  });

  it('a cast stops the body: ticks do not press again, a new KEY frame does', () => {
    const r = rig();
    r.down(FORWARD);
    r.down(TURN_RIGHT);
    r.run(100);
    r.cc.stopCompletely();
    r.run(2000);
    expect(r.cc.isMovingForward).toBe(false);
    expect(r.held()).toEqual(['KeyD', 'KeyW']);
    r.down(FORWARD);
    r.frame();
    expect(r.cc.isMovingForward).toBe(true);
    // Only the key asked for again.
    expect(r.cc.isTurningRight).toBe(false);
  });

  it('a KEY frame for a key that is still moving it sends no new press', () => {
    const r = rig();
    r.down(FORWARD);
    r.run(100);
    const events = r.cc.movementEvents;
    r.down(FORWARD);
    r.run(100);
    expect(r.cc.movementEvents).toBe(events);
  });

  it('a cast stops autorun: ticks do not switch it back, a new AUTORUN frame does', () => {
    const r = rig();
    r.autorun(true);
    r.run(100);
    r.cc.stopCompletely();
    r.run(2000);
    expect(r.cc.autoRun).toBe(false);
    r.autorun(true);
    r.frame();
    expect(r.cc.autoRun).toBe(true);
  });

  it('autorun on and off, and a forward press turns the run lock off as in the client', () => {
    const r = rig();
    r.autorun(true);
    r.run(100);
    expect(r.cc.autoRun).toBe(true);
    r.autorun(false);
    r.run(100);
    expect(r.cc.autoRun).toBe(false);
    r.autorun(true);
    r.run(100);
    r.down(BACKWARD);
    r.run(100);
    expect(r.cc.autoRun).toBe(false);
    expect(r.cc.isMovingBackward).toBe(true);
  });
});

describe('the player wins', () => {
  it('the player presses the key Rynth holds and lets go: stopped at once, Rynth again after 1000 ms', () => {
    const r = rig();
    r.down(FORWARD);
    r.run(100);
    r.player.press('KeyW');
    r.run(100);
    expect(r.cc.isMovingForward).toBe(true);
    r.player.release('KeyW');
    expect(r.cc.isMovingForward).toBe(false);
    r.run(900);
    expect(r.cc.isMovingForward).toBe(false);
    r.run(200);
    expect(r.cc.isMovingForward).toBe(true);
  });

  it('the player holds W while Rynth turns off W: the player keeps moving', () => {
    const r = rig();
    r.down(FORWARD);
    r.run(100);
    r.player.press('KeyW');
    r.up(FORWARD);
    r.run(100);
    expect(r.cc.isMovingForward).toBe(true);
    r.player.release('KeyW');
    r.run(2000);
    expect(r.held()).toEqual([]);
  });

  it('a STOP or a closed gate does not release or stop the key the player holds', () => {
    const r = rig();
    r.player.press('KeyW');
    r.down(TURN_LEFT);
    r.frame();
    r.send({ kind: 'stop' });
    r.run(100);
    expect(r.cc.isMovingForward).toBe(true);
    expect(r.w.stops).toBe(0);
    r.w.gate = 'thread';
    r.run(100);
    r.m.releaseAll();
    expect(r.cc.isMovingForward).toBe(true);
    expect(r.held()).toEqual(['KeyW']);
  });

  it('a Rynth key never goes down while the player holds another, and a release of another key is kept', () => {
    const r = rig();
    r.down(FORWARD);
    r.down(TURN_LEFT);
    r.run(100);
    r.player.press('KeyS');
    r.run(100);
    expect(r.held()).toEqual(['KeyS']);
    r.up(TURN_LEFT);
    r.down(STEP_LEFT);
    r.run(100);
    expect(r.held()).toEqual(['KeyS']);
    r.player.release('KeyS');
    r.run(1100);
    expect(r.held()).toEqual(['KeyW', 'KeyZ']);
  });

  it('a key that raises no movement event (Space) is seen by looking', () => {
    const r = rig();
    r.down(FORWARD);
    r.run(100);
    r.player.press('Space');
    r.frame();
    expect(r.held()).toEqual(['Space']);
  });

  it('a Stop Moving press releases Rynth\'s keys and autorun', () => {
    const r = rig();
    r.down(TURN_LEFT);
    r.autorun(true);
    r.run(100);
    r.cc.stopMoving('key');
    r.frame();
    expect(r.held()).toEqual([]);
    expect(r.cc.autoRun).toBe(false);
    r.run(1100);
    expect(r.held()).toEqual(['KeyA']);
    expect(r.cc.autoRun).toBe(true);
  });

  const sources: Array<[MovementEventSource, boolean]> = [
    ['key_down', true], ['mouse_button_down', true], ['mouse_left', true], ['stop_moving', true],
    ['mouse_stop_moving', true], ['ui_stop_moving', true], ['autorun', true],
    ['key_up', false], ['mouse_button_up', false], ['mouse_turn', false], ['mouse_look', false], ['agent_key_down', false],
    ['agent_key_up', false], ['agent_stop_moving', false], ['synthetic_key_down', false], ['synthetic_autorun', false],
  ];
  for (const [source, takesOver] of sources) {
    it(`a ${source} event ${takesOver ? 'lets go of' : 'leaves'} Rynth's keys`, () => {
      const r = rig();
      r.down(FORWARD);
      r.run(100);
      r.m.noteSource(source);
      r.frame();
      expect(r.held()).toEqual(takesOver ? [] : ['KeyW']);
    });
  }

  it('the player\'s own autorun is never switched off, and Rynth stays off while it runs', () => {
    const r = rig();
    r.down(TURN_LEFT);
    r.run(100);
    r.player.autorun();
    r.run(3000);
    expect(r.cc.autoRun).toBe(true);
    expect(r.held()).toEqual([]);
    r.autorun(false);
    r.send({ kind: 'stop' });
    r.run(100);
    expect(r.cc.autoRun).toBe(true);
    expect(r.w.stops).toBe(0);
  });

  it('the player switches Rynth\'s autorun off: it stays off for 1000 ms, then Rynth has it back', () => {
    const r = rig();
    r.autorun(true);
    r.run(100);
    r.player.autorun();
    r.run(900);
    expect(r.cc.autoRun).toBe(false);
    r.run(200);
    expect(r.cc.autoRun).toBe(true);
  });

  for (const ticked of [false, true]) {
    it(`the player's autorun after a cast stopped Rynth's survives a Rynth STOP (${ticked ? 'after' : 'before'} the next tick)`, () => {
      const r = rig();
      r.autorun(true);
      r.run(100);
      r.cc.stopCompletely();
      r.run(100);
      r.player.autorun();
      if (ticked) r.frame();
      r.send({ kind: 'stop' });
      r.run(2000);
      expect(r.cc.autoRun).toBe(true);
    });
  }

  it('FACE turns at once, and does not turn a character the player is steering', () => {
    const r = rig();
    r.send({ kind: 'face', degrees: 90 });
    expect(r.cc.playerYaw).toBeCloseTo(compassToYaw(90), 9);
    expect(r.w.faced).toBe(1);
    r.player.press('KeyW');
    r.send({ kind: 'face', degrees: 180 });
    expect(r.cc.playerYaw).toBeCloseTo(compassToYaw(90), 9);
    expect(r.w.faced).toBe(1);
  });
});

describe('the player\'s mouse-run (Use Mouse Turning) is theirs', () => {
  const was = CameraController.isMouseTurningEnabled();
  beforeEach(() => CameraController.setUseMouseTurning(true));
  afterEach(() => CameraController.setUseMouseTurning(was));

  /** Rynth is turning, then the player turns mouse-look on and holds the left button. */
  function mouseRunning() {
    const r = rig();
    r.down(TURN_LEFT);
    r.run(100);
    r.cc.setMouseLook(true);
    r.cc.mouseLeftButton(true);
    r.frame();
    return r;
  }

  it('Rynth stays off while the button is held, and comes back 1000 ms after it goes up', () => {
    const r = mouseRunning();
    r.run(3000);
    expect(r.held()).toEqual([]);
    expect(r.cc.isMovingForward).toBe(true);
    r.cc.mouseLeftButton(false);
    r.run(900);
    expect(r.held()).toEqual([]);
    r.run(200);
    expect(r.held()).toEqual(['KeyA']);
  });

  it('a Rynth STOP does not stop the run', () => {
    const r = mouseRunning();
    r.run(2000);
    r.send({ kind: 'stop' });
    r.run(100);
    expect(r.w.stops).toBe(0);
    expect(r.cc.isMovingForward).toBe(true);
  });

  it('a button held before mouse-look turns on takes over too', () => {
    const r = rig();
    r.down(TURN_LEFT);
    r.run(100);
    r.cc.mouseLeftButton(true);
    r.run(100);
    // Outside mouse-look the button moves nothing: Rynth keeps its key.
    expect(r.held()).toEqual(['KeyA']);
    r.cc.setMouseLook(true);
    r.run(2000);
    expect(r.held()).toEqual([]);
    expect(r.cc.isMovingForward).toBe(true);
  });
});

describe('nothing stays held', () => {
  function running() {
    const r = rig({ runIsDefault: false });
    r.down(FORWARD);
    r.down(STEP_RIGHT);
    r.down(TURN_LEFT);
    r.frame();
    r.autorun(true);
    r.run(100);
    expect(r.held()).toEqual(['KeyA', 'KeyC', 'KeyW', 'ShiftLeft']);
    expect(r.cc.autoRun).toBe(true);
    return r;
  }

  const ways: Array<[string, (r: ReturnType<typeof rig>) => void, (r: ReturnType<typeof rig>) => void]> = [
    ['a teleport', (r) => { r.w.gate = 'wait'; }, (r) => { r.w.gate = 'open'; }],
    ['a death', (r) => { r.w.dead = true; }, (r) => { r.w.dead = false; }],
    ['a Thread', (r) => { r.w.gate = 'thread'; }, (r) => { r.w.gate = 'open'; }],
    ['leaving the world', (r) => { r.w.gate = 'offline'; }, (r) => { r.w.gate = 'open'; }],
    ['a lost link', (r) => { r.m.releaseAll(); }, () => {}],
  ];
  for (const [name, begin, end] of ways) {
    it(`${name} with keys down leaves nothing held, and a later KEY frame works`, () => {
      const r = running();
      begin(r);
      r.run(500);
      expect(r.held()).toEqual([]);
      expect(r.cc.autoRun).toBe(false);
      end(r);
      r.run(2000);
      expect(r.held()).toEqual([]);
      expect(r.cc.autoRun).toBe(false);
      r.down(BACKWARD);
      r.frame();
      expect(r.cc.isMovingBackward).toBe(true);
    });
  }

  it('frames that arrive inside a Thread are ignored, a STOP among them', () => {
    const r = running();
    r.w.gate = 'thread';
    r.send({ kind: 'stop' });
    r.down(FORWARD);
    r.autorun(true);
    r.jump(0, 4);
    r.send({ kind: 'face', degrees: 90 });
    expect(r.held()).toEqual([]);
    expect(r.cc.autoRun).toBe(false);
    expect([r.w.stops, r.w.faced]).toEqual([0, 0]);
    r.w.gate = 'open';
    r.run(3000);
    expect(r.held()).toEqual([]);
    expect(r.w.launches).toHaveLength(0);
  });

  it('STOP lets go of everything, stops the body and forgets', () => {
    const r = running();
    r.send({ kind: 'stop' });
    expect(r.held()).toEqual([]);
    expect(r.cc.autoRun).toBe(false);
    expect(r.w.stops).toBe(1);
    r.run(2000);
    expect(r.held()).toEqual([]);
  });
});

describe('the jump', () => {
  const cases: Array<[string, number, number, number, number]> = [
    // name, vx, vy, expected side, expected forward (m/s at run rate 1)
    ['straight up', 0, 0, 0, 0],
    ['run forward', 0, 3.14, 0, 4],
    ['walk forward', 0, 3.12, 0, 3.12],
    ['walk forward inside the 0.01 allowance', 0, 3.129, 0, 3.12],
  ];
  for (const runIsDefault of [true, false]) {
    for (const [name, vx, vy, side, forward] of cases) {
      it(`${name} (RunAsDefaultMovement ${runIsDefault})`, () => {
        const r = rig({ runIsDefault });
        r.jump(vx, vy);
        r.run(1500);
        expect(r.w.launches).toHaveLength(1);
        expect(r.w.launches[0].standing).toBe(true);
        expect(r.w.launches[0].side).toBeCloseTo(side, 6);
        expect(r.w.launches[0].forward).toBeCloseTo(forward, 6);
        expect(r.w.launches[0].power).toBeGreaterThanOrEqual(0.4);
        expect(r.w.launches[0].power).toBeLessThan(0.42);
        expect(r.held()).toEqual([]);
      });
    }

    it(`the keys of each direction and pace (RunAsDefaultMovement ${runIsDefault})`, () => {
      const shift = (walk: boolean, ...codes: string[]): string[] => [...codes, ...(walk === runIsDefault ? ['ShiftLeft'] : [])].sort();
      const table: Array<[number, number, string[]]> = [
        [0, -2.03, shift(true, 'KeyS')],
        [0, -2.05, shift(false, 'KeyS')],
        [1.5, 0, shift(false, 'KeyC')],
        [-1.5, 0, shift(false, 'KeyZ')],
        [1.2, 3.0, shift(true, 'KeyW', 'KeyC')],
        [-1.2, 5.0, shift(false, 'KeyW', 'KeyZ')],
        [0.005, -0.005, []],
      ];
      for (const [vx, vy, keys] of table) {
        const r = rig({ runIsDefault });
        r.jump(vx, vy);
        r.run(1500);
        expect([vx, vy, r.w.launches[0]?.keys.filter((k) => k !== 'Space')]).toEqual([vx, vy, keys]);
      }
    });
  }

  it('suspends the wanted keys and autorun, takes later changes, and applies them after', () => {
    const r = rig();
    r.down(FORWARD);
    r.down(TURN_LEFT);
    r.frame();
    r.autorun(true);
    r.run(100);
    r.jump(0, 0, 0.3);
    expect(r.held()).toEqual([]);
    // The drive reads the body still for 100 ms before it charges.
    r.run(200);
    expect(r.held()).toEqual(['Space']);
    expect(r.cc.autoRun).toBe(false);
    r.up(TURN_LEFT);
    r.down(STEP_LEFT);
    r.run(1500);
    expect(r.w.launches).toEqual([expect.objectContaining({ keys: [], standing: true, autoRun: false })]);
    expect(r.held()).toEqual(['KeyW', 'KeyZ']);
    expect(r.cc.autoRun).toBe(true);
  });

  it('ignores a second JUMP during one', () => {
    const r = rig();
    r.jump(0, 0, 0.2);
    r.run(50);
    r.jump(0, 4, 1);
    r.run(3000);
    expect(r.w.launches).toHaveLength(1);
    expect(r.w.launches[0].forward).toBe(0);
  });

  it('the player takes over while Rynth charges: no jump, and the player keeps their key', () => {
    const r = rig();
    r.jump(0, 4, 0.9);
    r.run(200);
    expect(r.fake.charging).toBe(true);
    r.player.press('KeyW');
    r.run(3000);
    expect(r.w.launches).toHaveLength(0);
    expect(r.fake.charging).toBe(false);
    expect(r.held()).toEqual(['KeyW']);
  });

  it('the player presses Space during Rynth\'s charge: the charge is the player\'s to release', () => {
    const r = rig();
    r.jump(0, 0, 0.9);
    r.run(200);
    r.player.press('Space');
    r.run(100);
    expect(r.fake.charging).toBe(true);
    expect(r.held()).toEqual(['Space']);
    r.player.release('Space');
    r.frame();
    expect(r.w.launches).toHaveLength(1);
  });

  it('a JUMP while the player is moving is ignored', () => {
    const r = rig();
    r.player.press('KeyS');
    r.jump(0, 4);
    r.player.release('KeyS');
    r.run(3000);
    expect(r.w.launches).toHaveLength(0);
  });

  /** A running jump at 0.8, interrupted mid-charge by `during`: one launch, at that power, still running forward. */
  const chargeSurvives = (during: (r: ReturnType<typeof rig>) => void): void => {
    const r = rig();
    r.jump(0, 4, 0.8);
    r.run(300);
    expect(r.fake.charging).toBe(true);
    during(r);
    r.run(3000);
    expect(r.w.launches).toHaveLength(1);
    expect(r.w.launches[0].power).toBeGreaterThanOrEqual(0.8);
    expect(r.w.launches[0].forward).toBeCloseTo(4, 6);
    expect(r.held()).toEqual([]);
  };

  it('a window blur during the charge does not launch it early', () => {
    chargeSurvives((r) => r.cc.releaseAllKeys());
  });

  it('a Space tap of the player\'s, down and up within one tick, does not launch it early', () => {
    chargeSurvives((r) => { r.player.press('Space'); r.player.release('Space'); });
  });

  it('a lost link during the charge: no jump, nothing held', () => {
    const r = rig();
    r.jump(0, 4, 0.9);
    r.run(200);
    expect(r.fake.charging).toBe(true);
    r.m.releaseAll();
    expect(r.held()).toEqual([]);
    r.run(3000);
    expect(r.w.launches).toHaveLength(0);
  });

  it('a teleport during the charge: no jump, nothing held', () => {
    const r = rig();
    r.jump(0, 4, 0.9);
    r.run(200);
    r.w.gate = 'wait';
    r.run(100);
    r.w.gate = 'open';
    r.run(3000);
    expect(r.w.launches).toHaveLength(0);
    expect(r.held()).toEqual([]);
  });
});
