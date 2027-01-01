/**
 * DreamWeave: the window layout reset covers the assess window and the transaction dock, and /resetui runs it.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { RetailCommandSystem } from '../packages/renderer/src/chat/commands/index.js';
import { clientSuggestCommands } from '../packages/renderer/src/dreamweave/chat/clientCommandInfo.js';
import { registerResetUiCommand, RESET_UI_DONE } from '../packages/renderer/src/dreamweave/ui/snap/resetUiCommand.js';
import { CHAT_TYPE_DEFAULT } from '../packages/renderer/src/chat/commands/CommandSystem.js';
import { defaultLayout, serializeUiLayout } from '../packages/renderer/src/dreamweave/ui/snap/snapModel.js';
import { TRANSACTION_DOCK } from '../packages/renderer/src/ui/TransactionDock.js';
import { saveFloatyWindowState, loadFloatyWindowStates } from '../packages/renderer/src/ui/FloatyWindowModel.js';
import { EXAMINATION_WINDOW } from '../packages/renderer/src/ui/examine/ExaminationWindow.js';
import type { WindowSnapWiring } from '../packages/renderer/src/dreamweave/ui/snap/wireWindowSnap.js';
import { mountLayout, desktopBlob, rectOf, type LayoutFixture } from './_harness/windowLayout.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const E = EXAMINATION_WINDOW;

describe('window layout reset', () => {
  let H: LayoutFixture;
  let wiring: WindowSnapWiring;
  afterEach(() => { wiring.teardown(); vi.useRealTimers(); H.teardown(); resetEdition(); });

  const dockHost = (): HTMLElement => {
    const host = H.ui.createTransactionDockHost(Object.keys(TRANSACTION_DOCK.bases)[0]);
    H.ui.hudContainer.appendChild(host);
    return host;
  };

  for (const openAtReset of [true, false]) {
    it(`puts the ${openAtReset ? 'open' : 'closed'} assess window and transaction dock back to their default place and size`, async () => {
      H = await mountLayout({ w: 1600, h: 900 });
      vi.useFakeTimers();
      const blob = desktopBlob([[E.windowId, { x: 30, y: 40, w: 600, h: 700 }], [TRANSACTION_DOCK.windowId, { x: 50, y: 60, w: 800, h: 120 }]]);
      const s = H.login();
      wiring = s.wiring;
      H.ui.setServerChatWindowOptions(blob);
      s.reply(null);
      // What both look like with nothing stored.
      const el = H.examine();
      const dock = dockHost();
      expect(rectOf(el)).toMatchObject({ x: 30, y: 40, w: 600, h: 700 });
      expect(rectOf(dock)).toMatchObject({ x: 50, y: 60, w: 800 });
      if (!openAtReset) { el.remove(); dock.remove(); H.ui.examinePanel = null; H.ui.examinePanelHandle = null; }

      for (const id of [E.windowId, TRANSACTION_DOCK.windowId]) saveFloatyWindowState(H.win.localStorage, 'acct:Fitter', id, { x: 30, y: 40, w: 600, h: 700 });

      wiring.controller.resetLayout();
      const left = loadFloatyWindowStates(H.win.localStorage, 'acct:Fitter');
      for (const id of [E.windowId, TRANSACTION_DOCK.windowId]) expect(left[id] ?? {}).toEqual({});

      const examine = openAtReset ? el : H.examine();
      const host = openAtReset ? dock : dockHost();
      expect(rectOf(examine)).toMatchObject({ w: 310, h: 400 });
      expect(examine.style.left).not.toBe('30px');
      expect(parseInt(host.style.width, 10)).toBe(TRANSACTION_DOCK.width);
      expect([host.style.left, host.style.bottom]).toEqual(['50%', `${TRANSACTION_DOCK.bottom}px`]);

      vi.advanceTimersByTime(10_000);
      const record = H.saves().at(-1);
      expect(record.rects[String(E.windowId)]).toBeUndefined();
      expect(record.rects[String(TRANSACTION_DOCK.windowId)]).toBeUndefined();
      expect(record.windows).toEqual(JSON.parse(serializeUiLayout(defaultLayout())).windows);
      H.ui.flushChatOptionsSave();
      expect(H.blobs).toEqual([]);
    });
  }
});

describe('/resetui', () => {
  const make = () => {
    const printed: Array<[string, number]> = [];
    const toServer: unknown[] = [];
    let resets = 0;
    const system = new RetailCommandSystem({
      print: (text: string, chatType: number) => { printed.push([text.trim(), chatType]); },
      send: (...a: unknown[]) => { toServer.push(a); return true; },
      talk: (...a: unknown[]) => { toServer.push(a); },
      serverCommandSent: (line: string) => { toServer.push(line); },
    } as Any);
    registerResetUiCommand(system, () => { resets++; });
    return { system, printed, toServer, resets: () => resets };
  };

  for (const line of ['/resetui', '@resetui', '/ResetUI']) {
    it(`${line} runs the reset, prints one line and sends nothing to the server`, () => {
      const t = make();
      t.system.onChatCommand(line, 8);
      expect(t.resets()).toBe(1);
      expect(t.printed).toEqual([[RESET_UI_DONE, CHAT_TYPE_DEFAULT]]); // a plain confirmation, not the red command type
      expect(RESET_UI_DONE).toBe('Window layout reset.');
      expect(t.toServer).toEqual([]);
    });
  }

  it('is in the command suggestions with its description', () => {
    const row = clientSuggestCommands(make().system.entries()).find((c) => c.name === 'resetui');
    expect(row).toMatchObject({ source: 'client', usage: '', description: 'Puts every window back at its default place and size' });
  });
});
