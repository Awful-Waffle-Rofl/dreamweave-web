/**
 * Enter on an empty chat line closes chat (owner report 2026-12-04:
 * "Hitting Enter with empty chat doesn't close chat").
 *
 * The #chat-input keydown handler used to act on Enter only when the line
 * had text, so an empty Enter left the input focused and movement keys
 * blocked. Now an empty or whitespace-only Enter clears and blurs it, even
 * with Stay In Chat Mode on, and stops propagation so the document handler
 * cannot resolve the same Enter to Begin Chat and refocus. A held Enter's
 * auto-repeat is swallowed without closing, so holding the key that opened
 * chat does not close it again.
 *
 * Behavioural: drives the real GameUI.renderHUD() in happy-dom.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

/** Minimal LayoutRenderer stub: every element id the panel code asks for
 *  resolves to a real div, so the real GameUI render paths run to completion. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stubLayoutRenderer(H: GameUIFixture, entryDesc?: unknown): any {
  const doc = H.win.document;
  const makeHandle = (parent: HTMLElement) => {
    const root = doc.createElement('div');
    parent.appendChild(root);
    const elements = new Map<number, HTMLElement>();
    const get = elements.get.bind(elements);
    elements.get = (id: number) => {
      let el = get(id);
      if (!el) { el = doc.createElement('div'); root.appendChild(el!); elements.set(id, el!); }
      return el;
    };
    const noop = () => {};
    return {
      root, layout: { elements: [] }, elements, descs: new Map(entryDesc ? [[0x10000016, entryDesc]] : []),
      setText: noop, setFill: noop, setVisible: noop, setState: noop, setPalette: noop, setInteractive: noop,
      setScrollable: () => ({ contentEl: doc.createElement('div'), setPosition: noop, scrollToBottom: noop, appendContent: noop }),
      setDraggable: noop, setDropTarget: noop, setTexture: noop, onClick: noop,
      destroy: () => root.remove(), moveTo: noop, close: () => root.remove(), bringToFront: noop,
    };
  };
  const lr = {
    render: (_id: number, parent: HTMLElement) => makeHandle(parent),
    renderPanel: (_id: number, parent: HTMLElement) => makeHandle(parent),
    getTextureDataURLWithAlpha: () => null,
  };
  H.ui.layoutRenderer = lr;
  return lr;
}

describe('Empty Enter closes the chat input', () => {
  let H: GameUIFixture | null = null;
  afterEach(() => { H?.teardown(); H = null; });

  async function focusedChat(): Promise<{ input: HTMLInputElement; docEnters: () => number }> {
    H = await mountGameUI();
    stubLayoutRenderer(H);
    H.ui.renderHUD();
    const doc = H.win.document;
    const input = doc.getElementById('chat-input') as HTMLInputElement;
    expect(input).toBeTruthy();
    let enters = 0;
    doc.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter') enters++; });
    input.focus();
    expect(doc.activeElement).toBe(input);
    return { input, docEnters: () => enters };
  }

  const enter = (input: HTMLInputElement, repeat = false) => {
    const KE = H!.win.KeyboardEvent as typeof KeyboardEvent;
    input.dispatchEvent(new KE('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true }));
  };

  it('blurs on an empty line and the Enter never reaches the document', async () => {
    const { input, docEnters } = await focusedChat();
    enter(input);
    expect(H!.win.document.activeElement).not.toBe(input);
    expect(H!.ui.uiManager.inputFocused).toBe(false);
    expect(docEnters()).toBe(0);
  }, 60_000);

  it('blurs and clears a whitespace-only line without sending', async () => {
    const { input } = await focusedChat();
    const sent: string[] = [];
    H!.ui.sendTypedChat = (m: string) => { sent.push(m); };
    input.value = '   ';
    enter(input);
    expect(H!.win.document.activeElement).not.toBe(input);
    expect(input.value).toBe('');
    expect(sent).toEqual([]);
  }, 60_000);

  it('closes even with Stay In Chat Mode on', async () => {
    const { input } = await focusedChat();
    H!.ui.optionsSettings.stayInChatMode = true;
    enter(input);
    expect(H!.win.document.activeElement).not.toBe(input);
  }, 60_000);

  it('a held-Enter auto-repeat keeps chat open and is swallowed', async () => {
    const { input, docEnters } = await focusedChat();
    enter(input, true);
    expect(H!.win.document.activeElement).toBe(input);
    expect(docEnters()).toBe(0);
  }, 60_000);

  it('Enter with text still sends', async () => {
    const { input } = await focusedChat();
    const sent: string[] = [];
    H!.ui.sendTypedChat = (m: string) => { sent.push(m); };
    input.value = 'hello';
    enter(input);
    expect(sent).toEqual(['hello']);
    expect(input.value).toBe('');
  }, 60_000);
});
