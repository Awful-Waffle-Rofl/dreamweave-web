/**
 * RynthLink's chat lines over the real GameUI: the chat log is thrown away and built again with every world entry,
 * after the server's PlayerCreate and after character select, so a line said before that build has to wait for it.
 * The runtime, session, connector and controller are the real ones.
 */
import { describe, expect, it } from 'vitest';
import { bindRynthChat, createRynthConnector, createRynthSetting, HELD_MAX, rynthChatLine, RYNTH_LINK_KEY } from '../packages/renderer/src/dreamweave/rynthlink/connector.js';
import type { TapSink } from '../packages/renderer/src/dreamweave/rynthlink/contracts.js';
import { createRynthWorld, type RynthWorldDeps } from '../packages/renderer/src/dreamweave/rynthlink/controller.js';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.js';
import { createRynthRuntime } from '../packages/renderer/src/dreamweave/rynthlink/runtime.js';
import type { LinkTransport } from '../packages/renderer/src/dreamweave/rynthlink/transport.js';
import { FakeRynth } from './_harness/fakeRynth.js';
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

const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

/** A page on the real GameUI, with the setting on. `fight` is a running Auto Fight. */
async function page(o: { fight?: boolean } = {}) {
  const H = await mountGameUI();
  stubLayoutRenderer(H.ui, H.win);
  let sink: TapSink | null = null;
  const runtime = createRynthRuntime({
    tap: { attach: (s) => { sink = s; }, asRynth: (fn) => ({ value: fn(), sent: [] }) },
    now: () => 0, every: () => () => {}, log: () => {},
  });
  let host = new FakeRynth();
  let answer: { open(): void; fail(): void } | null = null;
  let retry = (): void => {};
  const connector = createRynthConnector({
    runtime,
    setting: createRynthSetting({ getItem: (k: string) => (k === RYNTH_LINK_KEY ? '1' : null), setItem: () => {} } as unknown as Storage, null),
    openTransport: () => new Promise<LinkTransport>((resolve, reject) => {
      host = new FakeRynth();
      const mine = host;
      answer = { open: () => resolve(mine.transport), fail: () => reject(new Error('no')) };
    }),
    schedule: (fn) => { retry = fn; return () => {}; },
    log: () => {},
  });
  let inWorld = false;
  let clock = 0;
  const state = { fight: !!o.fight, patrol: false };
  // Only what linking and closing reach.
  const world = createRynthWorld({
    now: () => clock,
    inWorld: () => inWorld,
    teleporting: () => false,
    zone: () => 'outside',
    serverAllows: () => true,
    selectedId: () => 0,
    camera: {} as RynthWorldDeps['camera'],
    attackRequest: () => null,
    autoPlay: () => ({ state, setRun: async (attack: boolean) => { state.fight = attack; } }),
    chatLine: rynthChatLine(connector, H.ui),
  } as unknown as RynthWorldDeps);
  runtime.bindWorld(world);
  bindRynthChat(connector, H.ui);
  const log = (): string => H.win.document.getElementById('chat-messages')?.textContent ?? '';
  return {
    H,
    /** The server's character list: character select. */
    select(account = 'alpha') { inWorld = false; sink!.serverMessage(charList(account)); },
    /** The game connection ends. */
    logout() { inWorld = false; sink!.sessionEnded(); },
    connector,
    /** PlayerCreate, then the HUD and its new chat log. */
    enter() { sink!.serverMessage(playerCreate()); this.build(); },
    create() { sink!.serverMessage(playerCreate()); },
    build() { H.ui.showGame(); inWorld = true; },
    async open() { answer!.open(); await flush(); },
    async fail() { answer!.fail(); await flush(); },
    ack() { host.ack(); },
    /** The 5 s wait after a failed or lost link is over. */
    retry() { retry(); },
    print(text: string) { host.print(0, text); },
    /** The world's clock moves on. */
    later(ms: number) { clock += ms; },
    drop() { host.close(); },
    /** How often each line is on screen, and the lines in the order they are there. */
    count: (line: string): number => log().split(line).length - 1,
    order: (...lines: string[]): number[] => lines.map((l) => log().indexOf(l)),
  };
}

const ascending = (at: number[]): boolean => at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1]));

async function onPage(run: (p: Awaited<ReturnType<typeof page>>) => Promise<void>, o?: { fight?: boolean }): Promise<void> {
  const p = await page(o);
  try { await run(p); } finally { p.H.teardown(); }
}

describe('RynthLink lines over the real chat log', () => {
  it('not connected: once after the first entry and once after the next', () => onPage(async (p) => {
    for (const entry of ['first', 'second']) {
      p.select();
      p.enter();
      expect(p.count(RYNTH_COPY.notConnected), `${entry} entry`).toBe(1);
    }
  }));

  it('linked on the first login of a page: connected, once', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.ack();
    p.enter();
    expect(p.count(RYNTH_COPY.connected)).toBe(1);
    expect(p.count(RYNTH_COPY.notConnected)).toBe(0);
  }));

  it('linked at a second character select: connected is in the new log, once', () => onPage(async (p) => {
    p.select();
    await p.fail();
    p.enter();
    p.select();
    await p.open();
    p.ack();
    p.enter();
    expect(p.count(RYNTH_COPY.connected)).toBe(1);
    expect(p.count(RYNTH_COPY.notConnected)).toBe(0);
  }));

  it('linked, then dropped before entry: never says connected', () => onPage(async (p) => {
    p.select();
    p.enter();
    p.select();
    await p.open();
    p.ack();
    p.drop();
    p.enter();
    expect(p.count(RYNTH_COPY.connected)).toBe(0);
    expect(p.count(RYNTH_COPY.closed)).toBe(1);
    expect(p.count(RYNTH_COPY.notConnected)).toBe(1);
    expect(ascending(p.order(RYNTH_COPY.closed, RYNTH_COPY.notConnected))).toBe(true);
  }));

  it('linked, dropped and linked again before entry: the last state only', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.ack();
    p.drop();
    p.retry();
    await p.open();
    p.ack();
    p.enter();
    expect(p.count(RYNTH_COPY.connected)).toBe(1);
    expect(p.count(RYNTH_COPY.closed)).toBe(0);
  }));

  it('two held lines are said in order', () => onPage(async (p) => {
    p.select();
    p.enter();
    p.select();
    await p.open();
    p.ack();
    p.enter();
    expect(p.count(RYNTH_COPY.autoPlayStopped)).toBe(1);
    expect(ascending(p.order(RYNTH_COPY.connected, RYNTH_COPY.autoPlayStopped))).toBe(true);
  }, { fight: true }));

  it('linked while in the world: said at once', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.create();
    p.build();
    expect(p.count(RYNTH_COPY.connected)).toBe(0);
    p.ack();
    expect(p.count(RYNTH_COPY.connected)).toBe(1);
  }));

  it('a line Rynth prints at character select is in the new log', () => onPage(async (p) => {
    p.select();
    p.enter();
    p.select();
    await p.open();
    p.ack();
    p.print('hello from the other side');
    p.enter();
    expect(p.count('hello from the other side')).toBe(1);
  }));

  it('a character entered with no log built leaves no second line for the next one', () => onPage(async (p) => {
    p.select();
    p.create();
    p.select();
    p.enter();
    expect(p.count(RYNTH_COPY.notConnected)).toBe(1);
  }));

  it('dropped, linked and dropped again before the log: one disconnected', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.ack();
    p.drop();
    p.retry();
    await p.open();
    p.ack();
    p.drop();
    p.enter();
    expect(p.count(RYNTH_COPY.closed)).toBe(1);
  }));

  it('a link lost after a disconnect is said in the next log', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.ack();
    p.enter();
    p.logout();
    p.drop();
    p.select();
    p.enter();
    expect(p.count(RYNTH_COPY.closed)).toBe(1);
  }));

  it('what Rynth printed before a disconnect is not shown after it, to the same account either', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.ack();
    p.print('from the last session');
    p.logout();
    p.select();
    p.enter();
    expect(p.count('from the last session')).toBe(0);
  }));

  it('a link lost before a disconnect is still said after it', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.ack();
    p.drop();
    p.logout();
    p.select();
    p.enter();
    expect(p.count(RYNTH_COPY.closed)).toBe(1);
  }));

  it('says nothing held once the setting is off', () => onPage(async (p) => {
    p.select();
    p.create();
    p.connector.setEnabled(false);
    p.build();
    expect(p.count(RYNTH_COPY.notConnected)).toBe(0);
  }));

  it('what Rynth printed before a disconnect is not shown to the next account', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.ack();
    p.print('secret of alpha');
    p.logout();
    p.print('more of alpha');
    p.select('beta');
    p.enter();
    expect(p.count('of alpha')).toBe(0);
  }));

  it('what Rynth printed after a disconnect is not shown to the next account when the link dropped first', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.ack();
    p.logout();
    p.print('more of alpha');
    p.drop();
    p.select('beta');
    p.enter();
    expect(p.count('of alpha')).toBe(0);
  }));

  const printed = (i: number): string => `printed ${String(i).padStart(3, '0')};`;

  it('past the limit the oldest printed line goes', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.ack();
    p.enter();
    p.select(); // the link stays, so only what is printed is held
    for (let i = 1; i <= HELD_MAX; i++) p.print(printed(i));
    p.later(1000); // past the second's limit on printed lines
    p.print(printed(HELD_MAX + 1));
    p.enter();
    expect([1, 2, HELD_MAX + 1].map((i) => p.count(printed(i)))).toEqual([0, 1, 1]);
  }));

  it('past the limit a line about the link stays and a printed one goes', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.ack();
    for (let i = 1; i <= HELD_MAX; i++) p.print(printed(i));
    p.enter();
    expect(p.count(RYNTH_COPY.connected)).toBe(1);
    expect([1, 2, HELD_MAX].map((i) => p.count(printed(i)))).toEqual([0, 1, 1]);
  }));

  it('says that Auto Fight and Patrol were stopped though the link has dropped since', () => onPage(async (p) => {
    p.select();
    await p.open();
    p.ack();
    p.drop();
    p.enter();
    expect(p.count(RYNTH_COPY.autoPlayStopped)).toBe(1);
  }, { fight: true }));

  it('a held line that throws does not take the next with it', () => onPage(async (p) => {
    p.select();
    const said: string[] = [];
    p.connector.line(() => { throw new Error('boom'); });
    p.connector.line(() => { said.push('second'); });
    p.build();
    expect(said).toEqual(['second']);
  }));
});
