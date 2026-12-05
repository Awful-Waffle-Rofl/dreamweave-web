/**
 * DreamWeave world pins: store, feed and session wiring (dreamweave/pins).
 * Fakes carry the real callback wiring: the connection fake delivers events to every registered listener, exactly
 * like aceConnection.on, and the session is driven only through the object wirePins returns.
 */
import { describe, expect, it } from 'vitest';
import {
  PIN_REQUEST, PIN_SUBSCRIBE, PIN_UPDATE, PinOp, type PinEntry, type PinUpdateMsg,
} from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.js';
import { PinFeed } from '../packages/renderer/src/dreamweave/pins/pinFeed.js';
import { wirePins } from '../packages/renderer/src/dreamweave/pins/wirePins.js';

const pin = (slot: number, label = `p${slot}`): PinEntry => ({
  slot, flags: 0, cellId: 0xa9b40001, x: 10, y: 20, z: 30, realmId: 0, label, place: '',
});
const snap = (...entries: PinEntry[]): PinUpdateMsg => ({ kind: 'snapshot', serverNowUnix: 1795000000, entries });
const disabled = (): PinUpdateMsg => ({ kind: 'disabled', serverNowUnix: 1795000000, entries: [] });

/** The wire bytes of a PinUpdate payload (no opcode) for the given entries. */
function payload(entries: PinEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: number[] = [1, 0, 0, 0, 0, 0, entries.length & 255, 0, 0, 0, 0, 0];
  for (const e of entries) {
    const l = enc.encode(e.label);
    const p = enc.encode(e.place);
    const body = new Uint8Array(20 + 2 + l.length + 2 + p.length);
    const v = new DataView(body.buffer);
    body[0] = e.slot; body[1] = e.flags;
    v.setUint32(2, e.cellId, true);
    v.setFloat32(6, e.x, true); v.setFloat32(10, e.y, true); v.setFloat32(14, e.z, true);
    v.setUint16(18, e.realmId, true);
    v.setUint16(20, l.length, true); body.set(l, 22);
    v.setUint16(22 + l.length, p.length, true); body.set(p, 24 + l.length);
    parts.push(body.length & 255, body.length >> 8, ...body);
  }
  return Uint8Array.from(parts);
}
/** A Disabled PinUpdate payload: version 1, kind byte 2, no entries. */
const disabledPayload = (): Uint8Array => Uint8Array.from([1, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0]);
const msgEvent = (opcode: number, body: Uint8Array) => ({ type: 'message', data: { type: 'direct', opcode, payload: body } });

function makeFeed() {
  const store = new PinStore();
  const sent: Uint8Array[] = [];
  const logs: string[] = [];
  const feed = new PinFeed({ store, send: (b) => { sent.push(b); }, log: (t) => { logs.push(t); } });
  return { store, feed, sent, logs };
}
const opcodeOf = (b: Uint8Array): number => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, true);

describe('pin store', () => {
  it('store_snapshot_replacesAll', () => {
    const s = new PinStore();
    s.apply(snap(pin(1), pin(2)));
    expect(s.entries().map((e) => e.slot)).toEqual([1, 2]);
    s.apply(snap(pin(3)));
    expect(s.entries().map((e) => e.slot)).toEqual([3]);
  });

  it('store_disabled_clearsAndFlagsOff', () => {
    const s = new PinStore();
    expect(s.enabled).toBe(true);
    s.apply(snap(pin(1)));
    s.apply(disabled());
    expect(s.entries()).toEqual([]);
    expect(s.enabled).toBe(false);
    s.apply(snap(pin(2)));
    expect(s.enabled).toBe(true);
    expect(s.entries().length).toBe(1);
  });

  it('store_versionBumpsOnChange', () => {
    const s = new PinStore();
    const v0 = s.version;
    s.apply(snap(pin(1)));
    const v1 = s.version;
    expect(v1).toBeGreaterThan(v0);
    s.clear();
    const v2 = s.version;
    expect(v2).toBeGreaterThan(v1);
    s.clear(); // nothing left to clear
    expect(s.version).toBe(v2);
  });

  it('store_clearRestoresEnabled', () => {
    const s = new PinStore();
    s.apply(disabled());
    s.clear();
    expect(s.enabled).toBe(true);
  });
});

describe('pin feed', () => {
  it('feed_subscribesOncePerSession', () => {
    const { feed, sent } = makeFeed();
    expect(feed.subscribeOnce()).toBe(true);
    expect(feed.subscribeOnce()).toBe(false);
    expect(sent.length).toBe(1);
    expect(opcodeOf(sent[0])).toBe(PIN_SUBSCRIBE);
  });

  it('feed_subscribeSendThrows_staysUnsubscribed', () => {
    const store = new PinStore();
    let fail = true;
    let n = 0;
    const feed = new PinFeed({ store, send: () => { n++; if (fail) throw new Error('down'); }, log: () => {} });
    expect(feed.subscribeOnce()).toBe(false);
    fail = false;
    expect(feed.subscribeOnce()).toBe(true);
    expect(n).toBe(2);
  });

  it('feed_ingestsPinUpdate_ignoresOtherOpcodes', () => {
    const { feed, store } = makeFeed();
    feed.subscribeOnce();
    expect(feed.onConnectionEvent(msgEvent(0x44570004, payload([pin(1)])))).toBe(false);
    expect(feed.onConnectionEvent({ type: 'message', data: { type: 'event', opcode: PIN_UPDATE, payload: payload([pin(1)]) } })).toBe(false);
    expect(feed.onConnectionEvent({ type: 'gameEvent', data: {} })).toBe(false);
    expect(store.entries()).toEqual([]);
    expect(feed.onConnectionEvent(msgEvent(PIN_UPDATE, payload([pin(2, 'camp')])))).toBe(true);
    expect(store.entries().map((e) => e.label)).toEqual(['camp']);
  });

  it('feed_disabledUpdate_flagsOff_thenSnapshotReenables', () => {
    const { feed, store } = makeFeed();
    feed.subscribeOnce();
    feed.onConnectionEvent(msgEvent(PIN_UPDATE, payload([pin(1)])));
    expect(feed.onConnectionEvent(msgEvent(PIN_UPDATE, disabledPayload()))).toBe(true);
    expect(store.enabled).toBe(false);
    expect(store.entries()).toEqual([]);
    feed.onConnectionEvent(msgEvent(PIN_UPDATE, payload([pin(2)])));
    expect(store.enabled).toBe(true);
    expect(store.entries().map((e) => e.slot)).toEqual([2]);
  });

  it('feed_updateBeforeSubscribe_isIgnored', () => {
    const { feed, store } = makeFeed();
    feed.onConnectionEvent(msgEvent(PIN_UPDATE, payload([pin(1)])));
    expect(store.entries()).toEqual([]);
  });

  it('feed_parseError_keepsState_logsOnce', () => {
    const { feed, store, logs } = makeFeed();
    feed.subscribeOnce();
    feed.onConnectionEvent(msgEvent(PIN_UPDATE, payload([pin(1)])));
    feed.onConnectionEvent(msgEvent(PIN_UPDATE, Uint8Array.from([9, 9, 9])));
    feed.onConnectionEvent(msgEvent(PIN_UPDATE, Uint8Array.from([9, 9, 9])));
    expect(store.entries().length).toBe(1);
    expect(logs.length).toBe(1);
  });

  it('feed_disconnect_clearsStore_andResubscribesOnce', () => {
    const { feed, store, sent } = makeFeed();
    feed.subscribeOnce();
    feed.onConnectionEvent(msgEvent(PIN_UPDATE, payload([pin(1)])));
    expect(store.entries().length).toBe(1);
    feed.onConnectionEvent({ type: 'serverTimeout' }); // transient: the session carries on
    expect(store.entries().length).toBe(1);
    feed.onConnectionEvent({ type: 'disconnected' });
    expect(store.entries()).toEqual([]);
    expect(feed.subscribeOnce()).toBe(true);
    expect(feed.subscribeOnce()).toBe(false);
    expect(sent.length).toBe(2);
  });

  it('feed_request_sendsBuiltMessage', () => {
    const { feed, sent } = makeFeed();
    feed.request({ op: PinOp.Rename, slot: 3, label: 'camp' });
    expect(sent.length).toBe(1);
    expect(opcodeOf(sent[0])).toBe(PIN_REQUEST);
    expect(sent[0][8]).toBe(PinOp.Rename);
    expect(sent[0][9]).toBe(3);
    expect(new TextDecoder().decode(sent[0].subarray(26))).toBe('camp');
  });

  it('feed_request_sendThrows_isLoggedNotThrown', () => {
    const store = new PinStore();
    const logs: string[] = [];
    const feed = new PinFeed({ store, send: () => { throw new Error('down'); }, log: (t) => { logs.push(t); } });
    expect(() => feed.request({ op: PinOp.Clear, slot: 1 })).not.toThrow();
    expect(logs.length).toBe(1);
  });
});

describe('wirePins session', () => {
  /** A connection fake with the real on() wiring: every listener sees every event. */
  function makeSession() {
    const sent: Uint8Array[] = [];
    const listeners: Array<(e: { type: string; data?: unknown }) => void> = [];
    const session = wirePins({ send: (b) => { sent.push(b); }, log: () => {} });
    listeners.push((e) => session.onConnectionEvent(e));
    const emit = (e: { type: string; data?: unknown }) => { for (const l of listeners) l(e); };
    return { session, sent, emit };
  }

  it('wirePins_loginComplete_subscribesOnce_andEventsFillStore', () => {
    const { session, sent, emit } = makeSession();
    session.onLoginComplete();
    session.onLoginComplete();
    expect(sent.length).toBe(1);
    emit(msgEvent(PIN_UPDATE, payload([pin(4)])));
    expect(session.store.entries().map((e) => e.slot)).toEqual([4]);
  });

  it('wirePins_teardown_clears', () => {
    const { session, sent, emit } = makeSession();
    session.onLoginComplete();
    emit(msgEvent(PIN_UPDATE, payload([pin(1)])));
    session.teardown();
    expect(session.store.entries()).toEqual([]);
    session.onLoginComplete(); // re-armed
    expect(sent.length).toBe(2);
  });

  it('wirePins_feedRequestReachesSend', () => {
    const { session, sent } = makeSession();
    session.feed.request({ op: PinOp.ClearAllPlayer });
    expect(opcodeOf(sent[0])).toBe(PIN_REQUEST);
  });
});
