/**
 * DreamWeave fork, RynthLink: when Rynth's own windows are over the game, and which clicks and keys are theirs
 * (docs/superpowers/specs/2026-12-28-rynth-windows.md). rynthPanels.ts draws them and carries the input.
 *
 * Shown only while linked, in the world, and wanted by the player (the strip icon). The link outlives the world, and a
 * Rynth text box takes keys, so at character select and sign-in there are none.
 *
 * All of Rynth's windows come as one picture, so they are one layer: over the world, under every window of ours
 * (ZLayer.RYNTH_WINDOWS). The mouse is Rynth's only where the world would have had it, so what lies on top keeps it.
 */
import { isKeyboardField } from '../../../input/BrowserDefaults.js';
import { ZLayer, zLayer } from '../../../ui/ZIndexRegistry.js';
import { RynthPanels, UiFrameType } from './rynthPanels.js';

export const RYNTH_WINDOWS_KEY = 'dw.rynthWindows';
export const RYNTH_WINDOWS_ID = 'rynth-windows';
/** How long after a click in one of Rynth's windows an action of Rynth's still counts as the player's own click. */
export const PRESS_COUNTS_MS = 3000;
/** The largest picture read: far more than RynthAi's windows take. Reading one of the protocol's 16 MiB holds up the page. */
export const MAX_PICTURE_BYTES = 4 * 1024 * 1024;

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

  const accepts = (e: Event): boolean => {
    // A field of ours that has the focus keeps its keys; a press in one of Rynth's windows takes the focus away.
    if (e.type.startsWith('key')) return !isKeyboardField(d.doc.activeElement);
    // A drag or a held button of Rynth's goes on over our windows.
    return !!panels?.holding || (e.target !== null && e.target === d.gameCanvas());
  };

  const make = (): RynthPanels => {
    const layer = d.doc.createElement('div');
    layer.id = RYNTH_WINDOWS_ID;
    Object.assign(layer.style, {
      position: 'fixed', left: '0', top: '0', width: '100%', height: '100%', pointerEvents: 'none', zIndex: zLayer(ZLayer.RYNTH_WINDOWS),
    });
    d.doc.body.appendChild(layer);
    const made = new RynthPanels({
      parent: layer,
      accepts,
      onPress: (down, drawn) => {
        if (drawn) actedAt = d.now();
        if (!down) return;
        const field = d.doc.activeElement;
        if (isKeyboardField(field)) (field as HTMLElement).blur();
        if (drawn) onPress?.();
      },
    });
    if (send) made.connected(send);
    return made;
  };

  /** Made when first shown: with no windows there is no canvas and no listener. */
  const refresh = (): void => {
    const on = send !== null && inWorld && wanted;
    if (on) panels ??= make();
    panels?.show(on);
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
    if (panels?.shown && panels.frames === before) tell('a picture of Rynth\'s windows could not be read');
    d.nextFrame(() => {
      read = false;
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
