// @vitest-environment happy-dom
/**
 * RynthLink: Rynth's own windows over the game (dreamweave/rynthlink/windows), through the real link, world, gate and
 * action table. The page is a game canvas with a HUD: a docked window of ours and one the player opened; bodies on the wire are written here from the
 * protocol's table, never taken from rynthPanels.ts. Nothing is drawn: there is no WebGL in the test's page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetEdition, rynthWindowsAllowed, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import {
  createRynthWindows, MAX_PICTURE_BYTES, MAX_RYNTH_SCALE, PRESS_COUNTS_MS, RYNTH_WINDOWS_ID, RYNTH_WINDOWS_KEY, rynthScale,
} from '../packages/renderer/src/dreamweave/rynthlink/windows/rynthWindows.js';
import { parseUiFrame } from '../packages/renderer/src/dreamweave/rynthlink/windows/rynthPanels.js';
import { rynthWindowsUp, tierChats } from '../packages/renderer/src/dreamweave/ui/rynthTiers.js';
import { AUTO_HUD_ROOT_ID, createAutoPlayHud } from '../packages/renderer/src/dreamweave/autoplay/AutoPlayHud.js';
import { createLootFilterPicker, createLootFilterStore, memoryFilterBackend } from '../packages/renderer/src/dreamweave/autoplay/lootFilterStore.js';
import { DEFAULT_QP_UI } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { LayoutRenderer } from '../packages/renderer/src/ui/LayoutRenderer.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { FakeRynth } from './_harness/fakeRynth.js';
import { qpDeps } from './_harness/questsPins.js';
import { RAT, rynthWorldRig, words } from './_harness/rynthWorldRig.js';

const HELLO = 0x01;
const UI_VIEW = 0x08;
const UI_INPUT = 0x09;
const UI_TEXTURE = 0xb0;
const UI_FRAME = 0xb1;
const WANT_MOUSE = 1;
const WANT_KEYS = 2 | 4;
const RAISE_SKILL = 0x0046;
const SPENDING = [0x0044, 0x0045, RAISE_SKILL, 0x0047];
const ACCEPTED = 0;
const REFUSED = 2;
/** Rynth's window in every picture here: x 10-110, y 20-70. The page is 800 x 600. */
const ON_RYNTH = { clientX: 50, clientY: 40 };
const ON_WORLD = { clientX: 500, clientY: 400 };

/** A UI_FRAME of one list: `repeat` commands, each drawing the window's two triangles from the same six indices. */
function picture(o: { flags?: number; seq?: number; repeat?: number; texture?: bigint; clipLeft?: number } = {}): Uint8Array {
  const corners = [[10, 20], [110, 20], [110, 70], [10, 70]];
  const repeat = o.repeat ?? 1;
  const out = new Uint8Array(9 + 12 + 4 * 20 + 6 * 2 + repeat * 36);
  const v = new DataView(out.buffer);
  v.setUint32(0, o.seq ?? 1, true);
  v.setUint8(4, o.flags ?? 0);
  v.setUint32(5, 1, true);
  v.setUint32(9, 4, true); v.setUint32(13, 6, true); v.setUint32(17, repeat, true);
  let at = 21;
  for (const [x, y] of corners) { v.setFloat32(at, x, true); v.setFloat32(at + 4, y, true); v.setUint32(at + 16, 0xffffffff, true); at += 20; }
  for (const i of [0, 1, 2, 0, 2, 3]) { v.setUint16(at, i, true); at += 2; }
  for (let c = 0; c < repeat; c++, at += 36) {
    v.setFloat32(at, o.clipLeft ?? 0, true); v.setFloat32(at + 8, 800, true); v.setFloat32(at + 12, 600, true);
    v.setBigUint64(at + 16, o.texture ?? 1n, true);
    v.setUint32(at + 32, 6, true);
  }
  return out;
}

/** A UI_TEXTURE of `size` x `size`. */
function texture(id: bigint, size = 1): Uint8Array {
  const b = new Uint8Array(13 + size * size * 4);
  const v = new DataView(b.buffer);
  v.setBigUint64(0, id, true); v.setUint8(8, 1); v.setUint16(9, size, true); v.setUint16(11, size, true);
  return b;
}

type InputEvent = { kind: 'move'; x: number; y: number } | { kind: 'button'; button: number; down: boolean } | { kind: 'key'; vk: number; down: boolean } | { kind: 'char'; code: number } | { kind: 'other' };
/** The events of a UI_INPUT body. */
function inputEvents(b: Uint8Array): InputEvent[] {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: InputEvent[] = [];
  for (let at = 0; at < b.length;) {
    switch (b[at]) {
      case 1: out.push({ kind: 'move', x: v.getFloat32(at + 1, true), y: v.getFloat32(at + 5, true) }); at += 9; break;
      case 2: out.push({ kind: 'button', button: b[at + 1], down: b[at + 2] === 1 }); at += 3; break;
      case 3: out.push({ kind: 'other' }); at += 9; break;
      case 4: out.push({ kind: 'key', vk: v.getUint16(at + 1, true), down: b[at + 3] === 1 }); at += 4; break;
      case 5: out.push({ kind: 'char', code: v.getUint32(at + 1, true) }); at += 5; break;
      default: out.push({ kind: 'other' }); at += 1;
    }
  }
  return out;
}

/** Far outside Rynth's area. */
const FAR = { kind: 'move', x: -10000, y: -10000 } as const;
const CLICK_AWAY: InputEvent[] = [FAR, { kind: 'button', button: 0, down: true }, { kind: 'button', button: 0, down: false }];

let canvas: HTMLCanvasElement;
/** A window of ours the player opened: painted above Rynth's layer. */
let hud: HTMLElement;
/** A window of ours that stays on screen: painted below it. */
let docked: HTMLElement;
let field: HTMLInputElement;
let frames: Array<() => void> = [];
let clock: { t: number };
const stored = new Map<string, string>();
const logged: string[] = [];
let gone: Array<() => void> = [];

beforeEach(() => {
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  for (const name of ['log', 'warn'] as const) vi.spyOn(console, name).mockImplementation(() => {});
  // happy-dom lays nothing out: the page is 800 x 600, and so is the layer.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 800, height: 600 } as DOMRect);
  clock = { t: 1000 };
  vi.spyOn(performance, 'now').mockImplementation(() => clock.t);
  const add = window.addEventListener.bind(window);
  const recorded = (kind: string, fn: EventListener, o?: AddEventListenerOptions): void => {
    add(kind, fn, o);
    gone.push(() => window.removeEventListener(kind, fn, o));
  };
  vi.spyOn(window, 'addEventListener').mockImplementation(recorded as typeof window.addEventListener);
  document.body.innerHTML = `<canvas id="game-canvas"></canvas><div id="game-hud" style="position:fixed;z-index:${ZLayer.HUD_CONTENT}">`
    + `<div id="ours" style="position:absolute;z-index:${ZLayer.PANEL_BASE + 1}"><input id="field"></div>`
    + `<div id="docked" data-dw-tier="docked" style="position:absolute;z-index:${ZLayer.PANEL_BASE}"><span style="z-index:2000">row</span></div></div>`;
  canvas = document.querySelector('canvas')!;
  hud = document.querySelector('#ours')!;
  docked = document.querySelector('#docked')!;
  field = document.querySelector('#field')!;
  frames = [];
  stored.clear();
  logged.length = 0;
});
afterEach(() => {
  for (const f of gone) f();
  gone = [];
  delete (document as { elementsFromPoint?: unknown }).elementsFromPoint;
  rynthWindowsUp(document, false);
  document.body.innerHTML = '';
  resetEdition();
  vi.restoreAllMocks();
});

const makeWindows = (now: () => number) => createRynthWindows({
  doc: document,
  gameCanvas: () => canvas,
  storage: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => { stored.set(k, v); } },
  now,
  nextFrame: (fn) => { frames.push(fn); },
  log: (l) => logged.push(l),
});

/** The link, the world and the windows, as main.ts and runtime.ts join them. */
function rig() {
  let windows!: ReturnType<typeof makeWindows>;
  const r = rynthWorldRig((now) => (windows = makeWindows(now)));
  const layer = (): HTMLElement | null => document.getElementById(RYNTH_WINDOWS_ID);
  const views = (peer: FakeRynth = r.rynth): Array<{ width: number; visible: boolean }> => peer.received.filter((f) => f.type === UI_VIEW)
    .map((f) => { const v = new DataView(f.body.buffer, f.body.byteOffset); return { width: v.getFloat32(0, true), visible: v.getUint8(12) === 1 }; });
  const sizes = (): Array<{ width: number; height: number; scale: number }> => r.rynth.received.filter((f) => f.type === UI_VIEW)
    .map((f) => { const v = new DataView(f.body.buffer, f.body.byteOffset); return { width: v.getFloat32(0, true), height: v.getFloat32(4, true), scale: v.getFloat32(8, true) }; });
  const mine = {
    ...r, windows, layer, views, sizes,
    /** Rynth's canvas, and whether it takes the pointer from what lies under it. */
    screen: (): HTMLCanvasElement => layer()!.querySelector('canvas')!,
    takes: (): boolean => layer()!.querySelector('canvas')!.style.pointerEvents === 'auto',
    drawn: () => layer()?.querySelector('canvas')?.style.display === 'block',
    /** What Rynth has heard of the player's input since the last look. */
    heard(): InputEvent[] {
      const all = r.rynth.received.filter((f) => f.type === UI_INPUT);
      for (const f of all) r.rynth.received.splice(r.rynth.received.indexOf(f), 1);
      return all.flatMap((f) => inputEvents(f.body));
    },
    picture(flags = 0, seq = 1): void { r.rynth.frame(UI_FRAME, picture({ flags, seq })); nextFrame(); },
    /** Time passes for the windows and the world alike. */
    wait(ms: number): void { clock.t += ms; r.at.t += ms; },
  };
  return mine;
}
function nextFrame(): void { for (const fn of frames.splice(0)) fn(); }
/** Linked, in the world, with Rynth's window on screen. */
function shown(flags = 0) {
  const r = rig();
  r.start();
  r.rynth.frame(UI_TEXTURE, texture(1n));
  r.picture(flags);
  r.heard();
  return r;
}

/** The page gets an event at `target`; true when it got there. */
function reaches(target: EventTarget, kind: string, init: Record<string, unknown>): boolean {
  let got = false;
  const listener = (): void => { got = true; };
  target.addEventListener(kind, listener);
  const Kind = kind.startsWith('key') ? KeyboardEvent : MouseEvent;
  const e = new Kind(kind, { bubbles: true, cancelable: true });
  for (const [k, value] of Object.entries(init)) Object.defineProperty(e, k, { value });
  target.dispatchEvent(e);
  target.removeEventListener(kind, listener);
  return got;
}
const press = (target: EventTarget, at: object, button = 0): boolean => reaches(target, 'pointerdown', { ...at, button, buttons: 1 });
const release = (target: EventTarget, at: object, button = 0): boolean => reaches(target, 'pointerup', { ...at, button, buttons: 0 });
const move = (target: EventTarget, at: object, buttons = 0): boolean => reaches(target, 'pointermove', { ...at, button: -1, buttons });
const key = (target: EventTarget, code: string, keyCode: number, char: string, repeat = false): boolean =>
  reaches(target, 'keydown', { code, keyCode, key: char, repeat, getModifierState: () => false });
const keyUp = (target: EventTarget, code: string, keyCode: number): boolean => reaches(target, 'keyup', { code, keyCode, key: '' });
const click = (target: EventTarget, at: object): void => { press(target, at); release(target, at); };

describe('the switch', () => {
  it('is on in the DreamWeave edition, and never on upstream', () => {
    expect(rynthWindowsAllowed()).toBe(true);
    resetEdition();
    expect(rynthWindowsAllowed()).toBe(false);
  });

  it('a runtime made without them: the windows are not offered, and what Rynth sends of them is dropped', () => {
    const r = rynthWorldRig();
    r.start();
    expect((r.rynth.received.find((f) => f.type === HELLO)!.json as { capabilities: string[] }).capabilities).not.toContain('ui');
    r.rynth.frame(UI_TEXTURE, new Uint8Array(13));
    r.rynth.frame(UI_FRAME, picture());
    expect(r.runtime.state).toBe('linked');
    expect(document.getElementById(RYNTH_WINDOWS_ID)).toBeNull();
    expect(r.rynth.types()).not.toContain(UI_VIEW);
  });

  it('on: they are offered beside the rest', () => {
    const r = rig();
    r.login();
    r.open();
    const { capabilities } = r.rynth.received[0].json as { capabilities: string[] };
    expect(capabilities).toEqual(['move', 'jump', 'select', 'own_actions', 'action_results', 'ui', 'draw3d']);
  });
});

describe('when they are shown', () => {
  it('only in the world: nothing at character select, and gone as soon as the world is', () => {
    const r = rig();
    r.login();
    r.open();
    r.rynth.ack();
    r.runtime.bindWorld(r.world);
    r.frame();
    expect(r.layer()).toBeNull(); // no canvas, and no listener that could take a key of the sign-in
    expect(r.views()).toEqual([]);
    r.enterWorld();
    r.frame();
    expect(r.drawn()).toBe(true);
    expect(r.views()).toEqual([{ width: 800, visible: true }]);
    r.picture(WANT_KEYS);

    r.state.inWorld = false;
    r.connection['emit']({ type: 'disconnected' });
    r.world.worldEnded();
    expect(r.drawn()).toBe(false);
    expect(r.runtime.state).toBe('linked'); // the link outlives the world
    expect(r.views().at(-1)).toEqual({ width: 800, visible: false }); // told, though the game connection is gone
    field.focus();
    r.heard();
    expect(key(field, 'KeyA', 65, 'a')).toBe(true);
    field.blur();
    expect(key(document.body, 'KeyA', 65, 'a')).toBe(true);
    expect(r.heard()).toEqual([]);

    r.login();
    r.enterWorld();
    r.frame();
    expect(r.drawn()).toBe(true);
    expect(r.views().at(-1)).toEqual({ width: 800, visible: true });
  });

  it('not without a link, and again with the next one', () => {
    const r = shown(WANT_MOUSE);
    expect(press(canvas, ON_RYNTH)).toBe(false);
    r.rynth.close();
    expect(r.drawn()).toBe(false);
    expect(release(canvas, ON_RYNTH)).toBe(true); // the button it held is the game's again
    expect(press(canvas, ON_RYNTH)).toBe(true);

    const next = new FakeRynth();
    r.connection['emit']({ type: 'disconnected' });
    r.world.worldEnded();
    r.state.inWorld = false;
    r.login();
    r.open(next);
    next.ack();
    r.enterWorld();
    r.frame();
    expect(r.drawn()).toBe(true);
    expect(r.views(next)).toEqual([{ width: 800, visible: true }]);
  });

  it('as the player wants, kept for the next visit', () => {
    const r = shown();
    r.windows.setWanted(false);
    expect(r.drawn()).toBe(false);
    expect(r.views().at(-1)!.visible).toBe(false);
    expect(press(canvas, ON_RYNTH)).toBe(true);
    expect(stored.get(RYNTH_WINDOWS_KEY)).toBe('0');
    const later = rig();
    later.start();
    expect(later.windows.wanted).toBe(false);
    expect(later.views()).toEqual([]);
    later.windows.setWanted(true);
    expect(later.views()).toEqual([{ width: 800, visible: true }]);
  });

  const zOf = (el: Element): number => Number(getComputedStyle(el).zIndex);

  it('in the HUD: the docked windows make way below them only while something of Rynth\'s is on the screen', () => {
    const r = rig();
    expect(zOf(docked)).toBe(ZLayer.PANEL_BASE);
    r.start();
    const layer = r.layer()!;
    expect(layer.parentElement!.id).toBe('game-hud');
    expect(zOf(layer)).toBe(ZLayer.RYNTH_WINDOWS);
    expect(zOf(docked)).toBe(ZLayer.PANEL_BASE); // linked, and nothing drawn yet: an older rynth-host draws none
    r.rynth.frame(UI_TEXTURE, texture(1n));
    r.picture();
    expect(zOf(docked)).toBe(ZLayer.RYNTH_DOCKED);
    r.rynth.frame(UI_FRAME, new Uint8Array(9)); // a picture with nothing in it
    nextFrame();
    expect(zOf(docked)).toBe(ZLayer.PANEL_BASE);
    r.picture(0, 2);
    r.screen().dispatchEvent(new Event('webglcontextlost'));
    expect(zOf(docked)).toBe(ZLayer.PANEL_BASE);
    r.screen().dispatchEvent(new Event('webglcontextrestored'));
    expect(zOf(docked)).toBe(ZLayer.RYNTH_DOCKED);
    // Over the HUD bars; under the raised chat windows' steps, the pop-out windows, the dock and the first panel, in that order.
    expect(ZLayer.RYNTH_DOCKED).toBeGreaterThan(Math.max(ZLayer.HUD_BOTTOM_BAR, ZLayer.HUD_TOOLBAR, ZLayer.HUD_COMBAT_BAR, ZLayer.QUEST_DIRECTION));
    expect([ZLayer.RYNTH_DOCKED + 5, ZLayer.RYNTH_WINDOWS, ZLayer.RYNTH_VIEW, ZLayer.RYNTH_DOCK, ZLayer.PANEL_BASE + 1])
      .toEqual([995, 996, 997, 998, 1001]);
    r.windows.setWanted(false);
    expect(zOf(docked)).toBe(ZLayer.PANEL_BASE);
    r.windows.setWanted(true);
    expect(zOf(docked)).toBe(ZLayer.PANEL_BASE); // Rynth sends a new picture when they come back
    r.picture(0, 3);
    expect(zOf(docked)).toBe(ZLayer.RYNTH_DOCKED);
    r.rynth.close();
    expect(zOf(docked)).toBe(ZLayer.PANEL_BASE);
  });

  it('a panel the player opens, from the real panel counter, is above the layer', () => {
    shown();
    const panels = new LayoutRenderer(null as never, null as never);
    panels.render = () => ({ elements: new Map() }) as never;
    panels.renderPanel(0x21000023, document.getElementById('game-hud')!);
    const panel = document.querySelector('[data-panel="0x21000023"]')!;
    expect(zOf(panel)).toBeGreaterThan(ZLayer.RYNTH_WINDOWS);
  });

  it('a raised chat window stays over the docked windows and under Rynth\'s', () => {
    const chats = [1, 2, 3, 4, 5].map(() => document.createElement('div'));
    for (const [i, c] of chats.entries()) c.style.zIndex = String(ZLayer.PANEL_BASE + [0, 12, 3, 3, 40][i]!);
    tierChats(chats);
    expect(chats.map((c) => c.dataset.dwTier)).toEqual(['docked', 'chat-2', 'chat-1', 'chat-1', 'chat-3']);
  });

  it('back in the HUD after it has been built again, and on the body where there is none', async () => {
    const r = shown();
    document.getElementById('game-hud')!.innerHTML = '<div id="new"></div>';
    await new Promise((done) => setTimeout(done, 0));
    expect(r.layer()!.parentElement!.id).toBe('game-hud');
    expect(r.drawn()).toBe(true);

    document.body.innerHTML = '<canvas id="game-canvas"></canvas>';
    const without = shown();
    expect(without.layer()!.parentElement).toBe(document.body);
  });
});

describe('their size', () => {
  it('150%, less on a low page, in steps', () => {
    expect([1200, 900, 899, 750, 749, 600].map(rynthScale)).toEqual([1.5, 1.5, 1.25, 1.25, 1, 1]);
    expect(MAX_RYNTH_SCALE).toBe(3);
  });

  it.each([
    [600, 1, { width: 800, height: 600, scale: 1 }],
    [600, 1.5, { width: 1200, height: 900, scale: 1.5 }],
    [900, 1, { width: 800, height: 900, scale: 1.5 }],
    [900, 1.5, { width: 1200, height: 1350, scale: 2.25 }],
    [900, 2.5, { width: 1600, height: 1800, scale: 3 }],
  ])('a page %i high at device pixel ratio %f', (height, ratio, view) => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(ratio);
    const r = rig();
    r.start();
    expect(r.sizes()).toEqual([view]);
  });

  it('read again when the page is resized', () => {
    const r = shown();
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(900);
    window.dispatchEvent(new Event('resize'));
    expect(r.sizes().at(-1)).toEqual({ width: 800, height: 900, scale: 1.5 });
  });
});

describe('whose click it is', () => {
  it('Rynth\'s on its window, the world\'s beside it', () => {
    const r = shown();
    expect(press(canvas, ON_RYNTH)).toBe(false);
    expect(release(canvas, ON_RYNTH)).toBe(false);
    expect(r.heard().filter((e) => e.kind === 'button')).toEqual([{ kind: 'button', button: 0, down: true }, { kind: 'button', button: 0, down: false }]);
    expect(press(canvas, ON_WORLD)).toBe(true);
    expect(release(canvas, ON_WORLD)).toBe(true);
    expect(r.heard().filter((e) => e.kind === 'button')).toEqual([]);
  });

  it('ours where a window of ours lies over Rynth\'s', () => {
    const r = shown();
    expect(press(hud, ON_RYNTH)).toBe(true);
    expect(release(hud, ON_RYNTH)).toBe(true);
    expect(reaches(hud, 'wheel', { ...ON_RYNTH, deltaX: 0, deltaY: 100, deltaMode: 0 })).toBe(true);
    expect(move(hud, ON_RYNTH)).toBe(true);
    expect(r.heard()).toEqual([]);
  });

  it('the world\'s where Rynth claims the mouse but shows nothing; Rynth hears a click outside its area', () => {
    const r = shown(WANT_MOUSE);
    move(canvas, ON_WORLD);
    r.wait(200); // Rynth has had its time to answer, and still wants it
    r.heard();
    expect(reaches(canvas, 'wheel', { ...ON_WORLD, deltaX: 0, deltaY: 100, deltaMode: 0 })).toBe(true);
    expect(press(canvas, ON_WORLD)).toBe(true);
    expect(release(canvas, ON_WORLD)).toBe(true);
    expect(r.heard()).toEqual(CLICK_AWAY);
    expect(press(canvas, ON_WORLD)).toBe(true);
    expect(r.heard()).toEqual([]); // once, until Rynth says again that it wants the mouse
  });

  it('nothing of Rynth\'s stays lit under a window of ours', () => {
    const r = shown();
    move(canvas, ON_RYNTH);
    move(hud, ON_RYNTH);
    move(hud, ON_WORLD);
    expect(r.heard()).toEqual([{ kind: 'move', x: 50, y: 40 }, FAR]);
  });

  it('Rynth\'s to the end of a drag, over a window of ours too', () => {
    const r = shown();
    press(canvas, ON_RYNTH);
    r.heard();
    expect(move(hud, ON_WORLD, 1)).toBe(false);
    expect(release(hud, ON_WORLD)).toBe(false);
    expect(r.heard()).toEqual([{ kind: 'move', x: 500, y: 400 }, { kind: 'move', x: 500, y: 400 }, { kind: 'button', button: 0, down: false }]);
    expect(press(hud, ON_WORLD)).toBe(true);
  });
});

describe('over a window of ours that stays on screen', () => {
  const wheel = (target: EventTarget, at: object): boolean => reaches(target, 'wheel', { ...at, deltaX: 0, deltaY: 100, deltaMode: 0 });
  /** What the browser finds at a point while Rynth's canvas takes the pointer there. */
  const under = (r: ReturnType<typeof shown>, what: Element): void => {
    Object.assign(document, { elementsFromPoint: () => [r.screen(), what, canvas] });
  };

  it('Rynth\'s where it has drawn something: the press, the other buttons and the wheel', () => {
    const r = shown();
    const row = docked.querySelector('span')!; // its own z-index counts inside the docked window only
    expect(press(row, ON_RYNTH)).toBe(false);
    expect(release(row, ON_RYNTH)).toBe(false);
    expect(wheel(row, ON_RYNTH)).toBe(false);
    expect(r.heard().filter((e) => e.kind === 'button')).toEqual([{ kind: 'button', button: 0, down: true }, { kind: 'button', button: 0, down: false }]);
    expect(r.windows.playerActed).toBe(true);
  });

  it('ours where it has drawn nothing, as before, and Rynth\'s menus close', () => {
    const r = shown(WANT_KEYS);
    expect(press(docked, ON_WORLD)).toBe(true);
    expect(release(docked, ON_WORLD)).toBe(true);
    expect(wheel(docked, ON_WORLD)).toBe(true);
    expect(r.heard()).toEqual(CLICK_AWAY);
  });

  it.each([
    ['a window the player opened', () => hud],
    ['a dialog on the body', () => {
      const dialog = document.body.appendChild(document.createElement('div'));
      dialog.style.cssText = `position:fixed;z-index:${ZLayer.MODAL_CONTENT}`;
      return dialog;
    }],
  ])('ours on %s, over something of Rynth\'s', (_what, target) => {
    const r = shown();
    const t = target();
    expect(press(t, ON_RYNTH)).toBe(true);
    expect(release(t, ON_RYNTH)).toBe(true);
    expect(wheel(t, ON_RYNTH)).toBe(true);
    move(t, ON_RYNTH);
    expect(r.takes()).toBe(false);
    expect(r.heard()).toEqual([]);
  });

  it('the pointer is Rynth\'s only where it has drawn something; elsewhere over the window it has left', () => {
    const r = shown();
    move(docked, ON_RYNTH);
    move(docked, ON_WORLD);
    expect(r.heard()).toEqual([{ kind: 'move', x: 50, y: 40 }, FAR]);
  });

  it('that window does not react under Rynth\'s: the canvas takes the pointer, and only there', () => {
    const r = shown();
    expect(r.takes()).toBe(false);
    move(docked, ON_RYNTH);
    expect(r.takes()).toBe(true);
    // The browser now hits the canvas; what is under it decides.
    under(r, docked);
    move(r.screen(), ON_RYNTH);
    expect(r.takes()).toBe(true);
    expect(wheel(r.screen(), ON_RYNTH)).toBe(false);
    expect(press(r.screen(), ON_RYNTH)).toBe(false);
    expect(release(r.screen(), ON_RYNTH)).toBe(false);
    expect(r.heard().filter((e) => e.kind === 'button')).toHaveLength(2);
    move(r.screen(), ON_WORLD);
    expect(r.takes()).toBe(false);
  });

  it('never over the world, nor over a window the player opened', () => {
    const r = shown();
    move(canvas, ON_RYNTH);
    expect(r.takes()).toBe(false);
    move(hud, ON_RYNTH);
    expect(r.takes()).toBe(false);
  });

  it('it lets go with the picture, the windows, the link and the drawing', () => {
    const r = shown();
    move(docked, ON_RYNTH);
    r.rynth.frame(UI_FRAME, picture({ texture: 9n })); // nothing of Rynth's is drawn there any more
    nextFrame();
    expect(r.takes()).toBe(false);
    r.picture(0, 2); // and it is back under the still pointer
    expect(r.takes()).toBe(true);
    r.windows.setWanted(false);
    expect(r.takes()).toBe(false);
    r.windows.setWanted(true);
    r.picture(0, 3);
    expect(r.takes()).toBe(true);
    r.screen().dispatchEvent(new Event('webglcontextlost'));
    expect(r.takes()).toBe(false);
    r.screen().dispatchEvent(new Event('webglcontextrestored'));
    expect(r.takes()).toBe(true);
    r.rynth.close();
    expect(r.takes()).toBe(false);
  });

  it('a drag of ours passes over Rynth\'s windows undisturbed', () => {
    const r = shown();
    expect(press(docked, ON_WORLD)).toBe(true); // a window of ours being moved, or an item taken from it
    r.heard();
    for (const target of [docked, hud]) {
      expect(move(target, ON_RYNTH, 1)).toBe(true);
      expect(r.takes()).toBe(false);
    }
    expect(release(docked, ON_RYNTH)).toBe(true);
    expect(r.heard()).toEqual([]); // nor is Rynth told where it is
  });

  it('a drag of ours that starts while the canvas has the pointer is let through at once', () => {
    const r = shown();
    move(docked, ON_RYNTH);
    under(r, docked);
    move(r.screen(), ON_RYNTH, 1); // a button nothing of Rynth's holds
    expect(r.takes()).toBe(false);
  });

  it('a drag from a Rynth window stays Rynth\'s to its end, over both kinds of window', () => {
    const r = shown();
    press(canvas, ON_RYNTH);
    r.heard();
    expect(move(docked, ON_WORLD, 1)).toBe(false);
    expect(r.takes()).toBe(true); // nothing under the drag lights up
    expect(move(hud, ON_WORLD, 1)).toBe(false);
    expect(r.takes()).toBe(false); // a window the player opened is over the canvas anyway
    expect(release(docked, ON_WORLD)).toBe(false);
    expect(r.heard().at(-1)).toEqual({ kind: 'button', button: 0, down: false });
    move(docked, ON_WORLD);
    expect(r.takes()).toBe(false);
  });

  it('a press on a Rynth window takes the focus from a field of ours that lies under it', () => {
    const r = shown();
    const chat = docked.appendChild(document.createElement('input'));
    chat.focus();
    click(chat, ON_RYNTH);
    expect(document.activeElement).not.toBe(chat);
    r.picture(WANT_KEYS);
    expect(key(document.body, 'KeyA', 65, 'a')).toBe(false);
  });

  it('a HUD that is not on the screen takes the windows\' clicks with it', () => {
    shown();
    document.getElementById('game-hud')!.style.display = 'none';
    expect(press(canvas, ON_RYNTH)).toBe(true);
  });
});

describe('our windows on the body', () => {
  const zOf = (el: Element): number => Number(getComputedStyle(el).zIndex);
  /** The real Quests window, where main.ts puts it, and the HUD as GameUI stacks it. */
  function quests(): HTMLElement {
    const panel = new QuestsPinsPanel(document, document.body, qpDeps({ loadUi: () => ({ ...DEFAULT_QP_UI, open: false }) }));
    panel.toggle();
    return document.getElementById(QUESTS_PINS_ROOT_ID)!;
  }

  it('the Quests window: under Rynth\'s while they show, where it was without them', () => {
    const root = quests();
    expect(zOf(root)).toBe(ZLayer.PANEL_BASE);
    const r = shown();
    expect(zOf(root)).toBe(ZLayer.RYNTH_BODY_DOCKED);
    expect(press(root, ON_RYNTH)).toBe(false);
    expect(release(root, ON_RYNTH)).toBe(false);
    expect(press(root, ON_WORLD)).toBe(true);
    release(root, ON_WORLD);
    move(root, ON_RYNTH);
    expect(r.takes()).toBe(true);
    r.windows.setWanted(false);
    expect(zOf(root)).toBe(ZLayer.PANEL_BASE);
    expect(press(root, ON_RYNTH)).toBe(true);
  });

  it('the Auto Play strip: under them closed, over them with its tray open', () => {
    const picker = createLootFilterPicker({ store: createLootFilterStore({ files: memoryFilterBackend(), prefs: null }), who: () => '' });
    const hud = createAutoPlayHud(document, document.body, { setRun() {}, setAssist() {}, picker });
    hud.setVisible(true);
    const root = document.getElementById(AUTO_HUD_ROOT_ID)!;
    shown();
    expect(zOf(root)).toBe(ZLayer.RYNTH_BODY_DOCKED);
    expect(press(root, ON_RYNTH)).toBe(false);
    release(root, ON_RYNTH);
    (root.querySelector('.dwap-more') as HTMLElement).click();
    expect(zOf(root)).toBe(ZLayer.PANEL_MAX);
    expect(press(root, ON_RYNTH)).toBe(true);
    hud.dispose();
  });
});

describe('a finger', () => {
  it('lifted, leaves nothing behind: the next picture does not take the pointer', () => {
    const r = shown();
    reaches(docked, 'pointerdown', { ...ON_RYNTH, button: 0, buttons: 1, pointerType: 'touch' });
    reaches(docked, 'pointerup', { ...ON_RYNTH, button: 0, buttons: 0, pointerType: 'touch' });
    r.picture(0, 2);
    expect(r.takes()).toBe(false);
  });
});

describe('the rest of the mouse', () => {
  it('what the browser sends after a press stays with the press', () => {
    const r = shown();
    const after = (kind: string, button = 0): boolean => reaches(canvas, kind, { ...ON_RYNTH, button, isTrusted: true });
    press(canvas, ON_RYNTH);
    expect(after('mousedown')).toBe(false); // the camera and the world's own clicks listen to these
    release(canvas, ON_RYNTH);
    for (const kind of ['mouseup', 'click']) expect([kind, after(kind)]).toEqual([kind, false]);
    r.wait(51);
    press(canvas, ON_WORLD);
    for (const kind of ['mousedown', 'mouseup', 'click', 'contextmenu']) expect([kind, after(kind)]).toEqual([kind, true]);
  });

  it('the wheel and the other buttons over a Rynth window are Rynth\'s', () => {
    const r = shown();
    expect(reaches(canvas, 'wheel', { ...ON_RYNTH, deltaX: 0, deltaY: 100, deltaMode: 0 })).toBe(false);
    expect(reaches(canvas, 'wheel', { ...ON_WORLD, deltaX: 0, deltaY: 100, deltaMode: 0 })).toBe(true);
    r.heard();
    for (const [button, buttons] of [[2, 2], [1, 4]]) {
      expect(reaches(canvas, 'pointerdown', { ...ON_RYNTH, button, buttons })).toBe(false);
      expect(release(canvas, ON_RYNTH, button)).toBe(false);
    }
    expect(r.heard().filter((e) => e.kind === 'button').map((e) => (e as { button: number }).button)).toEqual([1, 1, 2, 2]); // ImGui's right, then middle
  });

  it('a release the browser never told is noticed at the next move, and nothing of ours is pressed for Rynth', () => {
    const r = shown();
    press(canvas, ON_RYNTH);
    r.heard();
    expect(move(hud, ON_WORLD, 0)).toBe(true);
    expect(r.heard().filter((e) => e.kind === 'button')).toEqual([{ kind: 'button', button: 0, down: false }]);
    expect(press(hud, ON_WORLD)).toBe(true);
    press(canvas, ON_RYNTH);
    r.wait(PRESS_COUNTS_MS + 1);
    move(hud, ON_WORLD, 0);
    expect(r.windows.playerActed).toBe(false); // noticed now, but not done now
    press(canvas, ON_RYNTH);
    r.heard();
    expect(press(hud, ON_WORLD)).toBe(true); // no move came between
    expect(r.heard().filter((e) => e.kind === 'button')).toEqual([{ kind: 'button', button: 0, down: false }]);
  });

  it.each([['the page loses the focus', 'blur'], ['the browser takes the pointer', 'pointercancel']])('%s: nothing stays held', (_what, kind) => {
    const r = shown();
    press(canvas, ON_RYNTH);
    r.heard();
    const e = new Event(kind);
    if (kind === 'blur') Object.defineProperty(e, 'target', { value: window }); // happy-dom's own window is another object
    window.dispatchEvent(e);
    expect(r.heard()).toEqual([{ kind: 'other' }]); // FOCUS_LOST
    expect(release(canvas, ON_RYNTH)).toBe(true);
    expect(press(hud, ON_WORLD)).toBe(true);
    // Nor does a later press of another button count as that click.
    r.wait(PRESS_COUNTS_MS + 1);
    reaches(canvas, 'pointerdown', { ...ON_RYNTH, button: 2, buttons: 2 });
    expect(r.ask(RAISE_SKILL, words(6, 110))?.status).toBe(REFUSED);
  });

  it('a drag that the pointer lock or a lost drawing interrupts does not throw the window away', () => {
    const r = shown();
    move(canvas, ON_RYNTH);
    press(canvas, ON_RYNTH);
    r.heard();
    r.layer()!.querySelector('canvas')!.dispatchEvent(new Event('webglcontextlost'));
    move(canvas, ON_WORLD, 1);
    expect(r.heard()).toEqual([]);
  });

  it.each([['a texture that is not here', { texture: 9n }], ['a clip that is no number', { clipLeft: NaN }]])('%s: the world keeps the click', (_what, o) => {
    const r = shown();
    r.rynth.frame(UI_FRAME, picture(o));
    nextFrame();
    expect(press(canvas, ON_RYNTH)).toBe(true);
  });

  it('in a browser that cannot draw them the world keeps its clicks and keys', () => {
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((fn) => { fn(0); return 0; }); // drawn at once: no WebGL here
    const r = shown(WANT_KEYS);
    expect(press(canvas, ON_RYNTH)).toBe(true);
    expect(key(document.body, 'KeyA', 65, 'a')).toBe(true);
    expect(logged.join()).toContain('no WebGL');
  });

  it('with the drawing taken away by the browser the world keeps its clicks and keys', () => {
    const r = shown(WANT_KEYS);
    const drawnOn = r.layer()!.querySelector('canvas')!;
    drawnOn.dispatchEvent(new Event('webglcontextlost'));
    expect(press(canvas, ON_RYNTH)).toBe(true);
    expect(key(document.body, 'KeyA', 65, 'a')).toBe(true);
    drawnOn.dispatchEvent(new Event('webglcontextrestored'));
    expect(press(canvas, ON_RYNTH)).toBe(false);
  });
});

describe('whose key it is', () => {
  it('Rynth\'s while its text box has the keyboard, a field of ours first', () => {
    const r = shown(WANT_KEYS);
    expect(key(document.body, 'KeyW', 87, 'w')).toBe(false);
    expect(r.heard()).toEqual([{ kind: 'key', vk: 87, down: true }, { kind: 'char', code: 119 }]);
    field.focus();
    expect(key(field, 'KeyA', 65, 'a')).toBe(true);
    expect(r.heard()).toEqual([]);
  });

  it('a held key stays with the side that had its press, to the release', () => {
    const r = shown();
    expect(key(document.body, 'KeyW', 87, 'w')).toBe(true); // running
    r.picture(WANT_KEYS);
    expect(key(document.body, 'KeyW', 87, 'w', true)).toBe(true);
    expect(keyUp(document.body, 'KeyW', 87)).toBe(true); // or the character runs on
    expect(r.heard()).toEqual([]);
    expect(key(document.body, 'Enter', 13, 'Enter')).toBe(false);
    r.picture(0, 2); // the text box is done
    expect(key(document.body, 'Enter', 13, 'Enter', true)).toBe(false); // or our chat opens
    expect(keyUp(document.body, 'Enter', 13)).toBe(false);
    expect(r.heard()).toEqual([{ kind: 'key', vk: 13, down: true }, { kind: 'key', vk: 13, down: false }]);
  });

  it('a key Rynth took is not the game\'s to repeat when Rynth can take no more', () => {
    const r = shown(WANT_KEYS);
    expect(key(document.body, 'KeyW', 87, 'w')).toBe(false);
    r.layer()!.querySelector('canvas')!.dispatchEvent(new Event('webglcontextlost'));
    expect(key(document.body, 'KeyW', 87, 'w', true)).toBe(false); // the game would run on: its release is Rynth's
    expect(keyUp(document.body, 'KeyW', 87)).toBe(false);
    // A release that never came: the next press is the game's, and so is its release.
    r.layer()!.querySelector('canvas')!.dispatchEvent(new Event('webglcontextrestored'));
    expect(key(document.body, 'KeyW', 87, 'w')).toBe(false);
    r.picture(0, 2);
    expect(key(document.body, 'KeyW', 87, 'w')).toBe(true);
    expect(keyUp(document.body, 'KeyW', 87)).toBe(true);
  });

  it('Rynth hears a modifier go up wherever the focus is by then', () => {
    const r = shown();
    expect(key(document.body, 'ShiftLeft', 16, 'Shift')).toBe(true); // both sides hear it
    field.focus();
    expect(keyUp(field, 'ShiftLeft', 16)).toBe(true);
    expect(key(field, 'ControlLeft', 17, 'Control')).toBe(true);
    expect(keyUp(field, 'ControlLeft', 17)).toBe(true);
    expect(r.heard()).toEqual([{ kind: 'key', vk: 0xa0, down: true }, { kind: 'key', vk: 0xa0, down: false }]);
  });

  it('what an input method composes at a Rynth text box does not move the character', () => {
    const r = shown(WANT_KEYS);
    expect(key(document.body, 'KeyW', 229, 'Process')).toBe(false);
    r.picture(0, 2);
    expect(key(document.body, 'KeyW', 229, 'Process')).toBe(true);
    expect(r.heard()).toEqual([]);
  });

  it('a press in a Rynth window takes the focus from a field of ours', () => {
    const r = shown();
    field.focus();
    press(canvas, ON_WORLD);
    expect(document.activeElement).toBe(field); // the world's own press decides for itself
    click(canvas, ON_RYNTH);
    expect(document.activeElement).not.toBe(field);
    r.picture(WANT_KEYS);
    expect(key(document.body, 'KeyA', 65, 'a')).toBe(false);
  });

  it('a press on a window of ours takes the keyboard back, and presses nothing of Rynth\'s', () => {
    const r = shown(WANT_KEYS);
    expect(press(hud, ON_RYNTH)).toBe(true);
    // Heard outside its area, where no window of Rynth's can be: at its own place it would press the one below ours.
    expect(r.heard()).toEqual(CLICK_AWAY);
    expect(key(document.body, 'KeyW', 87, 'w')).toBe(true);
    expect(press(hud, ON_RYNTH)).toBe(true);
    expect(r.heard()).toEqual([]); // once
  });

  it('after that press the pointer is told again, even where it was before', () => {
    const r = shown(WANT_KEYS);
    move(canvas, ON_WORLD);
    press(hud, ON_WORLD);
    r.heard();
    move(canvas, ON_WORLD);
    expect(r.heard()).toEqual([{ kind: 'move', x: 500, y: 400 }]);
  });
});

describe('a click in Rynth\'s window is the player\'s command', () => {
  /** In a Thread and out again: Rynth stays off until the player says so. */
  function afterThread() {
    const r = shown();
    r.state.zone = 'inside';
    r.frame();
    r.state.zone = 'outside';
    r.frame();
    expect(r.ask(0x0036, words(RAT))?.status).toBe(REFUSED);
    return r;
  }

  it('lets Rynth act again after a Thread, as a typed command does', () => {
    const r = afterThread();
    click(canvas, ON_RYNTH);
    expect(r.ask(0x0036, words(RAT))?.status).toBe(ACCEPTED);
  });

  it('a click beside it does not, nor does one while inside', () => {
    const r = afterThread();
    click(canvas, ON_WORLD);
    click(hud, ON_RYNTH);
    reaches(canvas, 'pointerdown', { ...ON_RYNTH, button: 2, buttons: 2 }); // not the left button
    release(canvas, ON_RYNTH, 2);
    expect(r.ask(0x0036, words(RAT))?.status).toBe(REFUSED);
    r.state.zone = 'inside';
    r.frame();
    click(canvas, ON_RYNTH);
    expect(r.ask(0x0036, words(RAT))?.status).toBe(REFUSED);
    r.state.zone = 'outside';
    r.frame();
    expect(r.ask(0x0036, words(RAT))?.status).toBe(REFUSED);
  });

  it.each(SPENDING)('raising and training (0x%i): refused by itself, done after a click, for a moment', (type) => {
    const r = shown();
    const raise = words(6, 110);
    expect(r.ask(type, raise)?.status).toBe(REFUSED);
    click(canvas, ON_WORLD);
    expect(r.ask(type, raise)?.status).toBe(REFUSED);
    press(canvas, ON_RYNTH);
    r.wait(PRESS_COUNTS_MS * 4);
    expect(r.ask(type, raise)?.status).toBe(ACCEPTED); // held down
    release(canvas, ON_RYNTH); // ImGui acts on the release
    r.wait(PRESS_COUNTS_MS);
    expect(r.ask(type, raise)?.status).toBe(ACCEPTED);
    expect(r.sent.filter((t) => t === type)).toHaveLength(2);
    r.wait(1);
    expect(r.ask(type, raise)?.status).toBe(REFUSED);
    expect(r.ask(type, words(6))?.status).toBe(REFUSED);
    expect(r.sent.filter((t) => t === type)).toHaveLength(2);
  });

  it('only a left click, and only on something drawn', () => {
    const r = shown();
    reaches(canvas, 'pointerdown', { ...ON_RYNTH, button: 2, buttons: 2 });
    release(canvas, ON_RYNTH, 2);
    r.picture(WANT_MOUSE, 2);
    move(canvas, ON_WORLD);
    r.wait(200);
    click(canvas, ON_WORLD);
    expect(r.ask(RAISE_SKILL, words(6, 110))?.status).toBe(REFUSED);
  });

  it('raising is refused in a Thread, and without the windows', () => {
    const r = shown();
    r.state.zone = 'inside';
    r.frame();
    click(canvas, ON_RYNTH);
    expect(r.ask(RAISE_SKILL, words(6, 110))?.status).toBe(REFUSED);
    const without = rynthWorldRig();
    without.start();
    expect(without.ask(RAISE_SKILL, words(6, 110))?.status).toBe(REFUSED);
  });

  it('a click does not outlive its link', () => {
    const r = shown();
    click(canvas, ON_RYNTH);
    expect(r.windows.playerActed).toBe(true);
    r.rynth.close();
    expect(r.windows.playerActed).toBe(false);
  });
});

describe('the world unbound', () => {
  it('takes the windows down', () => {
    const r = shown();
    r.runtime.bindWorld(null);
    expect(r.drawn()).toBe(false);
    expect(press(canvas, ON_RYNTH)).toBe(true);
  });
});

describe('what Rynth sends', () => {
  it('a flood of pictures: one is read a frame, and the newest is not lost', () => {
    const r = shown();
    r.rynth.frame(UI_FRAME, picture({ flags: 0, seq: 2 }));
    r.rynth.frame(UI_FRAME, picture({ flags: 0, seq: 3 }));
    r.rynth.frame(UI_FRAME, picture({ flags: WANT_KEYS, seq: 4 }));
    expect(key(document.body, 'KeyA', 65, 'a')).toBe(true); // the first was read, with no text box in it
    expect(frames).toHaveLength(1);
    nextFrame();
    expect(key(document.body, 'KeyB', 66, 'b')).toBe(false);
  });

  it('a picture waiting for the next frame is dropped with its link', () => {
    const r = shown();
    r.rynth.frame(UI_FRAME, picture({ seq: 2 }));
    r.rynth.frame(UI_FRAME, picture({ flags: WANT_KEYS, seq: 3 }));
    r.rynth.close();
    nextFrame();
    expect(key(document.body, 'KeyB', 66, 'b')).toBe(true);
  });

  it('one too big to read is left out, and said once in the console', () => {
    const r = shown(WANT_KEYS);
    const before = logged.length;
    const big = new Uint8Array(MAX_PICTURE_BYTES + 1);
    big.set(picture({ flags: 0 }));
    r.rynth.frame(UI_FRAME, big);
    r.rynth.frame(UI_FRAME, big);
    expect(logged).toHaveLength(before + 1);
    nextFrame();
    r.rynth.frame(UI_FRAME, picture({ repeat: 2 }));
    expect(logged).toHaveLength(before + 2);
    expect(logged.at(-1)).toContain('could not be read');
    expect(key(document.body, 'KeyA', 65, 'a')).toBe(false); // the picture before it stands
  });

  it('a small one whose commands draw the same indices over and over is refused: checking it could hold up the page', () => {
    expect(parseUiFrame(picture())).not.toBeNull();
    expect(parseUiFrame(picture({ repeat: 2 }))).toBeNull();
  });

  it('no more parts and textures than Rynth could need', () => {
    const lists = (n: number): Uint8Array => { const b = new Uint8Array(9 + n * 12); new DataView(b.buffer).setUint32(5, n, true); return b; };
    expect(parseUiFrame(lists(256))!.lists).toHaveLength(256);
    expect(parseUiFrame(lists(257))).toBeNull();
    const draws = (n: number): Uint8Array => { const b = new Uint8Array(9 + 12 + n * 36); const v = new DataView(b.buffer); v.setUint32(5, 1, true); v.setUint32(17, n, true); return b; };
    expect(parseUiFrame(draws(8192))!.lists[0].commands).toHaveLength(8192);
    expect(parseUiFrame(draws(8193))).toBeNull();

    const covered = (id: bigint, fill: (r: ReturnType<typeof shown>) => void): boolean => {
      const r = shown();
      fill(r);
      r.rynth.frame(UI_FRAME, picture({ texture: id }));
      nextFrame();
      const taken = !press(canvas, ON_RYNTH);
      r.rynth.close();
      return taken;
    };
    const many = (n: number) => (r: ReturnType<typeof shown>): void => { for (let i = 2; i <= n; i++) r.rynth.frame(UI_TEXTURE, texture(BigInt(i))); };
    expect(covered(1024n, many(1024))).toBe(true);
    expect(covered(1025n, many(1025))).toBe(false);
    // 128 MiB: eight of just under 16 MiB fit beside the first small one, a ninth does not.
    const heavy = (n: number) => (r: ReturnType<typeof shown>): void => { for (let i = 2; i < 2 + n; i++) r.rynth.frame(UI_TEXTURE, texture(BigInt(i), 2047)); };
    expect(covered(9n, heavy(8))).toBe(true);
    expect(covered(10n, heavy(9))).toBe(false);
  });

  it('nonsense does not break the link or the game', () => {
    const r = shown();
    for (const type of [UI_TEXTURE, UI_FRAME]) for (const n of [0, 1, 8, 9, 13, 40]) { r.rynth.frame(type, new Uint8Array(n).fill(0xff)); nextFrame(); }
    expect(r.runtime.state).toBe('linked');
    expect(press(canvas, ON_WORLD)).toBe(true);
  });
});
