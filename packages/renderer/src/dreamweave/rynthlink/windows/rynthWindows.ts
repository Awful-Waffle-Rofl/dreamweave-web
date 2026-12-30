/**
 * DreamWeave fork, RynthLink: when Rynth's own windows are over the game, and which clicks and keys are theirs
 * (docs/superpowers/specs/2026-12-28-rynth-windows.md). rynthPanels.ts draws them and carries the input.
 *
 * Shown only while linked, in the world, and wanted by the player (the strip icon). The link outlives the world, and a
 * Rynth text box takes keys, so at character select and sign-in there are none.
 *
 * All of Rynth's windows come as one picture, so they are one layer, inside #game-hud: over the world, the HUD bars and
 * the docked windows, under every window the player opens, dialogs, tooltips and menus. Our windows move to make that so
 * only while something of Rynth's is drawn on the screen (ui/rynthTiers.ts). The mouse is Rynth's where it has drawn something and what
 * lies under the pointer is the world or painted below that layer.
 */
import { isKeyboardField } from '../../../input/BrowserDefaults.js';
import { ZLayer, zLayer } from '../../../ui/ZIndexRegistry.js';
import { rynthWindowsUp } from '../../ui/rynthTiers.js';
import { RynthPanels, UiFrameType } from './rynthPanels.js';

export const RYNTH_WINDOWS_KEY = 'dw.rynthWindows';
export const RYNTH_WINDOWS_ID = 'rynth-windows';
/** How long after a click in one of Rynth's windows an action of Rynth's still counts as the player's own click. */
export const PRESS_COUNTS_MS = 3000;
/** The largest picture read: far more than RynthAi's windows take. Reading one of the protocol's 16 MiB holds up the page. */
export const MAX_PICTURE_BYTES = 4 * 1024 * 1024;
/** The largest scale Rynth is asked for. Above 1.5 it shrinks its own font picture to fit one frame. */
export const MAX_RYNTH_SCALE = 3;

/**
 * Rynth's windows at 150%, less on a low page, where its Settings window would not fit. In steps: Rynth bakes its
 * fonts again at every new scale.
 */
export function rynthScale(pageHeight: number): number {
  return pageHeight >= 900 ? 1.5 : pageHeight >= 750 ? 1.25 : 1;
}

/**
 * Whether `target` is painted below `layer`, by stacking alone: the outermost z-index above it, among the HUD's own
 * elements, or for one outside the HUD among the body's, where the layer counts as the HUD.
 */
function paintedBelow(target: EventTarget | null, layer: HTMLElement): boolean {
  const hud = layer.parentElement;
  const body = layer.ownerDocument.body;
  if (!hud || hud === body || !(target instanceof Element) || target === hud || target === body || !body.contains(target)) return false;
  const inHud = hud.contains(target);
  let z = 0;
  for (let el: Element | null = target; el && el !== (inHud ? hud : body); el = el.parentElement) {
    const own = Number.parseInt(getComputedStyle(el).zIndex, 10);
    if (!Number.isNaN(own)) z = own;
  }
  return z < Number.parseInt(inHud ? layer.style.zIndex : getComputedStyle(hud).zIndex, 10);
}

export interface RynthWindows {
  /** The link (runtime.ts): linked, and how to send a frame on it. */
  connected(send: (type: number, body: Uint8Array) => void): void;
  /** A UI_TEXTURE or UI_FRAME of the link. */
  receive(type: number, body: Uint8Array): void;
  disconnected(): void;
  /** The world (controller.ts): whether the character is in it. */
  world(on: boolean): void;
  /** Called at each click of the player on something Rynth has drawn. */
  bindPress(fn: () => void): void;
  /** The player is clicking on something Rynth has drawn, or did a moment ago. */
  readonly playerActed: boolean;
  /** The strip icon: whether the player wants the windows, kept for the next visit. */
  readonly wanted: boolean;
  setWanted(on: boolean): void;
  /** The area Rynth was last told it draws in (UI_VIEW), for the camera of its labels; 0 while the windows are hidden. */
  readonly viewWidth: number;
  readonly viewHeight: number;
}

export interface RynthWindowsDeps {
  doc: Document;
  /** What a press on the world lands on. */
  gameCanvas(): EventTarget | null;
  /** localStorage; null where there is none. */
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** ms. */
  now(): number;
  /** Runs `fn` before the next frame is drawn. */
  nextFrame(fn: () => void): void;
  log(line: string): void;
}

export function createRynthWindows(d: RynthWindowsDeps): RynthWindows {
  let panels: RynthPanels | null = null;
  let send: ((type: number, body: Uint8Array) => void) | null = null;
  let inWorld = false;
  let wanted = true;
  try { wanted = d.storage?.getItem(RYNTH_WINDOWS_KEY) !== '0'; } catch { /* unreadable: shown */ }
  let onPress: (() => void) | null = null;
  let actedAt = -Infinity;
  /** A picture has been read since the last frame was drawn; the newest one after it waits for the next. */
  let read = false;
  let waiting: Uint8Array | null = null;
  let told = '';
  let layer: HTMLElement | null = null;
  /** The pointer as last told, and what lies under it apart from Rynth's canvas. */
  let pointer: { clientX: number; clientY: number; buttons: number; under: EventTarget | null } | null = null;

  /** What lies under a mouse event, whether or not Rynth's canvas is what the browser hit (`shield`). */
  const beneath = (e: MouseEvent): EventTarget | null => e.target !== panels?.canvas ? e.target
    : d.doc.elementsFromPoint(e.clientX, e.clientY).find((el) => el !== panels?.canvas) ?? null;
  /** The HUD, and the layer in it, is off the screen: nothing of Rynth's can be clicked. */
  const unseen = (): boolean => layer?.parentElement?.style.display === 'none';

  /**
   * While the pointer is on something of Rynth's over a window of ours, the canvas takes it, so that window shows no
   * hover or tooltip and gets no wheel or drag. A button held from elsewhere passes through. Over the world: never.
   */
  const shield = (): void => {
    if (!panels || !layer) return;
    // The world's canvas is below the layer too, and is no window of ours.
    const over = pointer !== null && !unseen() && pointer.under !== d.gameCanvas() && paintedBelow(pointer.under, layer)
      && (pointer.buttons ? panels.holding : panels.drawnAt(pointer));
    const takes = over ? 'auto' : 'none';
    if (panels.canvas.style.pointerEvents !== takes) panels.canvas.style.pointerEvents = takes;
  };
  const track = (e: Event): void => {
    const { clientX, clientY, buttons, pointerType } = e as PointerEvent;
    // A lifted finger is nowhere. Kept, the next picture could leave the canvas over the spot and take the next tap.
    if (e.type === 'pointerup' && pointerType === 'touch') { pointer = null; shield(); return; }
    pointer = { clientX, clientY, buttons, under: beneath(e as PointerEvent) };
    if (e.type === 'pointermove') shield(); // never between a press and its release
  };

  const accepts = (e: Event): boolean => {
    // A field of ours that has the focus keeps its keys; a press in one of Rynth's windows takes the focus away.
    if (e.type.startsWith('key')) return !isKeyboardField(d.doc.activeElement);
    // A drag or a held button of Rynth's goes on over our windows.
    if (panels?.holding) return true;
    if (!layer || unseen()) return false;
    const under = beneath(e as MouseEvent);
    if (under !== null && under === d.gameCanvas()) return true;
    // A window of ours below Rynth's: Rynth's where it has drawn something. A drag of ours passes by.
    if (e.type === 'pointermove' && (e as PointerEvent).buttons !== 0) return false;
    return paintedBelow(under, layer) && !!panels?.drawnAt(e as MouseEvent);
  };

  /** In the HUD, among its windows; on the body where there is none. The HUD empties itself when it is built again. */
  const attach = (): void => {
    const host = d.doc.getElementById('game-hud') ?? d.doc.body;
    if (layer && layer.parentNode !== host) host.appendChild(layer);
  };

  const make = (): RynthPanels => {
    layer = d.doc.createElement('div');
    layer.id = RYNTH_WINDOWS_ID;
    Object.assign(layer.style, {
      position: 'fixed', left: '0', top: '0', width: '100%', height: '100%', pointerEvents: 'none', zIndex: zLayer(ZLayer.RYNTH_WINDOWS),
    });
    attach();
    const hud = d.doc.getElementById('game-hud');
    if (hud) new MutationObserver(attach).observe(hud, { childList: true });
    // Before RynthPanels' own listeners, which stop the events Rynth takes.
    for (const kind of ['pointermove', 'pointerdown', 'pointerup']) window.addEventListener(kind, track, true);
    window.addEventListener('pointercancel', () => { pointer = null; shield(); }, true);
    const made = new RynthPanels({
      parent: layer,
      area: d.doc.documentElement, // under 800x600 the HUD is scaled, so the layer's own size is not the page's
      scale: () => rynthScale(d.doc.documentElement.clientHeight),
      maxScale: MAX_RYNTH_SCALE,
      accepts,
      onPress: (down, drawn) => {
        if (drawn) actedAt = d.now();
        if (!down) return;
        const field = d.doc.activeElement;
        if (isKeyboardField(field)) (field as HTMLElement).blur();
        if (drawn) onPress?.();
      },
    });
    for (const kind of ['webglcontextlost', 'webglcontextrestored']) made.canvas.addEventListener(kind, () => { order(); shield(); });
    if (send) made.connected(send);
    return made;
  };

  let up = false;
  /** Our windows make way only while something of Rynth's is on the screen: a link alone draws nothing. */
  const order = (): void => {
    const next = !!panels?.drawing;
    if (next === up) return;
    up = next;
    rynthWindowsUp(d.doc, up);
  };

  /** Made when first shown: with no windows there is no canvas and no listener. */
  const refresh = (): void => {
    const on = send !== null && inWorld && wanted;
    if (on) panels ??= make();
    if (on) attach();
    panels?.show(on);
    order();
    shield(); // after: what lies under Rynth's layer depends on where our windows are
  };

  const tell = (problem: string): void => {
    if (!problem || problem === told) return;
    told = problem;
    d.log(`rynthlink: ${problem}`);
  };

  const draw = (body: Uint8Array): void => {
    read = true;
    const before = panels?.frames;
    panels?.receive(UiFrameType.Frame, body);
    order();
    shield(); // a window of Rynth's may have come or gone under a still pointer
    if (panels?.shown && panels.frames === before) tell('a picture of Rynth\'s windows could not be read');
    d.nextFrame(() => {
      read = false;
      order(); // the picture has been drawn by now: a browser that can't has said so
      const next = waiting;
      waiting = null;
      if (next) draw(next);
    });
  };

  return {
    connected(next) {
      send = next;
      waiting = null;
      panels?.connected(next);
      refresh();
    },
    receive(type, body) {
      if (!panels) return;
      if (type !== UiFrameType.Frame) panels.receive(type, body); // a texture is a change, never skipped
      else if (body.length > MAX_PICTURE_BYTES) tell('a picture of Rynth\'s windows was too big to read');
      else if (read) waiting = body; // each picture is whole, so only the newest matters
      else draw(body);
      tell(panels.problem);
      order();
    },
    disconnected() {
      send = null;
      waiting = null;
      actedAt = -Infinity;
      panels?.disconnected();
      refresh();
    },
    world(on) {
      if (on === inWorld) return;
      inWorld = on;
      refresh();
    },
    bindPress(fn) { onPress = fn; },
    get playerActed() { return !!panels?.holdingDrawn || d.now() - actedAt <= PRESS_COUNTS_MS; },
    get wanted() { return wanted; },
    get viewWidth() { return panels?.viewWidth ?? 0; },
    get viewHeight() { return panels?.viewHeight ?? 0; },
    setWanted(on) {
      wanted = on;
      try { d.storage?.setItem(RYNTH_WINDOWS_KEY, on ? '1' : '0'); } catch { /* storage blocked: this page only */ }
      refresh();
    },
  };
}
