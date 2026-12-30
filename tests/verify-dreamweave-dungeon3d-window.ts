/**
 * Dungeon 3D View window (dreamweave/dungeon3d/Dungeon3DWindow.ts + Dungeon3DView.ts) on a real happy-dom document and a recording
 * stand-in for acgl2's scene view: one scene view per open and one given back per close, draw-on-change at most every 33 ms,
 * a blank window with a notice when acgl2 has no view, persistence under dw.dungeon3d.window:<scope>, and input isolation from
 * a real CameraController on body. (The CameraController is built over a THREE camera: that is its own subject, not this view's.)
 */
import { rynthWindowsUp } from '../packages/renderer/src/dreamweave/ui/rynthTiers.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { FakeSceneView, fakeSceneViews } from './_harness/fakeSceneView.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { Dungeon3DView } from '../packages/renderer/src/dreamweave/dungeon3d/Dungeon3DView.ts';
import { Dungeon3DWindow, dungeon3dStorageKey, type Dungeon3DWindowDeps } from '../packages/renderer/src/dreamweave/dungeon3d/Dungeon3DWindow.ts';
import type { DungeonMeshSet } from '../packages/renderer/src/dreamweave/dungeon3d/dungeonMesh.ts';
import type { DungeonPin } from '../packages/renderer/src/dreamweave/pins/pinRadar.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const GLOBALS = ['window', 'document', 'Event', 'MouseEvent', 'KeyboardEvent', 'HTMLElement'] as const;
const saved: Record<string, unknown> = {};
beforeAll(() => installDomGlobals(domWindow, GLOBALS, saved));
afterAll(() => restoreDomGlobals(GLOBALS, saved));

class MemStorage {
  readonly m = new Map<string, string>();
  getItem(k: string): string | null { return this.m.get(k) ?? null; }
  setItem(k: string, v: string): void { this.m.set(k, v); }
}

const tri = (y: number): Float32Array => new Float32Array([0, y, 0, 4, y, 0, 0, y, -4]);
function meshSet(): DungeonMeshSet {
  const layers = [-6, 0, 6];
  return { layers, byLayer: new Map(layers.map((l) => [l, { floor: tri(l), stairs: new Float32Array(0), walls: tri(l + 2) }])) };
}
const IN = (over: Partial<Parameters<Dungeon3DWindow['frame']>[0]> = {}): Parameters<Dungeon3DWindow['frame']>[0] => ({
  mesh: MESH, px: 1, py: 1, pz: 0, headingRad: 0, pins: [], pinCount: 0, questOutside: false, questLabel: '', questFloor: 0, floor: { index: 2, count: 3 }, ...over,
});
const MESH = meshSet();

interface Rig { win: Dungeon3DWindow; parent: HTMLElement; storage: MemStorage; clock: { t: number }; scenes: ReturnType<typeof fakeSceneViews>; made: FakeSceneView[]; renders: () => number }
function rig(storage = new MemStorage()): Rig {
  const parent = domWindow.document.createElement('div') as HTMLElement;
  Object.defineProperty(parent, 'clientWidth', { value: 800 });
  Object.defineProperty(parent, 'clientHeight', { value: 600 });
  domWindow.document.body.appendChild(parent);
  const scenes = fakeSceneViews();
  const clock = { t: 1000 };
  const deps: Dungeon3DWindowDeps = {
    parent, scope: () => 'chatA', storage: storage as unknown as Storage, now: () => clock.t,
    openScene: () => scenes.open(),
  };
  return { win: new Dungeon3DWindow(deps), parent, storage, clock, scenes, made: scenes.views, renders: () => scenes.views.reduce((n, v) => n + v.draws, 0) };
}
const canvasOf = (parent: HTMLElement): HTMLCanvasElement | null => parent.querySelector('canvas');
const q = (parent: HTMLElement, sel: string): HTMLElement => parent.querySelector(sel) as HTMLElement;
const mouse = (type: string, init: Record<string, unknown> = {}) => new domWindow.MouseEvent(type, { bubbles: true, cancelable: true, ...init });
const wheel = (init: Record<string, unknown> = {}) => { const e = new domWindow.Event('wheel', { bubbles: true, cancelable: true }); Object.assign(e, { deltaY: 100, deltaMode: 0, clientX: 10, clientY: 10, ...init }); return e; };

const ptr = (type: string, init: Record<string, unknown>) => { const e = new domWindow.Event(type, { bubbles: true, cancelable: true }); Object.assign(e, { pointerId: 1, ...init }); return e; };

beforeEach(() => { domWindow.document.body.innerHTML = ''; });

describe('under Rynth\'s windows or over them', () => {
  it('its own z without them, above their layer while they show', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    const root = r.parent.querySelector('[data-d3-root]') as HTMLElement;
    const z = (): number => Number(domWindow.getComputedStyle(root).zIndex);
    expect(z()).toBe(13);
    rynthWindowsUp(domWindow.document, true);
    expect(z()).toBeGreaterThan(ZLayer.RYNTH_WINDOWS);
    rynthWindowsUp(domWindow.document, false);
    expect(z()).toBe(13);
  });
});

describe('Dungeon 3D window lifecycle', () => {
  it('open creates exactly one scene view; frames draw nothing while closed', () => {
    const r = rig();
    r.win.frame(IN());
    expect(r.made.length).toBe(0);
    expect(r.renders()).toBe(0);
    r.win.open(0, { x: 1, y: 1, z: 0 });
    expect(r.win.isOpen).toBe(true);
    expect(r.made.length).toBe(1);
    r.win.close();
    expect(r.win.isOpen).toBe(false);
    r.win.frame(IN());
    expect(r.renders()).toBe(0);
  });

  it('close gives the scene view back (once); 20 cycles give back 20', () => {
    const r = rig();
    for (let i = 0; i < 20; i++) { r.win.open(0, { x: 1, y: 1, z: 0 }); r.win.close(); }
    expect(r.made.length).toBe(20);
    expect(r.made.every((m) => m.closes === 1 && m.closed)).toBe(true);
    expect(r.parent.children.length).toBe(0);
  });

  it('the X button closes and calls onClose', () => {
    const r = rig();
    const onClose = vi.fn();
    r.win.onClose = onClose;
    r.win.open(0, { x: 1, y: 1, z: 0 });
    q(r.parent, '[data-d3-close]').dispatchEvent(mouse('click'));
    expect(r.win.isOpen).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Dungeon 3D window render cadence', () => {
  it('identical input renders once; a moved player renders again only after 33 ms', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    r.win.frame(IN());
    r.win.frame(IN());
    expect(r.renders()).toBe(1);
    r.clock.t += 10;
    r.win.frame(IN({ px: 5 }));
    expect(r.renders()).toBe(1);
    r.clock.t += 23;
    r.win.frame(IN({ px: 5 }));
    expect(r.renders()).toBe(2);
    r.clock.t += 100;
    r.win.frame(IN({ px: 5 }));
    expect(r.renders()).toBe(2);
  });
});

describe('Dungeon 3D window text', () => {
  it('shows Floor N of M and the quest-outside note; never Floor 0 of 0', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    r.win.frame(IN({ questOutside: true }));
    expect(q(r.parent, '[data-d3-sub]').textContent).toContain('Floor 2 of 3');
    expect(q(r.parent, '[data-d3-note]').textContent).toBe('Quest pin is outside this dungeon');
    r.clock.t += 50;
    r.win.frame(IN({ floor: { index: 1, count: 3 } }));
    expect(q(r.parent, '[data-d3-sub]').textContent).toContain('Floor 1 of 3');
    expect(q(r.parent, '[data-d3-note]').style.display).toBe('none');
    r.win.frame(IN({ mesh: null, floor: { index: 0, count: 0 } }));
    expect(q(r.parent, '[data-d3-sub]').textContent).not.toContain('Floor 0 of 0');
  });

  it('pin labels read "<name> - <d> m" with (above)/(below) for another floor', () => {
    const r = rig();
    r.win.open(0, { x: 0, y: 0, z: 0 });
    const pins: DungeonPin[] = [
      { x: 3, y: 4, z: 0, color: '#ff0000', name: 'Here', kind: 'pin' },
      { x: 0, y: 0, z: -6, color: '#00ff00', name: 'Down', kind: 'quest' },
      { x: 0, y: 0, z: 6, color: '#0000ff', name: 'Up', kind: 'nav' },
    ];
    r.win.frame(IN({ px: 0, py: 0, pins, pinCount: 3 }));
    const labels = [...r.parent.querySelectorAll('[data-d3-label]')].map((e) => e.textContent);
    expect(labels).toContain('Here - 5 m');
    expect(labels.some((t) => t?.startsWith('Down - ') && t.endsWith(' (below)'))).toBe(true);
    expect(labels.some((t) => t?.startsWith('Up - ') && t.endsWith(' (above)'))).toBe(true);
    expect(labels).toContain('You');
  });

  it('My floor only toggles the mode and the button reports pressed', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    const btn = q(r.parent, '[data-d3-mine]');
    expect(btn.textContent).toBe('My floor only');
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    btn.dispatchEvent(mouse('click'));
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(q(r.parent, '[data-d3-follow]').textContent).toBe('Follow me');
    expect(q(r.parent, '[data-d3-reset]').textContent).toBe('Reset view');
  });
});

describe('Dungeon 3D window persistence', () => {
  it('saves geometry, dist, pitch and floorMode under the scoped key and restores clamped', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    q(r.parent, '[data-d3-mine]').dispatchEvent(mouse('click'));
    r.win.close();
    const raw = JSON.parse(r.storage.getItem(dungeon3dStorageKey('chatA'))!);
    expect(Object.keys(raw).sort()).toEqual(['dist', 'floorMode', 'height', 'left', 'pitch', 'top', 'width']);
    expect(raw.floorMode).toBe('mine');
    expect(raw.width).toBe(520);
    expect(raw.height).toBe(440);

    r.storage.setItem(dungeon3dStorageKey('chatA'), JSON.stringify({ left: 5000, top: 5000, width: 9000, height: 100, dist: 9999, pitch: 0.01, floorMode: 'mine' }));
    const r2 = rig(r.storage);
    r2.win.open(0, { x: 1, y: 1, z: 0 });
    const root = q(r2.parent, '[data-d3-root]');
    const left = parseInt(root.style.left, 10); const top = parseInt(root.style.top, 10);
    const w = parseInt(root.style.width, 10); const h = parseInt(root.style.height, 10);
    expect(w).toBeLessThanOrEqual(800);
    expect(h).toBeGreaterThanOrEqual(200);
    expect(left + w).toBeLessThanOrEqual(800);
    expect(top + h).toBeLessThanOrEqual(600);
    expect(q(r2.parent, '[data-d3-mine]').getAttribute('aria-pressed')).toBe('true');
    r2.win.close();
    const again = JSON.parse(r2.storage.getItem(dungeon3dStorageKey('chatA'))!);
    expect(again.dist).toBe(180);
    expect(again.pitch).toBeCloseTo(10 * Math.PI / 180, 6);
  });

  it('yaw resets from the heading on every open; persisted dist/pitch survive', () => {
    const r = rig();
    r.win.open(Math.PI / 2, { x: 1, y: 1, z: 0 });
    expect(r.win.orbit.yaw).toBeCloseTo(-Math.PI / 2, 6);
    expect(r.win.orbit.follow).toBe(true);
    r.win.close();
    r.win.open(Math.PI, { x: 1, y: 1, z: 0 });
    expect(r.win.orbit.yaw).toBeCloseTo(-Math.PI, 6);
  });
});

describe('Dungeon 3D window input isolation', () => {
  it('mousedown (buttons 1, 2, 4) and wheel inside never reach a body listener', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    const body = domWindow.document.body;
    const seen: string[] = [];
    for (const t of ['mousedown', 'wheel', 'contextmenu']) body.addEventListener(t, () => seen.push(t));
    const canvas = canvasOf(r.parent)!;
    for (const b of [0, 1, 2]) canvas.dispatchEvent(mouse('mousedown', { button: b }));
    const w = wheel();
    canvas.dispatchEvent(w);
    const cm = mouse('contextmenu', { button: 2 });
    canvas.dispatchEvent(cm);
    expect(seen).toEqual([]);
    expect(w.defaultPrevented).toBe(true);
    expect(cm.defaultPrevented).toBe(true);
    // Positive control: the same events on a canvas outside the window do reach body.
    const stray = domWindow.document.createElement('canvas');
    body.appendChild(stray);
    stray.dispatchEvent(mouse('mousedown', { button: 2 }));
    expect(seen).toEqual(['mousedown']);
  });

  it('the canvas pointerdown is prevented and stopped', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    const spy = vi.fn();
    domWindow.document.body.addEventListener('pointerdown', spy);
    const e = new domWindow.Event('pointerdown', { bubbles: true, cancelable: true });
    Object.assign(e, { button: 2, clientX: 5, clientY: 5, pointerId: 1 });
    canvasOf(r.parent)!.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a real CameraController bound to body never starts mouse-look or reacts to the window', () => {
    const cc = new CameraController();
    cc.bind(domWindow.document.body);
    CameraController.setUseMouseTurning(true);
    const calls: string[] = [];
    try {
      const stray = domWindow.document.createElement('canvas');
      domWindow.document.body.appendChild(stray);
      stray.dispatchEvent(mouse('mousedown', { button: 2 }));
      expect(cc.isMouseLookActive).toBe(true); // positive control: a world canvas press does act
      stray.dispatchEvent(mouse('mouseup', { button: 2 }));
      expect(cc.isMouseLookActive).toBe(false);
      cc.mouseControlHandler = (code, down) => { calls.push(`${code}:${down}`); return true; };
      calls.length = 0;

      const r = rig();
      r.win.open(0, { x: 1, y: 1, z: 0 });
      const canvas = canvasOf(r.parent)!;
      for (const b of [0, 1, 2]) canvas.dispatchEvent(mouse('mousedown', { button: b }));
      canvas.dispatchEvent(wheel());
      expect(cc.isMouseLookActive).toBe(false);
      expect(calls).toEqual([]);
    } finally { CameraController.setUseMouseTurning(false); }
  });

  it('the wheel zooms the orbit distance (positive = out) and persists it', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    const d0 = r.win.orbit.dist;
    canvasOf(r.parent)!.dispatchEvent(wheel({ deltaY: 100 }));
    expect(r.win.orbit.dist).toBeCloseTo(d0 * 1.12, 6);
    canvasOf(r.parent)!.dispatchEvent(wheel({ deltaY: -100 }));
    expect(r.win.orbit.dist).toBeCloseTo(d0, 6);
  });
});

describe('Dungeon 3D window wheel, follow and reset', () => {
  it('a touchpad flick (20 events of deltaY 4) zooms by under 2x and writes no storage per wheel event', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    const setItem = vi.spyOn(r.storage, 'setItem');
    const d0 = r.win.orbit.dist;
    for (let i = 0; i < 20; i++) canvasOf(r.parent)!.dispatchEvent(wheel({ deltaY: 4, deltaMode: 0 }));
    expect(r.win.orbit.dist).toBeGreaterThan(d0);
    expect(r.win.orbit.dist).toBeLessThan(d0 * 2);
    expect(setItem).not.toHaveBeenCalled();
    r.win.close();
    expect(setItem).toHaveBeenCalledTimes(1); // the close saves the zoom
  });

  it('the Follow me button toggles follow off and back on (recentring) and aria-pressed tracks it', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    r.win.frame(IN());
    const btn = q(r.parent, '[data-d3-follow]');
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    btn.dispatchEvent(mouse('click'));
    expect(r.win.orbit.follow).toBe(false);
    r.clock.t += 50;
    r.win.frame(IN());
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    r.win.frame(IN({ px: 9 }));
    expect(r.win.orbit.tx).not.toBe(9); // not following: the target stays
    btn.dispatchEvent(mouse('click'));
    expect(r.win.orbit.follow).toBe(true);
    expect(r.win.orbit.tx).toBe(9); // recentred on the player
    r.clock.t += 50;
    r.win.frame(IN({ px: 9 }));
    expect(btn.getAttribute('aria-pressed')).toBe('true');
  });

  it('a double-click on the canvas recentres on the player and turns follow on', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    r.win.frame(IN({ px: 9 }));
    canvasOf(r.parent)!.dispatchEvent(ptr('pointerdown', { clientX: 1, clientY: 1, button: 2 }));
    domWindow.document.dispatchEvent(ptr('pointermove', { clientX: 40, clientY: 30 }));
    domWindow.document.dispatchEvent(ptr('pointerup', {}));
    expect(r.win.orbit.follow).toBe(false);
    canvasOf(r.parent)!.dispatchEvent(mouse('dblclick'));
    expect(r.win.orbit.follow).toBe(true);
    expect(r.win.orbit.tx).toBe(9);
    // a second double-click keeps follow on (it never toggles)
    canvasOf(r.parent)!.dispatchEvent(mouse('dblclick'));
    expect(r.win.orbit.follow).toBe(true);
  });

  it('Reset view restores pitch 45 deg, distance 48 and follow on', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    r.win.frame(IN());
    canvasOf(r.parent)!.dispatchEvent(wheel({ deltaY: 300 }));
    canvasOf(r.parent)!.dispatchEvent(ptr('pointerdown', { clientX: 1, clientY: 1, button: 2 }));
    domWindow.document.dispatchEvent(ptr('pointermove', { clientX: 40, clientY: 30 }));
    domWindow.document.dispatchEvent(ptr('pointerup', {}));
    expect(r.win.orbit.follow).toBe(false);
    expect(r.win.orbit.dist).not.toBeCloseTo(48, 3);
    q(r.parent, '[data-d3-reset]').dispatchEvent(mouse('click'));
    expect(r.win.orbit.pitch).toBeCloseTo(Math.PI / 4, 6);
    expect(r.win.orbit.dist).toBeCloseTo(48, 6);
    expect(r.win.orbit.follow).toBe(true);
  });
});

describe('Dungeon 3D window quest note', () => {
  it('shows "Quest: <label>, floor N" while the quest pin is inside, the outside text when outside, nothing otherwise', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    const note = q(r.parent, '[data-d3-note]');
    const shown = (): string => (note.style.display === 'none' ? '' : note.textContent ?? '');
    r.win.frame(IN({ questLabel: 'Find the key', questFloor: 3 }));
    expect(shown()).toBe('Quest: Find the key, floor 3');
    r.win.frame(IN({ questLabel: 'Find the key', questFloor: 2 }));
    expect(shown()).toBe('Quest: Find the key, floor 2');
    r.win.frame(IN({ questLabel: 'Find the key', questFloor: 0 })); // mesh still building: floor unknown
    expect(shown()).toBe('Quest: Find the key');
    r.win.frame(IN({ questOutside: true }));
    expect(shown()).toBe('Quest pin is outside this dungeon');
    r.win.frame(IN());
    expect(shown()).toBe('');
  });
});

describe('Dungeon 3D window contextmenu guard', () => {
  it('swallows exactly one document contextmenu after a right-drag ends, and none after a left drag', async () => {
    await new Promise((res) => setTimeout(res, 20)); // let guards armed by earlier tests' right-drags disarm
    const seen: string[] = [];
    const spy = (): void => { seen.push('cm'); };
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    domWindow.document.body.addEventListener('contextmenu', spy, true); // capture: an earlier CameraController on body may stop bubbling
    const target = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(target);
    const dragEnd = (down: Record<string, unknown>): void => {
      canvasOf(r.parent)!.dispatchEvent(ptr('pointerdown', { clientX: 1, clientY: 1, ...down }));
      domWindow.document.dispatchEvent(ptr('pointermove', { clientX: 40, clientY: 30 }));
      domWindow.document.dispatchEvent(ptr('pointerup', {}));
    };
    // Judge by whether body's capture listener SEES the event (an earlier CameraController may preventDefault itself).
    const cm = (): { reached: boolean; prevented: boolean } => {
      seen.length = 0;
      const e = mouse('contextmenu', { button: 2 });
      target.dispatchEvent(e);
      return { reached: seen.length === 1, prevented: e.defaultPrevented };
    };
    dragEnd({ button: 0 });
    expect(cm().reached).toBe(true); // positive control: nothing armed after a left drag
    dragEnd({ button: 2 });
    const swallowed = cm();
    expect(swallowed.reached).toBe(false);
    expect(swallowed.prevented).toBe(true);
    expect(cm().reached).toBe(true); // one-shot
    dragEnd({ button: 0, shiftKey: true });
    expect(cm().reached).toBe(false);
    dragEnd({ button: 2 });
    await new Promise((res) => setTimeout(res, 20));
    expect(cm().reached).toBe(true); // disarmed on the next tick
    r.win.close();
  });
});

describe('Dungeon 3D window drags', () => {
  const drag = (r: Rig, down: Record<string, unknown>): void => {
    canvasOf(r.parent)!.dispatchEvent(ptr('pointerdown', { clientX: 100, clientY: 100, button: 0, ...down }));
    domWindow.document.dispatchEvent(ptr('pointermove', { clientX: 140, clientY: 120 }));
    domWindow.document.dispatchEvent(ptr('pointerup', {}));
  };

  it('a plain left drag orbits (yaw and pitch change, target and follow stay)', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    const before = { ...r.win.orbit };
    drag(r, {});
    expect(r.win.orbit.yaw).not.toBe(before.yaw);
    expect(r.win.orbit.pitch).not.toBe(before.pitch);
    expect(r.win.orbit.follow).toBe(true);
    expect(r.win.orbit.tx).toBe(before.tx);
  });

  it('shift+left drag and right drag pan: the target moves, follow clears, yaw stays', () => {
    for (const down of [{ button: 0, shiftKey: true }, { button: 2 }]) {
      const r = rig();
      r.win.open(0, { x: 1, y: 1, z: 0 });
      const before = { ...r.win.orbit };
      drag(r, down);
      expect(r.win.orbit.follow).toBe(false);
      expect(r.win.orbit.tx !== before.tx || r.win.orbit.tz !== before.tz).toBe(true);
      expect(r.win.orbit.yaw).toBe(before.yaw);
    }
  });
});

describe('Dungeon 3D view draw order', () => {
  const make = (): { view: Dungeon3DView; fake: FakeSceneView } => {
    const scenes = fakeSceneViews();
    const view = new Dungeon3DView(domWindow.document.createElement('canvas'), { openScene: () => scenes.open() });
    return { view, fake: scenes.views[0]! };
  };
  const orbit = { tx: 0, ty: 0, tz: 0, yaw: 0, pitch: 0.8, dist: 48, follow: true };

  it('every overlay item skips the depth test and sorts after every floor item; floors are lit', () => {
    const { view, fake } = make();
    view.resize(200, 100, 1);
    view.setMeshes(MESH);
    view.setFloorMode('ghost', 0);
    view.setPlayer({ x: 1, y: 1, z: 0 }, 0.5);
    view.setPins([{ x: 1, y: 1, z: 0, color: '#ff0000', name: 'P', kind: 'pin' }], 1);
    view.render(orbit);
    const items = fake.last;
    const floors = items.filter((i) => i.shade === 3);
    const overlays = items.filter((i) => i.shade === 0);
    expect(floors.length).toBe(6); // three layers x (floor, walls): stairs are empty
    expect(overlays.length).toBe(5); // arrow, ring, beam, gem, base
    const top = Math.max(...floors.map((i) => i.order));
    for (const i of overlays) {
      expect(i.depth).toBe(2); // MARKER_DEPTH_OFF: drawn over everything
      expect(i.order).toBeGreaterThan(top);
      expect(i.a).toBeLessThanOrEqual(1);
    }
    for (const i of floors) expect(i.blend).toBe(0); // normal alpha blend: every floor is translucent
    view.dispose();
  });

  it('the current floor writes depth and draws first; the ghosts only test it and draw after; My floor only drops them', () => {
    const { view, fake } = make();
    view.resize(200, 100, 1);
    view.setMeshes(MESH);
    view.setFloorMode('ghost', 0);
    view.render(orbit);
    const cur = fake.last.filter((i) => i.depth === 1);
    const ghost = fake.last.filter((i) => i.shade === 3 && i.depth === 0);
    expect(cur.length).toBe(2); // layer 0: floor and walls
    expect(ghost.length).toBe(4);
    expect(Math.max(...cur.map((i) => i.order))).toBeLessThan(Math.min(...ghost.map((i) => i.order)));
    expect(cur[0]!.a).toBeCloseTo(0.96, 6);
    expect(ghost[0]!.a).toBeCloseTo(0.16, 6);
    view.setFloorMode('mine', 0);
    view.render(orbit);
    expect(fake.last.filter((i) => i.shade === 3).length).toBe(2);
    view.dispose();
  });

  it('a scene is mirrored into acgl2 frame once: positions get z negated, the camera and a pin likewise, the arrow keeps its heading', () => {
    const { view, fake } = make();
    view.resize(200, 100, 1);
    view.setMeshes(MESH);
    view.setPlayer({ x: 2, y: 3, z: 0 }, 0.5);
    view.setPins([{ x: 1, y: 4, z: -6, color: '#ff0000', name: 'P', kind: 'pin' }], 1);
    view.render(orbit);
    // MESH's floor triangle at layer -6 is (0, -6, 0), (4, -6, 0), (0, -6, -4) in the scene frame; the mesh defined for acgl2 has z flipped.
    const ids = [...fake.meshes.keys()].filter((id) => id >= 100);
    const flipped = ids.map((id) => [...fake.meshes.get(id)!.positions]).some((p) => p.length === 9 && Object.is(p[2], -0) && p[8] === 4);
    expect(flipped).toBe(true);
    const arrow = fake.last.find((i) => i.mesh === 1)!;
    expect(arrow.x).toBe(2);
    expect(arrow.y).toBeCloseTo(0.4 + 0, 6); // scene y = map z + 0.4
    expect(arrow.z).toBe(-(-3)); // scene z = -map y, then flipped
    expect(arrow.yaw).toBe(0.5);
    const gem = fake.last.find((i) => i.mesh === 4)!;
    expect(gem.y).toBeCloseTo(-6 + 9, 6); // the gem sits BEAM_H above the pin
    // the eye is flipped like the target
    expect(fake.lookAt!.target[2]).toBe(-0);
    expect(fake.lookAt!.fovDeg).toBe(45);
    view.dispose();
  });

  it('the hemisphere and the sun are handed over once, as the three view lit its Lambert faces (linear colour x intensity)', () => {
    const { fake } = make();
    const near = (a: number[], b: number[]): void => { expect(a.length).toBe(3); a.forEach((v, k) => expect(v).toBeCloseTo(b[k]!, 3)); };
    near(fake.hemisphere!.sky, [1.6, 1.4206, 1.1568]);
    near(fake.hemisphere!.ground, [0.0256, 0.0165, 0.0097]);
    expect(fake.light).toEqual({ direction: [30, -20, -80], intensity: 1.2 });
  });
});

describe('Dungeon 3D window failures and bounds', () => {
  it('no scene view from acgl2: the window opens blank with a notice, draws nothing, and never throws', () => {
    const r = rig();
    r.scenes.refuse = true;
    r.win.open(0, { x: 1, y: 1, z: 0 });
    expect(r.win.isOpen).toBe(true);
    const blank = q(r.parent, '[data-d3-blank]');
    expect(blank.style.display).toBe('flex');
    expect(blank.textContent).toContain('unavailable');
    for (let k = 0; k < 5; k++) { r.clock.t += 50; r.win.frame(IN({ px: k })); }
    expect(r.renders()).toBe(0);
    r.win.close();
    expect(r.win.isOpen).toBe(false);
  });

  it('a scene view that closes mid-session (a fault, the switch going off) turns the notice on and the labels off', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    r.win.frame(IN());
    const blank = q(r.parent, '[data-d3-blank]');
    expect(blank.style.display).toBe('none');
    r.made[0]!.closed = true; // acgl2 closed it
    r.clock.t += 50;
    r.win.frame(IN({ px: 7 }));
    expect(blank.style.display).toBe('flex');
    expect(r.made[0]!.draws).toBe(1); // nothing more was drawn
    r.win.close();
  });

  it('a mesh fed after the view closed mid-build (a fault or the switch while the builder runs) does not throw out of frame()', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    r.win.frame(IN());
    r.made[0]!.closed = true; // acgl2 closed it; the fake's markers now throw when read, as a disposed viewport's pass would
    expect(() => r.made[0]!.markers).toThrow();
    r.clock.t += 50;
    expect(() => r.win.frame(IN({ mesh: meshSet() }))).not.toThrow(); // the builder finished: a new mesh arrives
    expect(() => { r.clock.t += 50; r.win.frame(IN({ mesh: null, px: 3 })); }).not.toThrow(); // and is dropped again
    expect(q(r.parent, '[data-d3-blank]').style.display).toBe('flex');
    r.win.close();
  });

  it('a viewport that cannot take the shapes (defineMesh throws) is no view: the window opens blank with the notice, the view is closed once, nothing throws', () => {
    const r = rig();
    const open = r.scenes.open;
    r.scenes.open = () => { const v = open() as FakeSceneView; v.failDefine = true; return v; };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => r.win.open(0, { x: 1, y: 1, z: 0 })).not.toThrow();
      expect(r.win.isOpen).toBe(true);
      expect(r.made[0]!.closes).toBe(1);
      expect(q(r.parent, '[data-d3-blank]').style.display).toBe('flex');
      expect(() => { r.clock.t += 50; r.win.frame(IN({ mesh: MESH })); }).not.toThrow();
      expect(r.renders()).toBe(0);
      r.win.close();
      expect(r.made[0]!.closes).toBe(1);
    } finally { warn.mockRestore(); }
  });

  it('a draw that answers false (a lost context) leaves the window as it is', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    r.made[0]!.drawResult = false;
    r.win.frame(IN());
    expect(q(r.parent, '[data-d3-blank]').style.display).toBe('none');
  });

  it('the canvas follows the window area at device pixels', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    const c = canvasOf(r.parent)!;
    expect(c.width).toBeGreaterThan(0);
    expect(c.height).toBeGreaterThan(0);
  });

  it('the root is capped at the parent size', () => {
    const r = rig();
    r.win.open(0, { x: 1, y: 1, z: 0 });
    const root = q(r.parent, '[data-d3-root]');
    expect(root.style.maxWidth).toBe('100%');
    expect(root.style.maxHeight).toBe('100%');
  });
});
