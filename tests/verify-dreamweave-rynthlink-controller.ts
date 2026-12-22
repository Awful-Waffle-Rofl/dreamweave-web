/**
 * RynthLink client P6: the world's half (dreamweave/rynthlink/controller.ts) and the page's (runtime.ts), over the real
 * parts (tests/_harness/rynthWorldRig.ts). Numbers on the wire are written here, not taken from frames.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serializeDirectMessage, type GameMessageOpcode } from '@ac/network';
import { ChatMessageType, CombatMode, chatColorFor } from '@ac/shared';
import { createHostAttack } from '../packages/renderer/src/agent/hostAttack.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.js';
import { PRINT_MAX } from '../packages/renderer/src/dreamweave/rynthlink/controller.js';
import { PLAIN_SENDER } from '../packages/renderer/src/dreamweave/ui/chatTextLayer.js';
import { mountGameUI } from './_harness/gameui.js';
import { BAT, CHEST, RAT, attackPayload, rynthWorldRig, words, type RynthWorldRig } from './_harness/rynthWorldRig.js';
import { FakeRynth } from './_harness/fakeRynth.js';

const COMMAND = 0x05;
const OWN_ACTION = 0x06;
const SELECTION = 0x07;
const POSE = 0x03;
const HELLO = 0x01;
const SERVER_MESSAGE = 0x02;
const ACCEPTED = 0;
const BUSY = 1;
const REFUSED = 2;
const USE = 0x0036;
const CANCEL = 0x01b7;
const MELEE = 0x0008;
const FORWARD = 0x44000007;
const NONE = new Uint8Array(0);

beforeEach(() => {
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  resetEdition();
  vi.restoreAllMocks();
});

const commands = (r: RynthWorldRig): Array<string | undefined> => r.rynth.received.filter((f) => f.type === COMMAND).map((f) => f.text);
const said = (r: RynthWorldRig, line: string): number => r.lines().filter((l) => l === line).length;
const swings = (r: RynthWorldRig): unknown[] => r.calls.filter((c) => c[0] === 'swing').map((c) => c[1]);
const walk = (r: RynthWorldRig): void => { r.rynth.key(FORWARD, true, true); r.frame(); };

describe('a whole session', () => {
  it('connects at character select, is accepted, enters the world, acts, is told commands and prints', () => {
    const r = rynthWorldRig();
    r.login();
    r.open();
    expect(r.rynth.types()).toEqual([HELLO]);
    expect(r.intervals.size).toBe(1); // being opened: the time limit is watched with no frame loop
    r.rynth.ack();
    expect(r.intervals.size).toBe(0);
    expect(r.rynth.types()).toEqual([HELLO, SERVER_MESSAGE]); // the character list
    r.runtime.bindWorld(r.world); // the world is built after the link was accepted
    expect(said(r, RYNTH_COPY.connected)).toBe(1);
    r.enterWorld();
    r.frame();
    expect(r.rynth.types()).toContain(POSE);

    expect(r.ask(USE, words(CHEST))).toEqual({ status: ACCEPTED, code: 0 });
    expect(r.sent).toEqual([USE]);
    expect(r.rynth.received.filter((f) => f.type === OWN_ACTION)).toEqual([]); // Rynth's own is not told back
    r.sendGameAction(USE, words(CHEST));
    expect(r.rynth.received.filter((f) => f.type === OWN_ACTION).map((f) => f.id)).toEqual([USE]); // the player's is

    expect(r.world.chat('/ra start')).toBe(true);
    expect(r.world.chat('  /RYNTH status')).toBe(true);
    expect(r.world.chat('/rat start')).toBe(false); // a whole word only
    expect(r.world.chat('hello /ra')).toBe(false);
    expect(r.world.chat('')).toBe(false);
    expect(commands(r)).toEqual(['/ra start', '  /RYNTH status']);

    r.rynth.print(ChatMessageType.Tell, 'buffing');
    expect(r.chat.at(-1)).toEqual({ text: '[Rynth] buffing', color: chatColorFor(ChatMessageType.Broadcast), type: ChatMessageType.Broadcast, sender: PLAIN_SENDER });
  });

  it('stops being the world\'s once another is bound, and takes no chat without a link', () => {
    const r = rynthWorldRig();
    r.runtime.bindWorld(r.world);
    expect(r.world.chat('/ra start')).toBe(false);
    expect(r.world.blocksAutoPlay()).toBe(false);
    r.start();
    walk(r);
    expect(r.held()).toEqual(['KeyW']);
    r.runtime.bindWorld(null);
    expect(r.held()).toEqual([]);
    expect(r.world.chat('/ra start')).toBe(false);
  });

  it('with no world bound: an action is answered busy, everything else is dropped', () => {
    const r = rynthWorldRig();
    r.login();
    r.open();
    r.rynth.ack();
    expect(r.ask(USE, words(CHEST))).toEqual({ status: BUSY, code: 0x1d });
    const before = r.rynth.received.length;
    r.rynth.sendAction(USE, words(CHEST)); // untracked: nothing to answer
    r.rynth.print(0, 'lost');
    r.rynth.key(FORWARD, true, true);
    expect(r.rynth.received).toHaveLength(before);
    expect(r.sent).toEqual([]);
    expect(r.chat).toEqual([]);
    expect(r.held()).toEqual([]);
    expect(r.state.hostBuilds).toBe(0);
  });

  it('an untracked action runs with no result, and a malformed tracked one is refused', () => {
    const r = rynthWorldRig();
    r.start();
    const before = r.rynth.received.length;
    r.rynth.sendAction(USE, words(CHEST));
    expect(r.sent).toEqual([USE]);
    expect(r.rynth.received).toHaveLength(before);
    r.rynth.frame(0x84, words(9)); // an id and no type
    expect(r.rynth.received.at(-1)).toMatchObject({ type: 0x0c, id: 9, status: REFUSED });
  });
});

describe('every way a link closes says its line once', () => {
  /** A linked rig whose world is in place. */
  const linked = (): RynthWorldRig => { const r = rynthWorldRig(); r.start(); r.chat.length = 0; return r; };
  /** A rig whose link is being opened at character select, world bound. */
  const selecting = (): RynthWorldRig => {
    const r = rynthWorldRig();
    r.runtime.bindWorld(r.world);
    r.login();
    r.open();
    return r;
  };
  /** The same, with the character in the world before the handshake ends. */
  const opening = (): RynthWorldRig => {
    const r = selecting();
    r.enterWorld();
    return r;
  };

  it('says nothing for attempts that never linked at character select, world bound', () => {
    const r = selecting();
    r.rynth.close();
    for (let i = 0; i < 2; i++) {
      const host = new FakeRynth();
      r.open(host);
      host.close();
    }
    expect(r.lines()).toEqual([]);
  });

  it('says nothing when the setting goes off during a handshake at character select', () => {
    const r = selecting();
    r.runtime.close();
    expect(r.lines()).toEqual([]);
  });

  it('says nothing when the setting goes off during a handshake in the world', () => {
    const r = opening();
    r.runtime.close();
    expect(r.lines()).toEqual([]);
  });

  it('forgets that a link was made once it has closed', () => {
    const r = selecting();
    r.rynth.ack();
    r.rynth.close();
    r.chat.length = 0;
    const host = new FakeRynth();
    r.open(host);
    host.close();
    expect(r.lines()).toEqual([]);
  });

  it('says that a link which had been made closed, also at character select', () => {
    const r = selecting();
    r.rynth.ack();
    r.chat.length = 0;
    r.rynth.close();
    expect(r.lines()).toEqual([RYNTH_COPY.closed]);
  });

  it('late', () => {
    const r = linked();
    r.open(new FakeRynth());
    // The link going first says it is gone; then why the new one is refused.
    expect(r.lines()).toEqual([RYNTH_COPY.closed, RYNTH_COPY.late]);
  });

  it('overflow', () => {
    const r = opening();
    const big = new Uint8Array(1024 * 1024);
    new DataView(big.buffer).setUint32(0, 0x1234, true);
    for (let i = 0; i < 5; i++) r.hub.tap.asRynth(() => r.arrive(big));
    expect(r.lines()).toEqual([RYNTH_COPY.late]);
  });

  it('timeout: by the one second interval, which ends with the link', () => {
    const r = opening();
    r.at.t += 15_001;
    for (const tick of [...r.intervals]) tick();
    expect(r.lines()).toEqual([RYNTH_COPY.unexpectedWorld]);
    expect(r.intervals.size).toBe(0);
  });

  it.each([['protocol', { protocol: 2 }], ['bad-ack', 'not json']] as const)('%s', (_why, ack) => {
    const r = opening();
    r.rynth.ack(ack);
    expect(r.lines()).toEqual([RYNTH_COPY.unexpectedWorld]);
  });

  it('account-changed', () => {
    const r = linked();
    r.login('beta');
    expect(r.lines()).toEqual([RYNTH_COPY.closed]);
  });

  it.each([
    ['backpressure', (r: RynthWorldRig) => { r.rynth.bufferedBytes = 9 * 1024 * 1024; r.world.chat('/ra x'); }],
    ['remote', (r: RynthWorldRig) => { r.rynth.close(); }],
    ['local', (r: RynthWorldRig) => { r.runtime.close(); }],
  ])('%s', (_why, end) => {
    const r = linked();
    end(r);
    expect(r.lines()).toEqual([RYNTH_COPY.closed]);
  });
});

describe('Threads', () => {
  it('lets go and says so on entry, refuses inside, and stays off outside until a command is typed', () => {
    const r = rynthWorldRig();
    r.start();
    walk(r);
    expect(r.held()).toEqual(['KeyW']);

    r.state.teleporting = true;
    r.state.zone = 'unknown';
    r.frame();
    expect(r.held()).toEqual([]);
    expect(r.ask(USE, words(CHEST))).toEqual({ status: BUSY, code: 0x1d });
    r.state.zone = 'inside';
    r.frame();
    r.state.teleporting = false;
    r.run(100);
    expect(commands(r)).toEqual(['/ra stop']);
    expect(said(r, RYNTH_COPY.thread)).toBe(1);
    expect(r.ask(USE, words(CHEST))).toEqual({ status: REFUSED, code: 0 });
    walk(r);
    expect(r.held()).toEqual([]);

    expect(r.world.chat('/ra start')).toBe(true); // sent on, and told why nothing will happen
    expect(said(r, RYNTH_COPY.thread)).toBe(2);
    expect(r.ask(USE, words(CHEST))).toEqual({ status: REFUSED, code: 0 });

    // A teleport inside the same Thread is no new entry.
    r.state.teleporting = true;
    r.state.zone = 'unknown';
    r.run(100);
    r.state.teleporting = false;
    r.state.zone = 'inside';
    r.run(100);
    expect(commands(r)).toEqual(['/ra stop', '/ra start']);
    expect(said(r, RYNTH_COPY.thread)).toBe(2);

    r.state.zone = 'outside';
    r.run(100);
    expect(r.ask(USE, words(CHEST))).toEqual({ status: REFUSED, code: 0 }); // still off
    walk(r);
    expect(r.held()).toEqual([]);
    expect(r.world.chat('/ra start')).toBe(true);
    expect(said(r, RYNTH_COPY.thread)).toBe(2);
    expect(r.ask(USE, words(CHEST))).toEqual({ status: ACCEPTED, code: 0 });

    r.state.zone = 'inside'; // the next Thread
    r.run(100);
    expect(commands(r).filter((c) => c === '/ra stop')).toHaveLength(2);
    expect(said(r, RYNTH_COPY.thread)).toBe(3);
  });

  it('sends no /ra stop to a Rynth that has no /ra', () => {
    const r = rynthWorldRig();
    r.login();
    r.open();
    r.rynth.ack({ commandPrefixes: ['/bot'] });
    r.runtime.bindWorld(r.world);
    r.enterWorld();
    r.state.zone = 'inside';
    r.run(100);
    expect(commands(r)).toEqual([]);
    expect(said(r, RYNTH_COPY.thread)).toBe(1);
  });

  it('says once that the server has not answered after ten seconds, and only with a link', () => {
    const r = rynthWorldRig();
    r.runtime.bindWorld(r.world);
    r.state.inWorld = true;
    r.state.zone = 'unknown';
    r.run(12_000);
    expect(r.chat).toEqual([]);
    r.state.inWorld = false;
    r.start();
    r.chat.length = 0;
    r.state.zone = 'unknown';
    r.run(9000);
    expect(r.chat).toEqual([]);
    r.run(3000);
    expect(r.lines()).toEqual([RYNTH_COPY.zoneSlow]);
  });
});

describe('nothing of Rynth\'s stays applied', () => {
  it.each([
    ['the link is lost', (r: RynthWorldRig) => { r.rynth.close(); }],
    ['a teleport', (r: RynthWorldRig) => { r.state.teleporting = true; r.frame(); }],
    ['a death', (r: RynthWorldRig) => { r.state.dead = true; r.frame(); }],
    ['a logout', (r: RynthWorldRig) => { r.state.inWorld = false; r.world.worldEnded(); }],
    ['a Thread', (r: RynthWorldRig) => { r.state.zone = 'inside'; r.frame(); }],
  ])('after %s: keys up, autorun off, and no swing waiting on a stance change', (_what, end) => {
    const r = rynthWorldRig();
    r.start();
    r.setStance(CombatMode.NonCombat);
    expect(r.ask(MELEE, attackPayload(RAT))).toEqual({ status: ACCEPTED, code: 0 });
    r.rynth.key(0x6500000d, true, true);
    r.rynth.autorun(true);
    r.frame();
    expect(r.held()).toEqual(['KeyD']);
    expect(r.camera.autoRun).toBe(true);
    end(r);
    expect(r.held()).toEqual([]);
    expect(r.camera.autoRun).toBe(false);
    r.run(3000);
    expect(r.held()).toEqual([]);
    expect(swings(r)).toEqual([]);
  });

  it('a lost link also cancels a jump being charged', () => {
    const r = rynthWorldRig();
    r.start();
    r.rynth.jump(0.5, 0, 6, 4);
    r.run(300); // the body is seen at rest before Space goes down
    expect(r.held()).toContain('Space');
    expect(r.calls.some((c) => c[0] === 'jumpState')).toBe(true);
    r.setCharging(true);
    r.run(100);
    r.rynth.close();
    expect(r.calls.filter((c) => c[0] === 'cancelJumpCharge').length).toBeGreaterThan(0);
    expect(r.held()).toEqual([]);
  });

  it('the player\'s own key stays with the player, and Rynth yields to it', () => {
    const r = rynthWorldRig();
    r.start();
    walk(r);
    r.camera.handleKeyDown('KeyA');
    r.frame();
    expect(r.held()).toEqual(['KeyA']);
    r.rynth.close();
    expect(r.held()).toEqual(['KeyA']);
  });

  it('logout and re-entry on the same link: the pose is said again and the Thread hold is over', () => {
    const r = rynthWorldRig();
    r.start();
    r.state.zone = 'inside';
    r.run(100);
    // Logged out of the Thread and in again before any frame runs.
    r.state.inWorld = false;
    r.world.worldEnded();
    r.state.zone = 'outside';
    r.login();
    const poses = r.rynth.received.filter((f) => f.type === POSE).length;
    r.enterWorld();
    r.frame();
    expect(r.rynth.received.filter((f) => f.type === POSE).length).toBe(poses + 1);
    expect(r.ask(USE, words(CHEST))).toEqual({ status: ACCEPTED, code: 0 });
  });
});

describe('the pose, the turn and the selection', () => {
  it('a FACE turns at once and reports the pose without waiting', () => {
    const r = rynthWorldRig();
    r.start();
    const poses = (): number => r.rynth.received.filter((f) => f.type === POSE).length;
    const before = poses();
    const yaw = r.camera.playerYaw;
    r.rynth.face(90);
    expect(r.camera.playerYaw).not.toBe(yaw);
    expect(poses()).toBe(before + 1);
  });

  it('selects and clears for Rynth without telling it back, and tells it the player\'s own', () => {
    const r = rynthWorldRig();
    r.start();
    const selections = (): Array<number | undefined> => r.rynth.received.filter((f) => f.type === SELECTION).map((f) => f.id);
    r.rynth.select(0); // nothing selected: nothing to clear
    r.rynth.select(RAT);
    r.frame();
    r.rynth.select(0);
    r.frame();
    expect(r.calls.filter((c) => c[0] === 'select' || c[0] === 'clearSelection')).toEqual([['select', RAT], ['clearSelection']]);
    expect(selections()).toEqual([]);
    r.state.selected = BAT;
    r.frame();
    expect(selections()).toEqual([BAT]);
  });

  it.each([
    ['a teleport', (r: RynthWorldRig) => { r.state.teleporting = true; }],
    ['a Thread', (r: RynthWorldRig) => { r.state.zone = 'inside'; }],
    ['character select', (r: RynthWorldRig) => { r.state.inWorld = false; }],
  ])('does not select through a gate closed by %s', (_what, close) => {
    const r = rynthWorldRig();
    r.start();
    close(r);
    r.frame();
    r.rynth.select(RAT);
    r.frame();
    expect(r.calls.filter((c) => c[0] === 'select')).toEqual([]);
    expect(r.state.selected).toBe(0);
  });
});

describe('a server confirmation', () => {
  const answer = (yes: number): Uint8Array => words(5, 0x77, yes);
  const RESPONSE = 0x0275;

  it('is answered once, as the dialog\'s own button does, and closes', () => {
    const r = rynthWorldRig();
    r.start();
    r.confirm(5, 0x77);
    expect(r.ask(RESPONSE, answer(1))).toEqual({ status: ACCEPTED, code: 0 });
    expect(r.dialogs.answers).toEqual([true]);
    expect(r.dialogs.plate).toBeNull();
    expect(r.ask(RESPONSE, answer(1))).toEqual({ status: REFUSED, code: 0 });
    expect(r.dialogs.answers).toEqual([true]);
  });

  it.each([
    ['another dialog has replaced it', (r: RynthWorldRig) => { r.dialogs.plate = {}; }],
    ['it was closed', (r: RynthWorldRig) => { r.dialogs.plate = null; }],
    ['the server or the player ended it', (r: RynthWorldRig) => { r.world.confirmationClosed(); }],
  ])('cannot be answered once %s', (_what, gone) => {
    const r = rynthWorldRig();
    r.start();
    r.confirm(5, 0x77);
    gone(r);
    const plate = r.dialogs.plate;
    expect(r.ask(RESPONSE, answer(0))).toEqual({ status: REFUSED, code: 0 });
    expect(r.dialogs.answers).toEqual([]);
    expect(r.dialogs.plate).toBe(plate); // the other dialog is left alone
  });
});

describe('PRINT is shown as text and nothing else', () => {
  it('keeps markup as it is, drops control characters and cuts a very long line', () => {
    const r = rynthWorldRig();
    r.start();
    r.chat.length = 0;
    r.rynth.print(999, '<img src=x onerror=alert(1)> <Tell:IIDString:1:Bob>Bob<\\Tell> /ra stop');
    expect(r.chat[0]).toEqual({
      text: '[Rynth] <img src=x onerror=alert(1)> <Tell:IIDString:1:Bob>Bob<\\Tell> /ra stop',
      color: chatColorFor(ChatMessageType.Broadcast), type: ChatMessageType.Broadcast, sender: PLAIN_SENDER,
    });
    expect(commands(r)).toEqual([]);
    expect(r.sent).toEqual([]);
    r.rynth.print(0x1a, 'a\u0000b\u0007c\u001b[31md\u007f\u0085e\r\nf\tg\u2028h');
    expect(r.lines().slice(1)).toEqual(['[Rynth] abc[31mde', '[Rynth] f g', '[Rynth] h']);
    expect(r.chat[1].type).toBe(ChatMessageType.Broadcast);
    r.rynth.print(ChatMessageType.Broadcast, 'x'.repeat(100_000));
    expect(r.chat[4].text).toBe(`[Rynth] ${'x'.repeat(PRINT_MAX)}`);
    expect(PRINT_MAX).toBe(2000);
    r.rynth.print(0, '\u0001\u0002');
    expect(r.chat).toHaveLength(5);
  });

  it('on the real chat panel a PRINT line makes no coordinate link, where a system line does', async () => {
    const H = await mountGameUI();
    try {
      H.ui.chatMessages = H.win.document.createElement('div');
      H.win.document.body.appendChild(H.ui.chatMessages);
      const links: unknown[] = [];
      const render = H.ui.renderChatText.bind(H.ui);
      H.ui.renderChatText = (...args: unknown[]) => { links.push(args[5]); return render(...args); };
      const line = 'Found it at 12.3N, 45.6E';
      H.ui.addSystemMessage(line, '#fff', ChatMessageType.System, 0, null, null, null);
      expect(links.some((l) => Array.isArray(l) && l.length > 0)).toBe(true);
      links.length = 0;
      H.ui.addSystemMessage(line, '#fff', ChatMessageType.System, 0, null, null, PLAIN_SENDER);
      expect(links.length).toBeGreaterThan(0);
      expect(links.every((l) => !l)).toBe(true);
    } finally {
      H.teardown();
    }
  });

  it('the real client\'s confirmation dialog is told apart from the next one', async () => {
    const H = await mountGameUI();
    try {
      expect(H.ui.confirmationPlate).toBeNull();
      H.ui.showConfirmationDialog('one', () => {});
      const first = H.ui.confirmationPlate;
      expect(first).not.toBeNull();
      H.ui.showConfirmationDialog('two', () => {});
      expect(H.ui.confirmationPlate).not.toBe(first);
      H.ui.hideConfirmationDialog();
      expect(H.ui.confirmationPlate).toBeNull();
    } finally {
      H.teardown();
    }
  });
});

describe('Rynth\'s cancel stops what has not been sent, and only that (real attack classes)', () => {
  const attacked = (): RynthWorldRig => { const r = rynthWorldRig(); r.start(); return r; };

  it('while the bar charges: no swing, and the next attack swings', () => {
    const r = attacked();
    expect(r.ask(MELEE, attackPayload(RAT))).toEqual({ status: ACCEPTED, code: 0 });
    r.run(100);
    expect(r.ask(CANCEL, NONE)).toEqual({ status: ACCEPTED, code: 0 });
    r.run(2000);
    expect(swings(r)).toEqual([]);
    expect(r.ask(MELEE, attackPayload(RAT))).toEqual({ status: ACCEPTED, code: 0 });
    r.run(2000);
    expect(swings(r)).toEqual([RAT]);
  });

  it('after a stance change from peace: the delayed swing does not go out, and the next attack swings', () => {
    const r = attacked();
    r.setStance(CombatMode.NonCombat);
    expect(r.ask(MELEE, attackPayload(RAT))).toEqual({ status: ACCEPTED, code: 0 });
    expect(r.ask(CANCEL, NONE)).toEqual({ status: ACCEPTED, code: 0 });
    expect(r.hostAttack.pending()).toBe(false);
    r.run(2000);
    expect(swings(r)).toEqual([]);
    r.setStance(CombatMode.NonCombat);
    expect(r.ask(MELEE, attackPayload(RAT))).toEqual({ status: ACCEPTED, code: 0 });
    r.run(3000);
    expect(swings(r)).toEqual([RAT]);
  });

  it('with a swing out: the next target is swung at when that swing is answered, with no second ask', () => {
    const r = attacked();
    expect(r.ask(MELEE, attackPayload(RAT))).toEqual({ status: ACCEPTED, code: 0 });
    r.run(2000);
    expect(swings(r)).toEqual([RAT]);
    r.attack.handleCommenceAttack();
    expect(r.ask(CANCEL, NONE)).toEqual({ status: ACCEPTED, code: 0 });
    expect(r.ask(MELEE, attackPayload(BAT))).toEqual({ status: ACCEPTED, code: 0 });
    r.run(100); // still charging
    r.attack.handleAttackDone(0); // the first swing's answer, late
    r.run(2000);
    expect(swings(r)).toEqual([RAT, BAT]);
  });

  it('the host attack\'s own cancel: a scheduled swing does nothing and is no longer pending', () => {
    const scheduled: Array<() => void> = [];
    const done: number[] = [];
    let t = 0;
    const h = createHostAttack({
      inAttackStance: () => false, autoEnterPlan: () => ({ sendAttack: true, mode: CombatMode.Melee }), changeCombatMode: () => {},
      swing: (g) => done.push(g), requestPending: () => false, now: () => t, schedule: (fn) => { scheduled.push(fn); },
    });
    h.attack(RAT, 1, 'medium');
    expect(h.pending()).toBe(true);
    h.cancel();
    expect(h.pending()).toBe(false);
    scheduled[0]();
    expect(done).toEqual([]);
    h.attack(BAT, 1, 'medium');
    t += 1000;
    scheduled[1]();
    expect(done).toEqual([BAT]);
  });
});

const QUERY_HEALTH = 0x01bf;
const USE_WITH_TARGET = 0x0035;
const CAST_TARGETED = 0x004a;
const KIT = 0x80009999;
const SERVER_TEXT = 0xf7e0;
const count = (r: RynthWorldRig, type: number): number => r.sent.filter((t) => t === type).length;
const ownActions = (r: RynthWorldRig): Array<number | undefined> => r.rynth.received.filter((f) => f.type === OWN_ACTION).map((f) => f.id);
const started = (): RynthWorldRig => { const r = rynthWorldRig(); r.start(); return r; };

describe('a selection made for Rynth leaves the player\'s armed use alone', () => {
  const armed = (): RynthWorldRig => { const r = started(); r.state.armed = KIT; return r; };
  const untouched = (r: RynthWorldRig, selected: number): void => {
    expect(r.state.selected).toBe(selected);
    expect(r.state.armed).toBe(KIT);
    expect(r.sent).not.toContain(USE_WITH_TARGET);
  };

  it('SELECT', () => {
    const r = armed();
    r.rynth.select(RAT);
    r.frame();
    untouched(r, RAT);
  });

  it('the swing of an attack', () => {
    const r = armed();
    expect(r.ask(MELEE, attackPayload(RAT))).toEqual({ status: ACCEPTED, code: 0 });
    untouched(r, RAT);
  });

  it('the swing a second later, from peace', () => {
    const r = armed();
    r.setStance(CombatMode.NonCombat);
    expect(r.ask(MELEE, attackPayload(RAT))).toEqual({ status: ACCEPTED, code: 0 });
    expect(r.state.selected).toBe(0);
    r.run(1100);
    untouched(r, RAT);
  });

  it('a targeted cast', () => {
    const r = armed();
    r.setStance(CombatMode.Magic);
    r.ask(CAST_TARGETED, words(BAT, 1));
    expect(r.calls.filter((c) => c[0] === 'cast')).toEqual([['cast', 1, BAT]]);
    untouched(r, BAT);
  });

  it('with no link the agent host\'s selection spends it, as the player\'s own pick does', () => {
    const r = rynthWorldRig();
    r.state.armed = KIT;
    r.selection.host(RAT);
    expect(r.state.armed).toBe(0);
    expect(r.sent).toContain(USE_WITH_TARGET);
  });
});

describe('a release stops the attack that was Rynth\'s', () => {
  const swingOut = (stance = CombatMode.Melee): RynthWorldRig => {
    const r = started();
    r.setStance(stance);
    expect(r.ask(MELEE, attackPayload(RAT))).toEqual({ status: ACCEPTED, code: 0 });
    r.run(3000);
    expect(swings(r)).toEqual([RAT]);
    expect(r.attack.repeatAttacking).toBe(true);
    return r;
  };

  it('a lost link, after the delayed swing from peace: CancelAttack, and no repeat', () => {
    const r = swingOut(CombatMode.NonCombat);
    r.runtime.close();
    expect(count(r, CANCEL)).toBe(1);
    expect(r.attack.repeatAttacking).toBe(false);
    r.attack.handleAttackDone(0);
    r.run(2000);
    expect(swings(r)).toEqual([RAT]);
  });

  it('a bar still charging is dropped', () => {
    const r = started();
    expect(r.ask(MELEE, attackPayload(RAT))).toEqual({ status: ACCEPTED, code: 0 });
    r.run(100);
    r.runtime.close();
    r.run(2000);
    expect(swings(r)).toEqual([]);
    expect(count(r, CANCEL)).toBe(1);
  });

  it('a Thread: the CancelAttack is not told to Rynth as the player\'s, and a second release sends no other', () => {
    const r = swingOut();
    r.state.zone = 'inside';
    r.frame();
    expect(count(r, CANCEL)).toBe(1);
    expect(ownActions(r)).not.toContain(CANCEL);
    r.runtime.close();
    r.world.worldEnded();
    expect(count(r, CANCEL)).toBe(1);
  });

  it('not after the player has attacked by hand', () => {
    const r = swingOut();
    r.pressAttack(RAT);
    r.releaseAttack();
    r.runtime.close();
    expect(count(r, CANCEL)).toBe(0);
    expect(r.attack.repeatAttacking).toBe(true);
  });

  it('not a swing made with no link, when a link later opens and closes', () => {
    const r = rynthWorldRig();
    r.runtime.bindWorld(r.world);
    r.state.selected = RAT;
    r.hostAttack.attack(RAT, 0.8, 'medium');
    r.login();
    r.open();
    r.rynth.ack();
    r.runtime.close();
    expect(count(r, CANCEL)).toBe(0);
  });

  it('an attack key the player is holding stays held', () => {
    const r = swingOut();
    r.attack.setRequestedAttackHeight('medium'); // held, with no word to Rynth's world
    r.runtime.close();
    expect(r.attack.attackRequestInProgress).toBe(true);
  });

  it('Rynth\'s own cancel leaves a held key too, and its release swings', () => {
    const r = started();
    r.pressAttack(RAT);
    expect(r.ask(CANCEL, NONE)).toEqual({ status: ACCEPTED, code: 0 });
    expect(r.attack.attackRequestInProgress).toBe(true);
    r.releaseAttack();
    r.run(3000);
    expect(swings(r)).toEqual([RAT]);
  });
});

describe('the player\'s target bar after Rynth asks about another creature', () => {
  const selecting = (selected: number, asked: number): RynthWorldRig => {
    const r = started();
    r.state.selected = selected;
    r.state.healthQueried = asked;
    return r;
  };

  it.each([
    ['another creature', RAT, RAT, BAT, [BAT, RAT]],
    ['none (0)', RAT, RAT, 0, [0, RAT]],
    ['the selected one: no second query', RAT, RAT, RAT, [RAT]],
    ['with nothing selected: nothing more', 0, 0, BAT, [BAT]],
    ['with a chest selected, which the client asked nothing about', CHEST, 0, BAT, [BAT]],
    ['with a selection the client has not asked about yet', RAT, BAT, CHEST, [CHEST]],
  ])('%s', (_what, selected, clientAsked, asked, wire) => {
    const r = selecting(selected, clientAsked);
    expect(r.ask(QUERY_HEALTH, words(asked))).toEqual({ status: ACCEPTED, code: 0 });
    expect(r.healthAsked).toEqual(wire);
    expect(ownActions(r)).toEqual([]);
  });

  it('nothing is sent for a query that was refused', () => {
    const r = selecting(RAT, RAT);
    r.state.teleporting = true;
    r.frame();
    expect(r.ask(QUERY_HEALTH, words(BAT))?.status).not.toBe(ACCEPTED);
    expect(r.healthAsked).toEqual([]);
  });
});

describe('the next game session and the next world', () => {
  it('a disconnect holds what follows back, and a second account closes the link with nothing of it sent', () => {
    const r = started();
    const before = r.rynth.received.length;
    (r.connection as unknown as { emit(e: { type: string }): void }).emit({ type: 'disconnected' });
    r.arrive(serializeDirectMessage(SERVER_TEXT as GameMessageOpcode, words(0)));
    r.login('bravo');
    expect(r.rynth.received.slice(before).filter((f) => f.type === SERVER_MESSAGE)).toEqual([]);
    expect(r.runtime.state).toBe('idle');
  });

  it('a dialog open when the world ended cannot be answered in the next one', () => {
    const r = started();
    r.confirm(5, 0x77);
    r.world.worldEnded();
    r.frame();
    expect(r.ask(0x0275, words(5, 0x77, 1))).toEqual({ status: REFUSED, code: 0 });
    expect(r.dialogs.answers).toEqual([]);
  });

  it('a fault in the world is logged by its name only', () => {
    const r = started();
    r.state.chatThrows = true;
    r.rynth.print(ChatMessageType.Tell, 'x');
    expect(r.logs).toContain('rynthlink: the world threw: TypeError');
    expect(r.logs.join('\n')).not.toContain('secret game text');
  });
});

describe('Auto Target after a mode change leaves the armed use alone while linked', () => {
  const CHANGE_MODE = 0x0053;
  const peaceAndArmed = (r: RynthWorldRig): void => {
    r.setStance(CombatMode.NonCombat);
    r.state.armed = KIT;
    r.state.autoTarget = true;
  };

  it.each([
    ['the nearest compass item', (r: RynthWorldRig) => { r.state.compass = BAT; }],
    ['the last attacker', (r: RynthWorldRig) => { r.state.lastAttacker = BAT; }],
  ])('Rynth goes to melee and Auto Target picks %s', (_what, pick) => {
    const r = started();
    peaceAndArmed(r);
    pick(r);
    expect(r.ask(CHANGE_MODE, words(CombatMode.Melee))).toEqual({ status: ACCEPTED, code: 0 });
    expect(r.state.selected).toBe(BAT);
    expect(r.state.armed).toBe(KIT);
    expect(r.sent).not.toContain(USE_WITH_TARGET);
  });

  it.each([
    ['the nearest compass item', (r: RynthWorldRig) => { r.state.compass = BAT; }],
    ['the last attacker', (r: RynthWorldRig) => { r.state.lastAttacker = BAT; }],
  ])('with no link Auto Target picking %s spends it, as before', (_what, pick) => {
    const r = rynthWorldRig();
    r.state.armed = KIT;
    r.state.autoTarget = true;
    pick(r);
    r.attack.onCombatModeSet();
    expect(r.state.armed).toBe(0);
    expect(r.sent).toContain(USE_WITH_TARGET);
  });
});

describe('a held attack key is the player\'s attack', () => {
  const heldOnRat = (): RynthWorldRig => { const r = started(); r.pressAttack(RAT); return r; };

  it('Rynth\'s attack is answered busy, and the player\'s swing and its repeat go on after the link drops', () => {
    const r = heldOnRat();
    expect(r.ask(MELEE, attackPayload(BAT))?.status).toBe(BUSY);
    expect(r.state.selected).toBe(RAT);
    expect(r.attack.attackRequestInProgress).toBe(true);
    r.releaseAttack();
    r.run(3000);
    expect(swings(r)).toEqual([RAT]);
    r.runtime.close();
    expect(count(r, CANCEL)).toBe(0);
    expect(r.attack.repeatAttacking).toBe(true);
  });

  it('the same target Rynth already swung at is busy too, not accepted', () => {
    const r = started();
    expect(r.ask(MELEE, attackPayload(RAT))?.status).toBe(ACCEPTED);
    r.run(3000);
    r.pressAttack(RAT);
    r.frame();
    expect(r.ask(MELEE, attackPayload(RAT))?.status).toBe(BUSY);
  });

  it('a key pressed before the delayed swing from peace: the swing does not take the player\'s charge', () => {
    const r = started();
    r.setStance(CombatMode.NonCombat);
    expect(r.ask(MELEE, attackPayload(BAT))?.status).toBe(ACCEPTED);
    r.pressAttack(RAT);
    r.run(1100);
    expect(r.state.selected).toBe(RAT);
    expect(r.attack.attackRequestInProgress).toBe(true);
    r.releaseAttack();
    r.run(3000);
    // Held past the slider, the client sends the release twice (its own retail rule); all of it is the player's.
    expect(new Set(swings(r))).toEqual(new Set([RAT]));
    r.runtime.close();
    expect(count(r, CANCEL)).toBe(0);
  });

  it('with no link the delayed swing goes out as before (Auto Fight)', () => {
    const r = rynthWorldRig();
    r.setStance(CombatMode.NonCombat);
    r.hostAttack.attack(BAT, 0.8, 'medium');
    r.pressAttack(RAT);
    r.run(1100);
    expect(r.state.selected).toBe(BAT);
    expect(r.attack.attackRequestInProgress).toBe(false);
  });
});

describe('an attack request left with no key held is dropped while linked', () => {
  /** The player holds an attack on the rat, and the release never comes. */
  const stranded: Array<[string, (r: RynthWorldRig) => void]> = [
    ['the window loses focus with the key held', (r) => { r.pressAttack(RAT); r.run(100); r.focus.window.dispatchEvent(new Event('blur')); }],
    ['the page is hidden with the key held', (r) => {
      r.pressAttack(RAT); r.run(100);
      r.focus.document.visibilityState = 'hidden';
      r.focus.document.dispatchEvent(new Event('visibilitychange'));
    }],
    ['the attack button is let go off the button', (r) => { r.pressAttackButton(RAT); r.run(100); r.mouseUp(false); }],
  ];

  it.each(stranded)('%s: the abandoned charge never swings, and Rynth\'s attack then swings once', (_how, strand) => {
    const r = started();
    strand(r);
    expect(r.attack.attackRequestInProgress).toBe(false);
    r.run(3000);
    expect(swings(r)).toEqual([]);
    expect(r.ask(MELEE, attackPayload(BAT))).toEqual({ status: ACCEPTED, code: 0 });
    r.run(3000);
    expect(swings(r)).toEqual([BAT]);
  });

  it.each(stranded)('%s with no link: nothing is abandoned', (_how, strand) => {
    const r = rynthWorldRig();
    strand(r);
    expect(r.attack.attackRequestInProgress).toBe(true);
  });

  it('the button let go on the button swings, as before', () => {
    const r = started();
    r.pressAttackButton(RAT);
    r.run(100);
    r.mouseUp(true);
    r.run(3000);
    expect(swings(r)).toEqual([RAT]);
  });

  it('a key held and let go with the window in focus swings, as before', () => {
    const r = started();
    r.pressAttack(RAT);
    r.run(100);
    r.releaseAttack();
    r.run(3000);
    expect(swings(r)).toEqual([RAT]);
  });

  it.each([
    ['the link is accepted', (r: RynthWorldRig) => { r.runtime.bindWorld(r.world); r.login(); r.open(); r.rynth.ack(); }],
    ['the world is bound to a link already accepted', (r: RynthWorldRig) => { r.login(); r.open(); r.rynth.ack(); r.runtime.bindWorld(r.world); }],
  ])('a request stranded before %s is dropped then', (_when, link) => {
    const r = rynthWorldRig();
    r.pressAttack(RAT);
    link(r);
    expect(r.attack.attackRequestInProgress).toBe(false);
    r.run(3000);
    expect(swings(r)).toEqual([]);
  });

  it('abandonHeld leaves a bar that builds by itself', () => {
    const r = started();
    r.pressAttack(RAT);
    r.attack.currentBuildIsAutomatic = true; // no client path reaches this with a request held: the method's own rule
    r.attack.abandonHeld();
    expect(r.attack.attackRequestInProgress).toBe(false);
    expect(r.attack.buildInProgress).toBe(true);
  });

  it('a repeat the server is running is kept', () => {
    const r = started();
    r.pressAttack(RAT);
    r.releaseAttack();
    r.run(3000);
    r.attack.handleAttackDone(0); // the server repeats: the next bar builds by itself
    r.run(100);
    r.focus.window.dispatchEvent(new Event('blur'));
    expect(r.attack.buildInProgress).toBe(true);
    expect(r.attack.repeatAttacking).toBe(true);
    r.pressAttack(RAT);
    r.focus.window.dispatchEvent(new Event('blur'));
    expect(r.attack.repeatAttacking).toBe(true);
    expect(count(r, CANCEL)).toBe(0);
  });
});
