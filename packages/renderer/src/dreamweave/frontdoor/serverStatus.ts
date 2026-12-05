/**
 * DreamWeave front door: the server status poller. It asks the relay's same-origin `GET <bridge>/status` (the relay
 * answers from a cached silent ping of ACE, see services/ws-tcp-bridge) on a lazy interval and reports one of the
 * pill's states. Everything it touches (fetch, timers, clock, page visibility) is injectable, so tests never wait.
 *
 * Rules: 30 s while online, 15 s while offline / unknown / checking; nothing while the tab is hidden (a tab that
 * becomes visible fetches at once when the last result is 30 s old or older); at most one request in flight; a 5 s
 * request deadline; 404 = the relay predates the feature (web deployed first), so the pill is hidden and the check slows to every 5 min; a network error,
 * another HTTP status or a body that is not the contract is `unknown`. `stop()` cancels the pending timer and the
 * request, and a response that arrives afterwards changes nothing.
 */

/** What the pill shows. `checking` is the state before the first answer; `hidden` removes the pill. */
export type ServerStatus = 'checking' | 'online' | 'offline' | 'unknown' | 'hidden';

export const STATUS_ONLINE_MS = 30_000;
export const STATUS_RETRY_MS = 15_000;
export const STATUS_TIMEOUT_MS = 5_000;
/** After a 404 the pill stays hidden and the relay is asked again this often (a later valid body shows it). */
export const STATUS_HIDDEN_RETRY_MS = 300_000;

/**
 * The relay's status URL from the bridge URL: `wss:` becomes `https:` and `ws:` becomes `http:`, a trailing `/` goes,
 * `/status` is appended (path kept, so `wss://h/relay` gives `https://h/relay/status`). A query or fragment on the
 * bridge URL (a Custom world's `?proto=ac1999`) is dropped, never carried into the path. Null for anything else.
 */
export function statusUrl(bridgeUrl: string): string | null {
  const m = /^(wss?):\/\/(.+)$/i.exec(bridgeUrl.trim());
  if (!m) return null;
  const rest = m[2].replace(/[?#].*$/s, '').replace(/\/+$/, '');
  if (rest === '') return null;
  return `${m[1].toLowerCase() === 'wss' ? 'https' : 'http'}://${rest}/status`;
}

/** The response body of the contract: `{"server":"online"|"offline"|"unknown", ...}`; anything else is null. */
export function parseStatusBody(body: unknown): Exclude<ServerStatus, 'checking' | 'hidden'> | null {
  if (typeof body !== 'object' || body === null) return null;
  const s = (body as { server?: unknown }).server;
  return s === 'online' || s === 'offline' || s === 'unknown' ? s : null;
}

export interface StatusFetchResponse { status: number; ok: boolean; json(): Promise<unknown> }
export interface PollerDeps {
  url: string;
  fetch: (url: string, init: { signal: AbortSignal; cache: 'no-store' }) => Promise<StatusFetchResponse>;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (t: unknown) => void;
  now: () => number;
  /** Page visibility: `hidden()` now, and `onChange` fires when it flips; returns the unsubscribe. */
  visibility: { hidden(): boolean; onChange(fn: () => void): () => void };
  onStatus: (s: ServerStatus) => void;
}
export interface ServerStatusPoller { start(): void; stop(): void; readonly running: boolean }

export function createServerStatusPoller(d: PollerDeps): ServerStatusPoller {
  let running = false;
  let epoch = 0;
  let timer: unknown = null;
  let abort: AbortController | null = null;
  let deadlineTimer: unknown = null;
  let inFlight = false;
  let status: ServerStatus = 'checking';
  let lastAt: number | null = null;
  let unVis: (() => void) | null = null;

  const clearTimer = (): void => { if (timer !== null) { d.clearTimeout(timer); timer = null; } };
  const interval = (): number => (status === 'online' ? STATUS_ONLINE_MS : status === 'hidden' ? STATUS_HIDDEN_RETRY_MS : STATUS_RETRY_MS);
  const schedule = (ms: number): void => {
    clearTimer();
    if (!running || d.visibility.hidden()) return;
    timer = d.setTimeout(() => { timer = null; void poll(); }, ms);
  };
  const set = (s: ServerStatus): void => { status = s; d.onStatus(s); };

  async function poll(): Promise<void> {
    if (!running || inFlight || d.visibility.hidden()) return;
    clearTimer();
    inFlight = true;
    const mine = epoch;
    const ctl = new AbortController();
    abort = ctl;
    const deadline = d.setTimeout(() => ctl.abort(), STATUS_TIMEOUT_MS);
    deadlineTimer = deadline;
    let next: ServerStatus;
    try {
      const res = await d.fetch(d.url, { signal: ctl.signal, cache: 'no-store' });
      if (res.status === 404) next = 'hidden';
      else if (!res.ok) next = 'unknown';
      else next = parseStatusBody(await res.json()) ?? 'unknown';
    } catch { next = 'unknown'; }
    d.clearTimeout(deadline);
    if (deadlineTimer === deadline) deadlineTimer = null;
    if (mine !== epoch) return; // stopped (or restarted) meanwhile: a late answer changes nothing
    inFlight = false;
    abort = null;
    lastAt = d.now();
    set(next);
    schedule(interval());
  }

  const onVisibility = (): void => {
    if (!running) return;
    if (d.visibility.hidden()) { clearTimer(); return; }
    if (inFlight) return;
    const age = lastAt === null ? Infinity : d.now() - lastAt;
    if (age >= interval()) void poll(); else schedule(Math.max(0, interval() - age));
  };

  return {
    get running() { return running; },
    start() {
      if (running) return;
      running = true;
      epoch++;
      inFlight = false;
      unVis = d.visibility.onChange(onVisibility);
      if (!d.visibility.hidden()) void poll();
    },
    stop() {
      if (!running) return;
      running = false;
      epoch++;
      inFlight = false;
      clearTimer();
      if (deadlineTimer !== null) { d.clearTimeout(deadlineTimer); deadlineTimer = null; }
      try { abort?.abort(); } catch { /* already done */ }
      abort = null;
      unVis?.();
      unVis = null;
    },
  };
}

/** The real fetch, timers, clock and `document.visibilityState` for `doc`; the poller's defaults in the browser. */
export function browserPollerDeps(doc: Document): Omit<PollerDeps, 'url' | 'onStatus'> {
  const win = doc.defaultView;
  return {
    fetch: (url, init) => (win?.fetch ?? globalThis.fetch).call(win ?? globalThis, url, init) as Promise<StatusFetchResponse>,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
    visibility: {
      hidden: () => doc.visibilityState === 'hidden',
      onChange: (fn) => { doc.addEventListener('visibilitychange', fn); return () => doc.removeEventListener('visibilitychange', fn); },
    },
  };
}
