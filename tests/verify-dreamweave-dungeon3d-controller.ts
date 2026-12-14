/**
 * Dungeon 3D View controller (dreamweave/dungeon3d/dungeon3dController.ts + radarButton.ts) on a real happy-dom document and
 * the real window over a recording scene view: the radar button follows the map and the open state, only a drop or a session end closes
 * the window (never a null map for a frame), a rebuilt radar gets its button back, the mesh builder runs off the frame and is
 * cancelled on a drop, and the keybind action reaches the host and is hidden outside DreamWeave + the square radar.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { fakeSceneViews } from './_harness/fakeSceneView.js';
import { Dungeon3DController, type Dungeon3DControllerInput } from '../packages/renderer/src/dreamweave/dungeon3d/dungeon3dController.ts';
import type { DungeonMeshSet } from '../packages/renderer/src/dreamweave/dungeon3d/dungeonMesh.ts';
import type { DungeonMap } from '../packages/renderer/src/ui/maps/dungeonMapModel.ts';
import type { PinRadarFeed } from '../packages/renderer/src/dreamweave/pins/pinRadar.ts';
import { dispatchGameAction, type ActionHost } from '../packages/renderer/src/input/ActionDispatch.js';
import {
  DUNGEON_3D_ACTION, CLIENT_KEYBIND_ACTIONS, CLIENT_ACTION_INPUT_MAP, dungeon3dHiddenKeybindActions,
} from '../packages/renderer/src/input/KeybindClientActions.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const GLOBALS = ['window', 'document', 'Event', 'MouseEvent', 'KeyboardEvent', 'HTMLElement'] as const;
const saved: Record<string, unknown> = {};
beforeAll(() => installDomGlobals(domWindow, GLOBALS, saved));
afterAll(() => restoreDomGlobals(GLOBALS, saved));

const MAP = { layers: new Map([[0, []], [6, []]]) } as unknown as DungeonMap;
const MAP2 = { layers: new Map([[0, []]]) } as unknown as DungeonMap;
const FEED: PinRadarFeed = {
  isDreamWeave: false, store: null, viewer: { x: 0, y: 0, z: 0 }, playerInDungeon: true, dungeonLandblockId: 0x01f60000, currentSurfaceCellId: 0,
};
const IN = (map: DungeonMap | null, over: Partial<Dungeon3DControllerInput> = {}): Dungeon3DControllerInput => (
  { map, px: 5, py: 6, pz: 0, headingRad: 0, pins: FEED, ...over });
const MESH: DungeonMeshSet = { layers: [0, 6], byLayer: new Map() };

function rig(opts: { noScene?: boolean } = {}) {
  const parent = domWindow.document.createElement('div') as HTMLElement;
  Object.defineProperty(parent, 'clientWidth', { value: 800 });
  Object.defineProperty(parent, 'clientHeight', { value: 600 });
  domWindow.document.body.appendChild(parent);
  const radar = (): HTMLElement => { const r = domWindow.document.createElement('div') as HTMLElement; domWindow.document.body.appendChild(r); return r; };
  const queue: Array<(tr: () => number) => void> = [];
  const builders: Array<{ steps: number; cancelled: boolean; result: DungeonMeshSet | 'pending'; map: DungeonMap }> = [];
  const scenes = fakeSceneViews();
  scenes.refuse = opts.noScene === true;
  const c = new Dungeon3DController({
    parent, scope: () => 's', now: () => 0,
    openScene: () => scenes.open(),
    schedule: (run) => { queue.push(run); },
    createMeshBuilder: (map) => {
      const b = { steps: 0, cancelled: false, result: 'pending' as DungeonMeshSet | 'pending', map };
      builders.push(b);
      return { step: () => { b.steps++; return b.result; }, cancel: () => { b.cancelled = true; } };
    },
  });
  const runQueue = (): void => { const q = queue.splice(0); for (const f of q) f(() => 10); };
  return { c, parent, radar, queue, builders, runQueue, renderers: () => scenes.views.length, blank: () => parent.querySelector('[data-d3-blank]') as HTMLElement | null };
}
const btn = (root: HTMLElement): HTMLElement | null => root.querySelector('[data-dungeon3d-button]');
const pressed = (root: HTMLElement): string | null => btn(root)?.getAttribute('aria-pressed') ?? null;
const hidden = (root: HTMLElement): boolean => btn(root)?.style.display === 'none';
const win = (parent: HTMLElement): HTMLElement | null => parent.querySelector('canvas');

describe('Dungeon 3D controller button and open state', () => {
  it('the button is hidden until a map is present and shown after', () => {
    const r = rig(); const root = r.radar(); r.c.attachRadar(root);
    expect(btn(root)).not.toBeNull();
    expect(btn(root)!.textContent).toBe('3D');
    expect(hidden(root)).toBe(true);
    r.c.frame(IN(null), 0);
    expect(hidden(root)).toBe(true);
    r.c.frame(IN(MAP), 16);
    expect(hidden(root)).toBe(false);
  });

  it('toggle does nothing without a map; with one it opens and closes and keeps the pressed state in step', () => {
    const r = rig(); const root = r.radar(); r.c.attachRadar(root);
    r.c.toggle();
    expect(win(r.parent)).toBeNull();
    r.c.frame(IN(MAP), 0);
    r.c.toggle();
    expect(win(r.parent)).not.toBeNull();
    expect(pressed(root)).toBe('true');
    r.c.toggle();
    expect(win(r.parent)).toBeNull();
    expect(pressed(root)).toBe('false');
  });

  it('clicking the button toggles, and the click does not bubble', () => {
    const r = rig(); const root = r.radar(); r.c.attachRadar(root);
    r.c.frame(IN(MAP), 0);
    const seen: string[] = [];
    root.addEventListener('click', () => seen.push('click')); root.addEventListener('mousedown', () => seen.push('mousedown'));
    btn(root)!.dispatchEvent(new domWindow.MouseEvent('mousedown', { bubbles: true }));
    btn(root)!.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(seen).toEqual([]);
    expect(win(r.parent)).not.toBeNull();
    expect(pressed(root)).toBe('true');
  });

  it('closing from the window X button unpresses the radar button', () => {
    const r = rig(); const root = r.radar(); r.c.attachRadar(root);
    r.c.frame(IN(MAP), 0); r.c.toggle();
    (r.parent.querySelector('button[aria-label="Close"]') as HTMLElement).dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(win(r.parent)).toBeNull();
    expect(pressed(root)).toBe('false');
  });

  it('onDropped closes the window and hides the button; sessionEnd does too', () => {
    for (const end of ['onDropped', 'sessionEnd'] as const) {
      const r = rig(); const root = r.radar(); r.c.attachRadar(root);
      r.c.frame(IN(MAP), 0); r.c.toggle();
      r.c[end]();
      expect(win(r.parent), end).toBeNull();
      expect(pressed(root), end).toBe('false');
      expect(hidden(root), end).toBe(true);
    }
  });

  it('a frame with a null map while open does NOT close the window (cell flags still loading)', () => {
    const r = rig(); const root = r.radar(); r.c.attachRadar(root);
    r.c.frame(IN(MAP), 0); r.c.toggle();
    for (let i = 1; i < 10; i++) r.c.frame(IN(null), i * 40);
    expect(win(r.parent)).not.toBeNull();
    expect(pressed(root)).toBe('true');
    expect(hidden(root)).toBe(false);
    r.c.frame(IN(MAP), 500);
    expect(win(r.parent)).not.toBeNull();
  });

  it('a rebuilt radar (HUD re-render) gets its button back with the right state, and the old one is gone', () => {
    const r = rig(); const a = r.radar(); r.c.attachRadar(a);
    r.c.frame(IN(MAP), 0); r.c.toggle();
    const b = r.radar(); r.c.attachRadar(b);
    expect(pressed(b)).toBe('true');
    expect(hidden(b)).toBe(false);
    expect(btn(a)).toBeNull();
    expect(win(r.parent)).not.toBeNull();
    r.c.toggle();
    const c2 = r.radar(); r.c.attachRadar(c2);
    expect(pressed(c2)).toBe('false');
    expect(hidden(c2)).toBe(false);
  });

  it('with no scene view from acgl2 the window opens blank with a notice, the button is pressed, and frames never retry or throw', () => {
    const r = rig({ noScene: true }); const root = r.radar(); r.c.attachRadar(root);
    r.c.frame(IN(MAP), 0);
    expect(() => r.c.toggle()).not.toThrow();
    for (let i = 1; i < 20; i++) r.c.frame(IN(MAP), i * 40);
    expect(win(r.parent)).not.toBeNull();
    expect(r.blank()!.style.display).toBe('flex');
    expect(pressed(root)).toBe('true');
    expect(r.renderers()).toBe(0); // acgl2 gave none, and nothing else draws
    r.c.toggle();
    expect(win(r.parent)).toBeNull();
    expect(pressed(root)).toBe('false');
  });

  it('a closed controller does no work in frame beyond the button', () => {
    const r = rig(); const root = r.radar(); r.c.attachRadar(root);
    for (let i = 0; i < 30; i++) r.c.frame(IN(MAP, { px: i }), i * 40);
    expect(r.builders.length).toBe(0);
    expect(r.queue.length).toBe(0);
    expect(r.renderers()).toBe(0);
  });
});

describe('Dungeon 3D controller mesh builder', () => {
  it('starts lazily on first open, steps only through the scheduler, and is reused on a reopen of the same map', () => {
    const r = rig(); r.c.attachRadar(r.radar());
    r.c.frame(IN(MAP), 0);
    expect(r.builders.length).toBe(0);
    r.c.toggle();
    expect(r.builders.length).toBe(1);
    expect(r.builders[0]!.steps).toBe(0);
    r.runQueue();
    expect(r.builders[0]!.steps).toBe(1);
    r.runQueue(); // still pending: the next slice was scheduled
    expect(r.builders[0]!.steps).toBe(2);
    r.builders[0]!.result = MESH;
    r.runQueue();
    expect(r.builders[0]!.steps).toBe(3);
    expect(r.queue.length).toBe(0); // done: nothing more scheduled
    r.c.toggle(); r.c.toggle(); // close and reopen
    expect(r.builders.length).toBe(1);
  });

  it('is cancelled on a drop and on a map change, and restarted for the new map', () => {
    const r = rig(); r.c.attachRadar(r.radar());
    r.c.frame(IN(MAP), 0); r.c.toggle();
    r.c.frame(IN(MAP2), 40);
    expect(r.builders[0]!.cancelled).toBe(true);
    expect(r.builders.length).toBe(2);
    expect(r.builders[1]!.map).toBe(MAP2);
    r.c.onDropped();
    expect(r.builders[1]!.cancelled).toBe(true);
    r.runQueue(); // a queued slice of a cancelled build does nothing
    expect(r.builders[1]!.steps).toBe(0);
  });

  it('closing mid-build cancels it', () => {
    const r = rig(); r.c.attachRadar(r.radar());
    r.c.frame(IN(MAP), 0); r.c.toggle(); r.c.toggle();
    expect(r.builders[0]!.cancelled).toBe(true);
    r.runQueue();
    expect(r.builders[0]!.steps).toBe(0);
  });
});

describe('Dungeon 3D controller feeds the window', () => {
  const DUNGEON = 0xa9b4ffff;
  const inPin = { slot: 1, flags: 0, cellId: 0xa9b40105, x: 10, y: 20, z: 6, realmId: 0, label: 'Gate', place: '' };
  const pinFeed = (over: Partial<PinRadarFeed> = {}): PinRadarFeed => ({
    isDreamWeave: true, store: { enabled: true, entries: () => [inPin as never] }, viewer: { x: 0, y: 0, z: 0 },
    playerInDungeon: true, dungeonLandblockId: DUNGEON, currentSurfaceCellId: 0xa9b40021, ...over,
  });
  const opened = (feed: PinRadarFeed) => {
    const r = rig(); r.c.attachRadar(r.radar());
    r.c.frame(IN(MAP, { pins: feed }), 0); r.c.toggle();
    r.builders[0]!.result = MESH; r.runQueue();
    r.c.frame(IN(MAP, { pins: feed, px: 10, py: 17, pz: 0 }), 40);
    const labels = [...r.parent.querySelectorAll('[data-d3-label]')].map((e) => e.textContent);
    const sub = r.parent.querySelector('[data-d3-sub]')!.textContent;
    const note = r.parent.querySelector('[data-d3-note]') as HTMLElement;
    return { r, labels, sub, note };
  };

  it('an indoor pin in the map landblock reaches the window as a label with its distance, and the floor reads Floor N of M', () => {
    const { labels, sub } = opened(pinFeed());
    expect(labels).toContain('Gate - 7 m (above)'); // player (10,17,0) to pin (10,20,6): 3 m north, 6 m up = 6.7 m
    expect(sub).toBe('Floor 2 of 2');
  });

  it('the quest pin inside the dungeon reaches the window as the sub-header note with its floor', () => {
    const q = { mode: 'indoor', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0xa9b40105, x: 5, y: 6, z: 6, realmId: 0, label: 'Seek the vault', place: '' } as never;
    const { note } = opened(pinFeed({ questPin: q }));
    expect(note.style.display).not.toBe('none');
    expect(note.textContent).toBe('Quest: Seek the vault, floor 1');
  });
});

describe('Dungeon 3D keybind action', () => {
  it('is a listed UI client action on the UI input map, dispatched to toggleDungeon3d', () => {
    expect(DUNGEON_3D_ACTION).toBe(0x1000f007);
    expect(CLIENT_KEYBIND_ACTIONS.some((a) => a.id === DUNGEON_3D_ACTION && a.name === 'Toggle dungeon 3D view')).toBe(true);
    expect(CLIENT_ACTION_INPUT_MAP[DUNGEON_3D_ACTION]).toBe(0x10000009);
    const calls: string[] = [];
    const base = { emoteMotion: () => undefined, ui: {}, camera: {} };
    const host = { ...base, toggleDungeon3d: () => { calls.push('toggle'); } } as unknown as ActionHost;
    expect(dispatchGameAction(DUNGEON_3D_ACTION, host)).toBe(true);
    expect(calls).toEqual(['toggle']);
    expect(dispatchGameAction(DUNGEON_3D_ACTION, base as unknown as ActionHost)).toBe(true); // absent outside DreamWeave: consumed, nothing to call
  });

  it('is hidden in the keyboard config unless enabled (DreamWeave + square radar)', () => {
    expect(dungeon3dHiddenKeybindActions(false)).toEqual([DUNGEON_3D_ACTION]);
    expect(dungeon3dHiddenKeybindActions(true)).toEqual([]);
  });
});
