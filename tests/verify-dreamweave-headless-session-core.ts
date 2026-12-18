/**
 * S1: the reusable core of the headless session (signInOn / createOn / summariesOn) over an already-open connection.
 * Each core never calls connect() or disconnect() itself (signInOn's optional `connect` callback is the caller's own
 * call), leaves zero listeners after every outcome, and leaves no pending timers. The wrappers' unchanged behaviour is
 * pinned by verify-dreamweave-headless-session-golden.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BinaryWriter, GameMessageOpcode, type ConnectionEvent, type ConnectionListener } from '@ac/network';
import { CharacterError } from '@ac/shared';
import {
  createOn, signInOn, summariesOn, CREATE_RESPONSE, type HeadlessConnection, type ListOutcome, type SignedIn,
} from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { DAT_ITERATIONS } from '../packages/renderer/src/dreamweave/files/pins.js';

class Conn implements HeadlessConnection {
  datIterations = { portal: 0, cell: 0, language: 0 };
  listeners: ConnectionListener[] = [];
  connects = 0;
  disconnects = 0;
  sent: Uint8Array[] = [];
  sendThrows = false;
  onSend?: (b: Uint8Array) => void;
  on(l: ConnectionListener): void { this.listeners.push(l); }
  off(l: ConnectionListener): void { this.listeners = this.listeners.filter((x) => x !== l); }
  connect(): void { this.connects++; }
  disconnect(): void { this.disconnects++; }
  sendMessage(b: Uint8Array): void { if (this.sendThrows) throw new Error('send'); this.sent.push(b); this.onSend?.(b); }
  emit(e: ConnectionEvent): void { for (const l of [...this.listeners]) l(e); }
}

function charList(chars: Array<{ id: number; name: string; deleteTime?: number }>, account: string, slots = 11): Uint8Array {
  const w = new BinaryWriter(256);
  w.writeUInt32(0); w.writeUInt32(chars.length);
  for (const c of chars) { w.writeUInt32(c.id); w.writeString16(c.name); w.writeUInt32(c.deleteTime ?? 0); }
  w.writeUInt32(0); w.writeUInt32(slots); w.writeString16(account); w.writeUInt32(1); w.writeUInt32(1);
  return w.toBuffer();
}
const msg = (opcode: number, payload: Uint8Array = new Uint8Array(0)): ConnectionEvent => ({ type: 'message', data: { type: 'direct', opcode, payload } });
const bootBody = (reason: string) => { const w = new BinaryWriter(64); w.writeString16(reason); return w.toBuffer(); };
const summariesPayload = (json: unknown): Uint8Array => {
  const body = new TextEncoder().encode(JSON.stringify(json));
  const b = new Uint8Array(8 + body.length);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 1, true); dv.setUint32(4, body.length, true); b.set(body, 8);
  return b;
};
const OP_SUMMARIES = 0x44570002;
const list = (c: Conn, chars: Array<{ id: number; name: string; deleteTime?: number }> = []): void => c.emit({ type: 'characterList', data: charList(chars, 'dwabcdefghij') });
const createResp = (code: number): ConnectionEvent => ({ type: 'characterCreateResponse', data: { responseCode: code, characterGuid: 9, characterName: 'Aerin' } });
const buildMessage = (acct: string): Uint8Array => { const w = new BinaryWriter(64); w.writeUInt32(GameMessageOpcode.CharacterCreate); w.writeString16(acct); return w.toBuffer(); };

/** After an outcome: no listener left, no timer pending, and the core never connected or disconnected. */
async function expectClean(c: Conn, expectConnects = 0): Promise<void> {
  expect(c.listeners).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(c.disconnects).toBe(0);
  expect(c.connects).toBe(expectConnects);
}
const signedIn = (over: Partial<SignedIn> = {}): SignedIn => ({ accountName: 'dwabcdefghij', characters: [], slotCount: 11, ...over });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('signInOn', () => {
  it('subscribes synchronously (caller connects after), pins the dat iterations, resolves listed, leaves the connection open', async () => {
    const c = new Conn();
    const p = signInOn(c, { username: 'DwAbc' });
    expect(c.listeners).toHaveLength(1);
    expect(c.datIterations).toEqual({ portal: DAT_ITERATIONS.portal, cell: DAT_ITERATIONS.cell, language: DAT_ITERATIONS.local });
    c.connect();
    c.emit({ type: 'connected' });
    list(c, [{ id: 5, name: 'Aerin' }]);
    const o = await p;
    expect(o).toEqual({ kind: 'listed', accountName: 'dwabcdefghij', characters: [{ guid: 5, name: 'Aerin', deleted: false }], slotCount: 11 });
    expect(c.sent).toHaveLength(0);
    await expectClean(c, 1);
  });

  it('the connect option runs after the subscription; a throw ends as unreachable', async () => {
    const c = new Conn();
    let listenersAtConnect = -1;
    const o = await signInOn(c, { username: 'x', connect: () => { listenersAtConnect = c.listeners.length; throw new Error('boom'); } });
    expect(listenersAtConnect).toBe(1);
    expect(o).toEqual({ kind: 'unreachable' });
    await expectClean(c);
  });

  it('with summaries: answered, never answered, disabled, boot / disconnect during, send throws: all clean', async () => {
    const answers: Array<[string, (c: Conn) => void, (o: ListOutcome) => void]> = [
      ['answered', (c) => c.emit(msg(OP_SUMMARIES, summariesPayload({ v: 1, enabled: true, characters: [] }))), (o) => expect(o).toMatchObject({ kind: 'listed', summaries: { enabled: true } })],
      ['disabled', (c) => c.emit(msg(OP_SUMMARIES, summariesPayload({ v: 1, enabled: false, characters: [] }))), (o) => expect(o).toMatchObject({ kind: 'listed', summaries: null })],
      ['boot', (c) => c.emit(msg(GameMessageOpcode.AccountBoot, bootBody('x'))), (o) => expect(o).toMatchObject({ kind: 'listed', summaries: null })],
      ['disconnect', (c) => c.emit({ type: 'disconnected', everOpened: true } as ConnectionEvent), (o) => expect(o).toMatchObject({ kind: 'listed', summaries: null })],
      ['never', () => undefined, (o) => expect(o).toMatchObject({ kind: 'listed', summaries: null })],
    ];
    for (const [name, act, check] of answers) {
      const c = new Conn();
      const p = signInOn(c, { username: 'x', withSummaries: true });
      c.emit({ type: 'connected' });
      list(c);
      expect(c.sent, name).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(50);
      act(c);
      await vi.advanceTimersByTimeAsync(10_000);
      check(await p);
      await expectClean(c);
    }
    const c = new Conn(); c.sendThrows = true;
    const p = signInOn(c, { username: 'x', withSummaries: true });
    c.emit({ type: 'connected' }); list(c);
    expect(await p).toMatchObject({ kind: 'listed', summaries: null });
    await expectClean(c);
  });

  it('failure paths all clean: login timeout, retry exhausted, refused, bad password, unreachable, unreadable list', async () => {
    const cases: Array<[string, (c: Conn) => void, number, unknown]> = [
      ['timeout', () => undefined, 31_000, { kind: 'failed', reason: 'timeout' }],
      ['retry exhausted', (c) => c.emit({ type: 'error', characterError: CharacterError.Logon, loginRetryScheduled: true } as ConnectionEvent), 131_000, { kind: 'failed', reason: 'account_in_use' }],
      ['refused', (c) => c.emit({ type: 'error', characterError: CharacterError.Logon } as ConnectionEvent), 0, { kind: 'failed', reason: 'account_in_use' }],
      ['bad password', (c) => c.emit(msg(GameMessageOpcode.AccountBoot, bootBody(' because the password entered for this account was not correct'))), 0, { kind: 'failed', reason: 'credentials_refused' }],
      ['unreachable', (c) => c.emit({ type: 'error', openFailed: true } as ConnectionEvent), 0, { kind: 'unreachable' }],
      ['unreadable list', (c) => c.emit({ type: 'characterList', data: new Uint8Array([1]) }), 0, { kind: 'failed', reason: 'server_error', detail: 'unreadable character list' }],
    ];
    for (const [name, act, ms, want] of cases) {
      const c = new Conn();
      const p = signInOn(c, { username: 'x' });
      act(c);
      await vi.advanceTimersByTimeAsync(ms);
      expect(await p, name).toEqual(want);
      await expectClean(c);
    }
  });

  it('the timers stay cancelled after a retry then success', async () => {
    const c = new Conn();
    const p = signInOn(c, { username: 'x' });
    c.emit({ type: 'error', characterError: CharacterError.Logon, loginRetryScheduled: true } as ConnectionEvent);
    await vi.advanceTimersByTimeAsync(2500);
    c.emit({ type: 'connected' }); list(c);
    expect((await p).kind).toBe('listed');
    await expectClean(c);
  });

  describe('awaitDdd', () => {
    it('waits for DDD_EndDDD, resolves listed on it; on the dddMs fallback; at once when it already came', async () => {
      let c = new Conn();
      let p = signInOn(c, { username: 'x', awaitDdd: true });
      c.emit({ type: 'connected' }); list(c);
      let settled = false; void p.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(7000);
      expect(settled).toBe(false);
      c.emit(msg(GameMessageOpcode.DDD_EndDDD));
      expect((await p).kind).toBe('listed');
      await expectClean(c);

      c = new Conn();
      p = signInOn(c, { username: 'x', awaitDdd: true });
      c.emit({ type: 'connected' }); list(c);
      await vi.advanceTimersByTimeAsync(8001);
      expect((await p).kind).toBe('listed');
      await expectClean(c);

      c = new Conn();
      p = signInOn(c, { username: 'x', awaitDdd: true });
      c.emit({ type: 'connected' }); c.emit(msg(GameMessageOpcode.DDD_EndDDD)); list(c);
      expect((await p).kind).toBe('listed');
      await expectClean(c);
    });

    it('a dat mismatch (AccountBoot) while waiting is files_mismatch; a lost link is connection_lost', async () => {
      let c = new Conn();
      let p = signInOn(c, { username: 'x', awaitDdd: true });
      c.emit({ type: 'connected' }); list(c);
      c.emit(msg(GameMessageOpcode.AccountBoot, bootBody('dats')));
      expect(await p).toEqual({ kind: 'failed', reason: 'files_mismatch' });
      await expectClean(c);
      c = new Conn();
      p = signInOn(c, { username: 'x', awaitDdd: true });
      c.emit({ type: 'connected' }); list(c);
      c.emit({ type: 'disconnected', everOpened: true } as ConnectionEvent);
      expect(await p).toEqual({ kind: 'failed', reason: 'connection_lost' });
      await expectClean(c);
    });

    it('with summaries too: the DDD wait follows the summaries answer, EndDDD during the summaries wait is remembered', async () => {
      const c = new Conn();
      const p = signInOn(c, { username: 'x', awaitDdd: true, withSummaries: true });
      c.emit({ type: 'connected' }); list(c);
      c.emit(msg(GameMessageOpcode.DDD_EndDDD));
      c.emit(msg(OP_SUMMARIES, summariesPayload({ v: 1, enabled: true, characters: [] })));
      expect(await p).toMatchObject({ kind: 'listed', summaries: { enabled: true } });
      await expectClean(c);
    });

    it('with summaries too, a fatal event during the summaries wait ends the sign-in at once, clean (not listed 8 s later)', async () => {
      const cases: Array<[string, ConnectionEvent, unknown]> = [
        ['boot', msg(GameMessageOpcode.AccountBoot, bootBody('dats')), { kind: 'failed', reason: 'files_mismatch' }],
        ['banned', msg(GameMessageOpcode.AccountBanned), { kind: 'failed', reason: 'banned' }],
        ['disconnected', { type: 'disconnected', everOpened: true } as ConnectionEvent, { kind: 'failed', reason: 'connection_lost' }],
        ['serverTimeout', { type: 'serverTimeout' } as ConnectionEvent, { kind: 'failed', reason: 'timeout' }],
      ];
      for (const [name, ev, want] of cases) {
        const c = new Conn();
        const p = signInOn(c, { username: 'x', awaitDdd: true, withSummaries: true });
        c.emit({ type: 'connected' }); list(c);
        await vi.advanceTimersByTimeAsync(50);
        c.emit(ev);
        expect(await p, name).toEqual(want);
        await expectClean(c);
      }
    });
  });
});

describe('createOn', () => {
  const run = (c: Conn, s: SignedIn, extra: { characterName?: string } = {}) => createOn(c, { characterName: extra.characterName ?? 'Aerin', buildMessage, signedIn: s });

  it('dddEnded: sends at once with the list account name, Ok -> created; connection untouched', async () => {
    const c = new Conn();
    const p = run(c, signedIn({ dddEnded: true }));
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]).toEqual(buildMessage('dwabcdefghij'));
    c.emit(createResp(CREATE_RESPONSE.Ok));
    expect(await p).toEqual({ kind: 'created', name: 'Aerin', guid: 9, recovered: false });
    await expectClean(c);
  });

  it('waits for DDD_EndDDD, or sends after dddMs', async () => {
    let c = new Conn();
    let p = run(c, signedIn());
    await vi.advanceTimersByTimeAsync(7000);
    expect(c.sent).toHaveLength(0);
    c.emit(msg(GameMessageOpcode.DDD_EndDDD));
    expect(c.sent).toHaveLength(1);
    c.emit(createResp(CREATE_RESPONSE.NameInUse));
    expect(await p).toEqual({ kind: 'name_in_use' });
    await expectClean(c);
    c = new Conn();
    p = run(c, signedIn());
    await vi.advanceTimersByTimeAsync(8001);
    expect(c.sent).toHaveLength(1);
    c.emit(createResp(CREATE_RESPONSE.NameBanned));
    expect(await p).toEqual({ kind: 'name_banned' });
    await expectClean(c);
  });

  it('no response -> timeout; DDD mismatch -> files_mismatch; lost link -> connection_lost (not unreachable); all clean', async () => {
    let c = new Conn();
    let p = run(c, signedIn({ dddEnded: true }));
    await vi.advanceTimersByTimeAsync(20_001);
    expect(await p).toEqual({ kind: 'failed', reason: 'timeout' });
    await expectClean(c);
    c = new Conn();
    p = run(c, signedIn());
    c.emit(msg(GameMessageOpcode.AccountBoot, bootBody('dats')));
    expect(await p).toEqual({ kind: 'failed', reason: 'files_mismatch' });
    await expectClean(c);
    c = new Conn();
    p = run(c, signedIn({ dddEnded: true }));
    c.emit({ type: 'disconnected' } as ConnectionEvent);
    expect(await p).toEqual({ kind: 'failed', reason: 'connection_lost' });
    await expectClean(c);
  });

  it('recovered character, full account, a rejected build: clean', async () => {
    let c = new Conn();
    expect(await run(c, signedIn({ characters: [{ guid: 77, name: 'aerin', deleted: false }] }))).toEqual({ kind: 'created', name: 'aerin', guid: 77, recovered: true });
    await expectClean(c);
    c = new Conn();
    expect(await run(c, signedIn({ characters: [{ guid: 1, name: 'Other', deleted: false }], slotCount: 1 }))).toEqual({ kind: 'failed', reason: 'no_slot' });
    await expectClean(c);
    c = new Conn();
    const o = await createOn(c, { characterName: 'A', signedIn: signedIn({ dddEnded: true }), buildMessage: () => { throw new Error('bad look'); } });
    expect(o).toEqual({ kind: 'failed', reason: 'rejected', detail: 'bad look' });
    await expectClean(c);
  });

  it('a sendMessage that throws ends as server_error, clean (the listener is not leaked)', async () => {
    const c = new Conn(); c.sendThrows = true;
    expect(await run(c, signedIn({ dddEnded: true }))).toEqual({ kind: 'failed', reason: 'server_error', detail: 'send' });
    await expectClean(c);
  });

  it('composes with signInOn on one connection: the connection is never disconnected or reconnected', async () => {
    const c = new Conn();
    const si = signInOn(c, { username: 'x', awaitDdd: true, connect: () => c.connect() });
    c.emit({ type: 'connected' }); list(c); c.emit(msg(GameMessageOpcode.DDD_EndDDD));
    const o = await si;
    if (o.kind !== 'listed') throw new Error('not listed');
    const cr = createOn(c, { characterName: 'Aerin', buildMessage, signedIn: { accountName: o.accountName, characters: o.characters, slotCount: o.slotCount, dddEnded: true } });
    c.emit(createResp(CREATE_RESPONSE.Ok));
    expect((await cr).kind).toBe('created');
    await expectClean(c, 1);
  });
});

describe('summariesOn', () => {
  it('sends the request, resolves the parsed answer or null, never connects or disconnects, clean after every outcome', async () => {
    const cases: Array<[string, (c: Conn) => void, boolean]> = [
      ['answer', (c) => c.emit(msg(OP_SUMMARIES, summariesPayload({ v: 1, enabled: true, characters: [] }))), true],
      ['disabled', (c) => c.emit(msg(OP_SUMMARIES, summariesPayload({ v: 1, enabled: false, characters: [] }))), false],
      ['malformed', (c) => c.emit(msg(OP_SUMMARIES, new Uint8Array([1, 2, 3]))), false],
      ['boot', (c) => c.emit(msg(GameMessageOpcode.AccountBoot, bootBody('x'))), false],
      ['disconnect', (c) => c.emit({ type: 'disconnected' } as ConnectionEvent), false],
      ['never', () => undefined, false],
    ];
    for (const [name, act, expectSummaries] of cases) {
      const c = new Conn();
      const p = summariesOn(c, { summariesMs: 1000 });
      expect(c.sent, name).toEqual([new Uint8Array([0x01, 0x00, 0x57, 0x44])]);
      await vi.advanceTimersByTimeAsync(100);
      act(c);
      await vi.advanceTimersByTimeAsync(5000);
      const r = await p;
      expect(r === null, name).toBe(!expectSummaries);
      await expectClean(c);
    }
  });

  it('a request that cannot be sent resolves null; the default wait is 3000 ms', async () => {
    let c = new Conn(); c.sendThrows = true;
    expect(await summariesOn(c)).toBeNull();
    await expectClean(c);
    c = new Conn();
    const p = summariesOn(c);
    await vi.advanceTimersByTimeAsync(2999);
    expect(c.listeners).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(await p).toBeNull();
    await expectClean(c);
  });
});
