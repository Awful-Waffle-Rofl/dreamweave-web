// @vitest-environment happy-dom
/**
 * RynthLink client P6: what never happens together or at all. With the switch off nothing is created; Auto Fight / Patrol
 * and a linked Rynth never run at once; with no link the agent host is not built and nothing is taken or done. Also the
 * page's runtime (dreamweave/rynthlink/runtime.ts) and its test-build surface.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConnection } from '@ac/network';
import { guardRynthLink } from '../packages/renderer/src/dreamweave/automationEntry.js';
import { AUTO_COPY } from '../packages/renderer/src/dreamweave/autoplay/copy.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.js';
import { autoPlayBlock } from '../packages/renderer/src/dreamweave/rynthlink/controller.js';
import { rynthConnection, rynthRuntime, rynthTestConnector } from '../packages/renderer/src/dreamweave/rynthlink/runtime.js';
import { RYNTH_BRIDGE_URL } from '../packages/renderer/src/dreamweave/rynthlink/webSocketTransport.js';
import { charList, rynthWorldRig, words, CHEST, type RynthWorldRig } from './_harness/rynthWorldRig.js';

const dreamweave = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });

beforeEach(() => {
  dreamweave();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  resetEdition();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const testSurface = (): unknown => (globalThis as { __acRynth?: unknown }).__acRynth;

describe('with the switch off', () => {
  it('creates nothing: the connection is untouched, there is no runtime, no world and no test surface', () => {
    const make = vi.fn();
    for (const build of [true, false, undefined]) {
      setEdition({ edition: 'webac', features: { automation: false } });
      const c = new ClientConnection('ws://fake');
      const on = vi.spyOn(c, 'on');
      const send = c.sendMessage;
      expect(rynthConnection(c, build)).toBe(c);
      expect(on).not.toHaveBeenCalled();
      expect(c.sendMessage).toBe(send);
      expect(rynthRuntime()).toBeNull();
      expect(guardRynthLink(make, build)).toBeNull();
    }
    expect(make).not.toHaveBeenCalled();
    expect(testSurface()).toBeUndefined();
    // What main.ts hands auto-play while there is no world: nothing blocks.
    expect(autoPlayBlock(null)).toBeNull();
  });
});

describe('the page\'s runtime', () => {
  async function fresh(agentBuild: boolean) {
    vi.resetModules();
    if (agentBuild) vi.stubGlobal('__DW_AGENT__', true);
    const edition = await import('../packages/renderer/src/dreamweave/edition.js');
    edition.setEdition({ edition: 'dreamweave', features: { automation: false } });
    return import('../packages/renderer/src/dreamweave/rynthlink/runtime.js');
  }

  it('is made once, taps each connection, and listens before the first message', async () => {
    const m = await fresh(false);
    const first = new ClientConnection('ws://fake');
    const send = first.sendMessage;
    m.rynthConnection(first, true);
    const page = m.rynthRuntime();
    expect(page).not.toBeNull();
    expect(first.sendMessage).not.toBe(send);
    (first as unknown as { processMessage(b: Uint8Array): void }).processMessage(charList('alpha'));
    m.rynthConnection(new ClientConnection('ws://fake'), true);
    expect(m.rynthRuntime()).toBe(page);
    const got: Array<[number, string]> = [];
    m.rynthTestConnector(page!)({ token: 'REDACTED', onFrame: (type, body) => got.push([type, body]) });
    expect(got.map(([type]) => type)).toEqual([0x01]); // HELLO at once: the character list was heard before any link
    // The runtime of a player's page has the windows and the route, not only one that a test hands them to.
    expect(JSON.parse(atob(got[0][1])).capabilities).toEqual(expect.arrayContaining(['ui', 'draw3d']));
    page!.close();
    expect(testSurface()).toBeUndefined();
  });

  it('in a player bundle opens a socket only with the setting on, and never gives window.__acRynth', async () => {
    vi.useFakeTimers();
    const dialled: string[] = [];
    vi.stubGlobal('WebSocket', class {
      readyState = 0;
      constructor(url: string) { dialled.push(url); }
      send(): void {}
      close(): void {}
    });
    vi.stubGlobal('__acRynth', undefined);
    try {
      for (const [stored, expected] of [[null, []], ['0', []], ['1', [RYNTH_BRIDGE_URL]]] as const) {
        dialled.length = 0;
        vi.stubGlobal('localStorage', { getItem: () => stored, setItem: () => {} });
        const m = await fresh(false); // no __DW_AGENT__, and no `build` below: the switch as a player has it
        const c = new ClientConnection('ws://fake');
        m.rynthConnection(c);
        expect(m.rynthRuntime()).not.toBeNull();
        (c as unknown as { processMessage(b: Uint8Array): void }).processMessage(charList('alpha'));
        await vi.advanceTimersByTimeAsync(0);
        expect(dialled, `stored ${stored}`).toEqual(expected);
        expect(testSurface()).toBeUndefined();
      }
    } finally { vi.useRealTimers(); }
  });

  it('gives a test build window.__acRynth', async () => {
    vi.stubGlobal('__acRynth', undefined);
    const m = await fresh(true);
    m.rynthConnection(new ClientConnection('ws://fake'));
    expect(typeof testSurface()).toBe('function');
    m.rynthRuntime()!.close();
  });

  it('a script plays Rynth over base64', () => {
    const r = rynthWorldRig();
    r.runtime.bindWorld(r.world);
    r.login();
    const got: Array<[number, Uint8Array]> = [];
    let closed = 0;
    const link = rynthTestConnector(r.runtime)({
      token: 'REDACTED',
      onFrame: (type, base64) => got.push([type, Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))]),
      onClose: () => { closed++; },
    });
    expect(link.state()).toBe('handshake');
    expect(JSON.parse(new TextDecoder().decode(got[0][1]))).toMatchObject({
      protocol: 1, client: 'DreamWeave Web', account: 'alpha', token: 'REDACTED',
      capabilities: ['move', 'jump', 'select', 'own_actions', 'action_results'],
    });
    const b64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
    link.frame(0x81, b64(new TextEncoder().encode(JSON.stringify({ protocol: 1, commandPrefixes: ['/ra'], features: [] }))));
    expect(link.state()).toBe('linked');
    expect([...got[1][1]]).toEqual([...charList('alpha')]);
    link.frame(0x83, b64(new Uint8Array([...words(0), ...new TextEncoder().encode('hi')])));
    expect(r.lines()).toContain('[Rynth] hi');
    link.close();
    expect(closed).toBe(1);
    expect(link.state()).toBe('idle');
    expect(r.lines().at(-1)).toBe(RYNTH_COPY.closed);
    const after = got.length;
    link.frame(0x83, b64(words(0, 0x41414141)));
    expect(got).toHaveLength(after);
    expect(r.lines().at(-1)).toBe(RYNTH_COPY.closed);
  });
});

describe('Auto Fight and Patrol never run while Rynth is linked', () => {
  const turnOns: Array<[string, (r: RynthWorldRig) => Promise<void>]> = [
    ['Fight', (r) => r.autoPlay.setFight(true)],
    ['Patrol', (r) => r.autoPlay.setPatrol(true)],
    ['the HUD button, attack and nav', (r) => r.autoPlay.setRun(true, true)],
    ['the HUD button, attack only', (r) => r.autoPlay.setRun(true, false)],
    ['the HUD button, nav only', (r) => r.autoPlay.setRun(false, true)],
  ];

  it.each(turnOns)('%s is refused with its line while linked', async (_what, turnOn) => {
    const r = rynthWorldRig();
    r.start();
    void turnOn(r);
    await Promise.resolve();
    expect(r.autoPlay.state).toEqual({ fight: false, patrol: false });
    expect(r.autoSaid).toEqual([RYNTH_COPY.autoPlayBlocked]);
    expect(r.world.blocksAutoPlay()).toBe(true);
  });

  it('the run is stopped even when saying so fails', async () => {
    const r = rynthWorldRig();
    r.runtime.bindWorld(r.world);
    r.login();
    r.open();
    await r.autoPlay.setRun(false, true);
    r.state.chatThrows = true;
    r.rynth.ack();
    expect(r.autoPlay.state).toEqual({ fight: false, patrol: false });
  });

  it('a run going when the link opens is stopped, and may start again after the link closes', async () => {
    const r = rynthWorldRig();
    r.runtime.bindWorld(r.world);
    r.login();
    r.open();
    expect(r.world.blocksAutoPlay()).toBe(false); // being opened is not linked
    await r.autoPlay.setRun(false, true);
    expect(r.autoPlay.state).toEqual({ fight: false, patrol: true });
    r.rynth.ack();
    expect(r.autoPlay.state).toEqual({ fight: false, patrol: false });
    expect(r.autoStops()).toBe(1);
    expect(r.lines()).toEqual([RYNTH_COPY.connected, RYNTH_COPY.autoPlayStopped]);
    await r.autoPlay.setRun(false, true);
    expect(r.autoPlay.state.patrol).toBe(false);
    r.rynth.close();
    await r.autoPlay.setRun(false, true);
    expect(r.autoPlay.state.patrol).toBe(true);
  });

  it('stopping on the link takes Patrol\'s line and markers off the ground', async () => {
    const r = rynthWorldRig();
    r.state.patrolPoints = ['42.1N, 33.6E', '42.2N, 33.6E'];
    const route: number[] = [];
    r.autoPlay.onRouteProgress = (points) => { route.push(points.length); };
    r.runtime.bindWorld(r.world);
    r.login();
    r.open();
    await r.autoPlay.setRun(false, true);
    expect(route).toEqual([2]);
    r.rynth.ack();
    expect(route).toEqual([2, 0]);
  });

  it('a Fight still gathering when the link opens never starts', async () => {
    const r = rynthWorldRig();
    r.state.gatherHangs = true;
    r.runtime.bindWorld(r.world);
    r.login();
    r.open();
    void r.autoPlay.setRun(true, false);
    expect(r.autoPlay.state.fight).toBe(true);
    r.rynth.ack();
    expect(r.autoPlay.state.fight).toBe(false);
    expect(r.lines()).toContain(RYNTH_COPY.autoPlayStopped);
  });

  it('with no run going, nothing is said about one', () => {
    const r = rynthWorldRig();
    r.start();
    expect(r.lines()).toEqual([RYNTH_COPY.connected]);
  });

  it('the Thread rule still has its own line when Rynth is not linked', async () => {
    const r = rynthWorldRig();
    r.runtime.bindWorld(r.world);
    r.state.zone = 'inside';
    await r.autoPlay.setRun(true, false);
    expect(r.autoSaid).toEqual([AUTO_COPY.thread]);
  });
});

describe('with the switch on and no link', () => {
  it('builds no agent host, takes no chat and does nothing per frame', () => {
    const r = rynthWorldRig();
    r.runtime.bindWorld(r.world);
    r.login();
    r.enterWorld();
    r.run(1000);
    expect(r.world.chat('/ra start')).toBe(false);
    r.camera.handleKeyDown('KeyW');
    r.run(100);
    r.camera.handleKeyUp('KeyW');
    r.state.dead = true;
    r.run(100);
    r.world.worldEnded();
    r.sendGameAction(0x0036 as never, words(CHEST));
    expect(r.state.hostBuilds).toBe(0);
    expect(r.chat).toEqual([]);
    expect(r.rynth.received).toEqual([]);
    expect(r.intervals.size).toBe(0);
  });

  it('builds it only when a linked Rynth needs it, and once', () => {
    const r = rynthWorldRig();
    r.start();
    r.run(500);
    r.rynth.key(0x45000005, true, false);
    r.run(100);
    expect(r.state.hostBuilds).toBe(0);
    r.ask(0x0036, words(CHEST));
    r.ask(0x0036, words(CHEST));
    expect(r.state.hostBuilds).toBe(1);
  });
});
