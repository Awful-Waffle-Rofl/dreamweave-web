/**
 * RynthLink's server switch: the RynthPolicy wire (dreamweave/rynthlink/policy.ts) and what the connector and the world
 * do with it, over the real ClientConnection, message copy, runtime, session and world (tests/_harness/rynthWorldRig.ts).
 * The fakes are the other end of the link, the permission, the timers and the store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameMessageGroup, serializeDirectMessage, type GameMessageOpcode } from '@ac/network';
import { ThreadZoneFeed } from '../packages/renderer/src/dreamweave/autoplay/threadZone.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { createRynthConnector, createRynthSetting, RYNTH_LINK_KEY } from '../packages/renderer/src/dreamweave/rynthlink/connector.js';
import { autoPlayBlock } from '../packages/renderer/src/dreamweave/rynthlink/controller.js';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.js';
import type { RynthPermissionState } from '../packages/renderer/src/dreamweave/rynthlink/permission.js';
import { buildPolicySubscribeMessage, parsePolicyUpdate, wireRynthPolicy } from '../packages/renderer/src/dreamweave/rynthlink/policy.js';
import type { LinkTransport } from '../packages/renderer/src/dreamweave/rynthlink/transport.js';
import { FakeRynth } from './_harness/fakeRynth.js';
import { attackPayload, RAT, rynthWorldRig, words } from './_harness/rynthWorldRig.js';

const SUBSCRIBE = 0x44570016;
const UPDATE = 0x44570017;
const ZONE_SUBSCRIBE = 0x44570005;
const FORWARD = 0x45000005;
const ATTACK = 0x0008;
const CANCEL_ATTACK = 0x01b7;

beforeEach(() => setEdition({ edition: 'dreamweave', features: { automation: false } }));
afterEach(() => { resetEdition(); vi.restoreAllMocks(); });

const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const update = (flags: number, version = 1): Uint8Array =>
  serializeDirectMessage(UPDATE as GameMessageOpcode, words(version, flags));

function rig(o: { on?: boolean; permission?: RynthPermissionState } = {}) {
  const w = rynthWorldRig();
  const data = new Map<string, string>(o.on === false ? [] : [[RYNTH_LINK_KEY, '1']]);
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } } as unknown as Storage;
  const timers: Array<() => void> = [];
  const attempts: Array<{ peer: FakeRynth; signal: AbortSignal; open(): void; fail(): void }> = [];
  let heard: (e: { key: string | null }) => void = () => {};
  const connector = createRynthConnector({
    runtime: w.runtime,
    setting: createRynthSetting(storage, { addEventListener: (_type, fn) => { heard = fn; } }),
    permission: { state: o.permission ?? 'granted', watch: () => {} },
    openTransport: (signal) => new Promise<LinkTransport>((resolve, reject) => {
      const peer = new FakeRynth();
      attempts.push({ peer, signal, open: () => resolve(peer.transport), fail: () => reject(new Error('refused')) });
    }),
    schedule: (fn) => { timers.push(fn); return () => { const i = timers.indexOf(fn); if (i >= 0) timers.splice(i, 1); }; },
    log: () => {},
  });
  const said: string[] = [];
  connector.bindChat((line) => said.push(line));
  w.state.serverAllows = () => connector.serverAllows;
  const logs: string[] = [];
  const policy = wireRynthPolicy(connector, w.connection, (line) => logs.push(line));
  /** The custom opcodes the page sent, in order. */
  const asked: number[] = [];
  const send = w.connection.sendMessage.bind(w.connection);
  w.connection.sendMessage = (bytes, queue) => {
    const opcode = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
    if (opcode >>> 16 === 0x4457) asked.push(opcode);
    send(bytes, queue);
  };
  const zone = new ThreadZoneFeed({ send: (b) => w.connection.sendMessage(b, GameMessageGroup.UIQueue), log: () => {} });
  w.runtime.bindWorld(w.world);

  const r = {
    w, connector, policy, attempts, timers, said, logs, asked,
    peer: () => attempts[attempts.length - 1].peer,
    row: () => connector.status().text,
    server: (allowed: boolean) => w.arrive(update(allowed ? 1 : 0)),
    /** Another tab ticks or unticks the box. */
    otherTab(on: boolean): void { data.set(RYNTH_LINK_KEY, on ? '1' : '0'); heard({ key: RYNTH_LINK_KEY }); },
    /** Every line either side put in chat. */
    lines: () => [...w.lines(), ...said],
    /** Frames for `ms`: long enough for the attack bar to fill and the swing to go out. */
    run(ms = 2000): void { for (let t = 0; t < ms; t += 20) w.frame(); },
    count: (line: string) => [...w.lines(), ...said].filter((x) => x === line).length,
    /** Character select; a dial, if one was made, is answered and linked. */
    async select(): Promise<void> {
      const before = attempts.length;
      w.login();
      if (attempts.length === before) return;
      attempts[before].open();
      await flush();
      attempts[before].peer.ack();
    },
    /** PlayerCreate, the chat log, LoginComplete with its two subscribes, one frame. */
    enter(): void {
      w.enterWorld();
      connector.chatLogBuilt();
      policy.atLogin(() => { zone.subscribeOnce(); });
      w.frame();
    },
    /** Back to character select, as main.ts tears the world down. */
    logout(): void {
      policy.teardown();
      zone.reset();
      w.state.inWorld = false;
      w.world.worldEnded();
    },
  };
  return r;
}

describe('the wire', () => {
  it('asks with opcode, version 1 and flags 0', () => {
    expect(Array.from(buildPolicySubscribeMessage())).toEqual([0x16, 0, 0x57, 0x44, 1, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('reads bit 0 as allowed, ignores other bits, and rejects a short or foreign-version body', () => {
    expect(parsePolicyUpdate(words(1, 0))).toEqual({ allowed: false });
    expect(parsePolicyUpdate(words(1, 1))).toEqual({ allowed: true });
    expect(parsePolicyUpdate(words(1, 0xfffffffe))).toEqual({ allowed: false });
    expect(parsePolicyUpdate(words(1, 0x80000001))).toEqual({ allowed: true });
    expect(parsePolicyUpdate(words(2, 0))).toBeNull();
    expect(parsePolicyUpdate(words(1))).toBeNull();
  });

  it('a malformed update changes nothing and is logged once', async () => {
    const r = rig();
    await r.select();
    r.enter();
    r.w.arrive(update(0, 2));
    r.w.arrive(serializeDirectMessage(UPDATE as GameMessageOpcode, words(1)));
    expect(r.connector.serverAllows).toBe(true);
    expect(r.w.runtime.state).toBe('linked');
    expect(r.logs).toEqual(['rynthlink policy: update ignored (8 bytes)']);
  });
});

describe('off while linked and fighting', () => {
  it('closes the link, lets go of the keys and the swing, and says it once without "disconnected"', async () => {
    const r = rig();
    await r.select();
    r.enter();
    const down = vi.spyOn(r.w.camera, 'simulateKeyDown');
    const up = vi.spyOn(r.w.camera, 'simulateKeyUp');
    const peer = r.peer();
    peer.key(FORWARD, true, true);
    peer.sendAction(ATTACK, attackPayload(RAT), 1);
    r.run();
    expect(down).toHaveBeenCalled();
    expect(r.w.sent).toContain(ATTACK);
    expect(r.w.sent).not.toContain(CANCEL_ATTACK);
    expect(autoPlayBlock(r.w.world)).not.toBeNull();

    r.server(false);

    expect(peer.closed).toBe(true);
    expect(r.w.runtime.state).toBe('idle');
    for (const [code] of down.mock.calls) expect(up.mock.calls.map((c) => c[0])).toContain(code);
    expect(r.w.sent).toContain(CANCEL_ATTACK);
    expect(autoPlayBlock(r.w.world)).toBeNull();
    expect(r.connector.status()).toEqual({ kind: 'problem', text: RYNTH_COPY.serverOff });
    expect(r.connector.enabled).toBe(true);
    expect(r.count(RYNTH_COPY.serverOff)).toBe(1);
    expect(r.lines()).not.toContain(RYNTH_COPY.closed);
    expect(r.timers).toHaveLength(0);
    r.server(false);
    expect(r.count(RYNTH_COPY.serverOff)).toBe(1);
  });

  it('cancels a retry, drops a dial in flight, and asks for no permission when ticked again', async () => {
    const r = rig();
    r.w.login();
    r.attempts[0].fail();
    await flush();
    expect(r.timers).toHaveLength(1);
    r.server(false);
    expect(r.timers).toHaveLength(0);

    const f = rig();
    f.w.login();
    f.server(false);
    expect(f.attempts[0].signal.aborted).toBe(true);
    f.attempts[0].open();
    await flush();
    expect(f.peer().closed).toBe(true);
    expect(f.w.runtime.state).toBe('idle');

    const p = rig({ on: false, permission: 'prompt' });
    p.w.login();
    p.server(false);
    p.connector.setEnabled(true);
    p.enter();
    p.connector.setEnabled(false);
    p.connector.setEnabled(true);
    expect(p.attempts).toHaveLength(0);
    expect(p.row()).toBe(RYNTH_COPY.serverOff);
  });
});

describe('off at login, before the first action', () => {
  it('sends the policy subscribe before the zone subscribe', async () => {
    const r = rig();
    await r.select();
    r.enter();
    expect(r.asked).toEqual([SUBSCRIBE, ZONE_SUBSCRIBE]);
  });

  it('refuses Rynth before its first action when "off" is answered ahead of the zone', async () => {
    const r = rig();
    await r.select();
    r.w.state.zone = 'unknown';
    r.enter();
    const peer = r.peer();
    peer.sendAction(ATTACK, attackPayload(RAT), 1);
    r.run();
    expect(r.w.sent).not.toContain(ATTACK);
    r.server(false);
    r.w.state.zone = 'outside';
    r.w.frame();
    peer.sendAction(ATTACK, attackPayload(RAT), 2);
    r.run(); // the control for this silence is the older server's swing below
    expect(r.w.sent).not.toContain(ATTACK);
    expect(peer.closed).toBe(true);
    expect(r.lines()).not.toContain(RYNTH_COPY.closed);
    expect(r.lines().filter((l) => l.startsWith('Rynth is not connected'))).toEqual([]);
  });
});

describe('the page remembers "off" across logout and login', () => {
  it('never dials, asks again at login, and says the line once a login with no "not connected" beside it', async () => {
    const r = rig();
    await r.select();
    r.enter();
    r.server(false);
    r.logout();
    await r.select();
    expect(r.row()).toBe(RYNTH_COPY.serverOff);
    r.enter();
    expect(r.asked.filter((x) => x === SUBSCRIBE)).toHaveLength(2);
    r.server(false);
    r.server(false);
    expect(r.attempts).toHaveLength(1);
    expect(r.timers).toHaveLength(0);
    expect(r.count(RYNTH_COPY.serverOff)).toBe(2);
    expect(r.lines().filter((l) => l.startsWith('Rynth is not connected'))).toEqual([]);
  });

  it('says no "turned off" line when "on" follows it before the chat log is built', async () => {
    const r = rig();
    await r.select();
    r.w.enterWorld();
    r.server(false);
    r.server(true);
    r.connector.chatLogBuilt();
    expect(r.lines()).not.toContain(RYNTH_COPY.serverOff);
  });

  it('drops a held "not connected" line when "off" arrives before the chat log is built', () => {
    const r = rig({ permission: 'prompt' });
    r.w.login();
    r.w.enterWorld();
    r.server(false);
    r.connector.chatLogBuilt();
    expect(r.lines()).toEqual([RYNTH_COPY.serverOff]);
  });

  it('holds no "not connected" line at an entry while off, even if "on" arrives before the chat log', async () => {
    const r = rig();
    await r.select();
    r.enter();
    r.server(false);
    r.logout();
    await r.select();
    const before = r.lines().length;
    r.w.enterWorld();
    r.server(true);
    r.connector.chatLogBuilt();
    expect(r.lines().slice(before)).toEqual([RYNTH_COPY.serverOnAgain]);
  });

  it('a dropped connection asks again too', async () => {
    const r = rig();
    await r.select();
    r.enter();
    (r.w.connection as unknown as { emit(e: { type: string }): void }).emit({ type: 'disconnected' });
    r.policy.atLogin(() => {});
    expect(r.asked.filter((x) => x === SUBSCRIBE)).toHaveLength(2);
  });
});

describe('on again', () => {
  it('in the world: no link by itself, the waiting row, the chat line; the next character select dials', async () => {
    const r = rig();
    await r.select();
    r.enter();
    r.server(false);
    r.server(true);
    r.w.frame();
    expect(r.attempts).toHaveLength(1);
    expect(r.w.runtime.state).toBe('idle');
    expect(r.row()).toBe(RYNTH_COPY.statusWaiting);
    expect(r.count(RYNTH_COPY.serverOnAgain)).toBe(1);
    r.server(true);
    expect(r.count(RYNTH_COPY.serverOnAgain)).toBe(1);
    r.logout();
    await r.select();
    expect(r.attempts).toHaveLength(2);
    expect(r.w.runtime.state).toBe('linked');
  });

  it('at character select it dials at once and says nothing about logging out', async () => {
    const r = rig();
    await r.select();
    r.enter();
    r.server(false);
    r.logout();
    await r.select();
    r.server(true);
    expect(r.attempts).toHaveLength(2);
    expect(r.lines()).not.toContain(RYNTH_COPY.serverOnAgain);
  });

  it('toggled fast ends where the last update says, with nothing left running', async () => {
    const r = rig();
    await r.select();
    r.enter();
    for (let i = 0; i < 5; i++) { r.server(false); r.server(true); }
    r.server(false);
    r.w.frame();
    expect(r.w.runtime.state).toBe('idle');
    expect(r.row()).toBe(RYNTH_COPY.serverOff);
    expect(r.attempts).toHaveLength(1);
    expect(r.timers).toHaveLength(0);
    expect(r.count(RYNTH_COPY.serverOff)).toBe(6);
    expect(r.count(RYNTH_COPY.serverOnAgain)).toBe(5);
    expect(r.lines()).not.toContain(RYNTH_COPY.closed);
  });
});

describe('the setting', () => {
  it('unticked: nothing is sent; ticked at character select: still nothing until login', () => {
    const r = rig({ on: false });
    r.w.login();
    r.enter();
    expect(r.asked).toEqual([ZONE_SUBSCRIBE]);
    r.logout();
    r.w.login();
    r.connector.setEnabled(true);
    expect(r.asked).toEqual([ZONE_SUBSCRIBE]);
  });

  it('ticked in the world: subscribes then, once', () => {
    const r = rig({ on: false });
    r.w.login();
    r.enter();
    expect(r.asked).not.toContain(SUBSCRIBE);
    r.connector.setEnabled(true);
    expect(r.asked).toContain(SUBSCRIBE);
    r.connector.setEnabled(false);
    r.connector.setEnabled(true);
    r.policy.atLogin(() => {});
    expect(r.asked.filter((x) => x === SUBSCRIBE)).toHaveLength(1);
    r.server(false);
    expect(r.row()).toBe(RYNTH_COPY.serverOff);
    expect(r.count(RYNTH_COPY.serverOff)).toBe(1);
  });

  it('with RynthLink off in this build nothing is listened for or sent', () => {
    const on = vi.fn(), sendMessage = vi.fn(), zone = vi.fn();
    const policy = wireRynthPolicy(null, { on, sendMessage }, () => {});
    policy.atLogin(zone);
    policy.teardown();
    expect([on.mock.calls.length, sendMessage.mock.calls.length, zone.mock.calls.length]).toEqual([0, 0, 1]);
  });
});

describe('a tick while "off" still owes the permission question', () => {
  /** "Off" heard with the box unticked, turned on again unheard, then ticked in the world at the next login. */
  const staleOff = () => {
    const r = rig({ on: false, permission: 'prompt' });
    r.w.login();
    r.enter();
    r.server(false);
    r.logout();
    r.w.login();
    r.enter();
    r.connector.setEnabled(true);
    return r;
  };

  it('asks once when the answer says allowed, and does not say "allowed again" to someone who saw no "off"', () => {
    const r = staleOff();
    expect(r.attempts).toHaveLength(0);
    r.server(true);
    expect(r.attempts).toHaveLength(1);
    expect(r.row()).toBe(RYNTH_COPY.asking);
    expect(r.lines()).not.toContain(RYNTH_COPY.serverOnAgain);
    r.server(false);
    r.server(true);
    expect(r.attempts).toHaveLength(1);
  });

  it('says it, and still asks, when the answer was "off" first', () => {
    const r = staleOff();
    r.server(false);
    r.server(true);
    expect(r.attempts).toHaveLength(1);
    expect(r.count(RYNTH_COPY.serverOnAgain)).toBe(1);
  });

  it('owes it from a tick at character select too', () => {
    const r = rig({ on: false, permission: 'prompt' });
    r.server(false);
    r.w.login();
    r.connector.setEnabled(true);
    r.enter();
    expect(r.attempts).toHaveLength(0);
    r.server(true);
    expect(r.attempts).toHaveLength(1);
  });

  it('owes nothing after another tab unticks and ticks again: only the player\'s own tick asks', () => {
    const r = staleOff();
    r.otherTab(false);
    r.otherTab(true);
    r.server(true);
    expect(r.attempts).toHaveLength(0);
  });

  it('owes nothing once unticked', () => {
    const r = staleOff();
    r.connector.setEnabled(false);
    r.server(true);
    expect(r.attempts).toHaveLength(0);
  });

  it('says "allowed again" after a tick that showed an "off" already heard this login', async () => {
    const r = rig();
    await r.select();
    r.enter();
    r.connector.setEnabled(false);
    r.server(false);
    r.connector.setEnabled(true);
    r.server(true);
    expect(r.count(RYNTH_COPY.serverOnAgain)).toBe(1);
  });
});

describe('a push at character select, the server keeping the subscription', () => {
  it('"off" closes the link there with the row saying so, and "on" dials again', async () => {
    const r = rig();
    await r.select();
    r.enter();
    r.logout();
    await r.select();
    const peer = r.peer();
    expect(r.w.runtime.state).toBe('linked');
    r.server(false);
    expect(peer.closed).toBe(true);
    expect(r.row()).toBe(RYNTH_COPY.serverOff);
    expect(r.timers).toHaveLength(0);
    expect(r.lines()).not.toContain(RYNTH_COPY.closed);
    r.server(true);
    expect(r.attempts).toHaveLength(2);
  });
});

describe('an older server answers nothing', () => {
  it('Rynth stays linked and acts', async () => {
    const r = rig();
    await r.select();
    r.enter();
    r.peer().sendAction(ATTACK, attackPayload(RAT), 1);
    r.run();
    expect(r.connector.serverAllows).toBe(true);
    expect(r.w.sent).toContain(ATTACK);
    expect(r.row()).toBe(RYNTH_COPY.statusConnected);
  });
});

describe('the update is the game server\'s alone', () => {
  const asMessage = new Uint8Array(update(0));

  it('nothing Rynth sends reaches the parser or puts its opcode on the wire', async () => {
    const r = rig();
    await r.select();
    r.enter();
    const peer = r.peer();
    const heard = vi.spyOn(r.connector, 'serverPolicy');
    const before = r.asked.length;
    for (const type of [SUBSCRIBE, UPDATE]) peer.sendAction(type, words(1, 0), type);
    for (let type = 0; type < 256; type++) {
      if (type === 0x81) continue;
      peer.frame(type, asMessage);
      peer.frame(type, words(1, 0));
      if (r.w.runtime.state !== 'linked') break;
    }
    r.w.frame();
    expect(heard).not.toHaveBeenCalled();
    expect(r.connector.serverAllows).toBe(true);
    expect(r.asked.length).toBe(before);
    expect(r.w.sent).not.toContain(SUBSCRIBE);
    expect(r.w.sent).not.toContain(UPDATE);
    // Control: the same bytes from the game server are heard.
    r.w.arrive(asMessage);
    expect(r.connector.serverAllows).toBe(false);
  });

  it('the tap copies the update to Rynth as any server message, and never reports the subscribe', async () => {
    const r = rig();
    await r.select();
    r.enter();
    const peer = r.peer();
    r.server(true);
    expect(peer.opcodes()).toContain(UPDATE);
    expect(peer.received.map((x) => x.id)).not.toContain(SUBSCRIBE);
    expect(r.asked).toContain(SUBSCRIBE);
  });
});
