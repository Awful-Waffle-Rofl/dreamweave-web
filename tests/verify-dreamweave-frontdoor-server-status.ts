/**
 * DreamWeave front door: the server status poller (frontdoor/serverStatus.ts) and its pill in the door.
 *
 * Covers: the URL rule (wss -> https, ws -> http, path kept, trailing slash dropped); the body contract; 30 s while
 * online and 15 s otherwise; hidden tab pauses and a visible tab fetches at once when the last result is stale; 404
 * hides the pill and ends polling; a network error, a bad HTTP status and a malformed body are `unknown`; one request
 * in flight at most; `stop()` cancels the timer and ignores a late response; the door starts the poller on mount and
 * `resume()`, never polls between `suspend()` and `resume()`, and a status change keeps the header element.
 * No real timers: fetch, timers, clock and visibility are fakes.
 */
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import {
  createServerStatusPoller, parseStatusBody, statusUrl, STATUS_HIDDEN_RETRY_MS, STATUS_ONLINE_MS, STATUS_RETRY_MS, STATUS_TIMEOUT_MS,
  type PollerDeps, type ServerStatus, type StatusFetchResponse,
} from '../packages/renderer/src/dreamweave/frontdoor/serverStatus.js';
import { mountFrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/index.js';
import { createFrontDoor, instantClock, type FrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import type { FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { HEADER_COPY } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { resetReturnWiring } from '../packages/renderer/src/dreamweave/return/wiring.js';

/** A manual clock: timers fire only when `advance` passes them; `now` moves with it. */
class FakeTime {
  t = 1_000_000;
  private next = 1;
  timers = new Map<number, { at: number; fn: () => void }>();
  setTimeout = (fn: () => void, ms: number): unknown => { const id = this.next++; this.timers.set(id, { at: this.t + ms, fn }); return id; };
  clearTimeout = (id: unknown): void => { this.timers.delete(id as number); };
  now = (): number => this.t;
  /** Move time forward, firing due timers in order (each may schedule more). */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.t = Math.max(this.t, due[1].at);
      due[1].fn();
      await flush();
    }
    this.t = end;
  }
  /** Pending timers other than the 5 s request deadline. */
  pollTimers(): number { return [...this.timers.values()].filter((x) => x.at - this.t !== STATUS_TIMEOUT_MS).length; }
}
const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

type Reply = { status?: number; body?: unknown; throws?: boolean; badJson?: boolean };
class FakeNet {
  calls: Array<{ url: string; signal: AbortSignal }> = [];
  replies: Reply[] = [];
  /** When set, a call does not answer until `release()`. */
  hold = false;
  private waiting: Array<() => void> = [];
  fetch = async (url: string, init: { signal: AbortSignal; cache: 'no-store' }): Promise<StatusFetchResponse> => {
    this.calls.push({ url, signal: init.signal });
    if (init.cache !== 'no-store') throw new Error('status must be fetched with cache: no-store');
    const r = this.replies.length > 1 ? this.replies.shift()! : this.replies[0] ?? { body: { server: 'online' } };
    if (this.hold) await new Promise<void>((res, rej) => { this.waiting.push(res); init.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))); });
    if (r.throws) throw new TypeError('network down');
    const status = r.status ?? 200;
    return { status, ok: status >= 200 && status < 300, json: async () => { if (r.badJson) throw new SyntaxError('bad json'); return r.body; } };
  };
  release(): void { for (const w of this.waiting.splice(0)) w(); }
}
class FakeVisibility {
  isHidden = false;
  fns = new Set<() => void>();
  src = { hidden: () => this.isHidden, onChange: (fn: () => void) => { this.fns.add(fn); return () => { this.fns.delete(fn); }; } };
  set(hidden: boolean): void { this.isHidden = hidden; for (const f of [...this.fns]) f(); }
}
const body = (server: string) => ({ body: { server, checkedAt: '2026-12-04T10:00:00.000Z', since: null } });

function rig(url = 'https://dw.test/relay/status') {
  const time = new FakeTime();
  const net = new FakeNet();
  const vis = new FakeVisibility();
  const seen: ServerStatus[] = [];
  const deps: PollerDeps = { url, fetch: net.fetch, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout, now: time.now, visibility: vis.src, onStatus: (s) => seen.push(s) };
  return { time, net, vis, seen, deps, poller: createServerStatusPoller(deps) };
}

describe('statusUrl: the bridge URL rule', () => {
  it('wss -> https and ws -> http, path kept, trailing slash dropped, /status appended', () => {
    expect(statusUrl('wss://dw.test/relay')).toBe('https://dw.test/relay/status');
    expect(statusUrl('ws://localhost:9080/relay')).toBe('http://localhost:9080/relay/status');
    expect(statusUrl('wss://dw.test/relay/')).toBe('https://dw.test/relay/status');
    expect(statusUrl('wss://dw.test')).toBe('https://dw.test/status');
    expect(statusUrl('wss://dw.test/')).toBe('https://dw.test/status');
    expect(statusUrl('WSS://dw.test/relay')).toBe('https://dw.test/relay/status');
  });
  it('a query or fragment is dropped, never glued into the path (a Custom world\'s ?proto=ac1999)', () => {
    expect(statusUrl('wss://dw.test/relay?proto=ac1999')).toBe('https://dw.test/relay/status');
    expect(statusUrl('wss://dw.test/relay/?x=1&y=2')).toBe('https://dw.test/relay/status');
    expect(statusUrl('ws://localhost:9080?x=1')).toBe('http://localhost:9080/status');
    expect(statusUrl('wss://dw.test/relay#frag')).toBe('https://dw.test/relay/status');
    expect(statusUrl('wss://dw.test/relay?a=1#frag')).toBe('https://dw.test/relay/status');
    expect(statusUrl('wss://?x=1')).toBeNull();
  });
  it('anything that is not ws or wss has no status URL', () => {
    for (const bad of ['', 'https://dw.test/relay', 'dw.test', 'wss://', 'wss:///']) expect(statusUrl(bad), bad).toBeNull();
  });
});

describe('parseStatusBody: the wire contract', () => {
  it('accepts the three server values and nothing else', () => {
    for (const s of ['online', 'offline', 'unknown']) expect(parseStatusBody({ server: s, checkedAt: null, since: null })).toBe(s);
    for (const bad of [null, undefined, 'online', 42, [], {}, { server: 'up' }, { server: 1 }, { server: 'ONLINE' }]) expect(parseStatusBody(bad)).toBeNull();
  });
});

describe('the poller: intervals', () => {
  it('fetches at once on start, the pinned URL with cache: no-store, then every 30 s while online', async () => {
    const r = rig();
    r.net.replies = [body('online')];
    r.poller.start();
    await flush();
    expect(r.net.calls.map((c) => c.url)).toEqual(['https://dw.test/relay/status']);
    expect(r.seen).toEqual(['online']);
    await r.time.advance(STATUS_ONLINE_MS - 1);
    expect(r.net.calls.length).toBe(1);
    await r.time.advance(1);
    expect(r.net.calls.length).toBe(2);
    await r.time.advance(STATUS_ONLINE_MS);
    expect(r.net.calls.length).toBe(3);
    r.poller.stop();
  });
  it('polls every 15 s while offline or unknown, and goes back to 30 s once online', async () => {
    const r = rig();
    r.net.replies = [body('offline'), body('unknown'), body('online'), body('online')];
    r.poller.start();
    await flush();
    expect(r.seen).toEqual(['offline']);
    await r.time.advance(STATUS_RETRY_MS);
    expect(r.seen).toEqual(['offline', 'unknown']);
    await r.time.advance(STATUS_RETRY_MS);
    expect(r.seen).toEqual(['offline', 'unknown', 'online']);
    await r.time.advance(STATUS_RETRY_MS);
    expect(r.net.calls.length).toBe(3); // 15 s after an online answer is too early
    await r.time.advance(STATUS_RETRY_MS);
    expect(r.net.calls.length).toBe(4);
    r.poller.stop();
  });
});

describe('the poller: visibility', () => {
  it('a hidden tab polls nothing; a tab shown after a stale result fetches at once', async () => {
    const r = rig();
    r.net.replies = [body('online')];
    r.poller.start();
    await flush();
    expect(r.net.calls.length).toBe(1);
    r.vis.set(true);
    expect(r.time.pollTimers()).toBe(0);
    await r.time.advance(10 * 60_000);
    expect(r.net.calls.length).toBe(1);
    r.vis.set(false);
    await flush();
    expect(r.net.calls.length).toBe(2); // stale (10 min old): at once
    r.poller.stop();
  });
  it('a tab shown while the last result is fresh waits out the rest of the interval instead of fetching', async () => {
    const r = rig();
    r.net.replies = [body('online')];
    r.poller.start();
    await flush();
    await r.time.advance(10_000);
    r.vis.set(true);
    await r.time.advance(5_000);
    r.vis.set(false);
    await flush();
    expect(r.net.calls.length).toBe(1);
    await r.time.advance(14_999);
    expect(r.net.calls.length).toBe(1);
    await r.time.advance(1);
    expect(r.net.calls.length).toBe(2);
    r.poller.stop();
  });
  it('starting while hidden fetches nothing until the tab is shown', async () => {
    const r = rig();
    r.vis.isHidden = true;
    r.poller.start();
    await flush();
    expect(r.net.calls.length).toBe(0);
    r.vis.set(false);
    await flush();
    expect(r.net.calls.length).toBe(1);
    r.poller.stop();
  });
});

describe('the poller: answers', () => {
  it('404 hides the pill and retries every 5 min (visible tab only); a later valid body shows the pill again', async () => {
    const r = rig();
    r.net.replies = [{ status: 404, body: 'nope' }, body('online')];
    r.poller.start();
    await flush();
    expect(r.seen).toEqual(['hidden']);
    await r.time.advance(STATUS_HIDDEN_RETRY_MS - 1);
    expect(r.net.calls.length).toBe(1);
    r.vis.set(true); // a hidden tab: no fetch, however long
    await r.time.advance(60 * 60_000);
    expect(r.net.calls.length).toBe(1);
    r.vis.set(false); // shown after a stale result: at once
    await flush();
    expect(r.net.calls.length).toBe(2);
    expect(r.seen).toEqual(['hidden', 'online']);
    await r.time.advance(STATUS_ONLINE_MS);
    expect(r.net.calls.length).toBe(3);
    r.poller.stop();
  });
  it('a 404 that persists keeps retrying on the 5 min cadence', async () => {
    const r = rig();
    r.net.replies = [{ status: 404 }];
    r.poller.start();
    await flush();
    await r.time.advance(STATUS_HIDDEN_RETRY_MS);
    expect(r.net.calls.length).toBe(2);
    await r.time.advance(STATUS_HIDDEN_RETRY_MS);
    expect(r.net.calls.length).toBe(3);
    expect(r.seen).toEqual(['hidden', 'hidden', 'hidden']);
    r.poller.stop();
  });
  it('a network error, a non-404 HTTP error, a malformed body and a bad JSON body are all unknown (and retried in 15 s)', async () => {
    for (const reply of [{ throws: true }, { status: 500, body: { server: 'online' } }, { body: { server: 'sideways' } }, { body: 'online' }, { badJson: true }] as Reply[]) {
      const r = rig();
      r.net.replies = [reply];
      r.poller.start();
      await flush();
      expect(r.seen, JSON.stringify(reply)).toEqual(['unknown']);
      await r.time.advance(STATUS_RETRY_MS);
      expect(r.net.calls.length, JSON.stringify(reply)).toBe(2);
      r.poller.stop();
    }
  });
  it('a request that never answers is aborted after 5 s and reads unknown', async () => {
    const r = rig();
    r.net.hold = true;
    r.poller.start();
    await flush();
    expect(r.net.calls[0].signal.aborted).toBe(false);
    await r.time.advance(STATUS_TIMEOUT_MS);
    expect(r.net.calls[0].signal.aborted).toBe(true);
    await flush();
    expect(r.seen).toEqual(['unknown']);
    r.poller.stop();
  });
});

describe('the poller: one request at a time, and stop', () => {
  it('never has two requests in flight (a visibility flip during a request does not start another)', async () => {
    const r = rig();
    r.net.hold = true;
    r.poller.start();
    await flush();
    r.vis.set(true);
    r.vis.set(false);
    r.poller.start(); // a second start is a no-op
    await flush();
    expect(r.net.calls.length).toBe(1);
    r.net.hold = false;
    r.net.release();
    await flush();
    expect(r.seen).toEqual(['online']);
    expect(r.net.calls.length).toBe(1);
    r.poller.stop();
  });
  it('stop() cancels the pending timer, aborts the request and ignores a late response', async () => {
    const r = rig();
    r.net.replies = [body('online')];
    r.poller.start();
    await flush();
    expect(r.time.pollTimers()).toBe(1);
    expect(r.vis.fns.size).toBe(1);
    r.poller.stop();
    expect(r.vis.fns.size).toBe(0); // the visibility listener is removed
    expect(r.time.timers.size).toBe(0);
    await r.time.advance(5 * 60_000);
    expect(r.net.calls.length).toBe(1);

    const late = rig();
    late.net.hold = true;
    late.poller.start();
    await flush();
    late.poller.stop();
    expect(late.net.calls[0].signal.aborted).toBe(true);
    expect(late.time.timers.size).toBe(0);
    late.net.hold = false;
    late.net.release();
    await flush();
    expect(late.seen).toEqual([]);
    await late.time.advance(5 * 60_000);
    expect(late.net.calls.length).toBe(1);
  });
  it('a late response from a stopped run does not touch the restarted run', async () => {
    const r = rig();
    r.net.hold = true;
    r.net.replies = [body('offline'), body('online')];
    r.poller.start();
    await flush();
    r.poller.stop();
    r.poller.start(); // a second request now in flight, while the first one is still unanswered
    await flush();
    expect(r.net.calls.length).toBe(2);
    r.net.hold = false;
    r.net.release();
    await flush();
    expect(r.seen).toEqual(['online']); // the first run's 'offline' was dropped, not applied
    r.poller.stop();
  });
});

describe('the front door pill', () => {
  const dom = async () => { const win = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 }); return { win, doc: win.document as Document }; };
  const fakeClient = () => ({ readState: async () => null, dispose: () => undefined });
  async function door() {
    const { win, doc } = await dom();
    const time = new FakeTime(); const net = new FakeNet(); const vis = new FakeVisibility();
    const d: FrontDoor = createFrontDoor({
      doc, clock: instantClock(),
      account: { server: 'dreamweave', bridgeUrl: 'wss://dw.test/relay', welcomeDelayMs: 0, list: async () => ({ kind: 'unreachable' }), save: async () => undefined, getStored: async () => null },
      files: { client: () => fakeClient() as unknown as FilesClientLike, pick: async () => [] },
      prefill: async () => null,
      serverStatus: { url: 'https://dw.test/relay/status', fetch: net.fetch, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout, now: time.now, visibility: vis.src },
    });
    return { win, doc, d, time, net, vis };
  }
  const pill = (doc: Document) => doc.querySelector<HTMLElement>('[data-role="server-status"]')!;

  it('shows Checking... first, then each state with its own dot colour class and label; the header element keeps its identity', async () => {
    const r = await door();
    try {
      const header = r.doc.querySelector('.dwfd-header')!;
      const p = pill(r.doc);
      expect(p.dataset.status).toBe('checking');
      expect(p.textContent).toBe(HEADER_COPY.statusChecking);
      await flush(); // the mount's own first fetch (default reply: online)
      r.net.replies = [body('offline'), body('unknown'), { status: 404 }];
      expect(pill(r.doc)).toBe(p);
      expect([p.dataset.status, p.textContent, p.hidden]).toEqual(['online', HEADER_COPY.statusOnline, false]);
      expect(p.getAttribute('role')).toBe('status');
      expect(p.hasAttribute('aria-label')).toBe(false); // screen readers read the visible text
      await r.time.advance(STATUS_ONLINE_MS);
      expect([p.dataset.status, p.textContent]).toEqual(['offline', HEADER_COPY.statusOffline]);
      await r.time.advance(STATUS_RETRY_MS);
      expect([p.dataset.status, p.textContent]).toEqual(['unknown', HEADER_COPY.statusUnknown]);
      await r.time.advance(STATUS_RETRY_MS);
      expect([p.dataset.status, p.hidden]).toEqual(['hidden', true]);
      expect(r.doc.querySelector('.dwfd-header')).toBe(header);
    } finally { r.d.dispose(); resetReturnWiring(); }
  });
  it('is right of the nav links on the Start header', async () => {
    const r = await door();
    try {
      const header = r.doc.querySelector('.dwfd-header') as HTMLElement;
      expect(header.dataset.variant).toBe('start');
      const kids = [...header.children];
      expect(kids.indexOf(pill(r.doc))).toBe(kids.findIndex((k) => k.classList.contains('dwfd-nav')) + 1);
    } finally { r.d.dispose(); resetReturnWiring(); }
  });
  it('suspend() stops the poller (no fetch, no timer) and resume() starts it again; dispose() stops it', async () => {
    const r = await door();
    try {
      await flush();
      expect(r.net.calls.length).toBe(1);
      expect(r.vis.fns.size).toBe(1);
      r.d.suspend();
      expect(r.vis.fns.size).toBe(0);
      expect(r.time.timers.size).toBe(0);
      await r.time.advance(10 * 60_000);
      r.vis.set(true); r.vis.set(false);
      await flush();
      expect(r.net.calls.length).toBe(1);
      r.d.resume({ notice: null });
      await flush();
      expect(r.net.calls.length).toBe(2);
      expect(pill(r.doc).dataset.status).toBe('online'); // the rebuilt header carries the state
      expect(r.vis.fns.size).toBe(1);
      r.d.dispose();
      expect(r.vis.fns.size).toBe(0);
      expect(r.time.timers.size).toBe(0);
      await r.time.advance(10 * 60_000);
      expect(r.net.calls.length).toBe(2);
    } finally { r.d.dispose(); resetReturnWiring(); }
  });
  it('resume() shows "Checking..." at once (the pre-world value is stale), before the first fetch answers', async () => {
    const r = await door();
    try {
      await flush();
      expect(pill(r.doc).dataset.status).toBe('online');
      r.d.suspend();
      r.net.hold = true; // the first fetch after resume does not answer until released
      r.d.resume({ notice: null });
      expect(pill(r.doc).dataset.status).toBe('checking');
      expect(pill(r.doc).textContent).toBe(HEADER_COPY.statusChecking);
      await flush();
      expect(r.net.calls.length).toBe(2);
      expect(pill(r.doc).dataset.status).toBe('checking');
      r.net.hold = false;
      r.net.release();
      await flush();
      expect(pill(r.doc).dataset.status).toBe('online');
    } finally { r.d.dispose(); resetReturnWiring(); }
  });
  it('a door without serverStatus never fetches and hides the pill (never "Checking..." forever)', async () => {
    const { doc } = await dom();
    const d = createFrontDoor({
      doc, clock: instantClock(),
      account: { server: 'dreamweave', bridgeUrl: 'wss://dw.test/relay', welcomeDelayMs: 0, list: async () => ({ kind: 'unreachable' }), save: async () => undefined, getStored: async () => null },
      files: { client: () => fakeClient() as unknown as FilesClientLike, pick: async () => [] },
      prefill: async () => null,
    });
    try { expect([pill(doc).dataset.status, pill(doc).hidden]).toEqual(['hidden', true]); } finally { d.dispose(); resetReturnWiring(); }
  });

  describe('mountFrontDoor derives the status URL from the bridge URL', () => {
    async function mount(bridgeUrl: string) {
      const { doc } = await dom();
      const calls: string[] = [];
      const win = doc.defaultView as unknown as { fetch: unknown };
      const prior = win.fetch;
      win.fetch = async (url: string) => { calls.push(url); return { status: 200, ok: true, json: async () => ({ server: 'online' }) }; };
      const d = mountFrontDoor({ bridgeUrl, doc, onPlay: () => undefined, overrides: { prefill: async () => null } });
      await flush();
      return { d, doc, calls, restore: () => { win.fetch = prior; d.dispose(); resetReturnWiring(); } };
    }
    it('wss://dw.test/relay fetches https://dw.test/relay/status first', async () => {
      const m = await mount('wss://dw.test/relay');
      try { expect(m.calls[0]).toBe('https://dw.test/relay/status'); } finally { m.restore(); }
    });
    it('an empty bridge URL makes no call', async () => {
      const m = await mount('');
      try { expect(m.calls).toEqual([]); expect([pill(m.doc).dataset.status, pill(m.doc).hidden]).toEqual(['hidden', true]); } finally { m.restore(); }
    });
  });
});
