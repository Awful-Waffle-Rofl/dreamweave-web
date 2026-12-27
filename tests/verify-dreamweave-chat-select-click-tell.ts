/**
 * DreamWeave chat log: selectable text and click-a-name-to-/tell, driven through the real GameUI in happy-dom
 * (no dats: a duck-typed font renderer stands in for the AC bitmap font so rows are canvas runs).
 *
 * Rows built by addSystemMessage(text, color, type, window, speech, preset, sender) get a text layer; the first
 * standalone occurrence of a PLAYER sender's name becomes a .dw-chat-name span whose click prefills the chat
 * entry with `/tell <Name>, `. Ctrl+C over selected chat text is the browser's copy: neither the game key router
 * nor CameraController may take it (C is Strafe Right).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { suppressPageContextMenu } from '../packages/renderer/src/input/BrowserDefaults.js';
import { routeGameKeyDown } from '../packages/renderer/src/input/GameKeyDown.js';
import { textFocusedFor } from '../packages/renderer/src/dreamweave/ui/chatSelection.js';

const dreamweave = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });
const upstream = (): void => setEdition({ edition: 'webac', features: { automation: true } });

/** A duck-typed AC font: 6 px per glyph, 16 px rows, greedy word wrap. Canvases are real happy-dom canvases. */
function fakeFont(doc: Document) {
  const wrap = (text: string, maxWidth: number): string[] => {
    const out: string[] = [];
    let cur = '';
    text.split(' ').forEach((word, i) => {
      const test = i === 0 ? word : `${cur} ${word}`;
      if (test.length * 6 > maxWidth && cur) { out.push(cur); cur = word; } else cur = test;
    });
    out.push(cur);
    return out;
  };
  const canvas = (w: number, h: number): HTMLCanvasElement => {
    const c = doc.createElement('canvas');
    c.width = Math.max(1, w); c.height = Math.max(1, h);
    return c;
  };
  return {
    isReady: true,
    lineHeight: 16,
    outlinePadding: { x: 0, y: 0 },
    measureText: (t: string) => t.length * 6,
    wrapLines: wrap,
    renderTextToCanvas: (t: string, _c?: string, scale = 1) => canvas(t.length * 6 * scale, 16 * scale),
    renderWrappedTextToCanvas: (t: string, maxWidth: number, _c?: string, scale = 1) => {
      const lines = wrap(t, maxWidth / scale);
      return canvas(Math.max(...lines.map((l) => l.length * 6), maxWidth / scale) * scale, lines.length * 16 * scale);
    },
  };
}

async function mountChatHud(): Promise<GameUIFixture> {
  const H = await mountGameUI();
  H.ui.getTexURL = () => null;
  const makeHandle = (_id: number, parent: HTMLElement) => {
    const root = H.win.document.createElement('div') as HTMLElement;
    parent.appendChild(root);
    const elements = new Map<number, HTMLElement>();
    const getOrCreate = (id: number): HTMLElement => {
      let el = elements.get(id);
      if (!el) { el = H.win.document.createElement('div') as HTMLElement; root.appendChild(el); elements.set(id, el); }
      return el;
    };
    return {
      root, elements: { get: (id: number) => getOrCreate(id), set: () => {} }, descs: new Map(),
      setText: () => {}, setFill: () => {}, setPalette: () => {}, setVisible: () => {}, setState: () => {},
      setInteractive: () => {}, onClick: () => {}, setTexture: () => {},
      setScrollable: () => ({ contentEl: root, setPosition() {}, scrollToBottom() {}, appendContent() {} }),
      close: () => root.remove(), destroy: () => root.remove(),
    };
  };
  H.ui.layoutRenderer = {
    render: (id: number, parent: HTMLElement) => makeHandle(id, parent),
    renderPanel: (id: number, parent: HTMLElement) => makeHandle(id, parent),
    getTextureDataURLWithAlpha: () => null,
  };
  H.ui.renderHUD();
  H.ui.fontRenderer = fakeFont(H.win.document);
  return H;
}

const PLAYER = 0x50000abc;
const NPC = 0x7a000123;

describe('DreamWeave chat log: selectable text + click a name to /tell (real GameUI, happy-dom)', () => {
  let H: GameUIFixture;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let log: any;
  beforeAll(async () => { H = await mountChatHud(); log = H.win.document.getElementById('chat-messages'); });
  afterAll(() => { resetEdition(); H.teardown(); });
  afterEach(() => { resetEdition(); (H.win.document.activeElement as HTMLElement | null)?.blur?.(); log.replaceChildren(); H.win.document.getSelection()?.removeAllRanges(); H.ui.optionsSettings.displayTimestamps = false; });

  const lastRow = () => log.lastElementChild as HTMLElement;
  const layerText = (row: HTMLElement) => Array.from(row.querySelectorAll('.dw-chat-tl')).map((l) => l.textContent).join('\n');
  const chatInput = () => H.win.document.getElementById('chat-input') as HTMLInputElement;

  it('setup: the HUD has a real chat log and entry', () => {
    expect(log).toBeTruthy();
    expect(chatInput()).toBeTruthy();
  });

  it('a row gets a text layer whose text equals the row text, canvases are user-select none', () => {
    dreamweave();
    H.ui.addSystemMessage('You have 12 pyreals.', '#fff', 1);
    const row = lastRow();
    expect(row.dataset.chatText).toBe('You have 12 pyreals.');
    expect(layerText(row)).toBe('You have 12 pyreals.');
    const canvases = Array.from(row.querySelectorAll('canvas')) as HTMLCanvasElement[];
    expect(canvases).toHaveLength(1);
    expect(canvases[0].style.userSelect).toBe('none');
    expect(row.querySelector('.dw-chat-name')).toBeNull();
  });

  it('with timestamps on, the layer carries the stamp too: stamp + text equals the displayed line', () => {
    dreamweave();
    H.ui.optionsSettings.displayTimestamps = true;
    H.ui.addSystemMessage('Hello there', '#fff', 1);
    const row = lastRow();
    const runs = Array.from(row.querySelectorAll('.dw-chat-run')) as HTMLElement[];
    expect(runs).toHaveLength(2);
    expect(runs[0].dataset.dwStamp).toBe('1');
    expect(runs[0].textContent).toMatch(/^\[\d\d:\d\d:\d\d\] $/);
    expect(runs.map((r) => r.textContent).join('').endsWith('Hello there')).toBe(true);
  });

  it('a multi-line message has one run per line, each selectable', () => {
    dreamweave();
    H.ui.addSystemMessage('line one\nline two', '#fff', 1);
    const runs = Array.from(lastRow().querySelectorAll('.dw-chat-run')) as HTMLElement[];
    expect(runs.map((r) => r.textContent)).toEqual(['line one', 'line two']);
  });

  it('a wrapped run has one span line per wrap and the log still re-wraps (rewrapChatLog replaces the wrapper whole)', () => {
    dreamweave();
    Object.defineProperty(log, 'clientWidth', { value: 80, configurable: true });
    H.ui.flushChatBurst(); // a new frame: the lines before this one were laid out at the old width
    H.ui.addSystemMessage('aaaa bbbb cccc dddd', '#fff', 1);
    const wrapper = () => lastRow().querySelector('.dw-chat-run') as HTMLElement;
    const lineIdx = () => Array.from(wrapper().querySelectorAll('.dw-tl-p')).map((s) => (s as HTMLElement).dataset.tlL);
    const before = lineIdx();
    expect(before.length).toBeGreaterThan(1);
    expect(wrapper().dataset.acWrapWidth).toBeDefined();
    Object.defineProperty(log, 'clientWidth', { value: 400, configurable: true });
    expect(H.ui.rewrapChatLog(log)).toBe(1);
    expect(lastRow().querySelectorAll('.dw-chat-run')).toHaveLength(1);   // replaced, not nested
    expect(lineIdx()).toEqual(['0']);
    expect(layerText(lastRow())).toBe('aaaa bbbb cccc dddd');
    Object.defineProperty(log, 'clientWidth', { value: 0, configurable: true });
  });

  it('a say, tell or Turbine line with guid 0 and no guidUnknown flag is not a player: no link', () => {
    dreamweave();
    H.ui.addSystemMessage('Bob says, "hi"', '#fff', 1, 0, null, null, { name: 'Bob', guid: 0 });
    expect(lastRow().querySelector('.dw-chat-name')).toBeNull();
  });

  it('the main log is click-through by inheritance but the HUD build opens it (bindDatScrollbarWidget) and the spans open themselves', () => {
    expect(log.style.pointerEvents).toBe('auto');   // set by bindDatScrollbarWidget for #chat-messages (stub column present)
    dreamweave();
    H.ui.addSystemMessage('Bob says, "hi"', '#fff', 1);
    expect(H.win.document.getElementById('dw-chat-text-layer-style')!.textContent).toContain('.dw-tl-p{position:absolute;pointer-events:auto');
  });

  it('a tell from a player: the name is a link, a click prefills /tell <Name>, and focuses the entry', () => {
    dreamweave();
    H.ui.addSystemMessage('Bob tells you, "hello"', '#fff', 3, 0, null, null, { name: 'Bob', guid: PLAYER });
    const row = lastRow();
    expect(row.dataset.chatSender).toBe('Bob');
    const names = Array.from(row.querySelectorAll('.dw-chat-name')) as HTMLElement[];
    expect(names.map((n) => n.textContent)).toEqual(['Bob']);
    chatInput().value = '';
    names[0].dispatchEvent(new H.win.MouseEvent('click', { bubbles: true, button: 0 }));
    expect(chatInput().value).toBe('/tell Bob, ');
    expect(H.win.document.activeElement).toBe(chatInput());
  });

  it('a channel line links the sender after the [Label]; an unknown guid (channel broadcast) is a player', () => {
    dreamweave();
    H.ui.addSystemMessage('[Fellowship] Fellow says, "hi"', '#fff', 1, 0, null, null, { name: 'Fellow', guid: 0, guidUnknown: true });
    const names = Array.from(lastRow().querySelectorAll('.dw-chat-name')) as HTMLElement[];
    expect(names.map((n) => n.textContent)).toEqual(['Fellow']);
    names[0].dispatchEvent(new H.win.MouseEvent('click', { bubbles: true, button: 0 }));
    expect(chatInput().value).toBe('/tell Fellow, ');
  });

  it('an admin name keeps its leading + in the prefill', () => {
    dreamweave();
    H.ui.addSystemMessage('+Admin says, "hi"', '#fff', 1, 0, null, null, { name: '+Admin', guid: PLAYER });
    (lastRow().querySelector('.dw-chat-name') as HTMLElement).dispatchEvent(new H.win.MouseEvent('click', { bubbles: true, button: 0 }));
    expect(chatInput().value).toBe('/tell +Admin, ');
  });

  it('an NPC line (guid outside the player range) has no name link', () => {
    dreamweave();
    H.ui.addSystemMessage('Town Crier says, "Hear ye"', '#fff', 1, 0, null, null, { name: 'Town Crier', guid: NPC });
    expect(lastRow().querySelector('.dw-chat-name')).toBeNull();
    expect(lastRow().dataset.chatSender).toBeUndefined();
    expect(layerText(lastRow())).toBe('Town Crier says, "Hear ye"');
  });

  it('your own line has no name link, whether flagged self or matching your character name', () => {
    dreamweave();
    H.ui.addSystemMessage('You say, "hi"', '#fff', 1, 0, null, null, { name: 'Me', guid: PLAYER, self: true });
    expect(lastRow().querySelector('.dw-chat-name')).toBeNull();
    H.ui.charInfo.name = 'Mine';
    H.ui.addSystemMessage('Mine says, "hi"', '#fff', 1, 0, null, null, { name: 'Mine', guid: PLAYER });
    expect(lastRow().querySelector('.dw-chat-name')).toBeNull();
    H.ui.charInfo.name = 'Unknown';
  });

  it('a name that occurs twice links the first occurrence only', () => {
    dreamweave();
    H.ui.addSystemMessage('Bob says, "Bob is great"', '#fff', 1, 0, null, null, { name: 'Bob', guid: PLAYER });
    expect(Array.from(lastRow().querySelectorAll('.dw-chat-name')).map((n) => n.textContent)).toEqual(['Bob']);
  });

  it('a name absent from the text links nothing (no throw)', () => {
    dreamweave();
    H.ui.addSystemMessage('Somebody says, "hi"', '#fff', 1, 0, null, null, { name: 'Bob', guid: PLAYER });
    expect(lastRow().querySelector('.dw-chat-name')).toBeNull();
  });

  it('a font change redraws the runs and keeps the name link (refontChatLog)', () => {
    dreamweave();
    H.ui.addSystemMessage('Bob tells you, "hello"', '#fff', 3, 0, null, null, { name: 'Bob', guid: PLAYER });
    expect(H.ui.refontChatLog(log)).toBeGreaterThan(0);
    expect(lastRow().querySelectorAll('.dw-chat-run')).toHaveLength(1);
    expect(Array.from(lastRow().querySelectorAll('.dw-chat-name')).map((n) => n.textContent)).toEqual(['Bob']);
  });

  it('a click that ends a text drag leaves the chat entry alone', () => {
    dreamweave();
    H.ui.addSystemMessage('Bob tells you, "hello"', '#fff', 3, 0, null, null, { name: 'Bob', guid: PLAYER });
    chatInput().value = 'untouched';
    H.win.document.getSelection().selectAllChildren(lastRow().querySelector('.dw-chat-tl'));
    (lastRow().querySelector('.dw-chat-name') as HTMLElement).dispatchEvent(new H.win.MouseEvent('click', { bubbles: true, button: 0 }));
    expect(chatInput().value).toBe('untouched');
  });

  it('the trimmed glyph count still reads the row (the wrapper carries data-ac-chat-text)', async () => {
    dreamweave();
    const { chatLineGlyphs } = await import('../packages/renderer/src/era/EraWorldRules.js');
    H.ui.addSystemMessage('twelve chars', '#fff', 1);
    expect(chatLineGlyphs(lastRow())).toBe(1 + 'twelve chars'.length);
  });

  it('upstream edition: rows are exactly as before (bare canvas, no wrapper, no layer, no link)', () => {
    upstream();
    H.ui.addSystemMessage('Bob tells you, "hello"', '#fff', 3, 0, null, null, { name: 'Bob', guid: PLAYER });
    const row = lastRow();
    expect(row.querySelector('.dw-chat-run, .dw-chat-tl, .dw-tl-p, .dw-chat-name')).toBeNull();
    expect(row.dataset.chatSender).toBeUndefined();
    const canvas = row.firstElementChild as HTMLElement;
    expect(canvas.tagName).toBe('CANVAS');
    expect(canvas.dataset.acChatText).toBe('Bob tells you, "hello"');
    expect(canvas.style.userSelect).toBe('');
  });

  describe('right-click menu', () => {
    it('the page-wide contextmenu suppression leaves the browser menu on selected chat text, and only there', () => {
      dreamweave();
      const doc = H.win.document as Document;
      suppressPageContextMenu(doc);
      H.ui.addSystemMessage('Bob tells you, "hello"', '#fff', 3, 0, null, null, { name: 'Bob', guid: PLAYER });
      const span = lastRow().querySelector('.dw-tl-p') as HTMLElement;
      const menu = (target: Element): Event => {
        const e = new H.win.Event('contextmenu', { bubbles: true, cancelable: true }) as Event;
        target.dispatchEvent(e);
        return e;
      };
      expect(menu(span).defaultPrevented).toBe(true);                    // no selection: retail had no menu
      doc.getSelection()!.selectAllChildren(lastRow().querySelector('.dw-chat-tl')!);
      expect(menu(span).defaultPrevented).toBe(false);                   // selected chat text: Copy is available
      expect(menu(log).defaultPrevented).toBe(true);                     // elsewhere in the log: still suppressed
      upstream();
      expect(menu(span).defaultPrevented).toBe(true);                    // the upstream edition never exempts
    });
  });

  describe('Ctrl/Cmd+C over selected chat text', () => {
    const keydown = (key: string, code: string, mods: { ctrlKey?: boolean } = {}): Event => {
      const e = new H.win.Event('keydown', { cancelable: true, bubbles: true }) as Event;
      Object.assign(e, { key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, ...mods });
      return e;
    };
    const bound = () => {
      chatInput().blur();   // an earlier test's click-to-tell focused the entry; the world key path needs it unfocused
      const cc = new CameraController();
      const el = H.win.document.createElement('div') as HTMLElement;
      cc.bind(el);
      return { cc, el };
    };
    const select = () => H.win.document.getSelection()!.selectAllChildren(lastRow().querySelector('.dw-chat-tl')!);
    const say = () => H.ui.addSystemMessage('Bob tells you, "hello"', '#fff', 3, 0, null, null, { name: 'Bob', guid: PLAYER });

    it('CameraController: Ctrl+C with chat text selected does not strafe and keeps the browser default; plain C still strafes', () => {
      dreamweave();
      say();
      select();
      const { cc, el } = bound();
      const copy = keydown('c', 'KeyC', { ctrlKey: true });
      el.dispatchEvent(copy);
      expect(cc.isStrafingRight).toBe(false);
      expect(copy.defaultPrevented).toBe(false);
      // The key is simply not the game's: no stuck movement either.
      el.dispatchEvent(keydown('c', 'KeyC'));
      expect(cc.isStrafingRight).toBe(true);
    });

    it('CameraController: with nothing selected, Ctrl+C is the game key as before; and the upstream edition never gates', () => {
      dreamweave();
      say();
      H.win.document.getSelection()!.removeAllRanges();
      const a = bound();
      a.el.dispatchEvent(keydown('c', 'KeyC', { ctrlKey: true }));
      expect(a.cc.isStrafingRight).toBe(true);
      upstream();
      select();
      const b = bound();
      b.el.dispatchEvent(keydown('c', 'KeyC', { ctrlKey: true }));
      expect(b.cc.isStrafingRight).toBe(true);
    });

    it('the key router: the copy chord with a chat selection is left to the browser (text), a plain C is movement', () => {
      dreamweave();
      say();
      const doc = H.win.document as Document;
      const fired: number[] = [];
      const deps = (e: { key: string; code: string; ctrlKey?: boolean }) => ({
        // main.ts calls this exact helper: textFocused: () => textFocusedFor(e, document, inputFocused || isKeyboardField(active), isDreamWeave())
        textFocused: () => textFocusedFor(e, doc, H.ui.inputFocused, true),
        automationHotkey: () => false,
        syncMaps: () => {},
        resolve: () => 0x2c,   // Strafe Right, as a bare KeyC resolves
        dispatch: (id: number) => { fired.push(id); return true; },
      });
      const copy = { key: 'c', code: 'KeyC', ctrlKey: true, repeat: false };
      expect(routeGameKeyDown(copy, deps(copy))).toBe('movement');       // nothing selected: the game's, unchanged
      select();
      expect(routeGameKeyDown(copy, deps(copy))).toBe('text');           // selected: not the game's
      const plain = { key: 'c', code: 'KeyC', repeat: false };
      expect(routeGameKeyDown(plain, deps(plain))).toBe('movement');
      expect(fired).toEqual([]);
    });
  });
});
