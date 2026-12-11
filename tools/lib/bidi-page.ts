/**
 * A minimal WebDriver BiDi client and a `BidiGamePage` for the Firefox perf lane (docs: the Firefox lane design, Step 2).
 *
 * Why this exists: every live perf tool drives Chromium through Playwright's CDP attach, and Playwright 1.60 cannot attach to a Firefox it did
 * not start. Firefox 162 speaks BiDi and no CDP, so the lane attaches to the stock Windows Firefox with raw BiDi over a WebSocket. The tools only
 * need `PerfPage` (evaluate + waitForTimeout); the rest of this file is what a session needs to open and run a page.
 *
 * THE RULE THIS FILE EXISTS TO KEEP: **a dropped socket does NOT free Firefox's single BiDi session.** Firefox allows one session at a time, and
 * its connection-close handler only detaches the connection; the session lives on, and a new connection cannot even `session.end` it (measured in
 * the Step 0 spike, item (b)). A client that dies without `session.end` wedges that Firefox until it is closed. So `BidiClient` sends `session.end`
 * on `end()` / `BidiGamePage.close()`, on SIGINT, on SIGTERM and on an uncaught exception (an unhandled rejection arrives as one), and never sends it
 * for a session it did not create (a refused `session.new` closes only its own socket). The process `exit` event gets a best-effort synchronous send
 * for a tool that calls `process.exit()` without closing; delivery there is not guaranteed (nothing can be awaited in an `exit` handler; it worked
 * in the live smoke, which is a measurement, not a guarantee).
 *
 * WHO OWNS A SIGNAL. The signal guards mirror `closeOwnPageWithBrowser` (game-session.ts): each is a PREPENDED once-listener, so it runs while a
 * host's own listener (a tool's `process.once` cleanup, which removes itself as it starts) is still registered, and it decides ownership right then,
 * before awaiting anything. With NO host listener this client ends every session of the process, then exits 130 / 143 (1 for an uncaught exception).
 * With a host listener the host owns the exit and the step in flight (perf-steps.ts: "the step in flight runs on"): this client does NOT end the
 * session and does NOT exit. RULE: if the host handles the signal, the host closes the page (`BidiGamePage.close()`, which perf-steps and perf-ablate
 * do in their `finally`). The backstops are the `exit` event send and a bounded fallback that ends the session `hostSignalGraceMs` (default 20 s)
 * after the signal if the process is still alive and nobody closed it.
 *
 * A `session.new` that times out client-side may still have been created by Firefox. The client then waits (up to `endTimeoutMs`) for the late reply in
 * `end()` and ends that session; if it never arrives the Firefox may be wedged, and the error text says so (the launcher's restart is the recovery).
 *
 * Wire facts (all observed in the spike against Firefox 162.0): command `{id, method, params}`; reply `{type:'success', id, result}` or
 * `{type:'error', id, error, message}`; event `{type:'event', method, params}`. `script.evaluate` is sent with `awaitPromise` and the expression
 * wrapped so the PAGE does the serialising: `(async () => JSON.stringify(await (EXPR)))()`, the reply is a BiDi string, and we JSON.parse it, so no
 * RemoteValue deserializer is needed. That means a result is plain JSON data: `undefined` stays `undefined`, NaN and Infinity become `null` (a consumer
 * that casts the result `as number` then sees null, not NaN: validate with Number.isFinite), `-0` becomes 0, properties holding `undefined` vanish, and a
 * DOM node or a function does not round-trip (Playwright's `evaluate` would return handles or throw; the perf tasks all return plain data). A trailing `;`
 * on the expression is stripped before wrapping (Playwright accepts one); a statement list is still a syntax error.
 *
 * No dependency: the WebSocket is Node's global one (Node 22+, same as the Windows node 26 the lane runs on); `webSocket` in the options swaps it
 * (tests hand in the `ws` package's client, which has the same on* surface).
 */
import type { PerfPage } from './perf-scenario.ts';

/** The WebSocket surface this client uses (Node's global WebSocket and the `ws` package both have it). */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

/** The slice of `process` the exit guards use; tests hand in an EventEmitter-backed fake so no real signal is raised. */
export interface ProcessLike {
  on(event: string, handler: (...args: any[]) => void): unknown;
  once(event: string, handler: (...args: any[]) => void): unknown;
  /** Node's process has it: the listener runs BEFORE those already registered. */
  prependOnceListener?(event: string, handler: (...args: any[]) => void): unknown;
  off(event: string, handler: (...args: any[]) => void): unknown;
  listenerCount(event: string): number;
  exit(code?: number): unknown;
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;

/** A BiDi `type: 'error'` reply: `code` is BiDi's `error` string ("invalid session id", "unknown command", ...). */
export class BidiCommandError extends Error {
  constructor(readonly method: string, readonly code: string, message: string) {
    super(`${method}: ${code}: ${message}`);
    this.name = 'BidiCommandError';
  }
}

/** `session.new` was refused because another session is active: a previous client died without `session.end` (or someone else is attached). */
export class BidiSessionBusyError extends BidiCommandError {
  constructor(method: string, code: string, message: string) {
    super(method, code, `${message} (Firefox allows one BiDi session and a dropped socket does not free it: end the other client, or close this Firefox and start a fresh one)`);
    this.name = 'BidiSessionBusyError';
  }
}

export class BidiTimeoutError extends Error {
  constructor(readonly method: string, readonly ms: number) { super(`${method}: no reply within ${ms} ms`); this.name = 'BidiTimeoutError'; }
}

/** The socket closed (or never opened) before a command was answered. */
export class BidiClosedError extends Error {
  constructor(message: string) { super(message); this.name = 'BidiClosedError'; }
}

/** The page threw while evaluating: `message` is the page's own message. */
export class BidiPageError extends Error {
  constructor(message: string, readonly details: unknown) { super(message); this.name = 'BidiPageError'; }
}

export interface BidiClientOptions {
  /** Default: Node's global WebSocket. */
  webSocket?: (url: string) => WebSocketLike;
  /** Default reply deadline for a command (ms). Default 30000. */
  commandTimeoutMs?: number;
  /** How long to wait for the socket to open (ms). Default 10000. */
  connectTimeoutMs?: number;
  /** How long `session.end` may take before the socket is dropped anyway (ms). Default 3000. */
  endTimeoutMs?: number;
  /** After a signal a HOST listener owns, how long before this client ends the session itself if nobody closed it (ms). Default 20000. */
  hostSignalGraceMs?: number;
  /** Install the SIGINT / SIGTERM / uncaughtException / exit guards that send `session.end`. Default true. */
  exitGuards?: boolean;
  /** Default: the real `process`. */
  proc?: ProcessLike;
  log?: (message: string) => void;
}

export interface BidiSessionInfo {
  sessionId: string;
  capabilities: Record<string, unknown>;
  browserName?: string;
  browserVersion?: string;
  platformName?: string;
}

type Pending = { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
type EventHandler = (params: any) => void;

/** Per process: every client with guards up, OUR handlers per signal (so another client's handler is not mistaken for the host's), and whether one already took the exit. */
interface GuardState { bySig: Record<string, Set<(arg?: unknown) => void>>; exiting: boolean; clients: Set<BidiClient> }
const guardStates = new WeakMap<object, GuardState>();
const guardStateOf = (proc: object): GuardState => guardStates.get(proc) ?? guardStates.set(proc, { bySig: {}, exiting: false, clients: new Set() }).get(proc)!;

const defaultWebSocket = (url: string): WebSocketLike => {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket;
  if (!Ctor) throw new Error('bidi-page: no global WebSocket in this Node (need Node 22+)');
  return new Ctor(url) as WebSocketLike;
};

const textOf = (data: unknown): string => {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  return String(data);
};

export class BidiClient {
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly handlers = new Map<string, Set<EventHandler>>();
  private socketClosed = false;
  private readonly closed: Promise<void>;
  private resolveClosed!: () => void;
  private starting: Promise<unknown> | null = null;
  private endP: Promise<boolean> | null = null;
  private fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  /** The id of a `session.new` that timed out client-side: a late reply with this id is a session nobody owns yet. */
  private lateNewId: number | undefined;
  private lateNew: Promise<void> | undefined;
  private lateNewDone: (() => void) | undefined;
  private guardsOn: Array<[string, (...args: any[]) => void]> = [];
  /** Set when `session.new` succeeded and `session.end` has not been sent. This client owns that session. */
  sessionId: string | undefined;
  session: BidiSessionInfo | undefined;

  private constructor(private readonly ws: WebSocketLike, private readonly opts: BidiClientOptions) {
    this.closed = new Promise<void>((r) => { this.resolveClosed = r; });
    ws.onmessage = (m) => this.onMessage(textOf(m.data));
    ws.onclose = () => this.onSocketClosed();
  }

  /** Opens the socket (no session yet: `newSession()` creates one). `session.status` works on a bare socket. */
  static connect(url: string, opts: BidiClientOptions = {}): Promise<BidiClient> {
    let ws: WebSocketLike;
    try { ws = (opts.webSocket ?? defaultWebSocket)(url); } catch (e) { return Promise.reject(e); } // a missing global is a rejection, not a synchronous throw
    return new Promise<BidiClient>((resolve, reject) => {
      const ms = opts.connectTimeoutMs ?? 10_000;
      const timer = setTimeout(() => { try { ws.close(); } catch { /* already gone */ } reject(new BidiClosedError(`${url}: socket did not open within ${ms} ms (is Firefox up with --remote-debugging-port, and is the profile not locked by another Firefox?)`)); }, ms);
      ws.onopen = () => { clearTimeout(timer); resolve(new BidiClient(ws, opts)); };
      ws.onerror = (ev) => { clearTimeout(timer); reject(new BidiClosedError(`${url}: socket error ${(ev as { message?: string } | undefined)?.message ?? ''}`.trim())); };
    });
  }

  get isOpen(): boolean { return !this.socketClosed && this.ws.readyState === WS_OPEN; }
  private get proc(): ProcessLike { return this.opts.proc ?? (process as unknown as ProcessLike); }
  private log(m: string): void { this.opts.log?.(m); }

  /** Sends a command and resolves with its `result`. Rejects with BidiCommandError for an error reply, BidiTimeoutError past the deadline, BidiClosedError when the socket is gone. */
  send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    if (!this.isOpen) return Promise.reject(new BidiClosedError(`${method}: the socket is closed`));
    const id = ++this.nextId;
    const ms = timeoutMs ?? this.opts.commandTimeoutMs ?? 30_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new BidiTimeoutError(method, ms)); }, ms);
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e as Error); }
    });
  }

  /** Subscribes a handler to a BiDi event (the server only sends it after `session.subscribe`). Returns the unsubscribe function. */
  on(method: string, handler: EventHandler): () => void {
    let set = this.handlers.get(method);
    if (!set) { set = new Set(); this.handlers.set(method, set); }
    set.add(handler);
    return () => { set!.delete(handler); };
  }

  private onMessage(text: string): void {
    let d: any;
    try { d = JSON.parse(text); } catch { this.log(`bidi: dropped a non-JSON frame: ${text.slice(0, 120)}`); return; }
    if (d && d.type === 'event' && typeof d.method === 'string') {
      for (const h of [...(this.handlers.get(d.method) ?? [])]) { try { h(d.params); } catch (e) { this.log(`bidi: an ${d.method} handler threw: ${(e as Error).message}`); } }
      return;
    }
    if (d && d.type === 'error' && (d.id === null || d.id === undefined)) {
      // A reply to a command the server could not even attribute (malformed): nothing pending can be answered by it, so fail them now instead of at their deadline.
      const err = new BidiCommandError('(unattributed)', String(d.error), String(d.message ?? ''));
      this.log(`bidi: ${err.message}`);
      for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(err); this.pending.delete(id); }
      return;
    }
    const p = typeof d?.id === 'number' ? this.pending.get(d.id) : undefined;
    if (!p && d && d.id !== undefined && d.id === this.lateNewId) {
      this.lateNewId = undefined;
      if (d.type === 'success' && typeof d.result?.sessionId === 'string') {
        const caps = (d.result.capabilities ?? {}) as Record<string, unknown>;
        this.sessionId = d.result.sessionId;
        this.session = { sessionId: d.result.sessionId, capabilities: caps, browserName: caps.browserName as string | undefined, browserVersion: caps.browserVersion as string | undefined, platformName: caps.platformName as string | undefined };
        this.log(`bidi: a session.new that timed out was answered late (session ${d.result.sessionId}); it will be ended`);
      }
      this.lateNewDone?.();
      return;
    }
    if (!p) { this.log(`bidi: a reply with no waiting command: ${text.slice(0, 160)}`); return; }
    this.pending.delete(d.id);
    clearTimeout(p.timer);
    if (d.type === 'error') {
      const E = typeof d.message === 'string' && /Maximum number of active sessions/i.test(d.message) ? BidiSessionBusyError : BidiCommandError;
      p.reject(new E(p.method, String(d.error), String(d.message ?? '')));
    } else p.resolve(d.result);
  }

  private onSocketClosed(): void {
    this.socketClosed = true;
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new BidiClosedError(`${p.method}: the socket closed before a reply`)); this.pending.delete(id); }
    this.lateNewDone?.();
    this.resolveClosed();
  }

  /** Creates the session this client then owns. The exit guards go up BEFORE the command is sent, so a signal mid-creation still ends it. */
  newSession(capabilities: Record<string, unknown> = {}): Promise<BidiSessionInfo> {
    if (this.sessionId || this.starting) return Promise.reject(new Error('bidi: this client already has a session'));
    if (this.opts.exitGuards !== false) this.installGuards();
    const newId = this.nextId + 1; // send() takes this id synchronously
    const p = this.send<{ sessionId: string; capabilities?: Record<string, unknown> }>('session.new', { capabilities }).then((r) => {
      const caps = r.capabilities ?? {};
      this.sessionId = r.sessionId;
      this.session = { sessionId: r.sessionId, capabilities: caps, browserName: caps.browserName as string | undefined, browserVersion: caps.browserVersion as string | undefined, platformName: caps.platformName as string | undefined };
      return this.session;
    }, (e) => {
      if (e instanceof BidiTimeoutError) {
        // Firefox may still create the session after our deadline: keep listening for the reply so end() can end it.
        this.lateNewId = newId;
        this.lateNew = new Promise<void>((r) => { this.lateNewDone = r; });
        e.message += ' (Firefox may still have created the session: end() waits for a late reply and ends it; if the next session.new is refused, the Firefox is wedged: restart it)';
      }
      throw e;
    });
    this.starting = p;
    return p.finally(() => { this.starting = null; });
  }

  /**
   * Ends the session this client created (if any), then closes the socket. Idempotent: every caller gets the same promise. Resolves true when
   * `session.end` was acknowledged. Never throws: a failed end is logged, and the socket is closed regardless. A session this client did not
   * create (a refused `session.new`) is never ended.
   */
  end(): Promise<boolean> {
    if (!this.endP) this.endP = this.doEnd();
    return this.endP;
  }

  private async doEnd(): Promise<boolean> {
    this.removeGuards();
    if (this.starting) await this.starting.catch(() => undefined);
    if (this.lateNewId !== undefined && this.isOpen && this.lateNew) {
      let t: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.lateNew, new Promise<void>((r) => { t = setTimeout(r, this.opts.endTimeoutMs ?? 3000); t.unref?.(); })]);
      if (t) clearTimeout(t);
    }
    let ended = false;
    if (this.sessionId && this.isOpen) {
      try { await this.send('session.end', {}, this.opts.endTimeoutMs ?? 3000); ended = true; }
      catch (e) { this.log(`bidi: session.end failed: ${(e as Error).message}`); }
    }
    this.sessionId = undefined;
    await this.closeSocket();
    return ended;
  }

  private async closeSocket(): Promise<void> {
    if (!this.socketClosed) { try { this.ws.close(); } catch { /* already gone */ } }
    await Promise.race([this.closed, new Promise<void>((r) => setTimeout(r, 1000).unref?.())]);
  }

  private installGuards(): void {
    const proc = this.proc;
    const state = guardStateOf(proc);
    state.clients.add(this);
    const sigs: Array<[string, number]> = [['SIGINT', 130], ['SIGTERM', 143], ['uncaughtException', 1]];
    for (const [sig, code] of sigs) {
      const fn = (arg?: unknown): void => {
        // Drop ourselves first (a once-listener is already gone from listenerCount), so what is left of the count beyond OUR other clients' handlers is the host's.
        state.bySig[sig]?.delete(fn);
        const hostOwns = proc.listenerCount(sig) - (state.bySig[sig]?.size ?? 0) > 0;
        if (hostOwns) { this.armHostFallback(sig); return; }
        if (state.exiting) return; // another client's handler already took the exit: it ends every client and exits once
        state.exiting = true;
        if (sig === 'uncaughtException') console.error(arg instanceof Error ? arg.stack ?? arg.message : arg);
        void Promise.all([...state.clients].map((c) => c.end())).finally(() => proc.exit(code));
      };
      (proc.prependOnceListener ?? proc.once).call(proc, sig, fn);
      (state.bySig[sig] ??= new Set()).add(fn);
      this.guardsOn.push([sig, fn]);
    }
    // `exit` handlers run synchronously, so nothing can be awaited: send the command and hope it is flushed. Best effort only.
    const onExit = (): void => { if (this.sessionId && this.isOpen && !this.endP) { try { this.ws.send(JSON.stringify({ id: ++this.nextId, method: 'session.end', params: {} })); } catch { /* nothing more to do */ } } };
    proc.on('exit', onExit);
    this.guardsOn.push(['exit', onExit]);
  }

  /** A host listener owns this signal, so the host closes the page; if nobody has after the grace, end the session anyway (the process is evidently still alive). */
  private armHostFallback(sig: string): void {
    if (this.fallbackTimer || this.endP) return;
    const ms = this.opts.hostSignalGraceMs ?? 20_000;
    this.fallbackTimer = setTimeout(() => { this.log(`bidi: ${sig} was handled by the host and the page was not closed within ${ms} ms: ending the session`); void this.end(); }, ms);
    this.fallbackTimer.unref?.();
  }

  private removeGuards(): void {
    if (this.fallbackTimer) { clearTimeout(this.fallbackTimer); this.fallbackTimer = undefined; }
    const state = guardStates.get(this.proc);
    for (const [ev, h] of this.guardsOn) { this.proc.off(ev, h); state?.bySig[ev]?.delete(h as (arg?: unknown) => void); }
    state?.clients.delete(this);
    this.guardsOn = [];
  }
}

/** `session.status` on a bare socket (no session created): `ready:false` while nobody is running means a client died without `session.end` and the Firefox is wedged. */
export async function bidiSessionStatus(url: string, opts: BidiClientOptions = {}): Promise<{ ready: boolean; message: string }> {
  const c = await BidiClient.connect(url, opts);
  try { return await c.send<{ ready: boolean; message: string }>('session.status'); } finally { await c.end(); }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------

export interface BidiConsoleMessage {
  /** BiDi log level: 'debug' | 'info' | 'warn' | 'error'. */
  level: string;
  /** 'console' for a console.* call, 'javascript' for an uncaught page error. */
  type: string;
  /** The console method ('log', 'error', ...) when type is 'console'. */
  method?: string;
  text: string;
  timestamp: number;
}

export interface BidiGamePageOptions extends BidiClientOptions {
  host?: string;
  port?: number;
  /** The full `ws://.../session` URL; overrides host and port. */
  url?: string;
  /** Open a new tab and own it (closed again by `close()`). Default false: use the first top-level context Firefox already has (about:blank). */
  newTab?: boolean;
  /** How long one `script.evaluate` may run (ms): the frame-recorder window is awaited inside one evaluate, so this is generous. Default 600000. */
  evalTimeoutMs?: number;
  /** How long a `browsingContext.navigate` to `complete` may take (ms). Default 120000. */
  navigateTimeoutMs?: number;
}

export type BidiWaitUntil = 'load' | 'domcontentloaded' | 'commit';
const WAIT_OF: Record<BidiWaitUntil, string> = { load: 'complete', domcontentloaded: 'interactive', commit: 'none' };

/** What the BiDi reply to a failed evaluate says, boiled down to the page's own message. */
export function pageErrorMessage(details: any): string {
  const ex = details?.exception;
  const bits: string[] = [];
  if (typeof details?.text === 'string' && details.text) bits.push(details.text);
  if (ex && typeof ex.value === 'string' && ex.value && !bits.includes(ex.value)) bits.push(ex.value);
  return bits.join(': ') || `page exception ${JSON.stringify(details ?? null).slice(0, 300)}`;
}

/** Satisfies the perf tools' `PerfPage` over one BiDi session and one browsing context. */
export class BidiGamePage implements PerfPage {
  private consoleReady: Promise<void> | null = null;
  private readonly consoleHandlers = new Set<(m: BidiConsoleMessage) => void>();
  private closeP: Promise<void> | null = null;

  constructor(readonly client: BidiClient, readonly context: string, private readonly ownsContext: boolean, private readonly opts: BidiGamePageOptions = {}) {}

  get browserVersion(): string | undefined { return this.client.session?.browserVersion; }
  get browserName(): string | undefined { return this.client.session?.browserName; }

  /** Connects, creates the one session, and picks the browsing context. Any failure after the session exists ends it again before throwing. */
  static async connect(opts: BidiGamePageOptions = {}): Promise<BidiGamePage> {
    const url = opts.url ?? `ws://${opts.host ?? '127.0.0.1'}:${opts.port ?? 9346}/session`;
    const client = await BidiClient.connect(url, opts);
    try {
      await client.newSession();
      let context: string | undefined;
      let owns = false;
      if (!opts.newTab) {
        const tree = await client.send<{ contexts: Array<{ context: string }> }>('browsingContext.getTree', {});
        context = tree.contexts[0]?.context;
      }
      if (!context) {
        context = (await client.send<{ context: string }>('browsingContext.create', { type: 'tab' })).context;
        owns = true;
      }
      return new BidiGamePage(client, context, owns, opts);
    } catch (e) {
      await client.end();
      throw e;
    }
  }

  /** PerfPage: runs a JS expression in the page and returns its JSON-serialisable value (awaiting a promise). */
  async evaluate(js: string): Promise<unknown> {
    const r = await this.client.send<any>('script.evaluate', {
      // The newline before the closing paren keeps a trailing line comment in `js` from swallowing it.
      expression: `(async () => JSON.stringify(await (${js.replace(/[\s;]+$/, '')}\n)))()`,
      target: { context: this.context },
      awaitPromise: true,
      resultOwnership: 'none',
    }, this.opts.evalTimeoutMs ?? 600_000);
    if (r.type === 'exception') throw new BidiPageError(pageErrorMessage(r.exceptionDetails), r.exceptionDetails);
    const v = r.result;
    if (v?.type === 'undefined') return undefined;
    if (v?.type === 'string') return JSON.parse(v.value as string);
    throw new Error(`bidi evaluate: unexpected result ${JSON.stringify(v)?.slice(0, 200)}`);
  }

  /** PerfPage: a plain delay in this process. */
  waitForTimeout(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

  async goto(url: string, opts: { waitUntil?: BidiWaitUntil; timeoutMs?: number } = {}): Promise<void> {
    await this.client.send('browsingContext.navigate', { context: this.context, url, wait: WAIT_OF[opts.waitUntil ?? 'load'] }, opts.timeoutMs ?? this.opts.navigateTimeoutMs ?? 120_000);
  }

  /** Polls `expression` (a JS expression, as for evaluate) until it is truthy; returns the truthy value. Throws after `timeoutMs`. */
  async waitForFunction(expression: string, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<unknown> {
    const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
    const poll = opts.pollMs ?? 100;
    for (;;) {
      const v = await this.evaluate(expression);
      if (v) return v;
      if (Date.now() >= deadline) throw new Error(`waitForFunction: still falsy after ${opts.timeoutMs ?? 30_000} ms: ${expression.slice(0, 120)}`);
      await this.waitForTimeout(poll);
    }
  }

  async setViewport(width: number, height: number, devicePixelRatio = 1): Promise<void> {
    await this.client.send('browsingContext.setViewport', { context: this.context, viewport: { width, height }, devicePixelRatio });
  }

  /** PNG bytes of the viewport. */
  async screenshot(): Promise<Buffer> {
    const r = await this.client.send<{ data: string }>('browsingContext.captureScreenshot', { context: this.context });
    return Buffer.from(r.data, 'base64');
  }

  /**
   * Sets the files of the first element matching `selector` (an `<input type=file>`), which fires its `change` event. The paths are read by the
   * BROWSER, so they are paths on the browser's side (Windows paths for the Windows Firefox): a big import does not stream through this client.
   */
  async setFiles(selector: string, files: string[]): Promise<void> {
    const r = await this.client.send<any>('script.evaluate', {
      expression: `document.querySelector(${JSON.stringify(selector)})`,
      target: { context: this.context },
      awaitPromise: false,
      resultOwnership: 'root',
    });
    const sharedId = r.type === 'success' && r.result?.type === 'node' ? (r.result.sharedId as string | undefined) : undefined;
    if (!sharedId) throw new Error(`setFiles: no element matches ${selector}`);
    await this.client.send('input.setFiles', { context: this.context, element: { sharedId }, files }, 120_000);
  }

  /** Console and uncaught-error entries of this page. Returns the unsubscribe function; the BiDi subscription itself is made once, on the first handler. */
  async onConsole(handler: (m: BidiConsoleMessage) => void): Promise<() => void> {
    // One subscription, made once; a rejected subscribe leaves nothing behind, so the next call retries it.
    this.consoleReady ??= (async () => {
      const off = this.client.on('log.entryAdded', (p: any) => {
        if (p?.source?.context !== this.context) return;
        const m: BidiConsoleMessage = { level: String(p.level), type: String(p.type), method: p.method, text: String(p.text ?? ''), timestamp: Number(p.timestamp) };
        for (const h of [...this.consoleHandlers]) h(m);
      });
      try { await this.client.send('session.subscribe', { events: ['log.entryAdded'], contexts: [this.context] }); } catch (e) { off(); throw e; }
    })();
    try { await this.consoleReady; } catch (e) { this.consoleReady = null; throw e; }
    this.consoleHandlers.add(handler);
    return () => { this.consoleHandlers.delete(handler); };
  }

  /** Ends the BiDi session (the one thing that frees Firefox for the next client), then drops the socket. A tab this page opened is closed first; a borrowed one is parked on about:blank. Idempotent. */
  close(): Promise<void> {
    if (!this.closeP) {
      this.closeP = (async () => {
        try {
          if (this.client.isOpen) {
            // A tab this page opened is closed; a borrowed one (Firefox's own first tab) is parked on about:blank so the game stops rendering after the tool exits.
            if (this.ownsContext) await this.client.send('browsingContext.close', { context: this.context }, 5000).catch(() => undefined);
            else await this.client.send('browsingContext.navigate', { context: this.context, url: 'about:blank', wait: 'complete' }, 3000).catch(() => undefined);
          }
        } finally {
          await this.client.end();
        }
      })();
    }
    return this.closeP;
  }
}
