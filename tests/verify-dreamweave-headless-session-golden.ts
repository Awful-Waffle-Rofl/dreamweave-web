/**
 * Golden pins for the headless session (headlessSession.ts), taken from the code BEFORE the S1 extraction
 * (origin/main at the time): every connection call, every sent message and its time, and the outcome, for scripted
 * event streams. The expected values below are literals recorded from the old code, so the refactor is compared with
 * what the old code did, not with itself. A scripted fake connection records `on`/`off`/`connect`/`disconnect`/send
 * calls with their fake-clock time; fake timers make the timeouts exact.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BinaryWriter, GameMessageOpcode, type ConnectionEvent, type ConnectionListener } from '@ac/network';
import { CharacterError } from '@ac/shared';
import {
  createCharacterHeadless, listCharactersHeadless, CREATE_RESPONSE, type HeadlessConnection,
} from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';

const FAKE_PW = 'P'.repeat(24);

class RecConn implements HeadlessConnection {
  datIterations = { portal: 0, cell: 0, language: 0 };
  listeners: ConnectionListener[] = [];
  log: string[] = [];
  start = Date.now();
  onSend?: (b: Uint8Array) => void;
  connectThrows = false;
  private t(): string { return `t=${Date.now() - this.start}`; }
  on(l: ConnectionListener): void { this.listeners.push(l); this.log.push(`${this.t()} on(${this.listeners.length})`); }
  off(l: ConnectionListener): void { this.listeners = this.listeners.filter((x) => x !== l); this.log.push(`${this.t()} off(${this.listeners.length})`); }
  connect(a: string, p: string): void { this.log.push(`${this.t()} connect(${a},${p.length})`); if (this.connectThrows) throw new Error('boom'); }
  disconnect(): void { this.log.push(`${this.t()} disconnect`); }
  sendMessage(b: Uint8Array, q?: number): void {
    const hex = Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
    this.log.push(`${this.t()} send(q=${q},${hex})`);
    this.onSend?.(b);
  }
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
const bootBody = (reason: string) => { const w = new BinaryWriter(256); w.writeString16(reason); return w.toBuffer(); };
const summariesPayload = (json: unknown): Uint8Array => {
  const body = new TextEncoder().encode(JSON.stringify(json));
  const b = new Uint8Array(8 + body.length);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 1, true); dv.setUint32(4, body.length, true); b.set(body, 8);
  return b;
};
const OP_SUMMARIES = 0x44570002;
const createResp = (responseCode: number): ConnectionEvent => ({ type: 'characterCreateResponse', data: { responseCode, characterGuid: 0x50000001, characterName: 'Aerin' } });

type Step = [number, (c: RecConn) => void];
/** Fire each step `delay` ms (fake clock) after the previous one, then settle. */
async function drive(c: RecConn, steps: Step[]): Promise<void> {
  for (const [d, f] of steps) { await vi.advanceTimersByTimeAsync(d); f(c); }
}
const createOpts = (c: RecConn, extra: Record<string, unknown> = {}) => ({
  url: 'wss://relay.test/relay', username: 'dwabcdefghij', password: FAKE_PW, characterName: 'Aerin',
  buildMessage: (acct: string) => { const w = new BinaryWriter(64); w.writeUInt32(GameMessageOpcode.CharacterCreate); w.writeString16(acct); return w.toBuffer(); },
  makeConnection: () => c, ...extra,
});
const listOpts = (c: RecConn, extra: Record<string, unknown> = {}) => ({
  url: 'wss://relay.test/relay', username: 'DwAbcdefghij', password: FAKE_PW, makeConnection: () => c, ...extra,
});

async function runCreate(steps: Step[], extra: Record<string, unknown> = {}, setup?: (c: RecConn) => void) {
  const c = new RecConn(); setup?.(c);
  const p = createCharacterHeadless(createOpts(c, extra));
  await drive(c, steps);
  await vi.advanceTimersByTimeAsync(300_000);
  return { outcome: await p, log: c.log, listeners: c.listeners.length, timers: vi.getTimerCount() };
}
async function runList(steps: Step[], extra: Record<string, unknown> = {}) {
  const c = new RecConn();
  const p = listCharactersHeadless(listOpts(c, extra));
  await drive(c, steps);
  await vi.advanceTimersByTimeAsync(300_000);
  return { outcome: await p, log: c.log, listeners: c.listeners.length, timers: vi.getTimerCount() };
}

const connected: Step = [0, (c) => c.emit({ type: 'connected' })];
const listed = (chars: Array<{ id: number; name: string; deleteTime?: number }> = [], slots = 11): Step => [10, (c) => c.emit({ type: 'characterList', data: charList(chars, 'dwabcdefghij', slots) })];
const dddEnd: Step = [10, (c) => c.emit(msg(GameMessageOpcode.DDD_EndDDD))];

const results: Record<string, unknown> = {};
async function scenarios(): Promise<void> {
  // -- create
  results.createOk = await runCreate([connected, listed(), dddEnd, [5, (c) => c.emit(createResp(CREATE_RESPONSE.Ok))]]);
  results.createOkAfterDddFallback = await runCreate([connected, listed(), [8100, (c) => c.emit(createResp(CREATE_RESPONSE.Ok))]]);
  results.createNameInUse = await runCreate([connected, listed(), dddEnd, [5, (c) => c.emit(createResp(CREATE_RESPONSE.NameInUse))]]);
  results.createNameBanned = await runCreate([connected, listed(), dddEnd, [5, (c) => c.emit(createResp(CREATE_RESPONSE.NameBanned))]]);
  results.createPending = await runCreate([connected, listed(), dddEnd, [5, (c) => c.emit(createResp(CREATE_RESPONSE.Pending))]]);
  results.createNoResponse = await runCreate([connected, listed(), dddEnd]);
  results.createRecovered = await runCreate([connected, listed([{ id: 77, name: 'aerin' }])]);
  results.createNoSlot = await runCreate([connected, listed([{ id: 1, name: 'Other' }], 1)]);
  results.createDddMismatch = await runCreate([connected, listed(), [10, (c) => c.emit(msg(GameMessageOpcode.AccountBoot, bootBody(' because of dats')))]]);
  results.createLoginRefusedThenOk = await runCreate([
    [0, (c) => c.emit({ type: 'error', characterError: CharacterError.Logon, loginRetryScheduled: true } as ConnectionEvent)],
    [2500, (c) => c.emit({ type: 'connected' })], listed(), dddEnd, [5, (c) => c.emit(createResp(CREATE_RESPONSE.Ok))],
  ]);
  results.createLoginRetryExhausted = await runCreate([
    [0, (c) => c.emit({ type: 'error', characterError: CharacterError.Logon, loginRetryScheduled: true } as ConnectionEvent)],
  ]);
  results.createLoginTimeout = await runCreate([connected]);
  results.createLoginRefusedFinal = await runCreate([[0, (c) => c.emit({ type: 'error', characterError: CharacterError.Logon } as ConnectionEvent)]]);
  results.createConnectThrows = await runCreate([], {}, (c) => { c.connectThrows = true; });
  results.createDisconnectedMidway = await runCreate([connected, listed(), dddEnd, [5, (c) => c.emit({ type: 'disconnected', everOpened: true } as ConnectionEvent)]]);
  results.createBadPassword = await runCreate([connected, [0, (c) => c.emit(msg(GameMessageOpcode.AccountBoot, bootBody(' because the password entered for this account was not correct')))]]);

  // -- list
  const sumJson = { v: 1, enabled: true, characters: [] };
  results.listWithSummaries = await runList([connected, listed([{ id: 5, name: 'Aerin' }, { id: 6, name: 'Gone', deleteTime: 99 }]), [50, (c) => c.emit(msg(OP_SUMMARIES, summariesPayload(sumJson)))]], { withSummaries: true });
  results.listSummariesNeverAnswer = await runList([connected, listed([{ id: 5, name: 'Aerin' }])], { withSummaries: true });
  results.listSummariesDisabled = await runList([connected, listed(), [50, (c) => c.emit(msg(OP_SUMMARIES, summariesPayload({ v: 1, enabled: false, characters: [] })))]], { withSummaries: true });
  results.listSummariesMalformed = await runList([connected, listed(), [50, (c) => c.emit(msg(OP_SUMMARIES, new Uint8Array([1, 2, 3])))]], { withSummaries: true });
  results.listSummariesBootDuring = await runList([connected, listed(), [50, (c) => c.emit(msg(GameMessageOpcode.AccountBoot, bootBody(' because of dats')))]], { withSummaries: true });
  results.listSummariesDisconnectDuring = await runList([connected, listed(), [50, (c) => c.emit({ type: 'disconnected', everOpened: true } as ConnectionEvent)]], { withSummaries: true });
  results.listNoSummariesFlag = await runList([connected, listed([{ id: 5, name: 'Aerin' }])]);
  results.listLoginRefusedThenOk = await runList([
    [0, (c) => c.emit({ type: 'error', characterError: CharacterError.Logon, loginRetryScheduled: true } as ConnectionEvent)],
    [2500, (c) => c.emit({ type: 'connected' })], listed([{ id: 5, name: 'Aerin' }]),
  ]);
  results.listLoginRetryExhausted = await runList([
    [0, (c) => c.emit({ type: 'error', characterError: CharacterError.Logon, loginRetryScheduled: true } as ConnectionEvent)],
  ]);
  results.listLoginTimeout = await runList([connected]);
  results.listCustomTimeouts = await runList([connected], { timeouts: { loginMs: 1234 } });
  results.listBadPassword = await runList([[0, (c) => c.emit(msg(GameMessageOpcode.AccountBoot, bootBody(' because the password entered for this account was not correct')))]]);
  results.listUnreachable = await runList([[0, (c) => c.emit({ type: 'error', openFailed: true } as ConnectionEvent)]]);
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('headless session golden (recorded from the pre-extraction code)', () => {
  it('matches the recorded sequences and outcomes', async () => {
    await scenarios();
    // To re-record (only if the session's behaviour is changed on purpose): temporarily console.log(JSON.stringify(results, null, 1)) here, run once, and paste it into GOLDEN.
    for (const k of Object.keys(GOLDEN)) expect(results[k], k).toEqual(GOLDEN[k]);
    expect(Object.keys(results).sort()).toEqual(Object.keys(GOLDEN).sort());
  });
});

const GOLDEN: Record<string, unknown> = {
 "createOk": {
  "outcome": {
   "kind": "created",
   "name": "Aerin",
   "guid": 1342177281,
   "recovered": false
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=20 send(q=9,56f600000c0064776162636465666768696a0000)",
   "t=25 off(0)",
   "t=25 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createOkAfterDddFallback": {
  "outcome": {
   "kind": "created",
   "name": "Aerin",
   "guid": 1342177281,
   "recovered": false
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=8010 send(q=9,56f600000c0064776162636465666768696a0000)",
   "t=8110 off(0)",
   "t=8110 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createNameInUse": {
  "outcome": {
   "kind": "name_in_use"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=20 send(q=9,56f600000c0064776162636465666768696a0000)",
   "t=25 off(0)",
   "t=25 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createNameBanned": {
  "outcome": {
   "kind": "name_banned"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=20 send(q=9,56f600000c0064776162636465666768696a0000)",
   "t=25 off(0)",
   "t=25 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createPending": {
  "outcome": {
   "kind": "failed",
   "reason": "heritage_unavailable"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=20 send(q=9,56f600000c0064776162636465666768696a0000)",
   "t=25 off(0)",
   "t=25 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createNoResponse": {
  "outcome": {
   "kind": "failed",
   "reason": "timeout"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=20 send(q=9,56f600000c0064776162636465666768696a0000)",
   "t=20020 off(0)",
   "t=20020 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createRecovered": {
  "outcome": {
   "kind": "created",
   "name": "aerin",
   "guid": 77,
   "recovered": true
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=10 off(0)",
   "t=10 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createNoSlot": {
  "outcome": {
   "kind": "failed",
   "reason": "no_slot"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=10 off(0)",
   "t=10 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createDddMismatch": {
  "outcome": {
   "kind": "failed",
   "reason": "files_mismatch"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=20 off(0)",
   "t=20 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createLoginRefusedThenOk": {
  "outcome": {
   "kind": "created",
   "name": "Aerin",
   "guid": 1342177281,
   "recovered": false
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=2520 send(q=9,56f600000c0064776162636465666768696a0000)",
   "t=2525 off(0)",
   "t=2525 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createLoginRetryExhausted": {
  "outcome": {
   "kind": "failed",
   "reason": "account_in_use"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=130000 off(0)",
   "t=130000 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createLoginTimeout": {
  "outcome": {
   "kind": "failed",
   "reason": "timeout"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=30000 off(0)",
   "t=30000 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createLoginRefusedFinal": {
  "outcome": {
   "kind": "failed",
   "reason": "account_in_use"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=0 off(0)",
   "t=0 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createConnectThrows": {
  "outcome": {
   "kind": "unreachable"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=0 off(0)",
   "t=0 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createDisconnectedMidway": {
  "outcome": {
   "kind": "failed",
   "reason": "connection_lost"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=20 send(q=9,56f600000c0064776162636465666768696a0000)",
   "t=25 off(0)",
   "t=25 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "createBadPassword": {
  "outcome": {
   "kind": "failed",
   "reason": "credentials_refused"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(dwabcdefghij,24)",
   "t=0 off(0)",
   "t=0 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listWithSummaries": {
  "outcome": {
   "kind": "listed",
   "accountName": "dwabcdefghij",
   "characters": [
    {
     "guid": 5,
     "name": "Aerin",
     "deleted": false
    },
    {
     "guid": 6,
     "name": "Gone",
     "deleted": true
    }
   ],
   "slotCount": 11,
   "summaries": {
    "enabled": true,
    "characters": []
   }
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=10 send(q=9,01005744)",
   "t=60 off(0)",
   "t=60 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listSummariesNeverAnswer": {
  "outcome": {
   "kind": "listed",
   "accountName": "dwabcdefghij",
   "characters": [
    {
     "guid": 5,
     "name": "Aerin",
     "deleted": false
    }
   ],
   "slotCount": 11,
   "summaries": null
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=10 send(q=9,01005744)",
   "t=3010 off(0)",
   "t=3010 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listSummariesDisabled": {
  "outcome": {
   "kind": "listed",
   "accountName": "dwabcdefghij",
   "characters": [],
   "slotCount": 11,
   "summaries": null
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=10 send(q=9,01005744)",
   "t=60 off(0)",
   "t=60 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listSummariesMalformed": {
  "outcome": {
   "kind": "listed",
   "accountName": "dwabcdefghij",
   "characters": [],
   "slotCount": 11,
   "summaries": null
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=10 send(q=9,01005744)",
   "t=60 off(0)",
   "t=60 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listSummariesBootDuring": {
  "outcome": {
   "kind": "listed",
   "accountName": "dwabcdefghij",
   "characters": [],
   "slotCount": 11,
   "summaries": null
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=10 send(q=9,01005744)",
   "t=60 off(0)",
   "t=60 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listSummariesDisconnectDuring": {
  "outcome": {
   "kind": "listed",
   "accountName": "dwabcdefghij",
   "characters": [],
   "slotCount": 11,
   "summaries": null
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=10 send(q=9,01005744)",
   "t=60 off(0)",
   "t=60 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listNoSummariesFlag": {
  "outcome": {
   "kind": "listed",
   "accountName": "dwabcdefghij",
   "characters": [
    {
     "guid": 5,
     "name": "Aerin",
     "deleted": false
    }
   ],
   "slotCount": 11
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=10 off(0)",
   "t=10 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listLoginRefusedThenOk": {
  "outcome": {
   "kind": "listed",
   "accountName": "dwabcdefghij",
   "characters": [
    {
     "guid": 5,
     "name": "Aerin",
     "deleted": false
    }
   ],
   "slotCount": 11
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=2510 off(0)",
   "t=2510 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listLoginRetryExhausted": {
  "outcome": {
   "kind": "failed",
   "reason": "account_in_use"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=130000 off(0)",
   "t=130000 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listLoginTimeout": {
  "outcome": {
   "kind": "failed",
   "reason": "timeout"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=30000 off(0)",
   "t=30000 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listCustomTimeouts": {
  "outcome": {
   "kind": "failed",
   "reason": "timeout"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=1234 off(0)",
   "t=1234 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listBadPassword": {
  "outcome": {
   "kind": "failed",
   "reason": "credentials_refused"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=0 off(0)",
   "t=0 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 },
 "listUnreachable": {
  "outcome": {
   "kind": "unreachable"
  },
  "log": [
   "t=0 on(1)",
   "t=0 connect(DwAbcdefghij,24)",
   "t=0 off(0)",
   "t=0 disconnect"
  ],
  "listeners": 0,
  "timers": 0
 }
};
