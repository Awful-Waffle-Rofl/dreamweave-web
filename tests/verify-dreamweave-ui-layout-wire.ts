/**
 * DreamWeave UI layout: wire codec and session feed (the request asks for version 2; the v1 golden bytes still hold).
 * Golden bytes come from tests/fixtures/dreamweave-ui-layout-v1-golden.hex (the ACE encoder's pinned constants).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  UI_LAYOUT_REQUEST, UI_LAYOUT_SAVE, UI_LAYOUT_UPDATE, UI_LAYOUT_WIRE_VERSION,
  buildUiLayoutRequestMessage, buildUiLayoutSaveMessage, parseUiLayoutUpdate,
} from '../packages/renderer/src/dreamweave/ui/snap/uiLayoutWire.js';
import { REQUEST_MAX_ATTEMPTS, REQUEST_RETRY_MS, SAVE_MIN_INTERVAL_MS, wireUiLayout } from '../packages/renderer/src/dreamweave/ui/snap/uiLayoutSession.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-ui-layout-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) GOLDEN[m[1]] = fromHex(m[2]);
}
const GOLDEN_JSON = '{"v":1,"windows":{"2":{"to":"8","edge":"top","align":"left"},"14":{"h":"right","v":"top","dx":0,"dy":0}}}';
const op = (b: Uint8Array): number => new DataView(b.buffer, b.byteOffset).getUint32(0, true);

describe('ui layout v1 wire', () => {
  it('constants and request', () => {
    expect([UI_LAYOUT_REQUEST, UI_LAYOUT_UPDATE, UI_LAYOUT_SAVE, UI_LAYOUT_WIRE_VERSION]).toEqual([0x4457000f, 0x44570010, 0x44570011, 2]);
    expect(Array.from(buildUiLayoutRequestMessage())).toEqual([0x0f, 0, 0x57, 0x44, 2, 0, 0, 0]);
  });
  it('golden update parses to the layout json, with the server version', () => {
    expect(parseUiLayoutUpdate(GOLDEN.update)).toEqual({ ok: true, msg: { kind: 'layout', json: GOLDEN_JSON }, version: 1 });
  });
  it('golden none parses', () => {
    expect(parseUiLayoutUpdate(GOLDEN.none)).toEqual({ ok: true, msg: { kind: 'none' }, version: 1 });
  });
  it('a version 2 reply parses, and a save can be built as version 2', () => {
    const v2 = GOLDEN.update.slice(); v2[0] = 2;
    expect(parseUiLayoutUpdate(v2)).toMatchObject({ ok: true, version: 2 });
    expect(new DataView(buildUiLayoutSaveMessage('{}', 2).buffer).getUint32(4, true)).toBe(2);
  });
  it('golden save is built byte for byte', () => {
    const m = buildUiLayoutSaveMessage(GOLDEN_JSON);
    expect(op(m)).toBe(UI_LAYOUT_SAVE);
    expect(Array.from(m.slice(4))).toEqual(Array.from(GOLDEN.save));
  });
  it('rejects bad payloads without throwing', () => {
    expect(parseUiLayoutUpdate(GOLDEN.update.slice(0, 50)).ok).toBe(false);
    expect(parseUiLayoutUpdate(new Uint8Array(3)).ok).toBe(false);
    const v3 = GOLDEN.update.slice(); v3[0] = 3;
    expect(parseUiLayoutUpdate(v3).ok).toBe(false);
    const k9 = GOLDEN.update.slice(); k9[4] = 9;
    expect(parseUiLayoutUpdate(k9).ok).toBe(false);
    const badUtf8 = GOLDEN.update.slice(); badUtf8[12] = 0xff;
    expect(parseUiLayoutUpdate(badUtf8).ok).toBe(false);
    expect(parseUiLayoutUpdate(null as unknown as Uint8Array).ok).toBe(false);
  });
  it('save size limits', () => {
    expect(() => buildUiLayoutSaveMessage('x'.repeat(8193))).toThrow(RangeError);
    expect(() => buildUiLayoutSaveMessage('')).toThrow(RangeError);
    expect(buildUiLayoutSaveMessage('x'.repeat(8192)).length).toBe(12 + 8192);
  });
});

function harness() {
  let t = 0;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const sent: Uint8Array[] = [];
  const loaded: Array<string | null> = [];
  const logs: string[] = [];
  const s = wireUiLayout({
    send: (b) => { sent.push(b); },
    log: (x) => { logs.push(x); },
    onLoaded: (j) => { loaded.push(j); },
    now: () => t,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: t + ms }); return id; },
    clearTimer: (h) => { timers.delete(h as number); },
  });
  const advance = (to: number): void => {
    for (;;) {
      const due = [...timers.entries()].filter(([, v]) => v.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      t = due[1].at;
      due[1].fn();
    }
    t = to;
  };
  const fireAll = (): void => { for (const [id, v] of [...timers]) { timers.delete(id); v.fn(); } };
  const update = (payload: Uint8Array) => ({ type: 'message', data: { type: 'direct', opcode: UI_LAYOUT_UPDATE, payload } });
  return { s, sent, loaded, logs, advance, fireAll, timers, update };
}
const savedJson = (b: Uint8Array): string => new TextDecoder().decode(b.slice(12));

function answer(h: ReturnType<typeof harness>): void {
  h.s.request();
  h.s.onConnectionEvent(h.update(GOLDEN.update));
}

describe('ui layout session', () => {
  it('save before the layout reply sends nothing and arms no timer', () => {
    const h = harness();
    h.s.save('a');
    expect(h.sent.length).toBe(0);
    expect(h.timers.size).toBe(0);
    h.s.request();
    h.s.save('b');
    expect(h.sent.length).toBe(1);
    expect(h.timers.size).toBe(1); // the request retry only, no save timer
  });
  it('save after the reply sends', () => {
    const h = harness();
    answer(h);
    h.s.save('a');
    expect(h.sent.length).toBe(2);
    expect(savedJson(h.sent[1])).toBe('a');
  });
  it('trailing throttle: first sends, later collapse to the latest at 650 ms', () => {
    const h = harness();
    answer(h);
    h.s.save('a');
    expect(h.sent.length).toBe(2);
    h.advance(100); h.s.save('b');
    h.advance(200); h.s.save('c');
    expect(h.sent.length).toBe(2);
    h.advance(649);
    expect(h.sent.length).toBe(2);
    h.advance(650);
    expect(h.sent.length).toBe(3);
    expect(savedJson(h.sent[2])).toBe('c');
    expect(SAVE_MIN_INTERVAL_MS).toBe(650);
  });
  it('a save after the interval sends at once', () => {
    const h = harness();
    answer(h);
    h.s.save('a'); h.advance(700); h.s.save('b');
    expect(h.sent.length).toBe(3);
  });
  it('teardown cancels a pending save', () => {
    const h = harness();
    answer(h);
    h.s.save('a'); h.s.save('b');
    expect(h.timers.size).toBe(1);
    h.s.teardown();
    expect(h.timers.size).toBe(0);
    h.fireAll(); h.advance(5000);
    expect(h.sent.length).toBe(2);
  });
  it('request sends until answered; an update answers it', () => {
    const h = harness();
    expect(h.s.request()).toBe(true);
    expect(h.s.request()).toBe(true);
    expect(h.sent.length).toBe(2);
    expect(h.s.onConnectionEvent(h.update(GOLDEN.update))).toBe(true);
    expect(h.s.answered).toBe(true);
    expect(h.loaded).toEqual([GOLDEN_JSON]);
    expect(h.s.request()).toBe(false);
    expect(h.sent.length).toBe(2);
  });
  it('none loads null', () => {
    const h = harness();
    h.s.request();
    h.s.onConnectionEvent(h.update(GOLDEN.none));
    expect(h.loaded).toEqual([null]);
  });
  it('an update with no prior request is ignored', () => {
    const h = harness();
    expect(h.s.onConnectionEvent(h.update(GOLDEN.update))).toBe(true);
    expect(h.loaded).toEqual([]);
    expect(h.s.answered).toBe(false);
  });
  it('a malformed update is logged and leaves the session unanswered', () => {
    const h = harness();
    h.s.request();
    h.s.onConnectionEvent(h.update(GOLDEN.update.slice(0, 20)));
    expect(h.loaded).toEqual([]);
    expect(h.s.answered).toBe(false);
    expect(h.logs.length).toBe(1);
  });
  it('disconnected re-arms the session', () => {
    const h = harness();
    h.s.request();
    h.s.onConnectionEvent(h.update(GOLDEN.update));
    expect(h.s.onConnectionEvent({ type: 'disconnected' })).toBe(false);
    expect(h.s.answered).toBe(false);
    expect(h.s.request()).toBe(true);
  });
  it('unrelated events are not consumed', () => {
    const h = harness();
    expect(h.s.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: 1, payload: new Uint8Array(0) } })).toBe(false);
    expect(h.s.onConnectionEvent({ type: 'connected' })).toBe(false);
  });
  it('retries an unanswered request, and stops once answered', () => {
    const h = harness();
    h.s.request();
    h.advance(REQUEST_RETRY_MS);
    expect(h.sent.length).toBe(2);
    h.s.onConnectionEvent(h.update(GOLDEN.update));
    expect(h.timers.size).toBe(0);
    h.advance(REQUEST_RETRY_MS * 4);
    expect(h.sent.length).toBe(2);
  });
  it('gives up after the max attempts with one log line', () => {
    const h = harness();
    h.s.request();
    h.advance(REQUEST_RETRY_MS * 20);
    expect(h.sent.length).toBe(REQUEST_MAX_ATTEMPTS);
    expect(h.logs.length).toBe(1);
    expect(h.timers.size).toBe(0);
  });
  it('a second request() while a retry is pending does not stack a timer', () => {
    const h = harness();
    h.s.request(); h.s.request();
    expect(h.timers.size).toBe(1);
  });
  it('teardown stops the retries', () => {
    const h = harness();
    h.s.request();
    h.s.teardown();
    expect(h.timers.size).toBe(0);
    h.advance(REQUEST_RETRY_MS * 4);
    expect(h.sent.length).toBe(1);
  });
});
