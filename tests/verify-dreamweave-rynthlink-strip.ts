// @vitest-environment happy-dom
/**
 * RynthLink's status strip icon: the connector's three looks and its look for Rynth (connector.ts), what the icon says
 * and what a click does (stripIcon.ts), and its place in GameUI's strip. The fakes are the socket's other end, the
 * permission, the timers, the store and the HUD; the strip's rectangles are layout 0x21000071's own.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConnection } from '@ac/network';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import {
  createRynthConnector, createRynthSetting, LOOK_MS, RYNTH_LINK_KEY, type RynthConnector, type RynthLight,
} from '../packages/renderer/src/dreamweave/rynthlink/connector.js';
import type { TapSink } from '../packages/renderer/src/dreamweave/rynthlink/contracts.js';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.js';
import type { RynthPermissionState } from '../packages/renderer/src/dreamweave/rynthlink/permission.js';
import { createRynthRuntime, rynthConnection, rynthConnector, rynthWindows } from '../packages/renderer/src/dreamweave/rynthlink/runtime.js';
import { mountRynthStripIcon, rynthIconText, type RynthStripHost } from '../packages/renderer/src/dreamweave/rynthlink/stripIcon.js';
import type { LinkTransport } from '../packages/renderer/src/dreamweave/rynthlink/transport.js';
import { INDICATORS_STRIP_WIDTH } from '../packages/renderer/src/ui/FloatyWindowModel.js';
import { FakeRynth } from './_harness/fakeRynth.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { charList } from './_harness/rynthWorldRig.js';

const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const PLAYER_CREATE = Uint8Array.of(0x46, 0xf7, 0, 0, 1, 0, 0, 0x50);

interface Attempt { peer: FakeRynth; signal: AbortSignal; open(): void; fail(): void }

function rig(o: { on?: boolean; permission?: RynthPermissionState } = {}) {
  let sink: TapSink | null = null;
  const runtime = createRynthRuntime({
    tap: { attach: (s) => { sink = s; }, asRynth: (fn) => ({ value: fn(), sent: [] }) },
    now: () => 0,
    every: () => () => {},
    log: () => {},
  });
  const data = new Map<string, string>(o.on === false ? [] : [[RYNTH_LINK_KEY, '1']]);
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } } as unknown as Storage;
  let state: RynthPermissionState = o.permission ?? 'granted';
  const watchers: Array<() => void> = [];
  const looks: Array<() => void> = [];
  const attempts: Attempt[] = [];
  const chat: string[] = [];
  const page = { visible: true };
  const connector = createRynthConnector({
    runtime,
    setting: createRynthSetting(storage, null),
    permission: { get state() { return state; }, watch: (fn: () => void) => { watchers.push(fn); } },
    openTransport: (signal) => new Promise<LinkTransport>((resolve, reject) => {
      const peer = new FakeRynth();
      attempts.push({ peer, signal, open: () => resolve(peer.transport), fail: () => reject(new Error('refused')) });
    }),
    schedule: (fn, ms) => {
      if (ms !== LOOK_MS) return () => {};
      looks.push(fn);
      return () => { const i = looks.indexOf(fn); if (i >= 0) looks.splice(i, 1); };
    },
    log: () => {},
    visible: () => page.visible,
  });
  connector.bindChat((line) => chat.push(line));
  const r = {
    runtime, connector, attempts, looks, chat, page,
    last: () => attempts[attempts.length - 1],
    light: () => connector.light(),
    permission(next: RynthPermissionState) { state = next; for (const fn of watchers) fn(); },
    select: () => sink!.serverMessage(charList('alpha')),
    enter() { sink!.serverMessage(PLAYER_CREATE); connector.chatLogBuilt(); },
    logout: () => sink!.sessionEnded(),
    async open() { r.last().open(); await flush(); },
    async fail() { r.last().fail(); await flush(); },
    async ack() { r.last().peer.ack(); await flush(); },
    /** The 30 s timer comes due. */
    tick() { for (const fn of looks.splice(0)) fn(); },
    /** Character select with no Rynth there, then the world: the look of world entry is in flight. */
    async world() { r.select(); await r.fail(); r.enter(); },
    /** In the world, Rynth found by the look. */
    async ready() { await r.world(); await r.open(); },
  };
  return r;
}

beforeEach(() => setEdition({ edition: 'dreamweave', features: { automation: false } }));
afterEach(() => { resetEdition(); vi.restoreAllMocks(); });

describe('the three looks', () => {
  it('is dull when off or never tried, green when linked, and stays dull through the handshake', async () => {
    expect(rig({ on: false }).light()).toBe('dull');
    const r = rig();
    expect(r.light()).toBe('dull');
    r.select();
    expect(r.light()).toBe('dull');
    await r.open();
    expect(r.runtime.state).toBe('handshake');
    expect(r.light()).toBe('dull');
    await r.ack();
    expect(r.light()).toBe('connected');
    r.connector.setEnabled(false);
    expect(r.light()).toBe('dull');
  });

  it('is yellow when the look found Rynth, and dull when it did not', async () => {
    const r = rig();
    await r.world();
    expect(r.light()).toBe('dull');
    await r.open();
    expect(r.light()).toBe('ready');
    expect(r.connector.status().text).toBe(RYNTH_COPY.statusWaiting);
    r.tick();
    await r.fail();
    expect(r.light()).toBe('dull');
    expect(r.connector.status().text).toBe(RYNTH_COPY.notFoundAllowedWorld);
  });

  it('does not change while a look runs: it changes with the result', async () => {
    const r = rig();
    await r.ready();
    const seen: string[] = [];
    r.connector.onChange(() => seen.push(r.light()));
    r.tick();
    expect([r.light(), seen.length]).toEqual(['ready', 0]);
    await r.open();
    expect(seen).toEqual([]);
    r.tick();
    await r.fail();
    expect(seen).toEqual(['dull']);
  });

  it('is dull when blocked, when the server has it off, and after a wrong answer', async () => {
    const blocked = rig();
    await blocked.ready();
    blocked.permission('denied');
    expect(blocked.light()).toBe('dull');

    const off = rig();
    await off.ready();
    off.connector.serverPolicy(false);
    expect(off.light()).toBe('dull');

    const wrong = rig();
    wrong.select();
    await wrong.open();
    wrong.last().peer.ack({ protocol: 99 });
    await flush();
    expect(wrong.light()).toBe('dull');
    wrong.enter();
    await wrong.open(); // the automatic look finds it: the wrong answer is still the news
    expect(wrong.light()).toBe('dull');
    expect(wrong.connector.status().text).toBe(RYNTH_COPY.unexpectedWorld);
    wrong.connector.lookAgain(); // the player asks
    await wrong.open();
    expect(wrong.light()).toBe('ready');
  });
});

describe('after something that stopped it', () => {
  it.each([
    ['the permission', (r: ReturnType<typeof rig>) => r.permission('denied'), (r: ReturnType<typeof rig>) => r.permission('granted')],
    ['the server\'s switch', (r: ReturnType<typeof rig>) => r.connector.serverPolicy(false), (r: ReturnType<typeof rig>) => r.connector.serverPolicy(true)],
    ['the setting', (r: ReturnType<typeof rig>) => r.connector.setEnabled(false), (r: ReturnType<typeof rig>) => r.connector.setEnabled(true)],
    ['the connection', (r: ReturnType<typeof rig>) => r.logout(), (r: ReturnType<typeof rig>) => { r.select(); r.enter(); }],
  ])('restoring %s is not yellow on the old answer', async (_what, stop, restore) => {
    const r = rig();
    await r.ready();
    expect(r.light()).toBe('ready');
    stop(r);
    restore(r);
    expect(r.light()).toBe('dull');
  });

  it('a link already made stays green whatever the permission then says, as the status line does', async () => {
    const r = rig();
    r.select();
    await r.open();
    await r.ack();
    r.permission('denied');
    expect([r.light(), r.connector.status().text]).toEqual(['connected', RYNTH_COPY.statusConnected]);
  });
});

describe('the look', () => {
  it('never dials, and arms no timer, without the setting', async () => {
    const r = rig({ on: false });
    r.select();
    r.enter();
    r.connector.lookAgain();
    r.tick();
    r.permission('granted');
    expect(r.attempts).toHaveLength(0);
    expect(r.looks).toHaveLength(0);
  });

  it('opens and closes the socket: no HELLO, no link, no chat line', async () => {
    const r = rig();
    await r.world();
    const said = r.chat.length;
    await r.open();
    expect(r.last().peer.closed).toBe(true);
    expect(r.last().peer.received).toEqual([]);
    expect(r.runtime.state).toBe('idle');
    expect(r.chat).toHaveLength(said);
  });

  it('runs at world entry and every 30 s, one at a time, and not while the page is hidden', async () => {
    const r = rig();
    await r.world();
    expect(r.attempts).toHaveLength(2);
    r.tick();
    r.connector.lookAgain();
    expect(r.attempts).toHaveLength(2); // the first is still out
    await r.open();
    expect(r.looks).toHaveLength(1);
    r.tick();
    expect(r.attempts).toHaveLength(3);
    await r.open();
    r.page.visible = false;
    r.tick();
    expect(r.attempts).toHaveLength(3);
    expect(r.looks).toHaveLength(1);
    r.page.visible = true;
    r.tick();
    expect(r.attempts).toHaveLength(4);
  });

  it.each([
    ['logout to character select', (r: ReturnType<typeof rig>) => r.select()],
    ['a disconnect', (r: ReturnType<typeof rig>) => r.logout()],
    ['the server turning it off', (r: ReturnType<typeof rig>) => r.connector.serverPolicy(false)],
    ['the setting going off', (r: ReturnType<typeof rig>) => r.connector.setEnabled(false)],
    ['the browser blocking it', (r: ReturnType<typeof rig>) => r.permission('denied')],
  ])('is cancelled by %s', async (_what, act) => {
    const r = rig();
    await r.world();
    const look = r.last();
    act(r);
    expect(look.signal.aborted).toBe(true);
    look.open();
    await flush();
    expect(look.peer.received).toEqual([]);
    expect(r.light()).toBe('dull');
  });

  it('arms no timer out of the world, or with the server off', async () => {
    const r = rig();
    await r.ready();
    r.select();
    expect(r.looks).toHaveLength(0);
    const off = rig();
    await off.ready();
    off.connector.serverPolicy(false);
    expect(off.looks).toHaveLength(0);
  });

  it('with the question unanswered runs from a click only', async () => {
    const r = rig({ permission: 'prompt' });
    r.select();
    await r.fail();
    r.enter();
    r.tick();
    expect(r.attempts).toHaveLength(1);
    r.connector.lookAgain();
    expect(r.attempts).toHaveLength(2);
    expect([r.light(), r.connector.status().text]).toEqual(['dull', RYNTH_COPY.asking]);
    r.connector.lookAgain(); // no question showing: asked again, the first given up
    expect([r.attempts.length, r.attempts[1].signal.aborted]).toEqual([3, true]);
  });

  it('runs at once after a lost link, and turns yellow when Rynth is still there', async () => {
    const r = rig();
    r.select();
    await r.open();
    await r.ack();
    r.enter();
    expect(r.attempts).toHaveLength(1); // linked: nothing to look for
    r.last().peer.close('remote');
    expect(r.light()).toBe('dull');
    expect(r.attempts).toHaveLength(2);
    await r.open();
    expect(r.light()).toBe('ready');
  });
});

function fakeHud() {
  let up: HTMLElement | null = null;
  const text = new Map<HTMLElement, string>();
  const asked: Array<{ question: string; answer(yes: boolean): void }> = [];
  const loggedOut: string[] = [];
  const withdrawn: string[] = [];
  let shows = 0;
  const host: RynthStripHost = {
    // As the HUD: a changed text on the one shown takes it down.
    tag: (el, t) => { if (text.get(el) !== t && up === el) up = null; text.set(el, t); },
    shown: (el) => up === el,
    show: (el) => { up = el; shows++; },
    logOut: (question) => { loggedOut.push(question); return () => { withdrawn.push(question); }; },
    confirm: (question, answer) => { asked.push({ question, answer }); return () => { withdrawn.push(question); }; },
  };
  return { host, asked, loggedOut, withdrawn, shows: () => shows, textOf: (el: HTMLElement) => text.get(el)!, up: () => up };
}

function icon(r: ReturnType<typeof rig>, windows: Parameters<typeof mountRynthStripIcon>[3] = null) {
  const hud = fakeHud();
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  mountRynthStripIcon(slot, r.connector, hud.host, windows);
  return { hud, slot, click: () => slot.dispatchEvent(new MouseEvent('click', { bubbles: true })), lines: () => hud.textOf(slot).split('\n'),
    /** `pressed` false: the button went down somewhere else. */
    rightClick: (pressed = true) => {
      if (pressed) slot.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 2 }));
      const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      slot.dispatchEvent(e);
      return e;
    } };
}

describe('with Rynth\'s own windows allowed', () => {
  afterEach(() => { document.body.replaceChildren(); });
  const toggle = () => { const w = { wanted: true, setWanted: (on: boolean) => { w.wanted = on; } }; return w; };

  it('linked: a click hides and shows them, a right-click asks to disconnect', async () => {
    const r = rig();
    const windows = toggle();
    const i = icon(r, windows);
    r.select();
    await r.open();
    await r.ack();
    r.enter();
    expect(i.lines()).toEqual(['Connected.', 'Click to hide Rynth\'s windows.', 'Right-click to disconnect.', RYNTH_COPY.iconAbout]);
    i.click();
    expect(windows.wanted).toBe(false);
    expect(i.lines()[1]).toBe('Click to show Rynth\'s windows.');
    expect(i.hud.up()).toBe(i.slot); // the hover stays up and says what the next click does
    i.click();
    expect(windows.wanted).toBe(true);
    expect(i.hud.asked).toEqual([]);
    i.rightClick();
    expect(i.hud.asked.map((a) => a.question)).toEqual([RYNTH_COPY.askDisconnect]);
    expect(windows.wanted).toBe(true);
  });

  it('not linked: the click is still the link\'s', async () => {
    const r = rig();
    const windows = toggle();
    const i = icon(r, windows);
    await r.ready();
    expect(i.lines()).toEqual(icon(r).lines());
    i.click();
    expect(i.hud.loggedOut).toEqual([RYNTH_COPY.askLogOut]);
    expect(windows.wanted).toBe(true);
  });
});

describe('the hover text', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it('off: not connected, start RynthHost and click to connect, what it is', () => {
    const { lines } = icon(rig({ on: false }));
    expect(lines()).toEqual(['Not connected.', 'Start RynthHost on this PC, then click to connect. Your browser may ask for access: choose Allow.', RYNTH_COPY.iconAbout]);
    expect(RYNTH_COPY.iconAbout).toContain('so connect only while you run Rynth.');
  });

  it('not found: the short line and look again', async () => {
    const r = rig();
    const i = icon(r);
    await r.world();
    await r.fail();
    expect(i.lines()).toEqual(['Rynth was not found on this PC.', 'Start RynthHost, then click to look again.', 'Right-click to turn Connect Rynth off.', RYNTH_COPY.iconAbout]);
  });

  it.each([
    ['the server has it off', (r: ReturnType<typeof rig>) => r.connector.serverPolicy(false), (r: ReturnType<typeof rig>) => r.connector.serverPolicy(true), RYNTH_COPY.serverOff],
    ['the browser blocks it', (r: ReturnType<typeof rig>) => r.permission('denied'), (r: ReturnType<typeof rig>) => r.permission('prompt'), RYNTH_COPY.blocked],
  ])('with the setting off says that %s and what a click does then, and follows', (_what, stop, restore, reason) => {
    const r = rig({ on: false });
    const i = icon(r);
    expect(i.lines()[1]).toBe(RYNTH_COPY.iconOn);
    stop(r);
    expect(i.lines()).toEqual([reason, 'Click to turn on Connect Rynth. It connects once Rynth is allowed again.', RYNTH_COPY.iconAbout]);
    restore(r);
    expect(i.lines()[1]).toBe(RYNTH_COPY.iconOn);
    stop(r);
    i.click(); // does what the line says, and then no longer offers it
    expect(r.connector.enabled).toBe(true);
    expect(i.lines()).toEqual([reason, RYNTH_COPY.iconOff, RYNTH_COPY.iconAbout]);
  });

  it('yellow and green say what the click asks; blocked and server-off offer no click', async () => {
    const r = rig();
    const i = icon(r);
    await r.ready();
    expect(i.lines().slice(1, 3)).toEqual([RYNTH_COPY.iconLogOut, RYNTH_COPY.iconOff]);
    r.select();
    await r.open();
    await r.ack();
    expect(i.lines().slice(1)).toEqual([RYNTH_COPY.iconDisconnect, RYNTH_COPY.iconAbout]);
    r.connector.serverPolicy(false);
    expect(i.lines()).toEqual([RYNTH_COPY.serverOff, RYNTH_COPY.iconOff, RYNTH_COPY.iconAbout]);
    r.connector.serverPolicy(true);
    r.permission('denied');
    expect(rynthIconText(r.connector).split('\n')).toEqual([RYNTH_COPY.blocked, RYNTH_COPY.iconOff, RYNTH_COPY.iconAbout]);
  });

  it('follows a change while it shows, and is not brought up by one', async () => {
    const r = rig();
    const i = icon(r);
    await r.ready();
    expect(i.hud.shows()).toBe(0);
    i.hud.host.show(i.slot, 0, 0);
    r.tick();
    await r.fail();
    expect(i.hud.up()).toBe(i.slot);
    expect(i.hud.shows()).toBe(2);
  });
});

describe('after a lost link', () => {
  it('keeps why it ended while Rynth is gone, and says it waits once Rynth is back', async () => {
    const r = rig();
    r.select();
    await r.open();
    await r.ack();
    r.enter();
    r.last().peer.close('remote');
    await r.fail();
    expect([r.light(), r.connector.status().text]).toEqual(['dull', RYNTH_COPY.lost]);
    expect(rynthIconText(r.connector).split('\n').slice(0, 2)).toEqual([RYNTH_COPY.lost, RYNTH_COPY.iconLook]);
    r.tick();
    await r.open();
    expect([r.light(), r.connector.status().text]).toEqual(['ready', RYNTH_COPY.statusWaiting]);
  });
});

describe('the picture', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it('greys the emblem on a dark ground while dull, and lights it on yellow, then on green', async () => {
    const r = rig();
    const { slot } = icon(r);
    const emblem = slot.firstElementChild as HTMLElement;
    const picture = (): [string | undefined, boolean, string] =>
      [slot.dataset.rynthLight, emblem.style.filter.includes('grayscale'), slot.style.backgroundImage];
    const dull = picture();
    await r.ready();
    const ready = picture();
    r.select();
    await r.open();
    await r.ack();
    const green = picture();
    expect([dull[0], ready[0], green[0]]).toEqual(['dull', 'ready', 'connected']);
    expect([dull[1], ready[1], green[1]]).toEqual([true, false, false]);
    expect(ready[2]).toContain('#e2b62a');
    expect(green[2]).toContain('#2fae3a');
    expect(dull[2]).toContain('#0b0906');
  });
});

describe('a click', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it('off: turns the setting on, tries, and shows the text at once', async () => {
    const r = rig({ on: false, permission: 'prompt' });
    r.select();
    r.enter();
    const i = icon(r);
    i.click();
    expect(r.connector.enabled).toBe(true);
    expect(r.attempts).toHaveLength(1);
    expect(i.hud.up()).toBe(i.slot);
    await r.fail();
    expect(i.hud.up()).toBe(i.slot);
    expect(i.lines()[0]).toBe('No answer from Rynth.');
  });

  it('dull: shows the text and looks again', async () => {
    const r = rig();
    await r.world();
    await r.fail();
    const i = icon(r);
    i.click();
    expect(i.hud.up()).toBe(i.slot);
    expect(r.attempts).toHaveLength(3);
  });

  it('yellow: asks the gold X way out with its own question, and dials nothing', async () => {
    const r = rig();
    await r.ready();
    const i = icon(r);
    i.click();
    expect(i.hud.loggedOut).toEqual(['Log out to character select to connect Rynth?']);
    expect(i.hud.asked).toEqual([]);
    expect(r.attempts).toHaveLength(2);
  });

  it('green: asks to disconnect; No keeps the link, Yes turns the setting off', async () => {
    const r = rig();
    r.select();
    await r.open();
    await r.ack();
    const i = icon(r);
    i.click();
    expect(i.hud.asked.map((a) => a.question)).toEqual(['Disconnect Rynth?']);
    i.hud.asked[0].answer(false);
    expect([r.connector.enabled, r.runtime.state]).toEqual([true, 'linked']);
    i.click();
    i.hud.asked[1].answer(true);
    expect([r.connector.enabled, r.runtime.state, r.last().peer.closed]).toEqual([false, 'idle', true]);
  });

  it('keeps its press from the world behind and from the focused field', () => {
    const { slot } = icon(rig({ on: false }));
    const heard = vi.fn();
    document.body.addEventListener('mousedown', heard);
    document.body.addEventListener('pointerdown', heard);
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    slot.dispatchEvent(down);
    slot.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    expect([heard.mock.calls.length, down.defaultPrevented, slot.tabIndex]).toEqual([0, true, -1]);
    document.body.removeEventListener('mousedown', heard);
    document.body.removeEventListener('pointerdown', heard);
  });
});

describe('a right-click', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it.each([
    ['dull, not found', async (r: ReturnType<typeof rig>) => { await r.world(); await r.fail(); }],
    ['dull, a look in flight', async (r: ReturnType<typeof rig>) => { await r.world(); }],
    ['yellow', async (r: ReturnType<typeof rig>) => { await r.ready(); }],
    ['turned off by the server', async (r: ReturnType<typeof rig>) => { await r.ready(); r.connector.serverPolicy(false); }],
    ['blocked by the browser', async (r: ReturnType<typeof rig>) => { await r.ready(); r.permission('denied'); }],
  ])('%s: turns the setting off at once, says so, and nothing is looked for again', async (_what, arrange) => {
    const r = rig();
    await arrange(r);
    const i = icon(r);
    i.rightClick();
    expect([r.connector.enabled, r.light(), i.hud.up() === i.slot]).toEqual([false, 'dull', true]);
    expect(i.lines()).not.toContain(RYNTH_COPY.iconOff);
    expect(i.hud.asked).toEqual([]);
    const tries = r.attempts.length;
    r.tick();
    r.select();
    const said = r.chat.length;
    r.enter();
    expect([r.attempts.length, r.chat.length]).toEqual([tries, said]);
  });

  it('green: asks first, as a click does', async () => {
    const r = rig();
    r.select();
    await r.open();
    await r.ack();
    const i = icon(r);
    i.rightClick();
    expect(i.hud.asked.map((a) => a.question)).toEqual([RYNTH_COPY.askDisconnect]);
    expect([r.connector.enabled, r.runtime.state]).toEqual([true, 'linked']);
    i.hud.asked[0].answer(true);
    expect([r.connector.enabled, r.runtime.state]).toEqual([false, 'idle']);
  });

  it('a right drag let go over the icon does nothing, nor one that began on it and left', async () => {
    const r = rig();
    await r.ready();
    const i = icon(r);
    expect(i.rightClick(false).defaultPrevented).toBe(true);
    i.slot.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2 }));
    i.slot.dispatchEvent(new MouseEvent('pointerleave'));
    i.rightClick(false);
    expect([r.connector.enabled, i.hud.shows()]).toEqual([true, 0]);
    i.rightClick();
    expect(r.connector.enabled).toBe(false);
  });

  it('off: does nothing; the browser menu and the world behind never get it', () => {
    const r = rig({ on: false });
    const i = icon(r);
    const heard = vi.fn();
    document.body.addEventListener('contextmenu', heard);
    const e = i.rightClick();
    document.body.removeEventListener('contextmenu', heard);
    expect([r.connector.enabled, i.hud.shows(), e.defaultPrevented, heard.mock.calls.length]).toEqual([false, 0, true, 0]);
  });
});

describe('a question its state has left', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it.each([
    ['Rynth is gone at the next look', async (r: ReturnType<typeof rig>) => { r.tick(); await r.fail(); }],
    ['the server turns it off', async (r: ReturnType<typeof rig>) => { r.connector.serverPolicy(false); }],
    ['the setting goes off', async (r: ReturnType<typeof rig>) => { r.connector.setEnabled(false); }],
  ])('the log out question is taken down once when %s', async (_what, act) => {
    const r = rig();
    await r.ready();
    const i = icon(r);
    i.click();
    expect(i.hud.withdrawn).toEqual([]);
    await act(r);
    expect(i.hud.withdrawn).toEqual([RYNTH_COPY.askLogOut]);
    r.connector.serverPolicy(true);
    r.connector.setEnabled(false);
    expect(i.hud.withdrawn).toEqual([RYNTH_COPY.askLogOut]);
  });

  it('the disconnect question too, when the link is lost, also after the strip was rebuilt', async () => {
    const r = rig();
    r.select();
    await r.open();
    await r.ack();
    r.enter();
    const i = icon(r);
    i.click();
    icon(r); // the rebuilt strip's icon
    r.last().peer.close('remote');
    expect(i.hud.withdrawn).toEqual([RYNTH_COPY.askDisconnect]);
  });

  it('stays through a change that leaves the look as it was', async () => {
    const r = rig();
    r.select();
    await r.open();
    await r.ack();
    const i = icon(r);
    i.click();
    const told = vi.fn();
    r.connector.onChange(told);
    r.permission('denied'); // the hover text's refusal changes; the link and its green do not
    expect([told.mock.calls.length, r.light()]).toEqual([1, 'connected']);
    expect(i.hud.withdrawn).toEqual([]);
  });
});

describe('rebuilds', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it('lets the old icon go when the next is mounted, and a removed one at the next change', async () => {
    const r = rig();
    const first = icon(r);
    const second = icon(r);
    const painted = vi.spyOn(first.hud.host, 'tag');
    const later = vi.spyOn(second.hud.host, 'tag');
    await r.ready();
    expect(painted).not.toHaveBeenCalled();
    expect(later).toHaveBeenCalled();
    second.slot.remove();
    later.mockClear();
    r.connector.setEnabled(false);
    r.connector.setEnabled(true);
    expect(later).not.toHaveBeenCalled();
  });
});

/** Layout 0x21000071: the strip root 0x10000610's direct children (x, y, w, h). */
const STRIP_RECTS: ReadonlyArray<readonly [number, readonly [number, number, number, number]]> = [
  [0x1000064f, [0, 25, 5, 5]], [0x10000650, [5, 25, 140, 5]], [0x10000651, [145, 25, 5, 5]], [0x10000652, [145, 5, 5, 20]],
  [0x100000f3, [105, 5, 20, 20]], [0x100000f4, [65, 5, 20, 20]], [0x100000f5, [25, 5, 20, 20]], [0x100000f6, [45, 5, 20, 20]],
  [0x10000643, [0, 0, 5, 5]], [0x100000f7, [85, 5, 20, 20]], [0x10000644, [5, 0, 140, 5]], [0x100000f8, [5, 5, 20, 20]],
  [0x10000645, [145, 0, 5, 5]], [0x10000646, [0, 5, 5, 20]], [0x100000fa, [125, 5, 20, 20]],
];
const TOP = 0x10000644, BOTTOM = 0x10000650, MINIGAME = 0x100000f3, BURDEN = 0x100000f7, LOGOUT = 0x100000fa;

/** A LayoutRenderer that builds 0x21000071 at its DAT rects; any other layout gets elements as they are asked for. */
function stripLayoutRenderer(H: GameUIFixture): unknown {
  const doc = H.win.document;
  const noop = (): void => {};
  const render = (id: number, parent: HTMLElement): unknown => {
    const root = doc.createElement('div');
    parent.appendChild(root);
    const elements = new Map<number, HTMLElement>();
    const get = elements.get.bind(elements);
    const make = (cid: number, into: HTMLElement): HTMLElement => {
      const el = doc.createElement('div') as HTMLElement;
      el.dataset.elementId = `0x${cid.toString(16)}`;
      into.appendChild(el);
      elements.set(cid, el);
      return el;
    };
    elements.get = (cid: number) => get(cid) ?? make(cid, root);
    if (id === 0x21000071) {
      const strip = make(0x10000610, root);
      Object.assign(strip.style, { position: 'absolute', left: '0px', top: '0px', width: '150px', height: '30px' });
      for (const [cid, [x, y, w, h]] of STRIP_RECTS) {
        Object.assign(make(cid, strip).style, { position: 'absolute', left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
      }
    }
    return {
      root, layout: { elements: [] }, elements, descs: new Map(),
      setText: noop, setFill: noop, setVisible: noop, setState: noop, setPalette: noop, setInteractive: noop,
      setScrollable: () => ({ contentEl: doc.createElement('div'), setPosition: noop, scrollToBottom: noop, appendContent: noop }),
      setDraggable: noop, setDropTarget: noop, setTexture: noop, onClick: noop, resizeSubtree: noop, destroy: noop, dispose: noop,
    };
  };
  return { render, getResolvedLayout: () => null, renderElement: () => null, dispose: noop };
}

describe('GameUI\'s status strip', () => {
  let H: GameUIFixture;
  const loggedOut = vi.fn();
  const doc = (): Document => H.win.document;
  const strip = (): HTMLElement => doc().getElementById('hud-indicators') as HTMLElement;
  const part = (id: number): HTMLElement => strip().querySelector(`[data-element-id="0x${id.toString(16)}"]`) as HTMLElement;
  const rect = (id: number): number[] => { const s = part(id).style; return [s.left, s.top, s.width, s.height].map((v) => parseFloat(v)); };
  const build = (): void => { H.ui.layoutRenderer = stripLayoutRenderer(H); H.ui.renderHUD(); };

  beforeAll(async () => {
    H = await mountGameUI({ callbacks: { onLogout: () => loggedOut() } });
    H.ui.uiManager.setScreen('game');
  }, 60_000);
  afterAll(() => H?.teardown());
  beforeEach(() => setEdition({ edition: 'dreamweave', features: { automation: false } }));

  it('with no RynthLink the mini-game slot collapses, as before', () => {
    build();
    expect(rynthConnector()).toBeNull();
    expect(parseFloat(strip().style.width)).toBe(130);
    expect(rect(LOGOUT)[0]).toBe(105);
    expect(doc().getElementById('hud-indicator-rynth')).toBeNull();
  });

  it('with it the slot holds the Rynth icon and every part keeps its DAT place, borders the full width', () => {
    rynthConnection(new ClientConnection('ws://fake'));
    build();
    const slot = doc().getElementById('hud-indicator-rynth') as HTMLElement;
    expect(slot).toBe(part(MINIGAME));
    expect(slot.style.display).not.toBe('none');
    expect(slot.style.overflow).toBe('hidden'); // nothing of it paints over the border rows
    expect(parseFloat(strip().style.width)).toBe(INDICATORS_STRIP_WIDTH);
    for (const [id, expected] of STRIP_RECTS) expect(rect(id), id.toString(16)).toEqual([...expected]);
    // The top and bottom edges, between their 5 px corners, span the icon's cell as they do its neighbours'.
    for (const edge of [TOP, BOTTOM]) expect([rect(edge)[0], rect(edge)[0] + rect(edge)[2]]).toEqual([5, 145]);
    expect([rect(BURDEN)[0], rect(MINIGAME)[0], rect(LOGOUT)[0]]).toEqual([85, 105, 125]);
  });

  /** The icon GameUI mounted, with the connector made to show `light` and no socket behind a click. */
  const mounted = (light: { now: RynthLight }) => {
    rynthConnection(new ClientConnection('ws://fake'));
    const connector = rynthConnector()!;
    vi.spyOn(connector, 'light').mockImplementation(() => light.now);
    const setEnabled = vi.spyOn(connector, 'setEnabled').mockImplementation(() => {});
    if (light.now !== 'dull') vi.spyOn(connector, 'enabled', 'get').mockReturnValue(true);
    build();
    H.ui.layoutRenderer = null; // the dialogs below are then the client's own plate, with buttons to press
    const press = (el: Element): void => { el.dispatchEvent(new H.win.MouseEvent('click', { bubbles: true })); };
    return {
      connector, setEnabled,
      click: () => press(doc().getElementById('hud-indicator-rynth')!),
      rightClick: () => {
        const icon = doc().getElementById('hud-indicator-rynth')!;
        icon.dispatchEvent(new H.win.Event('pointerdown', { bubbles: true }));
        icon.dispatchEvent(new H.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      },
      dialogs: () => [...doc().querySelectorAll('.ac-dialog-plate')].map((d) => d.textContent ?? ''),
      answer: (yes: boolean) => press(doc().querySelectorAll('.ac-dialog-button')[yes ? 0 : 1]),
      tooltip: () => doc().querySelector<HTMLElement>('[data-ac-tooltip-for="hud-indicator-rynth"]')?.dataset.acText ?? null,
    };
  };
  afterEach(() => {
    H.ui.hideConfirmationDialog();
    (H.ui as unknown as { hudTooltipHover?: { reset(): void } }).hudTooltipHover?.reset();
    loggedOut.mockClear();
  });

  it('yellow: a click asks; No does nothing; Yes logs out once', () => {
    const m = mounted({ now: 'ready' });
    m.click();
    expect(m.dialogs()).toEqual([expect.stringContaining(RYNTH_COPY.askLogOut)]);
    m.answer(false);
    expect([m.dialogs(), loggedOut.mock.calls.length]).toEqual([[], 0]);
    m.click();
    m.answer(true);
    expect([m.dialogs(), loggedOut.mock.calls.length]).toEqual([[], 1]);
  });

  it('green: a click shows or hides Rynth\'s windows; a right-click asks; No keeps it; Yes turns the setting off', () => {
    const m = mounted({ now: 'connected' });
    const wanted = rynthWindows()!.wanted;
    m.click();
    expect([rynthWindows()!.wanted, m.dialogs()]).toEqual([!wanted, []]);
    m.click();
    expect(rynthWindows()!.wanted).toBe(wanted);
    m.rightClick();
    expect(m.dialogs()).toEqual([expect.stringContaining(RYNTH_COPY.askDisconnect)]);
    m.answer(false);
    expect(m.setEnabled).not.toHaveBeenCalled();
    m.rightClick();
    m.answer(true);
    expect(m.setEnabled.mock.calls).toEqual([[false]]);
    expect(loggedOut).not.toHaveBeenCalled();
  });

  it('dull: a click brings up the hover text, which follows a change while it shows', () => {
    const m = mounted({ now: 'dull' });
    expect(m.tooltip()).toBeNull();
    m.click();
    expect(m.tooltip()).toContain('Not connected.');
    m.connector.serverPolicy(false);
    expect(m.tooltip()).toContain(RYNTH_COPY.serverOff);
    m.connector.serverPolicy(true);
  });

  it.each(['ready', 'connected'] as const)('the %s question goes when the light leaves it, and no other dialog does', (asked) => {
    const light = { now: asked as RynthLight };
    const m = mounted(light);
    m.click();
    light.now = 'dull';
    m.connector.serverPolicy(false);
    expect(m.dialogs()).toEqual([]);
    m.connector.serverPolicy(true);

    light.now = asked;
    m.click();
    H.ui.showConfirmationDialog('Craft this?', () => {}); // takes the icon's place
    light.now = 'dull';
    m.connector.serverPolicy(false);
    expect(m.dialogs()).toEqual([expect.stringContaining('Craft this?')]);
    m.connector.serverPolicy(true);
  });

  it.each(['ready', 'connected'] as const)('%s: does not ask over another open question', (look) => {
    const m = mounted({ now: look });
    const answered = vi.fn();
    H.ui.showConfirmationDialog('Join the fellowship?', answered);
    m.click();
    expect(m.dialogs()).toEqual([expect.stringContaining('Join the fellowship?')]);
    m.answer(true);
    expect(answered.mock.calls).toEqual([[true]]);
    expect([loggedOut.mock.calls.length, m.setEnabled.mock.calls.length]).toEqual([0, 0]);
  });
});
