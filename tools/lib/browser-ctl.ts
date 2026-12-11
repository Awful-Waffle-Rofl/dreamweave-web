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
 * Reply    `<ctl>/reply-<n>.json`    {"v":1,"n","ok","refused"?,"error"?,"launch","pid","renderer","flags":[]}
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

export class CtlError extends Error {
  constructor(message: string, readonly kind: 'refused' | 'error' | 'timeout' | 'protocol') { super(message); this.name = 'CtlError'; }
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
   * `timeout` (no reply in `waitS`), `protocol` (a reply that is not v1, or whose n or launch is not the request's). One outstanding request: callers await this before the next.
   */
  async request(launch: LaunchSpec): Promise<CtlReply> {
    const n = ++this.n;
    const file = join(this.dir, `request-${n}.json`);
    const tmp = join(this.dir, `.request-${n}.json.tmp`);
    writeFileSync(tmp, JSON.stringify({ v: 1, n, launch }) + '\n');
    renameSync(tmp, file);
    const replyFile = join(this.dir, `reply-${n}.json`);
    const deadline = this.now() + this.opts.waitS * 1000;
    for (;;) {
      if (existsSync(replyFile)) {
        let reply: CtlReply;
        try { reply = JSON.parse(readFileSync(replyFile, 'utf8')) as CtlReply; } catch { await this.sleep(this.pollMs); continue; } // a half-written reply: the manager renames, so this is a race only on a non-atomic writer
        if (reply.v !== 1 || reply.n !== n) throw new CtlError(`reply-${n}.json is not a v1 reply to request ${n} (v ${String(reply.v)}, n ${String(reply.n)})`, 'protocol');
        if (!reply.ok) throw new CtlError(reply.refused ?? reply.error ?? 'the manager answered ok: false with no reason', reply.refused !== undefined ? 'refused' : 'error');
        if (reply.launch.mode !== launch.mode || (launch.dsf !== null && reply.launch.dsf !== launch.dsf)) throw new CtlError(`the manager launched ${JSON.stringify(reply.launch)} for a request of ${JSON.stringify(launch)}`, 'protocol');
        return reply;
      }
      if (this.now() >= deadline) throw new CtlError(`no reply to request ${n} within ${this.opts.waitS} s`, 'timeout');
      await this.sleep(this.pollMs);
    }
  }
}
