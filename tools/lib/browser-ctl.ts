/**
 * The browser-restart protocol a sim-manager job uses to ask for another browser launch (headless or headed, at a device scale factor) while a tool runs.
 *
 * Environment (set by the manager for a job; absent in a hand run or under an older manager):
 *   SIM_BROWSER_CTL   a directory the tool writes requests into and reads replies from.
 *   SIM_BROWSER_CAPS  comma list of what this machine can launch: `headless`, `headed`, `dsf` (a headed launch at a chosen device scale factor).
 *   SIM_BROWSER_WAIT_S  optional: how long to wait for one reply, seconds (the manager's browser start wait plus 60). Default 120.
 *
 * Request  `<ctl>/request-<n>.json`  {"v":1,"n":<n>,"launch":{"mode":"headless"|"headed","dsf":<number>|null}}
 *   written atomically (a temp file in the same directory, then rename), `n` strictly increasing, one request outstanding at a time.
 * Reply    `<ctl>/reply-<n>.json`    {"v":1,"n","ok","refused"?,"error"?,"launch","pid","renderer","flags":[],"wiped"?}
 *   `ok: false` carries `refused` (the machine will not do it: a mode it lacks) or `error` (it tried and the browser did not come up).
 * The debugging port, the attach endpoint and the browser profile are unchanged across a restart: the caller reconnects over CDP and logs in again.
 *
 * Nothing here launches a browser or touches the page: it is the file protocol and the capability arithmetic, kept pure enough to run against a fake manager.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type LaunchMode = 'headless' | 'headed';
export type BrowserCap = 'headless' | 'headed' | 'dsf';
export interface LaunchSpec { mode: LaunchMode; dsf: number | null }

export interface CtlReply {
  v: 1;
  n: number;
  ok: boolean;
  refused?: string;
  error?: string;
  launch: LaunchSpec;
  pid: number;
  renderer: string;
  flags: string[];
  /** True when the manager wiped the browser profile for this launch: the next login re-imports the game files, which changes that launch's timing. Absent = not reported. */
  wiped?: boolean;
}

export const DEFAULT_REPLY_WAIT_S = 120;

export interface CtlEnv { dir: string | null; caps: ReadonlySet<BrowserCap>; waitS: number }

/** Read SIM_BROWSER_CTL / SIM_BROWSER_CAPS / SIM_BROWSER_WAIT_S. An unset or empty CTL is `dir: null` (no browser control); an unknown capability word is dropped, never guessed. */
export function ctlEnv(env: NodeJS.ProcessEnv = process.env): CtlEnv {
  const dir = (env.SIM_BROWSER_CTL ?? '').trim() || null;
  const caps = new Set<BrowserCap>();
  for (const w of (env.SIM_BROWSER_CAPS ?? '').split(',').map((x) => x.trim().toLowerCase())) if (w === 'headless' || w === 'headed' || w === 'dsf') caps.add(w);
  const raw = (env.SIM_BROWSER_WAIT_S ?? '').trim();
  const waitS = /^\d+(\.\d+)?$/.test(raw) && Number(raw) > 0 ? Number(raw) : DEFAULT_REPLY_WAIT_S;
  return { dir, caps, waitS };
}

/** Why a launch cannot be asked for given the environment, or null when it can. The wording is what the report prints. */
export function launchRefusal(spec: LaunchSpec, env: CtlEnv): string | null {
  if (env.dir === null) return 'no browser control (SIM_BROWSER_CTL unset)';
  if (!env.caps.has(spec.mode)) return `this machine cannot launch a ${spec.mode} browser (SIM_BROWSER_CAPS lacks ${spec.mode})`;
  if (spec.dsf !== null && spec.mode === 'headed' && !env.caps.has('dsf')) return `this machine cannot set the device scale factor of a headed launch (SIM_BROWSER_CAPS lacks dsf)`;
  return null;
}

/** `outstanding`: an earlier request timed out and has still not been answered, so no new request was written (one outstanding at a time). */
export class CtlError extends Error {
  constructor(message: string, readonly kind: 'refused' | 'error' | 'timeout' | 'protocol' | 'outstanding') { super(message); this.name = 'CtlError'; }
}

/**
 * Check a parsed reply file against request `n` and return it. Every fault is a `protocol` CtlError: a reply that is not a JSON object, one that is not v1 or answers another request, an `ok`
 * that is not a boolean, and an `ok: true` reply with no launch (the caller has nothing to compare with what it asked for).
 */
export function checkReply(raw: unknown, n: number): CtlReply {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new CtlError(`malformed reply: reply-${n}.json is not a JSON object (${raw === null ? 'null' : Array.isArray(raw) ? 'an array' : typeof raw})`, 'protocol');
  const r = raw as Partial<CtlReply>;
  if (r.v !== 1 || r.n !== n) throw new CtlError(`reply-${n}.json is not a v1 reply to request ${n} (v ${String(r.v)}, n ${String(r.n)})`, 'protocol');
  if (typeof r.ok !== 'boolean') throw new CtlError(`malformed reply: reply-${n}.json has no boolean ok`, 'protocol');
  if (r.ok) {
    const l = r.launch as Partial<LaunchSpec> | undefined;
    if (typeof l !== 'object' || l === null || (l.mode !== 'headless' && l.mode !== 'headed') || (l.dsf !== null && typeof l.dsf !== 'number')) throw new CtlError(`malformed reply: reply-${n}.json is ok with no usable launch (${JSON.stringify(r.launch ?? null)})`, 'protocol');
  }
  return r as CtlReply;
}

export interface CtlClientOptions {
  /** Seconds to wait for one reply. */
  waitS: number;
  /** Polling interval, ms. */
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const REQUEST_RE = /^(?:request|reply)-(\d+)\.json$/;

/** The request side of the protocol over one directory. */
export class BrowserCtl {
  private n: number;
  /** A request that timed out with no reply yet. */
  private unanswered: number | null = null;
  private readonly pollMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(readonly dir: string, private readonly opts: CtlClientOptions) {
    mkdirSync(dir, { recursive: true });
    // n must be strictly increasing: continue after anything already in the directory (an earlier tool in the same job), never restart at 1.
    let max = 0;
    for (const f of readdirSync(dir)) { const m = REQUEST_RE.exec(f); if (m) max = Math.max(max, Number(m[1])); }
    this.n = max;
    this.pollMs = opts.pollMs ?? 250;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** The number the next request will carry. */
  get nextN(): number { return this.n + 1; }

  /**
   * Ask for a launch and wait for the reply. Resolves with the reply when `ok`; rejects with CtlError: `refused` (reply.refused), `error` (reply.error, or ok false with neither),
   * `timeout` (no reply in `waitS`), `protocol` (a reply that is malformed, not v1, or whose n or launch is not the request's), `outstanding` (an earlier request timed out and is still
   * unanswered: nothing was written). One outstanding request: callers await this before the next, and after a timeout nothing is written until the old request is answered or `abandon()`ed.
   */
  async request(launch: LaunchSpec): Promise<CtlReply> {
    if (this.unanswered !== null) {
      // The protocol allows one outstanding request. After a timeout the manager may still be acting on it, so a new one is written only once the old one has been answered (a late reply
      // counts: its launch is over) or the caller has abandoned it. Until then this fails at once, so a hung manager costs one wait, not one per launch.
      const old = this.unanswered;
      if (existsSync(join(this.dir, `reply-${old}.json`))) this.unanswered = null;
      else throw new CtlError(`request ${old} timed out and is still unanswered: request ${this.n + 1} was not written (one outstanding request at a time)`, 'outstanding');
    }
    const n = ++this.n;
    const file = join(this.dir, `request-${n}.json`);
    const tmp = join(this.dir, `.request-${n}.json.tmp`);
    writeFileSync(tmp, JSON.stringify({ v: 1, n, launch }) + '\n');
    renameSync(tmp, file);
    const replyFile = join(this.dir, `reply-${n}.json`);
    const deadline = this.now() + this.opts.waitS * 1000;
    for (;;) {
      if (existsSync(replyFile)) {
        // The manager writes a reply with a temp file and a rename, so a file that is there is whole: one that does not parse is a fault, not a race, and waiting for it would only turn it into a timeout.
        let raw: unknown;
        try { raw = JSON.parse(readFileSync(replyFile, 'utf8')); } catch (e) { throw new CtlError(`malformed reply: reply-${n}.json is not valid JSON (${(e as Error).message})`, 'protocol'); }
        const reply = checkReply(raw, n);
        if (!reply.ok) throw new CtlError(reply.refused ?? reply.error ?? 'the manager answered ok: false with no reason', reply.refused !== undefined ? 'refused' : 'error');
        if (reply.launch.mode !== launch.mode || (launch.dsf !== null && reply.launch.dsf !== launch.dsf)) throw new CtlError(`the manager launched ${JSON.stringify(reply.launch)} for a request of ${JSON.stringify(launch)}`, 'protocol');
        return reply;
      }
      if (this.now() >= deadline) { this.unanswered = n; throw new CtlError(`no reply to request ${n} within ${this.opts.waitS} s`, 'timeout'); }
      await this.sleep(this.pollMs);
    }
  }

  /** The number of a request that timed out and has not been answered since, or null. */
  get outstanding(): number | null { return this.unanswered; }

  /** Give up on a timed-out request explicitly (the caller knows the manager will not act on it): the next request may then be written. */
  abandon(): void { this.unanswered = null; }
}
