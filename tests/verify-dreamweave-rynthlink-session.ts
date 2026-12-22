/**
 * RynthLink session: HELLO, HELLO_ACK, what is kept before a link, the limits, and when the link closes.
 * The clock is injected; the other end is tests/_harness/fakeRynth.ts.
 */
import { describe, expect, it } from 'vitest';
import type { RynthFrame } from '../packages/renderer/src/dreamweave/rynthlink/contracts.js';
import { accountFromCharacterList, LinkSession, type CloseReason, type LinkState } from '../packages/renderer/src/dreamweave/rynthlink/session.js';
import { FakeRynth } from './_harness/fakeRynth.js';

const TOKEN = 'REDACTED';
const KIB = 1024;
const MIB = 1024 * 1024;
const CHARLIST = 0xf658;
const SERVER_NAME = 0xf7e1;
const DDD = 0xf7e5;

/** A server message: opcode first, padded to `size`. */
function msg(opcode: number, size = 4): Uint8Array {
  const b = new Uint8Array(size);
  new DataView(b.buffer).setUint32(0, opcode, true);
  return b;
}

/**
 * A CharacterList as the server writes it (ACE GameMessageCharacterList): opcode, 0, count, per character
 * id / string / delete time, 0, slot count, account string, turbine chat flag, expansion flag. A string is a
 * u16 length, the bytes, then zeros up to a multiple of 4.
 */
function charList(account: string, names: string[] = ['Ann', '+Bo']): Uint8Array {
  const out: number[] = [];
  const u32 = (n: number): void => { out.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff); };
  const str = (t: string): void => {
    out.push(t.length & 0xff, t.length >> 8);
    for (let i = 0; i < t.length; i++) out.push(t.charCodeAt(i));
    for (let i = 2 + t.length; i % 4 !== 0; i++) out.push(0);
  };
  u32(CHARLIST); u32(0); u32(names.length);
  names.forEach((n, i) => { u32(0x50000001 + i); str(n); u32(0); });
  u32(0); u32(11); str(account); u32(1); u32(1);
  return Uint8Array.from(out);
}
const LIST = charList('alpha').length;

function rig() {
  let at = 1000;
  const states: Array<[LinkState, CloseReason | null]> = [];
  const frames: RynthFrame[] = [];
  const logs: string[] = [];
  const hooks: { onState: ((s: LinkState, why: CloseReason | null) => void) | null } = { onState: null };
  const s = new LinkSession({
    now: () => at,
    client: 'Client 1',
    capabilities: ['move', 'own_actions'],
    accountOf: accountFromCharacterList,
    onFrame: (f) => frames.push(f),
    onState: (st, why) => { states.push([st, why]); hooks.onState?.(st, why); },
    log: (l) => logs.push(l),
  });
  const host = new FakeRynth();
  return {
    s, host, states, frames, logs, hooks,
    advance(ms: number) { at += ms; },
    /** The character list of `account` arrives. */
    login(account = 'alpha') { s.serverMessage(charList(account)); },
    open(h: FakeRynth = host) { s.open(h.transport, TOKEN); },
    link() { this.login(); s.open(host.transport, TOKEN); host.ack(); },
    /** A fresh connection from the same client, linked. */
    relink() { const h = new FakeRynth(); s.open(h.transport, TOKEN); h.ack(); return h; },
    last(): [LinkState, CloseReason | null] | undefined { return states[states.length - 1]; },
  };
}

describe('what a connector asks', () => {
  it('late: once the world was entered, until the next list', () => {
    const r = rig();
    expect(r.s.late).toBe(false);
    r.login();
    r.s.enteredWorld();
    expect(r.s.late).toBe(true);
    r.login();
    expect(r.s.late).toBe(false);
  });

  it('late: past what is kept', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(1, 256 * KIB));
    expect(r.s.late).toBe(true);
  });

  it('accountKnown: from a readable list until the game connection ends', () => {
    const r = rig();
    expect(r.s.accountKnown).toBe(false);
    r.login();
    expect(r.s.accountKnown).toBe(true);
    r.s.sessionEnded();
    expect(r.s.accountKnown).toBe(false);
    r.login();
    expect(r.s.accountKnown).toBe(true);
  });
});

describe('the account in a CharacterList', () => {
  it('is read from the real layout, also out of a larger buffer', () => {
    const list = charList('Some Account', ['Ann', 'Bobby', '+Cy']);
    expect(accountFromCharacterList(list)).toBe('Some Account');
    const wide = new Uint8Array(list.length + 6).fill(0xee);
    wide.set(list, 3);
    expect(accountFromCharacterList(wide.subarray(3, 3 + list.length))).toBe('Some Account');
  });

  it('is null when it cannot be read or is empty', () => {
    expect(accountFromCharacterList(charList('alpha').subarray(0, 20))).toBeNull();
    expect(accountFromCharacterList(msg(CHARLIST))).toBeNull();
    expect(accountFromCharacterList(charList(''))).toBeNull();
  });
});

describe('HELLO and HELLO_ACK', () => {
  it('HELLO waits for the account', () => {
    const r = rig();
    expect(r.s.state).toBe('idle');
    r.open();
    expect(r.s.state).toBe('waiting');
    r.host.ack();
    r.s.serverMessage(msg(1));
    expect(r.s.state).toBe('waiting');
    expect(r.host.received).toEqual([]);
    r.login();
    expect(r.s.state).toBe('handshake');
    expect(r.host.types()).toEqual([0x01]);
    expect(r.host.received[0].json).toEqual({ protocol: 1, token: TOKEN, client: 'Client 1', account: 'alpha', capabilities: ['move', 'own_actions'] });
    expect(r.states).toEqual([['waiting', null], ['handshake', null]]);
    r.host.ack();
    expect(r.host.opcodes()).toEqual([1, CHARLIST]);
  });

  it('with the account known, HELLO goes out on open', () => {
    const r = rig();
    r.login();
    r.open();
    expect(r.s.state).toBe('handshake');
    expect(r.host.types()).toEqual([0x01]);
  });

  it('sends the latest server time, then the held messages in order, then live traffic', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(1));
    r.s.serverTime(10);
    r.open();
    r.s.serverMessage(msg(2));
    r.s.serverTime(20);
    r.s.serverMessage(msg(3));
    // A message that arrives while the link is being announced still follows the held ones.
    r.hooks.onState = (st) => { if (st === 'linked') r.s.serverMessage(msg(4)); };
    r.host.ack();
    r.s.serverMessage(msg(5));
    r.s.serverTime(30);
    expect(r.host.types()).toEqual([0x01, 0x04, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x04]);
    expect(r.host.received[1].time).toBe(20);
    expect(r.host.opcodes()).toEqual([CHARLIST, 1, 2, 3, 4, 5]);
    expect(r.host.received[8].time).toBe(30);
    expect(r.last()).toEqual(['linked', null]);
  });

  it('keeps its own copy of a held message', () => {
    const r = rig();
    const b = msg(7);
    r.login();
    r.s.serverMessage(b);
    b[0] = 0;
    r.open();
    r.host.ack();
    expect(r.host.opcodes()).toEqual([CHARLIST, 7]);
  });

  it('takes prefixes and features from HELLO_ACK, and drops them on close', () => {
    const r = rig();
    expect(r.s.commandPrefixes).toEqual([]);
    expect(r.s.tracksResults).toBe(false);
    r.link();
    expect(r.s.commandPrefixes).toEqual(['/ra', '/rynth']);
    expect(r.s.tracksResults).toBe(true);
    r.s.close();
    expect(r.s.commandPrefixes).toEqual([]);
    expect(r.s.tracksResults).toBe(false);
    expect(r.last()).toEqual(['idle', 'local']);
    expect(r.host.closed).toBe(true);
    const h = new FakeRynth();
    r.s.open(h.transport, TOKEN);
    h.ack({ features: [] });
    expect(r.s.state).toBe('linked');
    expect(r.s.tracksResults).toBe(false);
  });

  it('a protocol other than 1 closes', () => {
    const r = rig();
    r.login();
    r.open();
    r.host.ack({ protocol: 2 });
    expect(r.s.state).toBe('idle');
    expect(r.last()).toEqual(['idle', 'protocol']);
    expect(r.host.closed).toBe(true);
    expect(r.host.types()).toEqual([0x01]);
  });

  it('a HELLO_ACK that is not the documented JSON closes', () => {
    const r = rig();
    r.login();
    r.open();
    r.host.ack('not json');
    expect(r.last()).toEqual(['idle', 'bad-ack']);
    expect(r.host.closed).toBe(true);
  });

  it('ignores frames before HELLO_ACK and passes on those after it', () => {
    const r = rig();
    r.login();
    r.open();
    r.host.stop();
    r.host.frame(0x93);
    expect(r.s.state).toBe('handshake');
    expect(r.frames).toEqual([]);
    r.host.ack();
    r.host.print(5, 'hi');
    r.host.sendAction(0x36, Uint8Array.of(1), 4);
    r.host.frame(0x93);
    r.host.ack();
    r.host.frame(0xb0);
    expect(r.frames).toEqual([
      { kind: 'print', chatType: 5, text: 'hi' },
      { kind: 'sendAction', id: 4, type: 0x36, payload: Uint8Array.of(1) },
      { kind: 'malformed', type: 0x93, id: null },
    ]);
  });

  it('client frames go out only while linked', () => {
    const r = rig();
    const pose = { cell: 0x01020304, x: 1, y: 2, z: 3, qw: 1, qx: 0, qy: 0, qz: 0, onGround: true };
    const all = () => [
      r.s.command('/ra start'), r.s.pose(pose), r.s.selection(9), r.s.ownAction(0x36, Uint8Array.of(2)),
      r.s.actionResult(4, { status: 2, code: 3 }),
    ];
    expect(all()).toEqual([false, false, false, false, false]);
    r.login();
    r.open();
    expect(all()).toEqual([false, false, false, false, false]);
    expect(r.host.types()).toEqual([0x01]);
    r.host.ack();
    expect(all()).toEqual([true, true, true, true, true]);
    const [command, p, selection, own, result] = r.host.received.slice(2);
    expect(command).toMatchObject({ type: 0x05, text: '/ra start' });
    expect(p).toMatchObject({ type: 0x03, id: 0x01020304, floats: [1, 2, 3, 1, 0, 0, 0], onGround: 1 });
    expect(selection).toMatchObject({ type: 0x07, id: 9 });
    expect(own).toMatchObject({ type: 0x06, id: 0x36, payload: Uint8Array.of(2) });
    expect(result).toMatchObject({ type: 0x0c, id: 4, status: 2, code: 3 });
  });
});

describe('kept for the next link: 256 KiB since the character list', () => {
  it('keeps exactly 256 KiB', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(1, 128 * KIB));
    r.s.serverMessage(msg(2, 128 * KIB - LIST));
    r.open();
    r.host.ack();
    expect(r.s.state).toBe('linked');
    expect(r.host.opcodes()).toEqual([CHARLIST, 1, 2]);
  });

  it('one byte past it: late, and open closes the transport', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(1, 128 * KIB));
    r.s.serverMessage(msg(2, 128 * KIB - LIST + 1));
    r.open();
    expect(r.s.state).toBe('idle');
    expect(r.last()).toEqual(['idle', 'late']);
    expect(r.host.closed).toBe(true);
    expect(r.host.received).toEqual([]);
  });

  it('messages before the first list are kept, and a list drops what came before it', () => {
    const early = rig();
    early.s.serverMessage(msg(1));
    early.open();
    early.login();
    early.host.ack();
    expect(early.host.opcodes()).toEqual([1, CHARLIST]);
    const r = rig();
    r.s.serverMessage(msg(1));
    r.login();
    r.s.serverMessage(msg(2));
    r.open();
    r.host.ack();
    expect(r.host.opcodes()).toEqual([CHARLIST, 2]);
  });

  it('entering the world without a link is late', () => {
    const r = rig();
    r.s.enteredWorld();
    r.open();
    expect(r.last()).toEqual(['idle', 'late']);
    expect(r.host.closed).toBe(true);
  });

  it('a new CharacterList while late starts a new record and a link then works', () => {
    const r = rig();
    r.login();
    r.s.enteredWorld();
    r.s.serverMessage(msg(2));
    r.login();
    r.s.serverMessage(msg(3));
    r.open();
    r.host.ack();
    expect(r.s.state).toBe('linked');
    expect(r.host.opcodes()).toEqual([CHARLIST, 3]);
  });

  it('a CharacterList too large to keep leaves it late', () => {
    const r = rig();
    r.s.enteredWorld();
    r.s.serverMessage(msg(CHARLIST, 256 * KIB + 1));
    r.open();
    expect(r.last()).toEqual(['idle', 'late']);
  });
});

describe('while a link is being accepted', () => {
  function accepting() {
    const r = rig();
    r.login();
    r.open();
    return r;
  }

  it('holds exactly 4 MiB', () => {
    const r = accepting();
    for (let i = 1; i <= 3; i++) r.s.serverMessage(msg(i, MIB));
    r.s.serverMessage(msg(4, MIB - LIST));
    expect(r.s.state).toBe('handshake');
    r.host.ack();
    expect(r.host.opcodes()).toEqual([CHARLIST, 1, 2, 3, 4]);
  });

  it('sending just under 4 MiB into a socket that drains nothing does not close', () => {
    const r = accepting();
    for (let i = 1; i <= 3; i++) r.s.serverMessage(msg(i, MIB));
    r.s.serverMessage(msg(4, MIB - LIST - 1));
    r.s.serverTime(1);
    r.host.countBuffered = true;
    r.host.ack();
    expect(r.host.bufferedBytes).toBeGreaterThan(4 * MIB);
    expect(r.s.state).toBe('linked');
    expect(r.host.opcodes()).toEqual([CHARLIST, 1, 2, 3, 4]);
  });

  it('one byte past 4 MiB: overflow, and the next link is late', () => {
    const r = accepting();
    for (let i = 1; i <= 3; i++) r.s.serverMessage(msg(i, MIB));
    r.s.serverMessage(msg(4, MIB - LIST + 1));
    expect(r.last()).toEqual(['idle', 'overflow']);
    expect(r.host.closed).toBe(true);
    r.open(new FakeRynth());
    expect(r.last()).toEqual(['idle', 'late']);
  });

  it('holds exactly 8000 messages, and not one more', () => {
    const r = accepting();
    // The character list kept before the link counts.
    for (let i = 1; i < 8000; i++) r.s.serverMessage(msg(1));
    expect(r.s.state).toBe('handshake');
    r.s.serverMessage(msg(1));
    expect(r.last()).toEqual(['idle', 'overflow']);
  });

  it('15 s from open is allowed and more is a timeout', () => {
    const r = rig();
    r.open();
    r.advance(10_000);
    r.login();
    r.advance(5_000);
    r.s.tick();
    expect(r.s.state).toBe('handshake');
    r.advance(1);
    r.s.tick();
    expect(r.last()).toEqual(['idle', 'timeout']);
    expect(r.host.closed).toBe(true);
  });

  it('a HELLO_ACK after 15 s is a timeout even before a tick', () => {
    const r = accepting();
    r.advance(15_001);
    r.host.ack();
    expect(r.last()).toEqual(['idle', 'timeout']);
  });

  it('a timeout also ends the wait for an account, and a linked session never times out', () => {
    const waiting = rig();
    waiting.open();
    waiting.advance(15_001);
    waiting.s.tick();
    expect(waiting.last()).toEqual(['idle', 'timeout']);
    const linked = rig();
    linked.link();
    linked.advance(60_000);
    linked.s.tick();
    expect(linked.s.state).toBe('linked');
  });
});

describe('after a close', () => {
  it('a link dropped at character select and opened again gets the list again', () => {
    const r = rig();
    r.link();
    r.s.serverMessage(msg(2));
    r.host.close();
    expect(r.last()).toEqual(['idle', 'remote']);
    r.s.serverMessage(msg(3));
    const h = r.relink();
    expect(r.s.state).toBe('linked');
    expect(h.opcodes()).toEqual([CHARLIST, 2, 3]);
  });

  it('a link closed during the handshake loses nothing', () => {
    const r = rig();
    r.login();
    r.open();
    r.s.serverMessage(msg(2));
    r.host.close();
    expect(r.relink().opcodes()).toEqual([CHARLIST, 2]);
  });

  it('a link lost in the world makes the next one late', () => {
    const r = rig();
    r.link();
    r.s.enteredWorld();
    r.host.close();
    r.open(new FakeRynth());
    expect(r.last()).toEqual(['idle', 'late']);
  });

  it('a link lost back at character select gets the new list', () => {
    const r = rig();
    r.link();
    r.s.enteredWorld();
    r.login();
    r.host.close();
    r.s.serverMessage(msg(2));
    expect(r.relink().opcodes()).toEqual([CHARLIST, 2]);
  });

  it('frames and closes from an old transport are ignored', () => {
    const r = rig();
    r.link();
    const oldFrame = r.host.transport.onFrame;
    const oldClose = r.host.transport.onClose;
    r.s.close();
    const h = r.relink();
    oldFrame?.(0x92, new Uint8Array(0));
    oldClose?.('late news');
    r.host.stop();
    expect(r.s.state).toBe('linked');
    expect(r.frames).toEqual([]);
    expect(h.closed).toBe(false);
  });
});

describe('backpressure', () => {
  it('a refused send closes, and the next link at character select still gets the message', () => {
    const r = rig();
    r.link();
    r.host.failSends = true;
    r.host.bufferedBytes = 8 * MIB + 1;
    r.s.serverMessage(msg(1));
    expect(r.last()).toEqual(['idle', 'backpressure']);
    expect(r.host.closed).toBe(true);
    expect(r.relink().opcodes()).toEqual([CHARLIST, 1]);
  });

  it('a refused send in the world makes the next link late', () => {
    const r = rig();
    r.link();
    r.s.enteredWorld();
    r.host.failSends = true;
    expect(r.s.command('/ra stop')).toBe(false);
    expect(r.last()).toEqual(['idle', 'remote']);
    r.open(new FakeRynth());
    expect(r.last()).toEqual(['idle', 'late']);
  });

  it('a refused send with nothing waiting is the other side gone', () => {
    const r = rig();
    r.link();
    r.host.failSends = true;
    r.s.serverMessage(msg(1));
    expect(r.last()).toEqual(['idle', 'remote']);
    expect(r.host.closed).toBe(true);
  });

  it('8 MiB buffered is allowed and one byte more closes', () => {
    const r = rig();
    r.link();
    r.host.bufferedBytes = 8 * MIB;
    r.s.serverMessage(msg(1));
    expect(r.s.state).toBe('linked');
    r.host.bufferedBytes = 8 * MIB + 1;
    r.s.serverMessage(msg(2));
    expect(r.last()).toEqual(['idle', 'backpressure']);
  });

  it('a send refused during the flush stops it and keeps everything at character select', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(1));
    r.open();
    r.hooks.onState = (st) => { if (st === 'linked') r.host.failSends = true; };
    r.host.ack();
    expect(r.last()).toEqual(['idle', 'remote']);
    expect(r.host.types()).toEqual([0x01]);
    r.hooks.onState = null;
    expect(r.relink().opcodes()).toEqual([CHARLIST, 1]);
  });
});

describe('account and session changes', () => {
  it('another account in the first message after a session end: nothing of it reaches the old link', () => {
    const r = rig();
    r.link();
    r.s.sessionEnded();
    const before = r.host.received.length;
    r.login('beta');
    expect(r.last()).toEqual(['idle', 'account-changed']);
    expect(r.host.closed).toBe(true);
    expect(r.host.received.length).toBe(before);
    const h = r.relink();
    expect(h.received[0].json).toMatchObject({ account: 'beta' });
    expect(h.opcodes()).toEqual([CHARLIST]);
    expect(h.received[1].body).toEqual(charList('beta'));
  });

  it('a link opened while the old one is closing gets the new list once', () => {
    const r = rig();
    r.link();
    const h = new FakeRynth();
    r.hooks.onState = (_st, why) => { if (why === 'account-changed') r.open(h); };
    r.login('beta');
    h.ack();
    expect(h.received[0].json).toMatchObject({ account: 'beta' });
    expect(h.opcodes()).toEqual([CHARLIST]);
  });

  it('the account changing during the handshake drops what was held', () => {
    const r = rig();
    r.login();
    r.open();
    r.s.serverMessage(msg(1));
    r.login('beta');
    expect(r.last()).toEqual(['idle', 'account-changed']);
    expect(r.relink().opcodes()).toEqual([CHARLIST]);
  });

  it('the same account in another case keeps the link', () => {
    const r = rig();
    r.link();
    r.login('ALPHA');
    expect(r.s.state).toBe('linked');
    expect(r.host.opcodes()).toEqual([CHARLIST, CHARLIST]);
  });

  it('a list naming no readable account keeps the current one and logs once', () => {
    const r = rig();
    r.link();
    r.s.serverMessage(msg(CHARLIST));
    r.s.serverMessage(msg(CHARLIST));
    expect(r.s.state).toBe('linked');
    expect(r.logs.filter((l) => l.includes('account'))).toHaveLength(1);
    r.login('beta');
    expect(r.last()).toEqual(['idle', 'account-changed']);
  });

  it('with no transport a new account is only remembered', () => {
    const r = rig();
    r.login();
    r.login('beta');
    expect(r.states).toEqual([]);
    r.open();
    r.host.ack();
    expect(r.host.received[0].json).toMatchObject({ account: 'beta' });
    expect(r.host.opcodes()).toEqual([CHARLIST]);
  });

  it('a session end keeps a linked transport open', () => {
    const r = rig();
    r.link();
    r.s.enteredWorld();
    r.s.sessionEnded();
    expect(r.s.state).toBe('linked');
    expect(r.host.closed).toBe(false);
    r.login();
    expect(r.host.opcodes()).toEqual([CHARLIST, CHARLIST]);
  });

  it('a session end clears the late mark', () => {
    const r = rig();
    r.login();
    r.s.enteredWorld();
    r.s.sessionEnded();
    r.open();
    r.login();
    r.host.ack();
    expect(r.s.state).toBe('linked');
  });

  it('a session end clears what was held and the server time', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(1));
    r.s.serverTime(10);
    r.open();
    r.s.serverMessage(msg(2));
    r.s.sessionEnded();
    expect(r.s.state).toBe('handshake');
    r.s.serverMessage(msg(3));
    r.host.ack();
    expect(r.s.state).toBe('linked');
    // The account of the new game connection is not known yet.
    expect(r.host.types()).toEqual([0x01]);
    r.login();
    expect(r.host.types()).toEqual([0x01, 0x02, 0x02]);
    expect(r.host.opcodes()).toEqual([3, CHARLIST]);
  });

  it('never logs the token', () => {
    const r = rig();
    r.link();
    r.s.close();
    expect(r.logs.length).toBeGreaterThan(0);
    expect(r.logs.join('\n')).not.toContain(TOKEN);
  });
});

describe('between a session end and the next character list', () => {
  const pose = { cell: 1, x: 0, y: 0, z: 0, qw: 1, qx: 0, qy: 0, qz: 0, onGround: true };

  it('nothing is sent on a linked link, and the same account then gets the messages in order', () => {
    const r = rig();
    r.link();
    r.s.sessionEnded();
    const before = r.host.received.length;
    r.s.serverMessage(msg(DDD));
    r.s.serverTime(50);
    expect([
      r.s.command('/ra x'), r.s.pose(pose), r.s.selection(1), r.s.ownAction(0x36, new Uint8Array(0)), r.s.actionResult(1, { status: 0, code: 0 }),
    ]).toEqual([false, false, false, false, false]);
    expect(r.host.received.length).toBe(before);
    r.advance(2000);
    r.login();
    const after = r.host.received.slice(before);
    expect(after.map((f) => f.type)).toEqual([0x04, 0x02, 0x02]);
    expect(after[0].time).toBe(52);
    expect(r.host.opcodes()).toEqual([CHARLIST, DDD, CHARLIST]);
    expect(r.s.command('/ra x')).toBe(true);
  });

  it('a server time withheld is sent with the list when the list is the first message', () => {
    const r = rig();
    r.link();
    r.s.sessionEnded();
    const before = r.host.received.length;
    r.s.serverTime(50);
    r.login();
    expect(r.host.received.slice(before).map((f) => f.type)).toEqual([0x04, 0x02]);
    expect(r.host.received[before].time).toBe(50);
  });

  it('a waiting link says no HELLO for a message that is not the list', () => {
    const r = rig();
    r.login();
    r.s.sessionEnded();
    r.open();
    r.s.serverMessage(msg(DDD));
    expect(r.s.state).toBe('waiting');
    expect(r.host.received).toEqual([]);
  });

  it('another account gets the link closed before anything of it is sent, a refused sign-in included', () => {
    const r = rig();
    r.link();
    r.s.sessionEnded();
    const before = r.host.received.length;
    r.s.serverMessage(msg(0xf659));
    r.s.sessionEnded();
    r.s.serverMessage(msg(DDD));
    r.login('beta');
    expect(r.last()).toEqual(['idle', 'account-changed']);
    expect(r.host.received.length).toBe(before);
  });

  it('open() waits for the list before HELLO', () => {
    const r = rig();
    r.login();
    r.s.sessionEnded();
    r.s.serverMessage(msg(DDD));
    r.open();
    expect(r.s.state).toBe('waiting');
    expect(r.host.received).toEqual([]);
    r.login('beta');
    expect(r.s.state).toBe('handshake');
    expect(r.host.received[0].json).toMatchObject({ account: 'beta' });
  });
});

describe('an unreadable character list', () => {
  it('first after a session end: the account is forgotten and the link closes', () => {
    const r = rig();
    r.link();
    r.s.sessionEnded();
    const before = r.host.received.length;
    r.s.serverMessage(msg(CHARLIST));
    expect(r.last()).toEqual(['idle', 'account-changed']);
    expect(r.host.received.length).toBe(before);
    const h = new FakeRynth();
    r.open(h);
    expect(r.s.state).toBe('waiting');
    expect(h.received).toEqual([]);
    r.login('beta');
    expect(h.received[0].json).toMatchObject({ account: 'beta' });
  });

  it('first after a session end with a link still waiting: it keeps waiting', () => {
    const r = rig();
    r.login();
    r.s.sessionEnded();
    r.open();
    r.s.serverMessage(msg(CHARLIST));
    expect(r.s.state).toBe('waiting');
    expect(r.host.received).toEqual([]);
  });
});

describe('the server name', () => {
  function linked(r: ReturnType<typeof rig>) { r.open(); r.host.ack(); return r.host.opcodes(); }

  it('follows a repeat character list that came without it', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(SERVER_NAME));
    r.login();
    r.s.serverMessage(msg(2));
    expect(linked(r)).toEqual([CHARLIST, SERVER_NAME, 2]);
  });

  it('is not sent twice', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(2));
    r.s.serverMessage(msg(SERVER_NAME));
    expect(linked(r)).toEqual([CHARLIST, 2, SERVER_NAME]);
  });

  it('is forgotten with the game connection', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(SERVER_NAME));
    r.s.sessionEnded();
    r.login();
    expect(linked(r)).toEqual([CHARLIST]);
  });
});

describe('what a transport and onState can do re-entrantly', () => {
  it('sends what is held, in order, when onState throws on linked, and later messages follow', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(1));
    r.open();
    r.s.serverMessage(msg(2));
    r.hooks.onState = (st) => { if (st === 'linked') throw new Error('onState'); };
    expect(() => r.host.ack()).toThrow('onState');
    expect(r.host.opcodes()).toEqual([CHARLIST, 1, 2]);
    r.s.serverMessage(msg(3));
    expect(r.host.opcodes()).toEqual([CHARLIST, 1, 2, 3]);
  });

  it('HELLO_ACK delivered inside the HELLO send leaves the link linked', () => {
    const r = rig();
    r.login();
    r.host.onSent = (type) => { if (type === 0x01) r.host.ack(); };
    r.open();
    expect(r.s.state).toBe('linked');
    expect(r.last()).toEqual(['linked', null]);
    expect(r.host.opcodes()).toEqual([CHARLIST]);
  });

  it('a close delivered inside the HELLO send leaves it idle', () => {
    const r = rig();
    r.login();
    r.host.onSent = (type) => { if (type === 0x01) r.host.close(); };
    r.open();
    expect(r.s.state).toBe('idle');
    expect(r.last()).toEqual(['idle', 'remote']);
  });

  it('a refused send whose close opened a new link leaves the new one open', () => {
    const r = rig();
    r.link();
    const h = new FakeRynth();
    r.hooks.onState = (_st, why) => { if (why === 'remote') r.open(h); };
    r.host.onRefused = () => r.host.close();
    r.host.failSends = true;
    expect(r.s.command('/ra x')).toBe(false);
    expect(h.closed).toBe(false);
    expect(r.s.state).toBe('handshake');
  });

  it('open() re-entered from onState wins, and the other transport is closed', () => {
    const r = rig();
    r.link();
    const outer = new FakeRynth();
    const inner = new FakeRynth();
    r.hooks.onState = (_st, why) => { if (why === 'local') { r.hooks.onState = null; r.open(inner); } };
    r.open(outer);
    expect(outer.closed).toBe(true);
    expect(outer.received).toEqual([]);
    expect(inner.closed).toBe(false);
    inner.ack();
    expect(r.s.state).toBe('linked');
  });

  it('open() over a linked link closes the old transport', () => {
    const r = rig();
    r.link();
    const h = new FakeRynth();
    r.open(h);
    expect(r.host.closed).toBe(true);
    expect(r.states).toContainEqual(['idle', 'local']);
    expect(h.types()).toEqual([0x01]);
  });

  it('open() from onState linked: the new transport gets only HELLO', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(1));
    r.s.serverTime(5);
    r.open();
    const h = new FakeRynth();
    r.hooks.onState = (st) => { if (st === 'linked') { r.hooks.onState = null; r.open(h); } };
    r.host.ack();
    expect(h.types()).toEqual([0x01]);
  });

  it('a link opened during the flush gets none of the rest before its own HELLO_ACK', () => {
    const r = rig();
    r.login();
    r.s.serverMessage(msg(1));
    r.s.serverMessage(msg(2));
    r.open();
    const h = new FakeRynth();
    r.hooks.onState = (_st, why) => { if (why === 'remote') r.open(h); };
    r.host.onSent = (type) => { if (type === 0x02) r.host.close(); };
    r.host.ack();
    expect(h.types()).toEqual([0x01]);
    h.ack();
    expect(h.opcodes()).toEqual([CHARLIST, 1, 2]);
  });

  it('a message arriving during the flush, with the hold at its cap, is not an overflow', () => {
    const r = rig();
    r.login();
    r.open();
    for (let i = 1; i <= 3; i++) r.s.serverMessage(msg(i, MIB));
    r.s.serverMessage(msg(4, MIB - LIST));
    r.hooks.onState = (st) => { if (st === 'linked') r.s.serverMessage(msg(5)); };
    r.host.ack();
    expect(r.s.state).toBe('linked');
    expect(r.host.opcodes()).toEqual([CHARLIST, 1, 2, 3, 4, 5]);
  });
});

describe('server time held for the ACK', () => {
  it('is aged by the time it waited, in seconds', () => {
    const r = rig();
    r.login();
    r.s.serverTime(100);
    r.advance(5000);
    r.open();
    r.advance(2500);
    r.host.ack();
    expect(r.host.received[1].time).toBe(107.5);
  });
});
