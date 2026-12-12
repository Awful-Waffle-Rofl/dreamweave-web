/**
 * The live-session plumbing shared by the playtest tools: serve this worktree as the agent TEST build with Vite (or use AC_BASE), open the browser
 * through openSession, boot the page into the world, attach the ac-agent daemon and build the ShardControl. Extracted unchanged from
 * tools/playtest/phase0-gate.ts; the caller still owns runLive, argument parsing and the run deadline.
 *
 * Failures print their message to stderr (as the gate always did) and come back as `{ ok: false, exit }`. Whatever was started stays registered in
 * `SessionResources`, so the caller's `finally` can `close()` it even when the run deadline fired in the middle of an open.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { AgentClient, findDaemon, startDaemon } from '../ac-agent/client.ts';
import { TOOL_BY_NAME } from '../ac-agent/tools.ts';
import { gameUrl, importDreamWeaveFilesIfRequested, IN_WORLD_JS, isTrue, openSession, REPO } from '../lib/game-session.ts';
import { ATTACH_CONNECT_TIMEOUT_MS, collectAttachDiagnostics, redactSecrets, EXIT, type AgentPort, type BuildIdentity } from './runner-core.ts';
import { bootPage, datLinkProblem, IDENTITY_JS, shardTargetProblem, waitForHttp } from './phase0-gate-lib.ts';
import { acDebugSender, FileChatTail, PageConsoleChatSource, ShardControl, type ChatSource } from './shard-control.ts';

/** A port nothing listens on: bind it ourselves (a /dev/tcp probe of a closed port can hang for minutes under WSL mirrored networking). */
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}
export async function freePort(from: number): Promise<number> { for (let p = from; p < from + 50; p++) if (await portFree(p)) return p; throw new Error(`no free port from ${from}`); }

export const readIdentityOf = (page: Page): Promise<BuildIdentity> => page.evaluate(IDENTITY_JS) as Promise<BuildIdentity>;

/** The gate's view of a failed daemon attach: see collectAttachDiagnostics. The CDP connection gets a 5 s connect timeout. */
function daemonAttachDiagnostics(cdp: string, own: Page, notes: string[]): Promise<string> {
  return collectAttachDiagnostics(own, notes, async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.connectOverCDP(cdp, { timeout: ATTACH_CONNECT_TIMEOUT_MS });
    return { pages: browser.contexts().flatMap((c) => c.pages()), close: () => browser.close() };
  });
}

/**
 * A tool's output as an AgentPort answer. `ok` is false for an error AND for `targetGone` (a target that died or went before the action): the tool
 * calls that "not an error" so its CLI exits 0, but a step that needed the action done has not had it. `goneIsOk` is for attack alone: a dead target is
 * what an attack step wants (the step's own post assertion still decides whether the kill counted); cast and use keep it a failure. Only cast and attack set it
 * (AgentApi.ts), so for walk, use and give this reads exactly like `!isError`.
 */
export const agentAnswer = (o: { text: string; isError?: boolean; targetGone?: boolean }, goneIsOk = false): { ok: boolean; text: string } => ({ ok: !o.isError && (goneIsOk || !o.targetGone), text: o.text });

/** The ac-agent tool wrappers as an AgentPort, for the daemon of `profile`. */
export function makeAgentPort(profile: string): AgentPort {
  const tool = (name: string, a: Record<string, unknown>, goneIsOk = false) => TOOL_BY_NAME.get(name)!.run({ ...a, profile }).then((o) => agentAnswer(o, goneIsOk));
  return {
    walkTo: (target) => tool('ac_walk_to', { target, within: 3, timeout_s: 60 }),
    use: (target) => tool('ac_use', { target }),
    give: (item, target) => tool('ac_give', { item, target }),
    attack: (target) => tool('ac_attack', { target }, true),
    waitChat: (seconds) => tool('ac_wait', { types: 'chat', timeout_s: seconds }),
  };
}

/** What the open has started so far (Vite children, the browser), so a cleanup can reach it even when the open itself never returned. */
export class SessionResources {
  readonly children: ChildProcess[] = [];
  browser: Browser | null = null;
  /** Shut down the daemon of `profile` (if any), close the browser and kill the Vite children. Never throws. */
  async close(profile: string): Promise<void> {
    const d = findDaemon(profile);
    if (d) await new AgentClient(d).shutdown().catch(() => undefined);
    await this.browser?.close().catch(() => undefined);
    for (const c of this.children) if (c.pid) { try { process.kill(c.pid); } catch { /* already gone */ } }
  }
}

export interface PlaytestSessionOptions {
  /** First port to try for Vite (a free one at or above it is used). */
  port: number;
  /** A CDP URL of a browser to attach to, or undefined to launch one. */
  attach: string | undefined;
  /** The ac-agent daemon profile. */
  profile: string;
  /** The character the daemon attaches as. */
  character: string;
  chatSource: 'daemon' | 'page';
  /** `@test` or `/test`. */
  command: string;
  /** Stop after the browser is open (no login, no boot, no daemon): the page handles only. */
  pageOnly?: boolean;
  /** Where the caller keeps its resources, so its cleanup can reach them. Defaults to a fresh one (returned as `resources`). */
  resources?: SessionResources;
  /** The run deadline's signal: once expired, no new phase starts and the open returns `{ ok: false, exit: SETUP }`. */
  signal?: { expired: boolean };
  log?: (line: string) => void;
}

/** What every open gives a runner: the page handles and the agent port. */
export interface PlaytestSessionBase {
  page: Page;
  readIdentity: () => Promise<BuildIdentity>;
  /** Page errors and agent console lines (credentials redacted), for failure reports. */
  pageNotes: string[];
  /** The ac-agent port for the daemon of `profile`. */
  agent: AgentPort;
  resources: SessionResources;
  /** `close()` is `resources.close(profile)`. */
  close: () => Promise<void>;
}

/** A full open (page booted into the world, daemon attached): the shard control exists. */
export interface PlaytestSession extends PlaytestSessionBase {
  control: ShardControl;
  /** The daemon's chat log path. */
  chatLog: string;
}

/** A `pageOnly` open: no login, no daemon, so no shard control. */
export interface PageOnlySession extends PlaytestSessionBase {
  control: null;
  chatLog: '';
}

export type OpenResult<S = PlaytestSession | PageOnlySession> = { ok: true; session: S } | { ok: false; exit: number };

/**
 * The phases of the Phase 0 gate's main(), in order and with the same messages and exit codes:
 * 1. the page (AC_BASE, or Vite on this worktree) 2. the browser 3. goto -> identity -> game-file import -> in world 4. the ac-agent daemon, ShardControl.
 * `buildHint` is wrongBuildHint(process.env, !!process.env.AC_BASE) read by the caller BEFORE this runs (this sets AC_BASE when it serves Vite).
 */
export function openPlaytestSession(o: PlaytestSessionOptions & { buildHint?: string; pageOnly: true }): Promise<OpenResult<PageOnlySession>>;
export function openPlaytestSession(o: PlaytestSessionOptions & { buildHint?: string; pageOnly?: false }): Promise<OpenResult<PlaytestSession>>;
export function openPlaytestSession(o: PlaytestSessionOptions & { buildHint?: string }): Promise<OpenResult>;
export async function openPlaytestSession(o: PlaytestSessionOptions & { buildHint?: string }): Promise<OpenResult> {
  const log = o.log ?? ((l: string) => console.log(l));
  const resources = o.resources ?? new SessionResources();
  const buildHint = o.buildHint ?? '';
  // At every phase boundary: once the run deadline has fired, start nothing new (the cleanup waits for the caller to settle, then shuts down what exists).
  const expiredAt = (phase: string): boolean => { if (o.signal?.expired) console.error(`[gate] run deadline reached before ${phase}`); return !!o.signal?.expired; };
  const fail = (exit: number): { ok: false; exit: number } => ({ ok: false, exit });

  // 1. The page: an already served TEST build (AC_BASE, a sim grant), or this worktree on a free port.
  if (!process.env.AC_BASE) {
    const dat = ((): boolean => { try { return lstatSync(join(REPO, 'dat')).isSymbolicLink(); } catch { return false; } })();
    const datProblem = datLinkProblem(dat);
    if (datProblem) { console.error(datProblem); return fail(EXIT.SETUP); }
    if (expiredAt('serving Vite')) return fail(EXIT.SETUP);
    const port = await freePort(o.port);
    const vite = spawn('node', ['node_modules/.bin/vite', '--port', String(port), '--strictPort'], {
      cwd: REPO, stdio: ['ignore', 'inherit', 'inherit'],
      // ACJS_VITE_NO_RELOAD: no mid-run page reload. Its /@vite/client stand-in imports /@vite/env, so the dev `define`s (__DW_AGENT__) still reach the page.
      env: { ...process.env, ACJS_VITE_NO_RELOAD: '1', ACJS_AGENT_TEST_BUILD: '1', VITE_ACJS_EDITION: 'dreamweave', NODE_OPTIONS: '--max-old-space-size=2048' },
    });
    resources.children.push(vite);
    const base = `http://localhost:${port}/`;
    const up = await waitForHttp({ probe: () => fetch(base, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false), ms: 120_000, died: () => vite.exitCode !== null || vite.signalCode !== null });
    if (up !== 'up') { console.error(up === 'died' ? `vite exited (code ${vite.exitCode}) before answering on ${base}: is node_modules installed in this worktree?` : `vite did not answer on ${base} in 120 s`); return fail(EXIT.SETUP); }
    process.env.AC_BASE = base;
    log(`[gate] serving this worktree as the agent TEST build on ${base}`);
  } else log(`[gate] using the page at AC_BASE=${process.env.AC_BASE} (it must be the agent TEST build; the identity check decides)`);

  // 2. The browser, through openSession like every live tool: persistent profile (AC_BROWSER_PROFILE_DIR) with its lock when we launch it, or the
  //    attached browser's own. A DevTools port lets the ac-agent daemon attach to the same tab.
  if (expiredAt('launching the browser')) return fail(EXIT.SETUP);
  const devtoolsPort = o.attach ? 0 : await freePort(9360);
  const cdp = o.attach ?? `http://127.0.0.1:${devtoolsPort}`;
  const s = await openSession(o.attach ? { attach: o.attach, timeoutMs: 120_000 } : { extraArgs: [`--remote-debugging-port=${devtoolsPort}`], timeoutMs: 120_000 });
  resources.browser = s.browser;
  const page = s.page;
  // Page errors and agent lines, kept for a failed daemon attach (see daemonAttachDiagnostics).
  const pageNotes: string[] = [];
  const note = (t: string): void => { pageNotes.push(redactSecrets(t.slice(0, 400))); if (pageNotes.length > 60) pageNotes.shift(); };
  page.on('console', (m) => { const t = m.text(); if (m.type() === 'error' || /\[AC:Agent\]|agent/i.test(t)) note(`console.${m.type()}: ${t}`); });
  page.on('pageerror', (e) => note(`pageerror: ${e.message}`));
  const readIdentity = (): Promise<BuildIdentity> => readIdentityOf(page);
  const agent = makeAgentPort(o.profile);
  const close = (): Promise<void> => resources.close(o.profile);

  if (o.pageOnly) return { ok: true, session: { page, readIdentity, pageNotes, control: null, agent, chatLog: '' as const, resources, close } };

  // 3. goto -> identity -> import the game files -> in world (bootPage fixes that order; a fresh profile sits on the first-run screen without the import).
  const url = gameUrl({ params: [['agent', '1'], ['debug', '1'], ['diag', '1']] });
  const urlRefused = shardTargetProblem([{ label: 'login URL', value: url }]);
  if (urlRefused) { console.error(urlRefused); return fail(EXIT.SETUP); }
  log(`[gate] opening ${url.replace(/(password=)[^&]*/, '$1***')}`);
  if (expiredAt('opening the page')) return fail(EXIT.SETUP);
  const boot = await bootPage({
    goto: async () => { await page.goto(url, { waitUntil: 'domcontentloaded' }); },
    readIdentity,
    importFiles: () => importDreamWeaveFilesIfRequested(page, { attached: !!o.attach }),
    inWorld: () => isTrue(page, IN_WORLD_JS),
    log: (l) => console.log(l),
  });
  if (boot) { console.error(boot.exit === EXIT.WRONG_BUILD ? boot.message + buildHint : boot.message); return fail(boot.exit); }

  if (expiredAt('starting the daemon')) return fail(EXIT.SETUP);
  // 4. The ac-agent daemon attaches to this tab (an attached daemon never logs in).
  const { info } = await startDaemon({ profile: o.profile, attach: cdp, attachCharacter: o.character, timeoutMs: 120_000 }).catch(async (e: unknown) => {
    // The daemon's log stays on the machine that ran the job; say here what its tab search would have seen.
    console.error(await daemonAttachDiagnostics(cdp, page, pageNotes).catch((d: unknown) => redactSecrets(`(attach diagnostics failed: ${d instanceof Error ? d.message : String(d)})`)));
    throw e;
  });
  if (expiredAt('running the gate')) return fail(EXIT.SETUP);
  const chatLog = info.logFile.replace(/\.log$/, '.chat.log');
  const chat: ChatSource = o.chatSource === 'page' ? new PageConsoleChatSource(page) : new FileChatTail(chatLog);
  const control = new ShardControl({ send: acDebugSender(page as unknown as Parameters<typeof acDebugSender>[0]), chat, command: o.command });
  return { ok: true, session: { page, readIdentity, pageNotes, control, agent, chatLog, resources, close } };
}
