/**
 * DreamWeave fork, auto-play MVP task 2: the auto-play switch and the headless agent runtime.
 *
 * - `autoPlayAllowed()` is on exactly in the DreamWeave edition, whatever `features.automation` says.
 * - `guardStartAutoPlay` starts the agent runtime without the page API (exposeApi false), DreamWeave only.
 * - `withWorkerTimers`: the first turn-on moves the page's timers to a worker's clock, once the worker answers (a hidden tab slows page timers).
 * - `pluginSurfacesAllowed()` keeps UB / VTank / Mag-Tools / GoArrow / Splitpea / maps off in DreamWeave
 *   even with auto-play on: it follows `automationAllowed()`, not the auto-play switch.
 * - `automationChatHandled` (main.ts's /ub, /vt, /mt, /goarrow, /automation routing) asks no handler while
 *   the plugin commands are unavailable.
 * - GameUI with no automation source has no plugin windows, and `?agent` stays off.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { autoPlayAllowed, resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { agentChatConsoleLine, automationChatHandled, guardStartAutoPlay, pluginSurfacesAllowed } from '../packages/renderer/src/dreamweave/automationEntry.js';
import { withWorkerTimers } from '../packages/renderer/src/dreamweave/autoplay/hiddenPace.js';
import type { TimerHost } from '../packages/renderer/src/scene/workerTimers.js';
import { agentApiEnabled } from '../packages/renderer/src/agent/AgentApi.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

const DW = { edition: 'dreamweave' as const, features: { automation: false } };
const WEBAC = { edition: 'webac' as const, features: { automation: true } };

afterEach(() => { resetEdition(); });

describe('auto-play switch', () => {
  it('autoPlayAllowed: on in DreamWeave, off upstream, unaffected by features.automation', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } }); expect(autoPlayAllowed()).toBe(true);
    setEdition({ edition: 'webac', features: { automation: true } }); expect(autoPlayAllowed()).toBe(false);
    setEdition({ edition: 'webac', features: { automation: false } }); expect(autoPlayAllowed()).toBe(false);
  });

  it('guardStartAutoPlay starts the runtime without the API in DreamWeave only', () => {
    const calls: unknown[] = [];
    setEdition(DW); guardStartAutoPlay((x) => calls.push(x))(); expect(calls).toEqual([false]);
    setEdition(WEBAC); guardStartAutoPlay((x) => calls.push(x))(); expect(calls).toEqual([false]);
  });

  describe('withWorkerTimers (auto-play in a hidden tab)', () => {
    /** A page whose own timers only note their calls, and the workers made for it. */
    function page() {
      const native: number[] = [], posted: Array<{ ms?: number }> = [];
      const host = {
        setTimeout: (_fn: unknown, ms?: number) => { native.push(ms ?? 0); return 1; },
        setInterval: (_fn: unknown, ms?: number) => { native.push(ms ?? 0); return 2; },
        clearTimeout: () => {}, clearInterval: () => {},
      } as unknown as TimerHost;
      const workers: Array<{ postMessage(m: { ms?: number }): void; onmessage: ((e: MessageEvent<number>) => void) | null; onerror?: (() => void) | null }> = [];
      const makeWorker = () => { const w = { postMessage: (m: { ms?: number }) => { posted.push(m); }, onmessage: null }; workers.push(w); return w; };
      return { host, native, posted, makeWorker, workers, answer: (i: number) => workers[i].onmessage?.({ data: 0 } as MessageEvent<number>) };
    }

    it('the first turn-on moves the timers once its worker answers; later ones keep that worker', () => {
      setEdition(DW);
      const p = page(); let starts = 0;
      const start = guardStartAutoPlay(withWorkerTimers(() => { starts++; }, p.host, p.makeWorker));
      p.host.setTimeout(() => {}, 50); // auto-play never used: the browser's own timers
      expect(p.native).toEqual([50]); expect(p.workers).toHaveLength(0);
      start();
      expect(p.posted).toMatchObject([{ op: 'set', id: 0, ms: 0 }]); // what the real worker answers at once
      p.answer(0); start();
      expect(starts).toBe(2); expect(p.workers).toHaveLength(1);
      p.host.setTimeout(() => {}, 200);
      expect(p.native).toEqual([50]); // the run's wait was not left on the slowed clock
      expect(p.posted.at(-1)).toMatchObject({ op: 'set', ms: 200, repeat: false });
    });

    it('a worker that never loads loses no timer, and the next turn-on asks for another', () => {
      setEdition(DW);
      const p = page(); let starts = 0;
      const start = guardStartAutoPlay(withWorkerTimers(() => { starts++; }, p.host, p.makeWorker));
      start(); p.host.setTimeout(() => {}, 200);
      expect(starts).toBe(1); expect(p.native).toEqual([200]);
      start(); expect(p.workers).toHaveLength(1); // still waiting for the first one's answer
      p.workers[0].onerror?.();
      start(); p.answer(1); p.host.setTimeout(() => {}, 300);
      expect(p.workers).toHaveLength(2); expect(p.native).toEqual([200]);
    });

    it('auto-play not allowed: the timers stay the browser\'s; no workers: the runtime still starts', () => {
      const p = page(); let starts = 0;
      setEdition(WEBAC); guardStartAutoPlay(withWorkerTimers(() => { starts++; }, p.host, p.makeWorker))();
      expect(starts).toBe(0); expect(p.workers).toHaveLength(0);
      setEdition(DW); guardStartAutoPlay(withWorkerTimers(() => { starts++; }, p.host, () => { throw new Error('no workers'); }))();
      expect(starts).toBe(1); p.host.setTimeout(() => {}, 9); expect(p.native).toEqual([9]);
    });
  });

  it('pluginSurfacesAllowed is false in DreamWeave even with auto-play on', () => {
    setEdition(DW); expect(autoPlayAllowed()).toBe(true); expect(pluginSurfacesAllowed()).toBe(false);
  });

  it('automationChatHandled: /vt /ub /mt /goarrow /automation reach no handler when unavailable', () => {
    const asked: string[] = []; const h = (n: string) => (_m: string) => (asked.push(n), true);
    for (const line of ['/vt start', '/ub help', '/mt help', '/goarrow on', '/automation pair X'])
      expect(automationChatHandled(line, { available: false, ub: h('ub'), vt: h('vt'), mag: h('mag'), goArrow: h('go'), automation: h('auto') })).toBe(false);
    expect(asked).toEqual([]);
    expect(automationChatHandled('/vt start', { available: true, vt: h('vt') })).toBe(true);
  });

  it('automationChatHandled: when available, handlers are asked in order ub, vt, mag, goArrow, automation and the first true wins', () => {
    const asked: string[] = [];
    const h = (n: string, answer: boolean) => (_m: string) => (asked.push(n), answer);
    expect(automationChatHandled('/x', { available: true, ub: h('ub', false), vt: h('vt', false), mag: h('mag', false), goArrow: h('go', true), automation: h('auto', true) })).toBe(true);
    expect(asked).toEqual(['ub', 'vt', 'mag', 'go']);
    asked.length = 0;
    expect(automationChatHandled('/x', { available: true, ub: h('ub', false), automation: h('auto', false) })).toBe(false);
    expect(asked).toEqual(['ub', 'auto']);
  });

  it('agentChatConsoleLine: upstream logs [AC:Chat] whenever an agent runs (API exposed or not); DreamWeave only with the API exposed', () => {
    setEdition(WEBAC);
    expect(agentChatConsoleLine(false, true)).toBe(true); // the relay's and automation access's agents (startAgent(false))
    expect(agentChatConsoleLine(true, true)).toBe(true);
    expect(agentChatConsoleLine(true, false)).toBe(false);
    expect(agentChatConsoleLine(false, false)).toBe(false);
    setEdition(DW);
    expect(agentChatConsoleLine(false, true)).toBe(false); // auto-play's headless routine
    expect(agentChatConsoleLine(true, true)).toBe(true);
    expect(agentChatConsoleLine(true, false)).toBe(false);
  });

  it('agentApiEnabled("?agent") stays false in DreamWeave with auto-play on (no window.__acAgent path)', () => {
    setEdition(DW); expect(agentApiEnabled('?agent')).toBe(false);
  });

  describe('GameUI under DreamWeave', () => {
    let H: GameUIFixture;
    beforeAll(async () => { H = await mountGameUI(); });
    afterAll(() => H.teardown());

    it('GameUI under DreamWeave: no automation source means automationAvailable false and no plugin window opens', () => {
      setEdition(DW); // never call setAutomationSource
      expect(autoPlayAllowed()).toBe(true);
      expect(H.ui.automationAvailable).toBe(false);
      H.ui.toggleAutomationWindow(); expect(H.container.querySelector('[data-vtank-window]')).toBeNull();
    });
  });
});
