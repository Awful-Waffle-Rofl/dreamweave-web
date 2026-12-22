/**
 * The "Rynth is not connected" line over the real GameUI: the chat log is thrown away and built again with every
 * world entry, after the server's PlayerCreate, so the line has to be said after that build.
 */
import { describe, expect, it } from 'vitest';
import { bindRynthChat, createRynthConnector, createRynthSetting, RYNTH_LINK_KEY } from '../packages/renderer/src/dreamweave/rynthlink/connector.js';
import type { TapSink } from '../packages/renderer/src/dreamweave/rynthlink/contracts.js';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.js';
import { createRynthRuntime } from '../packages/renderer/src/dreamweave/rynthlink/runtime.js';
import { mountGameUI } from './_harness/gameui.js';
import { charList } from './_harness/rynthWorldRig.js';

const playerCreate = (): Uint8Array => Uint8Array.of(0x46, 0xf7, 0, 0, 1, 0, 0, 0x50);

/** Minimal LayoutRenderer stand-in so renderHUD builds the chat window (+ #chat-input). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stubLayoutRenderer(ui: any, win: any): void {
  const makeHandle = (_layoutId: number, parent: HTMLElement) => {
    const root = win.document.createElement('div') as HTMLElement;
    parent.appendChild(root);
    const elements = new Map<number, HTMLElement>();
    const getOrCreate = (id: number): HTMLElement => {
      let el = elements.get(id);
      if (!el) { el = win.document.createElement('div') as HTMLElement; root.appendChild(el); elements.set(id, el); }
      return el;
    };
    return {
      root, elements: { get: (id: number) => getOrCreate(id), set: () => {} }, descs: new Map(),
      setText: () => {}, setFill: () => {}, setPalette: () => {}, setVisible: () => {}, setState: () => {},
      setInteractive: () => {},
      setScrollable: () => ({ contentEl: root, setPosition() {}, scrollToBottom() {}, appendContent() {} }),
      close: () => root.remove(), destroy: () => root.remove(),
    };
  };
  ui.getTexURL = () => null;
  ui.layoutRenderer = { render: makeHandle, renderPanel: makeHandle, getTextureDataURLWithAlpha: () => null };
}

describe('the not-connected line over the real chat log', () => {
  it('is there once after the first entry and once after the next', async () => {
    const H = await mountGameUI();
    try {
      stubLayoutRenderer(H.ui, H.win);
      let sink: TapSink | null = null;
      const runtime = createRynthRuntime({
        tap: { attach: (s) => { sink = s; }, asRynth: (fn) => ({ value: fn(), sent: [] }) },
        now: () => 0, every: () => () => {}, log: () => {},
      });
      const connector = createRynthConnector({
        runtime,
        setting: createRynthSetting({ getItem: (k: string) => (k === RYNTH_LINK_KEY ? '1' : null), setItem: () => {} } as unknown as Storage, null),
        openTransport: () => new Promise(() => {}),
        schedule: () => () => {},
        log: () => {},
      });
      bindRynthChat(connector, H.ui);
      const lines = (): number =>
        (H.win.document.getElementById('chat-messages')?.textContent ?? '').split(RYNTH_COPY.notConnected).length - 1;

      for (const entry of ['first', 'second']) {
        sink!.serverMessage(charList('alpha'));
        sink!.serverMessage(playerCreate());
        H.ui.showGame();
        expect(lines(), `${entry} entry`).toBe(1);
      }
    } finally {
      H.teardown();
    }
  });
});
