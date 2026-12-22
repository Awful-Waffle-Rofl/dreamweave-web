/**
 * DreamWeave Nav-to: store, feed and session wiring (dreamweave/nav).
 * The session is driven only through the object wireNav returns, with a connection fake that delivers events the way
 * aceConnection.on does. Golden bytes are the pinned contract fixture.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  NAV_REQUEST, NAV_ROUTE, NavClearReason, NavOp, NavStepFlag, NavStepKind, buildNavRequestMessage,
} from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { wireNav } from '../packages/renderer/src/dreamweave/nav/wireNav.js';
import { TeleportHandoff } from '../packages/renderer/src/dreamweave/nav/navHost.js';
import type { NavSendEvent } from '../packages/renderer/src/dreamweave/nav/navFeed.js';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) GOLDEN[m[1]] = fromHex(m[2]);
}

function rig(seams: { now?: () => number; after?: (fn: () => void, ms: number) => () => void; every?: (fn: () => void, ms: number) => () => void } = {}) {
  const sent: Uint8Array[] = [];
  const logs: string[] = [];
  const session = wireNav({ send: (b) => { sent.push(b); }, log: (t) => { logs.push(t); }, ...idle(), ...seams });
  const route = (payload: Uint8Array, opcode = NAV_ROUTE) =>
    session.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode, payload } });
  // The server's answer to the last request: its indicator and id echoed, at step 0.
  const answer = (payload: Uint8Array) => {
    const b = Uint8Array.from(payload);
    const req = sent[sent.length - 1]!;
    b[5] = req[9]!; b[12] = 0; b[14] = req[10]!; b[15] = req[11]!;
    route(b);
  };
  return { sent, logs, session, route, answer };
}
/** Nothing to judge the trip by: not in the world, no pins, no tracker. */
const idle = () => ({ body: { inWorld: () => false, movement: () => null, position: () => { throw new Error('not in the world'); } }, teleports: new TeleportHandoff(() => {}), pins: new PinStore(), tracker: new QuestTrackerStore(() => 0) });
/** The golden refusal with this reason. */
const refusal = (reason: number): Uint8Array => { const b = Uint8Array.from(GOLDEN.cleared_arrived); b[13] = reason; return b; };
const idOf = (b: Uint8Array): number => b[10]! | (b[11]! << 8);
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const opBytes = (b: Uint8Array): { op: number; indicator: number } => ({ op: b[8], indicator: b[9] });

describe('nav feed: subscribe', () => {
  it('login-complete sends one Subscribe, and a second login-complete does not repeat it', () => {
    const { sent, session } = rig();
    session.onLoginComplete();
    session.onLoginComplete();
    expect(sent.length).toBe(1);
    expect(hex(sent[0])).toBe(hex(buildNavRequestMessage(NavOp.Subscribe)));
    expect(new DataView(sent[0].buffer).getUint32(0, true)).toBe(NAV_REQUEST);
    expect(hex(sent[0].subarray(4))).toBe(hex(GOLDEN.req_subscribe));
  });

  it('a message before the subscribe is ignored', () => {
    const { session, route } = rig();
    route(GOLDEN.snapshot);
    expect(session.store.state.kind).toBe('none');
    expect(session.store.version).toBe(0);
  });
});

describe('nav feed: inbound messages reach the store', () => {
  it('the golden snapshot answering a Start gives the route and its steps, at step 0', () => {
    const { session, answer } = rig();
    session.onLoginComplete();
    session.feed.startNav(2);
    answer(GOLDEN.snapshot);
    const st = session.store.state;
    expect(st.kind).toBe('route');
    if (st.kind !== 'route') return;
    expect(st.indicator).toBe(2);
    expect(st.current).toBe(0);
    expect(st.steps.map((s) => s.kind)).toEqual([NavStepKind.Recall, NavStepKind.Portal, NavStepKind.Walk]);
    expect(st.steps[0].flags).toBe(NavStepFlag.NoWaypoint | NavStepFlag.ToIndoor);
    expect(st.steps[0].label).toBe('Recall: /dn Drift Network');
    expect(st.steps[1].label).toBe('Take Portal to Holtburg');
    expect(st.steps[1].toCell).toBe(0xa9b4001c);
    expect(st.steps[2].label).toBe('Walk to Pin 2');
    expect(st.steps[2].distance).toBeCloseTo(4.5);
    expect(session.store.activeIndicator()).toBe(2);
    expect(session.store.isActive(2)).toBe(true);
    expect(session.store.isActive(3)).toBe(false);
    expect(session.store.currentStep()?.label).toBe('Recall: /dn Drift Network');
  });

  it('a message nobody asked for changes nothing', () => {
    const { session, route } = rig();
    session.onLoginComplete();
    route(GOLDEN.snapshot);
    route(GOLDEN.pending);
    route(refusal(NavClearReason.TargetGone));
    expect([session.store.state.kind, session.store.version]).toEqual(['none', 0]);
  });

  it('a Start shows pending at once; a refusal ends it with the reason', () => {
    const { session, answer } = rig();
    session.onLoginComplete();
    session.feed.startNav(2);
    expect(session.store.state).toEqual({ kind: 'pending', indicator: 2 });
    answer(refusal(NavClearReason.NoRoute));
    expect(session.store.state).toEqual({ kind: 'cleared', indicator: 2, reason: NavClearReason.NoRoute });
    expect(session.store.activeIndicator()).toBeNull();
  });

  it('disabled drops the route and flags the feature off; the next answered Start turns it back on', () => {
    const { session, route, answer } = rig();
    session.onLoginComplete();
    session.feed.startNav(2);
    answer(GOLDEN.snapshot);
    route(GOLDEN.disabled);
    expect(session.store.state.kind).toBe('disabled');
    expect(session.store.enabled).toBe(false);
    expect(session.store.activeIndicator()).toBeNull();
    session.feed.stopNav();
    expect(session.store.enabled).toBe(false);
    session.feed.startNav(2);
    answer(GOLDEN.snapshot);
    expect(session.store.enabled).toBe(true);
    expect(session.store.state.kind).toBe('route');
  });

  it('a Start for another indicator replaces the held route (one route at a time)', () => {
    const { session, answer } = rig();
    session.onLoginComplete();
    session.feed.startNav(2);
    answer(GOLDEN.snapshot);
    session.feed.startNav(4);
    answer(GOLDEN.snapshot);
    expect(session.store.activeIndicator()).toBe(4);
    expect(session.store.isActive(2)).toBe(false);
  });

  it('subscribers hear every change and can unsubscribe', () => {
    const { session, route, answer } = rig();
    session.onLoginComplete();
    let n = 0;
    const off = session.store.subscribe(() => { n++; });
    session.feed.startNav(2);
    answer(GOLDEN.snapshot);
    expect(n).toBe(2);
    expect(session.store.version).toBe(2);
    off();
    route(GOLDEN.disabled);
    expect(n).toBe(2);
  });

  it('a malformed message is logged once, ignored, and keeps the held state', () => {
    const { session, route, answer, logs } = rig();
    session.onLoginComplete();
    session.feed.startNav(2);
    answer(GOLDEN.snapshot);
    const v = session.store.version;
    route(Uint8Array.from([9, 0, 0, 0]));
    route(Uint8Array.from([9, 0, 0, 0]));
    expect(logs.length).toBe(1);
    expect(session.store.version).toBe(v);
    expect(session.store.state.kind).toBe('route');
  });

  it('other opcodes and non-direct messages are ignored', () => {
    const { session, route } = rig();
    session.onLoginComplete();
    session.feed.startNav(2);
    route(GOLDEN.disabled, 0x44570016);
    session.onConnectionEvent({ type: 'message', data: { type: 'game', opcode: NAV_ROUTE, payload: GOLDEN.disabled } });
    expect(session.store.state.kind).toBe('pending');
  });
});

describe('nav feed: outgoing requests', () => {
  it('startNav sends the golden Start bytes with a request id, a new one each time', () => {
    const { sent, session } = rig();
    session.onLoginComplete();
    expect(session.feed.startNav(0)).toBe(true);
    expect(hex(sent[1].subarray(4, 10))).toBe(hex(GOLDEN.req_start_quest.subarray(0, 6)));
    expect(session.feed.startNav(3)).toBe(true);
    expect(opBytes(sent[2])).toEqual({ op: NavOp.Start, indicator: 3 });
    expect([idOf(sent[1]), idOf(sent[2])]).toEqual([1, 2]);
  });

  it('stopNav sends nothing: the server holds no route', () => {
    const { sent, session } = rig();
    session.onLoginComplete();
    session.feed.startNav(1);
    session.feed.stopNav();
    expect(sent.length).toBe(2);
    expect(session.store.state).toEqual({ kind: 'cleared', indicator: 1, reason: NavClearReason.Stopped });
  });

  it('an out-of-range indicator sends nothing', () => {
    const { sent, session } = rig();
    session.onLoginComplete();
    expect(session.feed.startNav(6)).toBe(false);
    expect(session.feed.startNav(-1)).toBe(false);
    expect(session.feed.startNav(1.5)).toBe(false);
    expect(sent.length).toBe(1);
  });

  it('a double click is debounced until the server answers', () => {
    const { sent, session, route, answer } = rig();
    session.onLoginComplete();
    expect(session.feed.startNav(2)).toBe(true);
    expect(session.feed.startNav(2)).toBe(false);
    expect(sent.length).toBe(2);
    // An old server's Pending is not the answer: still debounced.
    const pending = Uint8Array.from(GOLDEN.pending);
    pending[5] = 2;
    route(pending);
    expect(session.feed.startNav(2)).toBe(false);
    answer(GOLDEN.snapshot);
    expect(session.feed.startNav(2)).toBe(true);
    expect(sent.length).toBe(3);
  });

  it('a refusal, a stop, and a disabled each release the debounce', () => {
    const { session, route, answer } = rig();
    session.onLoginComplete();
    session.feed.startNav(0);
    answer(refusal(NavClearReason.NoRoute));
    expect(session.feed.startNav(0)).toBe(true);
    session.feed.stopNav();
    expect(session.feed.startNav(0)).toBe(true);
    route(GOLDEN.disabled);
    expect(session.feed.startNav(0)).toBe(true);
  });

  it('a failing send is logged and does not throw or arm the debounce', () => {
    const logs: string[] = [];
    let fail = true;
    const session = wireNav({ send: () => { if (fail) throw new Error('down'); }, log: (t) => { logs.push(t); }, ...idle() });
    expect(session.feed.startNav(1)).toBe(false);
    expect(logs.length).toBe(1);
    expect(session.store.state.kind).toBe('none');
    fail = false;
    expect(session.feed.startNav(1)).toBe(true);
  });
});

describe('nav feed: onSend reports every request with its caller', () => {
  it('a Start, a Stop and the Subscribe are reported with the caller tag, an untagged caller is `unknown`', () => {
    const { session } = rig();
    const seen: NavSendEvent[] = [];
    session.feed.onSend = (e) => { seen.push(e); };
    session.onLoginComplete();
    session.feed.startNav(2, 'travel');
    session.feed.stopNav('questDirections');
    session.feed.stopNav();
    expect(seen).toEqual([
      { op: 'subscribe', from: 'session', indicator: null, sent: true },
      { op: 'start', from: 'travel', indicator: 2, sent: true },
      { op: 'stop', from: 'questDirections', indicator: null, sent: false, why: 'local' },
      { op: 'stop', from: 'unknown', indicator: null, sent: false, why: 'local' },
    ]);
  });

  it('a refused Start (bad indicator, debounce) and a failed send are reported as not sent, with why', () => {
    let fail = false;
    const session = wireNav({ send: () => { if (fail) throw new Error('down'); }, log: () => undefined, ...idle() });
    const seen: NavSendEvent[] = [];
    session.feed.onSend = (e) => { seen.push(e); };
    session.onLoginComplete();
    seen.length = 0;
    session.feed.startNav(9, 'a');
    session.feed.startNav(1, 'b');
    session.feed.startNav(1, 'c');
    fail = true;
    session.feed.startNav(2, 'd');
    expect(seen).toEqual([
      { op: 'start', from: 'a', indicator: 9, sent: false, why: 'bad-indicator' },
      { op: 'start', from: 'b', indicator: 1, sent: true },
      { op: 'start', from: 'c', indicator: 1, sent: false, why: 'debounced' },
      { op: 'start', from: 'd', indicator: 2, sent: false, why: 'send-failed' },
    ]);
  });

  it('a listener that throws never breaks the request, and with none set requests behave as before', () => {
    const { sent, session } = rig();
    session.feed.onSend = () => { throw new Error('bad listener'); };
    session.onLoginComplete();
    expect(session.feed.startNav(0, 'x')).toBe(true);
    expect(sent.length).toBe(2);
    session.feed.onSend = null;
    expect(session.feed.startNav(3)).toBe(true);
  });
});

describe('nav feed: relog', () => {
  it('a disconnect clears the store and the next login-complete subscribes again', () => {
    const { sent, session } = rig();
    session.onLoginComplete();
    session.feed.startNav(2);
    session.onConnectionEvent({ type: 'disconnected' });
    expect(session.store.state.kind).toBe('none');
    expect(session.feed.isSubscribed).toBe(false);
    session.onLoginComplete();
    expect(sent.filter((b) => b[8] === NavOp.Subscribe).length).toBe(2);
    // The debounce was released too.
    expect(session.feed.startNav(2)).toBe(true);
  });

  it('teardown does the same, and is a no-op bump when the store is already empty', () => {
    const { session, route } = rig();
    session.onLoginComplete();
    route(GOLDEN.disabled);
    session.teardown();
    expect(session.store.state.kind).toBe('none');
    expect(session.store.enabled).toBe(true);
    const v = session.store.version;
    session.teardown();
    expect(session.store.version).toBe(v);
  });
});

describe('nav feed: Start wait and Cleared note expiry', () => {
  /** A fake clock and timer list: `advance` moves time and fires the timers that fell due. */
  function clock() {
    let t = 1000;
    const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
    return {
      now: () => t,
      after: (fn: () => void, ms: number) => { const e = { at: t + ms, fn, live: true }; timers.push(e); return () => { e.live = false; }; },
      every: (fn: () => void, ms: number) => {
        let cancelled = false;
        const next = (at: number): void => { timers.push({ at, fn: () => { if (cancelled) return; next(at + ms); fn(); }, live: true }); };
        next(t + ms);
        return () => { cancelled = true; };
      },
      advance(ms: number) {
        const until = t + ms;
        for (;;) {
          const due = timers.filter((e) => e.live && e.at <= until).sort((a, b) => a.at - b.at)[0];
          if (!due) break;
          t = due.at; due.live = false; due.fn();
        }
        t = until;
      },
    };
  }

  it('a Start with no answer is sent again after 10 s and given up after 20 s, then may be pressed again', () => {
    const c = clock();
    const { sent, session } = rig(c);
    session.onLoginComplete();
    expect(session.feed.startNav(2)).toBe(true);
    c.advance(9999);
    expect(sent.length).toBe(2);
    c.advance(1);
    expect(hex(sent[2]!)).toBe(hex(sent[1]!));
    expect(session.feed.startNav(2)).toBe(false);
    c.advance(10_000);
    expect(session.store.state.kind).toBe('cleared');
    expect(session.feed.startNav(2)).toBe(true);
    expect(sent.length).toBe(4);
  });

  it('a Cleared note expires after 8 s, back to empty with a version bump', () => {
    const c = clock();
    const { session, answer } = rig(c);
    session.onLoginComplete();
    session.feed.startNav(0);
    answer(refusal(NavClearReason.NoRoute));
    expect(session.store.state.kind).toBe('cleared');
    const v = session.store.version;
    c.advance(7999);
    expect(session.store.state.kind).toBe('cleared');
    c.advance(1);
    expect(session.store.state.kind).toBe('none');
    expect(session.store.version).toBe(v + 1);
  });

  it('a newer route message cancels the pending expiry, and reset cancels it too', () => {
    const c = clock();
    const { session, answer } = rig(c);
    session.onLoginComplete();
    session.feed.startNav(0);
    answer(refusal(NavClearReason.NoRoute));
    c.advance(5000);
    session.feed.startNav(0); // a route replaces the note; the old timer must not clear it
    answer(GOLDEN.snapshot);
    c.advance(10000);
    expect(session.store.state.kind).toBe('route');
    session.feed.startNav(0);
    answer(refusal(NavClearReason.NoRoute));
    session.feed.reset();
    session.onLoginComplete();
    session.feed.startNav(0);
    answer(GOLDEN.snapshot);
    c.advance(10000);
    expect(session.store.state.kind).toBe('route');
  });
});
