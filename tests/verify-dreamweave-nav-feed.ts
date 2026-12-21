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
import type { NavSendEvent } from '../packages/renderer/src/dreamweave/nav/navFeed.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) GOLDEN[m[1]] = fromHex(m[2]);
}

function rig(seams: { now?: () => number; after?: (fn: () => void, ms: number) => () => void } = {}) {
  const sent: Uint8Array[] = [];
  const logs: string[] = [];
  const session = wireNav({ send: (b) => { sent.push(b); }, log: (t) => { logs.push(t); }, ...seams });
  const route = (payload: Uint8Array, opcode = NAV_ROUTE) =>
    session.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode, payload } });
  return { sent, logs, session, route };
}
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
  it('the golden snapshot gives the route, its steps and the current step', () => {
    const { session, route } = rig();
    session.onLoginComplete();
    route(GOLDEN.snapshot);
    const st = session.store.state;
    expect(st.kind).toBe('route');
    if (st.kind !== 'route') return;
    expect(st.indicator).toBe(2);
    expect(st.current).toBe(1);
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
    expect(session.store.currentStep()?.label).toBe('Take Portal to Holtburg');
  });

  it('pending then a cleared update the store; cleared keeps its reason and leaves nothing active', () => {
    const { session, route } = rig();
    session.onLoginComplete();
    route(GOLDEN.pending);
    expect(session.store.state).toEqual({ kind: 'pending', indicator: 5 });
    expect(session.store.activeIndicator()).toBe(5);
    expect(session.store.currentStep()).toBeNull();
    route(GOLDEN.cleared_arrived);
    // The golden cleared line is about indicator 0, not the pending 5: stale, ignored.
    expect(session.store.state).toEqual({ kind: 'pending', indicator: 5 });
  });

  it('a cleared for the live route ends it with the reason', () => {
    const { session, route } = rig();
    session.onLoginComplete();
    route(GOLDEN.snapshot); // indicator 2
    const cleared = Uint8Array.from(GOLDEN.cleared_arrived);
    cleared[5] = 2;
    route(cleared);
    expect(session.store.state).toEqual({ kind: 'cleared', indicator: 2, reason: NavClearReason.Arrived });
    expect(session.store.activeIndicator()).toBeNull();
    expect(session.store.isActive(2)).toBe(false);
  });

  it('disabled drops the route and flags the feature off; the next snapshot turns it back on', () => {
    const { session, route } = rig();
    session.onLoginComplete();
    route(GOLDEN.snapshot);
    route(GOLDEN.disabled);
    expect(session.store.state.kind).toBe('disabled');
    expect(session.store.enabled).toBe(false);
    expect(session.store.activeIndicator()).toBeNull();
    route(GOLDEN.snapshot);
    expect(session.store.enabled).toBe(true);
    expect(session.store.state.kind).toBe('route');
  });

  it('a new snapshot replaces the held route (one route at a time)', () => {
    const { session, route } = rig();
    session.onLoginComplete();
    route(GOLDEN.snapshot);
    const other = Uint8Array.from(GOLDEN.snapshot);
    other[5] = 4;
    route(other);
    expect(session.store.activeIndicator()).toBe(4);
    expect(session.store.isActive(2)).toBe(false);
  });

  it('subscribers hear every change and can unsubscribe', () => {
    const { session, route } = rig();
    session.onLoginComplete();
    let n = 0;
    const off = session.store.subscribe(() => { n++; });
    route(GOLDEN.pending);
    route(GOLDEN.snapshot);
    expect(n).toBe(2);
    expect(session.store.version).toBe(2);
    off();
    route(GOLDEN.disabled);
    expect(n).toBe(2);
  });

  it('a malformed message is logged once, ignored, and keeps the held state', () => {
    const { session, route, logs } = rig();
    session.onLoginComplete();
    route(GOLDEN.snapshot);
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
    route(GOLDEN.snapshot, 0x44570016);
    session.onConnectionEvent({ type: 'message', data: { type: 'game', opcode: NAV_ROUTE, payload: GOLDEN.snapshot } });
    expect(session.store.state.kind).toBe('none');
  });
});

describe('nav feed: outgoing requests', () => {
  it('startNav sends the golden Start bytes for indicator 0 and the right indicator for a slot', () => {
    const { sent, session } = rig();
    session.onLoginComplete();
    expect(session.feed.startNav(0)).toBe(true);
    expect(hex(sent[1].subarray(4))).toBe(hex(GOLDEN.req_start_quest));
    expect(session.feed.startNav(3)).toBe(true);
    expect(opBytes(sent[2])).toEqual({ op: NavOp.Start, indicator: 3 });
  });

  it('stopNav sends the golden Stop bytes', () => {
    const { sent, session } = rig();
    session.onLoginComplete();
    session.feed.stopNav();
    expect(hex(sent[1].subarray(4))).toBe(hex(GOLDEN.req_stop));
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
    const { sent, session, route } = rig();
    session.onLoginComplete();
    expect(session.feed.startNav(2)).toBe(true);
    expect(session.feed.startNav(2)).toBe(false);
    expect(sent.length).toBe(2);
    // Pending is the acknowledgement, not the answer: still debounced.
    const pending = Uint8Array.from(GOLDEN.pending);
    pending[5] = 2;
    route(pending);
    expect(session.feed.startNav(2)).toBe(false);
    // A different indicator is not debounced.
    expect(session.feed.startNav(4)).toBe(true);
    // The snapshot for 2 is the answer; 2 may start again.
    route(GOLDEN.snapshot);
    expect(session.feed.startNav(2)).toBe(true);
    expect(sent.length).toBe(4);
  });

  it('a cleared answer, a stop, and a disabled each release the debounce', () => {
    const { session, route } = rig();
    session.onLoginComplete();
    session.feed.startNav(0);
    route(GOLDEN.cleared_arrived); // indicator 0
    expect(session.feed.startNav(0)).toBe(true);
    session.feed.stopNav();
    expect(session.feed.startNav(0)).toBe(true);
    route(GOLDEN.disabled);
    expect(session.feed.startNav(0)).toBe(true);
  });

  it('a failing send is logged and does not throw or arm the debounce', () => {
    const logs: string[] = [];
    let fail = true;
    const session = wireNav({ send: () => { if (fail) throw new Error('down'); }, log: (t) => { logs.push(t); } });
    expect(session.feed.startNav(1)).toBe(false);
    expect(logs.length).toBe(1);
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
      { op: 'stop', from: 'questDirections', indicator: null, sent: true },
      { op: 'stop', from: 'unknown', indicator: null, sent: true },
    ]);
  });

  it('a refused Start (bad indicator, debounce) and a failed send are reported as not sent, with why', () => {
    let fail = false;
    const session = wireNav({ send: () => { if (fail) throw new Error('down'); }, log: () => undefined });
    const seen: NavSendEvent[] = [];
    session.feed.onSend = (e) => { seen.push(e); };
    session.onLoginComplete();
    seen.length = 0;
    session.feed.startNav(9, 'a');
    session.feed.startNav(1, 'b');
    session.feed.startNav(1, 'c');
    fail = true;
    session.feed.stopNav('d');
    expect(seen).toEqual([
      { op: 'start', from: 'a', indicator: 9, sent: false, why: 'bad-indicator' },
      { op: 'start', from: 'b', indicator: 1, sent: true },
      { op: 'start', from: 'c', indicator: 1, sent: false, why: 'debounced' },
      { op: 'stop', from: 'd', indicator: null, sent: false, why: 'send-failed' },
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
    const { sent, session, route } = rig();
    session.onLoginComplete();
    route(GOLDEN.snapshot);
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
      advance(ms: number) { t += ms; for (const e of timers) if (e.live && e.at <= t) { e.live = false; e.fn(); } },
    };
  }

  it('an answer for ANOTHER indicator releases a Start the server never answered', () => {
    const c = clock();
    const { sent, session, route } = rig(c);
    session.onLoginComplete();
    expect(session.feed.startNav(2)).toBe(true);
    expect(session.feed.startNav(2)).toBe(false);
    route(GOLDEN.cleared_arrived); // indicator 0: any route message ends the wait
    expect(session.feed.startNav(2)).toBe(true);
    expect(sent.length).toBe(3);
  });

  it('a Start with no answer at all is released after 5 s, not before', () => {
    const c = clock();
    const { sent, session } = rig(c);
    session.onLoginComplete();
    expect(session.feed.startNav(2)).toBe(true);
    c.advance(4999);
    expect(session.feed.startNav(2)).toBe(false);
    c.advance(1);
    expect(session.feed.startNav(2)).toBe(true);
    expect(sent.length).toBe(3);
  });

  it('a Cleared note expires after 8 s, back to empty with a version bump', () => {
    const c = clock();
    const { session, route } = rig(c);
    session.onLoginComplete();
    route(GOLDEN.cleared_arrived);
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
    const { session, route } = rig(c);
    session.onLoginComplete();
    route(GOLDEN.cleared_arrived);
    c.advance(5000);
    route(GOLDEN.snapshot); // a route replaces the note; the old timer must not clear it
    c.advance(10000);
    expect(session.store.state.kind).toBe('route');
    route(GOLDEN.cleared_arrived);
    session.feed.reset();
    session.onLoginComplete();
    route(GOLDEN.snapshot);
    c.advance(10000);
    expect(session.store.state.kind).toBe('route');
  });
});
