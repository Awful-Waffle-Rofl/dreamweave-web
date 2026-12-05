/**
 * MOVE.key-repeat-multibind - two keyboard deviations from the retail CInputManager layer, driven through the
 * real CameraController (handleKeyDown / handleKeyUp and the bind() listeners).
 *
 * F1: an OS key repeat must not be translated again. Retail pairs a key's release with the action it matched at
 * press time (CInputManager_WIN32::FireInputEvent @ 00688800 -> CInputManager::DeactivateActionKey @ 00432530)
 * and repeats only toggle-type-4 actions (CInputManager::UseTime @ 00431bc0); movement actions are type 1. The
 * web re-translated every repeat with the repeat event's Alt flag, so after Alt+D, Alt up, the next repeat of D
 * started a turn on top of the strafe and the strafe stuck on D up; D then Alt, a repeat of D gave a phantom
 * strafe and a stuck turn.
 *
 * F2: two physical keys bound to one action release it only on the LAST release (ActionState::AddKeyPress @
 * 00431e00, ActionState::RemoveKeyPress @ 00431420). W + ArrowUp, Left + Right Shift, a key and a mouse button.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as THREE from 'three';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { KeybindRegistry } from '../packages/renderer/src/input/KeybindRegistry.js';
import { DEFAULT_KEYBINDS, MOVEMENT_CANONICAL } from '../packages/renderer/src/input/KeybindDefaults.js';
import { KEYBIND_DEFAULTS_1999 } from '../packages/renderer/src/input/KeyMap1999.js';

const g = globalThis as unknown as { document?: unknown };
let savedDocument: unknown;
beforeAll(() => { savedDocument = g.document; g.document = { activeElement: null }; });
afterAll(() => { g.document = savedDocument; });

function cam(defaults: Record<number, string[]> | Readonly<Record<number, readonly string[]>> = DEFAULT_KEYBINDS): CameraController {
  const reg = new KeybindRegistry(defaults as never);
  const c = new CameraController(new THREE.PerspectiveCamera());
  c.keyTranslator = (code) => { const id = reg.resolve(code); return id != null ? MOVEMENT_CANONICAL[id] ?? null : null; };
  return c;
}

describe('F1: an OS key repeat is never re-translated', () => {
  it('Alt+D down, Alt up, D repeats, D up: strafe the whole time, no turn, stops on D up', () => {
    const c = cam();
    c.handleKeyDown('KeyD', false, true);
    expect(c.isStrafingRight).toBe(true);
    for (let i = 0; i < 5; i++) c.handleKeyDown('KeyD', true, false); // Alt already released
    expect(c.isTurningRight).toBe(false);
    expect(c.isStrafingRight).toBe(true);
    c.handleKeyUp('KeyD');
    expect(c.isStrafingRight).toBe(false);
    expect(c.isTurningRight).toBe(false);
  });

  it('D down, Alt down, D repeats, D up, Alt up: turn only, no phantom strafe, nothing stuck', () => {
    const c = cam();
    c.handleKeyDown('KeyD', false, false);
    expect(c.isTurningRight).toBe(true);
    for (let i = 0; i < 5; i++) c.handleKeyDown('KeyD', true, true); // Alt now held
    expect(c.isStrafingRight).toBe(false);
    expect(c.isTurningRight).toBe(true);
    c.handleKeyUp('KeyD');
    expect(c.isTurningRight).toBe(false);
    expect(c.isStrafingRight).toBe(false);
  });

  it('a repeat of a key whose press was released by blur / drag-end presses it again (BUG.drag-swallows-key-release)', () => {
    const c = cam();
    c.handleKeyDown('KeyW');
    c.releaseAllKeys(); // focus loss: the key stays physically down
    expect(c.isMovingForward).toBe(false);
    c.handleKeyDown('KeyW', true, false); // its next OS repeat
    expect(c.isMovingForward).toBe(true);
    c.handleKeyUp('KeyW');
    expect(c.isMovingForward).toBe(false);
  });

  it('a non-flagged re-delivery of a key already down keeps its press-time action', () => {
    const c = cam();
    c.handleKeyDown('KeyD', false, true);
    c.handleKeyDown('KeyD', false, false); // a delivery that drops the repeat flag
    expect(c.isTurningRight).toBe(false);
    c.handleKeyUp('KeyD');
    expect(c.isStrafingRight).toBe(false);
  });

  it('through the bind() listeners: Alt+D, Alt up, repeated keydown D, keyup D', () => {
    const c = cam();
    const el = new EventTarget();
    c.bind(el as unknown as HTMLElement);
    const ev = (type: string, code: string, repeat = false, altKey = false) => {
      const e = new Event(type, { cancelable: true });
      Object.assign(e, { code, repeat, altKey });
      el.dispatchEvent(e);
    };
    ev('keydown', 'KeyD', false, true);
    ev('keydown', 'KeyD', true, false);
    ev('keydown', 'KeyD', true, false);
    expect(c.isTurningRight).toBe(false);
    expect(c.isStrafingRight).toBe(true);
    ev('keyup', 'KeyD');
    expect(c.isStrafingRight).toBe(false);
  });

  it('autorun toggles once per press, not per repeat', () => {
    const c = cam();
    expect(c.handleKeyDown('KeyQ', false)).toBe(true);
    expect(c.autoRun).toBe(true);
    expect(c.handleKeyDown('KeyQ', true)).toBe(true);
    expect(c.autoRun).toBe(true);
  });
});

describe('F2: two keys on one action release it only on the last key up', () => {
  it('W + ArrowUp: releasing ArrowUp keeps forward, releasing W stops', () => {
    const c = cam();
    c.handleKeyDown('KeyW');
    c.handleKeyDown('ArrowUp');
    expect(c.isMovingForward).toBe(true);
    c.handleKeyUp('ArrowUp');
    expect(c.isMovingForward).toBe(true);
    c.handleKeyUp('KeyW');
    expect(c.isMovingForward).toBe(false);
  });

  it('W + ArrowUp: the other release order also stops only on the last', () => {
    const c = cam();
    c.handleKeyDown('KeyW');
    c.handleKeyDown('ArrowUp');
    c.handleKeyUp('KeyW');
    expect(c.isMovingForward).toBe(true);
    c.handleKeyUp('ArrowUp');
    expect(c.isMovingForward).toBe(false);
  });

  it('D + ArrowRight keeps the turn until both are up', () => {
    const c = cam();
    c.handleKeyDown('KeyD');
    c.handleKeyDown('ArrowRight');
    c.handleKeyUp('KeyD');
    expect(c.isTurningRight).toBe(true);
    c.handleKeyUp('ArrowRight');
    expect(c.isTurningRight).toBe(false);
  });

  it('the second key adds no movement event (retail AddKeyPress returns Unchanged)', () => {
    const c = cam();
    c.handleKeyDown('KeyW');
    const before = c.movementEvents;
    c.handleKeyDown('ArrowUp');
    expect(c.movementEvents).toBe(before);
    c.handleKeyUp('ArrowUp');
    expect(c.movementEvents).toBe(before); // still moving: no release event either
    c.handleKeyUp('KeyW');
    expect(c.movementEvents).toBe(before + 1);
  });

  it('Alt+D and C both strafe right: either up keeps it, the last up stops it', () => {
    const c = cam();
    c.handleKeyDown('KeyD', false, true);
    c.handleKeyDown('KeyC');
    expect(c.isStrafingRight).toBe(true);
    c.handleKeyUp('KeyC');
    expect(c.isStrafingRight).toBe(true);
    c.handleKeyUp('KeyD');
    expect(c.isStrafingRight).toBe(false);
  });

  it('1999 keymap: Left + Right Shift hold run until both are up', () => {
    const c = cam(KEYBIND_DEFAULTS_1999);
    // Whatever the registry canonicalizes them to, both shifts must be the run hold.
    c.handleKeyDown('ShiftLeft');
    c.handleKeyDown('ShiftRight');
    const held = c.isRunning;
    c.handleKeyUp('ShiftLeft');
    expect(c.isRunning).toBe(held);
    c.handleKeyUp('ShiftRight');
    expect(c.isRunning).toBe(!held);
  });

  it('two shifts through a translator that folds both to ShiftLeft', () => {
    const c = new CameraController(new THREE.PerspectiveCamera());
    c.keyTranslator = (code) => (code === 'ShiftLeft' || code === 'ShiftRight' ? 'ShiftLeft' : code);
    const rest = c.isRunning;
    c.handleKeyDown('ShiftLeft');
    c.handleKeyDown('ShiftRight');
    expect(c.isRunning).toBe(!rest);
    c.handleKeyUp('ShiftLeft');
    expect(c.isRunning).toBe(!rest);
    c.handleKeyUp('ShiftRight');
    expect(c.isRunning).toBe(rest);
  });

  it('a key plus a mouse button bound to the same movement hold it until both are up', () => {
    const c = cam();
    const el = new EventTarget();
    c.bind(el as unknown as HTMLElement);
    // MouseButton3 (browser button 3) bound to Move Forward: the bare control translates to the canonical code.
    const keyTr = c.keyTranslator;
    c.keyTranslator = (code) => (code === 'MouseButton3' ? 'KeyW' : keyTr(code));
    const mouse = (type: string) => {
      const e = new Event(type, { cancelable: true });
      Object.assign(e, { button: 3 });
      el.dispatchEvent(e);
    };
    // isWorldMouseTarget: a pointer-locked document counts every press as a world press.
    (g.document as { pointerLockElement?: unknown }).pointerLockElement = {};
    c.handleKeyDown('KeyW');
    mouse('mousedown');
    c.handleKeyUp('KeyW');
    expect(c.isMovingForward).toBe(true); // the mouse button still holds it
    mouse('mouseup');
    expect(c.isMovingForward).toBe(false);
    // And the other order: the button up first leaves the key holding it.
    c.handleKeyDown('KeyW');
    mouse('mousedown');
    mouse('mouseup');
    expect(c.isMovingForward).toBe(true);
    c.handleKeyUp('KeyW');
    expect(c.isMovingForward).toBe(false);
    delete (g.document as { pointerLockElement?: unknown }).pointerLockElement;
  });

  it('blur (releaseAllKeys) still clears every physical key', () => {
    const c = cam();
    c.handleKeyDown('KeyW');
    c.handleKeyDown('ArrowUp');
    c.releaseAllKeys();
    expect(c.isMovingForward).toBe(false);
    // The next press after blur works and releases normally.
    c.handleKeyDown('ArrowUp');
    expect(c.isMovingForward).toBe(true);
    c.handleKeyUp('ArrowUp');
    expect(c.isMovingForward).toBe(false);
  });

  it('an external release (simulateKeyUp) does not leave a stale press that blocks the next one', () => {
    const c = cam();
    c.handleKeyDown('KeyD');
    c.simulateKeyUp('KeyD');
    expect(c.isTurningRight).toBe(false);
    c.handleKeyDown('KeyD');
    expect(c.isTurningRight).toBe(true);
  });

  it('an explicit simulateKeyUp forgets the physical keys that held the action, so a later mouse hold releases', () => {
    const c = cam();
    const el = new EventTarget();
    c.bind(el as unknown as HTMLElement);
    const keyTr = c.keyTranslator;
    c.keyTranslator = (code) => (code === 'MouseButton3' ? 'KeyW' : keyTr(code));
    (g.document as { pointerLockElement?: unknown }).pointerLockElement = {};
    const mouse = (type: string) => { const e = new Event(type, { cancelable: true }); Object.assign(e, { button: 3 }); el.dispatchEvent(e); };
    c.handleKeyDown('KeyW');
    c.simulateKeyUp('KeyW'); // the agent's release; the physical W entry must not outlive it
    mouse('mousedown');
    expect(c.isMovingForward).toBe(true);
    mouse('mouseup');
    expect(c.isMovingForward).toBe(false);
    delete (g.document as { pointerLockElement?: unknown }).pointerLockElement;
  });

  describe('a bound mouse button whose release the window never saw', () => {
    function mouseRig() {
      const c = cam();
      const el = new EventTarget();
      c.bind(el as unknown as HTMLElement);
      const keyTr = c.keyTranslator;
      c.keyTranslator = (code) => (code === 'MouseButton3' ? 'KeyW' : keyTr(code));
      (g.document as { pointerLockElement?: unknown }).pointerLockElement = {};
      const mouse = (type: string) => { const e = new Event(type, { cancelable: true }); Object.assign(e, { button: 3 }); el.dispatchEvent(e); };
      return { c, mouse };
    }
    afterAll(() => { delete (g.document as { pointerLockElement?: unknown }).pointerLockElement; });

    it('button down, blur, then W down and up: forward stops (the stale button does not hold it)', () => {
      const { c, mouse } = mouseRig();
      mouse('mousedown');
      expect(c.isMovingForward).toBe(true);
      c.releaseAllKeys(); // alt-tab; the button is let go outside the window, no mouseup
      expect(c.isMovingForward).toBe(false);
      c.handleKeyDown('KeyW');
      expect(c.isMovingForward).toBe(true);
      c.handleKeyUp('KeyW');
      expect(c.isMovingForward).toBe(false);
    });

    it('the late mouseup still routes to the button (nothing stuck, no left-click fall-through) and releases nothing it no longer holds', () => {
      const { c, mouse } = mouseRig();
      let leftFalls = 0;
      const orig = c.mouseLeftButton.bind(c);
      c.mouseLeftButton = (down: boolean) => { leftFalls++; return orig(down); };
      mouse('mousedown');
      c.releaseAllKeys();
      c.handleKeyDown('KeyW'); // a fresh W press held while the stale mouseup arrives
      mouse('mouseup');
      expect(c.isMovingForward).toBe(true); // the stale mouseup does not release W
      expect(leftFalls).toBe(0);
      c.handleKeyUp('KeyW');
      expect(c.isMovingForward).toBe(false);
      // The button works again afterwards.
      mouse('mousedown');
      expect(c.isMovingForward).toBe(true);
      mouse('mouseup');
      expect(c.isMovingForward).toBe(false);
    });

    it('a stale mouseup does not release an action something else (the agent) holds', () => {
      const { c, mouse } = mouseRig();
      mouse('mousedown');
      c.releaseAllKeys();
      c.simulateKeyDown('KeyW', 'agent');
      mouse('mouseup');
      expect(c.isMovingForward).toBe(true);
      c.simulateKeyUp('KeyW', 'agent');
      expect(c.isMovingForward).toBe(false);
    });
  });
});
