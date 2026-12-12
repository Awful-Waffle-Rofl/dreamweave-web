/**
 * Phase 0 gate for automated live playtests: ONE talk step and ONE hand-in step of a real quest guide, driven through tools/ac-agent against
 * the agent-enabled DreamWeave TEST build, with ACE's `/test` commands (WaffleACE #2657) for setup and assertions. LOCAL and SIM shards only.
 *
 * Usage: npx tsx tools/playtest/phase0-gate.ts --character "<Developer-access character>" [--attach <cdp>] [--command @test|/test]
 *          [--profile <daemon profile>] [--port <vite port>] [--chat-source daemon|page] [--step-timeout-s <n>] [--run-timeout-s <n>] [--dry-run] [--help]
 * Env:   AC_ACCOUNT / AC_PASSWORD / AC_BRIDGE (the login; see tools/lib/game-session.ts gameUrl), AC_BASE (an already served TEST build, e.g.
 *        from a sim grant; otherwise this script serves THIS worktree), AC_ATTACH (same as --attach), AC_CHARACTER (same as --character).
 *
 *        AC_DW_FILES_DIR (a folder holding the client dats; fed to the first-run screen, a fresh profile sits on it forever otherwise; for an attached
 *        Windows browser a Windows path, see game-session.ts) and AC_BROWSER_PROFILE_DIR (ONE persistent browser profile folder, so the import happens once).
 *        Refused with exit 2 before any navigation unless AC_URL / AC_BASE / AC_BRIDGE are localhost, loopback or RFC1918, or a valid sim grant covers
 *        them (playwebac.com and acdreamweave.com are always refused). --run-timeout-s is the overall ceiling (default 1200).
 *
 * --dry-run: serve (or use AC_BASE), open the page WITHOUT logging in, read the build identity and print it. No account, no server, no daemon, no
 *   runLive lock. Exit 0 when the page's meta stamps say dreamweave + agent on, else 3. Proves the build and the script's page side only.
 * Exit: 0 pass | 1 a step failed | 2 usage, setup or the /test gate closed | 3 not the agent TEST build | 10 live preflight skip.
 * The guide and why (and what it leaves unverified) are in tools/playtest/phase0-gate-lib.ts. On a failure the chat tail and a screenshot go to
 * verification/playtest/<utc>/ (gitignored) and the path is printed.
 *
 * Needs on the server: WaffleACE #2657, Config.js `Server.AutoTestCommandsAllowed: true`, `@modifybool autotest_commands_enabled true`, and the
 * character at Developer access. The page needs diagnostics and the agent API (`?agent&debug&diag=1` on a dev or URL-overrides TEST build):
 * the chat replies reach the daemon as `[AC:Chat]` console lines and the commands go out through `window.acDebug.sendChat`.
 * Everything runs inside runLive (the live-stack lock, or a sim grant).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { AgentClient, findDaemon, startDaemon } from '../ac-agent/client.ts';
import { TOOL_BY_NAME } from '../ac-agent/tools.ts';
import { runLive } from '../lib/perf-preflight.ts';
import { gameUrl, importDreamWeaveFilesIfRequested, IN_WORLD_JS, isTrue, openSession, REPO } from '../lib/game-session.ts';
import {
  bootPage, datLinkProblem, DEFAULT_TIMEOUTS, EXIT, IDENTITY_JS, identityProblem, PHASE0_GUIDE, wrongBuildHint, runGate, shardTargetProblem, waitForHttp, withDeadline,
  type AgentPort, type BuildIdentity, type GatePorts,
} from './phase0-gate-lib.ts';
import { acDebugSender, DEFAULT_COMMAND, FileChatTail, PageConsoleChatSource, ShardControl, type ChatSource } from './shard-control.ts';

/** What the daemon's tab search sees over CDP (contexts, pages, the agent API, the self name) and what the gate's own page says, for a failed attach. */
async function daemonAttachDiagnostics(cdp: string, own: Page, notes: string[]): Promise<string> {
  const probe = '(() => { const a = window.__acAgent; const me = a && a.self && a.self(); return JSON.stringify({ url: location.href, api: !!a, self: me ? me.name : null }); })()';
  const lines: string[] = [`[gate] attach diagnostics: the gate's own page: ${await own.evaluate(probe).catch((e: Error) => `evaluate failed: ${e.message}`)}`];
  lines.push(`[gate] page notes (${notes.length}):`, ...notes.map((n) => `[gate]   ${n}`));
  const { chromium } = await import('playwright');
  const browser = await chromium.connectOverCDP(cdp);
  try {
    const ctxs = browser.contexts();
    lines.push(`[gate] attach diagnostics: connectOverCDP(${cdp}) sees ${ctxs.length} context(s)`);
    for (const [ci, c] of ctxs.entries()) for (const p of c.pages()) lines.push(`[gate]   context ${ci} page ${p.url().replace(/(password=)[^&]*/, '$1***')}: ${await p.evaluate(probe).catch((e: Error) => `evaluate failed: ${e.message}`)}`);
  } finally { await browser.close().catch(() => undefined); }
  return lines.join('\n');
}

/** Overall run ceiling, seconds: a warm run (Vite up, files imported) takes a few minutes; 20 min leaves room for a slow login and a cold Vite. A FIRST run on a fresh profile imports about 1.8 GB and needs more (--run-timeout-s 3600). */
export const DEFAULT_RUN_TIMEOUT_S = 1200;

interface Args { character: string | null; attach: string | undefined; command: string; profile: string; port: number; chatSource: 'daemon' | 'page'; stepMs: number; runMs: number; help: boolean; dryRun: boolean }

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): Args | string {
  // A flag followed by another flag (or nothing) has no value: never swallow the next flag as one.
  const get = (k: string): string | undefined => { const i = argv.indexOf(`--${k}`); const v = i > -1 ? argv[i + 1] : undefined; return v === undefined || v.startsWith('--') ? undefined : v; };
  const known = new Set(['character', 'attach', 'command', 'profile', 'port', 'chat-source', 'step-timeout-s', 'run-timeout-s', 'help', 'dry-run']);
  for (const a of argv) if (a.startsWith('--') && !known.has(a.slice(2))) return `unknown option ${a}`;
  const command = get('command') ?? DEFAULT_COMMAND;
  if (command !== '@test' && command !== '/test') return `--command must be @test or /test (got ${command})`;
  const chatSource = get('chat-source') ?? 'daemon';
  if (chatSource !== 'daemon' && chatSource !== 'page') return `--chat-source must be daemon or page (got ${chatSource})`;
  const port = Number(get('port') ?? 3231);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return `--port must be 1024-65535 (got ${get('port')})`;
  const stepS = Number(get('step-timeout-s') ?? DEFAULT_TIMEOUTS.stepMs / 1000);
  if (!Number.isFinite(stepS) || stepS < 5) return '--step-timeout-s must be at least 5';
  const runS = Number(get('run-timeout-s') ?? DEFAULT_RUN_TIMEOUT_S);
  if (!Number.isFinite(runS) || runS < 60) return '--run-timeout-s must be at least 60';
  const attach = get('attach') ?? (argv.includes('--attach') ? 'http://localhost:9222' : env.AC_ATTACH || undefined);
  return { character: get('character') ?? env.AC_CHARACTER ?? null, attach, command, profile: get('profile') ?? 'playtest-gate', port, chatSource, stepMs: stepS * 1000, runMs: runS * 1000, help: argv.includes('--help'), dryRun: argv.includes('--dry-run') };
}

const USAGE = 'usage: npx tsx tools/playtest/phase0-gate.ts --character "<Developer-access character>" [--dry-run] [--attach <cdp>] [--command @test|/test] [--profile <p>] [--port <vite port>] [--chat-source daemon|page] [--step-timeout-s <n>]\nexit: 0 pass, 1 step failed, 2 setup / gate closed, 3 wrong build, 10 preflight skip';

/** A port nothing listens on: bind it ourselves (a /dev/tcp probe of a closed port can hang for minutes under WSL mirrored networking). */
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}
async function freePort(from: number): Promise<number> { for (let p = from; p < from + 50; p++) if (await portFree(p)) return p; throw new Error(`no free port from ${from}`); }

const readIdentityOf = (page: Page): Promise<BuildIdentity> => page.evaluate(IDENTITY_JS) as Promise<BuildIdentity>;

const utcStamp = (): string => new Date().toISOString().replace(/[:.]/g, '-');

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args === 'string') { console.error(`${args}\n${USAGE}`); return EXIT.SETUP; }
  if (args.help) { console.log(USAGE); return EXIT.PASS; }
  if (!args.character && !args.dryRun) { console.error(`--character (or AC_CHARACTER) is required: the Developer-access character the gate plays\n${USAGE}`); return EXIT.SETUP; }
  const character = args.character ?? '';
  const buildHint = wrongBuildHint(process.env, !!process.env.AC_BASE); // read BEFORE the gate sets AC_BASE itself
  // Local and sim shards only, decided BEFORE any browser or navigation: a page's autologin starts at goto, so the identity check would be too late.
  const refused = shardTargetProblem([{ label: 'AC_URL', value: process.env.AC_URL }, { label: 'AC_BASE', value: process.env.AC_BASE }, { label: 'AC_BRIDGE', value: process.env.AC_BRIDGE }]);
  if (refused) { console.error(refused); return EXIT.SETUP; }
  if (!args.dryRun && findDaemon(args.profile)) { console.error(`a daemon for profile "${args.profile}" is already running: stop it first (npx tsx tools/ac-agent/cli.ts stop --profile ${args.profile}) or pass --profile`); return EXIT.SETUP; }

  const body = async (): Promise<number> => {
    const children: ChildProcess[] = [];
    let session = null as { browser: Browser; page: Page } | null; // assigned inside inner(): the cast stops TS narrowing it to never
    const runDir = join(REPO, 'verification', 'playtest', utcStamp());
    const inner = async (signal: { expired: boolean }): Promise<number> => {
      // At every phase boundary: once the run deadline has fired, start nothing new (the cleanup waits for this function to settle, then shuts down what exists).
      const expiredAt = (phase: string): boolean => { if (signal.expired) console.error(`[gate] run deadline reached before ${phase}`); return signal.expired; };
      // 1. The page: an already served TEST build (AC_BASE, a sim grant), or this worktree on a free port.
      if (!process.env.AC_BASE) {
        const dat = ((): boolean => { try { return lstatSync(join(REPO, 'dat')).isSymbolicLink(); } catch { return false; } })();
        const datProblem = datLinkProblem(dat);
        if (datProblem) { console.error(datProblem); return EXIT.SETUP; }
        if (expiredAt('serving Vite')) return EXIT.SETUP;
        const port = await freePort(args.port);
        const vite = spawn('node', ['node_modules/.bin/vite', '--port', String(port), '--strictPort'], {
          cwd: REPO, stdio: ['ignore', 'inherit', 'inherit'],
          // No ACJS_VITE_NO_RELOAD here: its inert /@vite/client stand-in never imports /@vite/env, the module that turns Vite's dev `define`s into globals,
          // so __DW_AGENT__ is undefined in the page, DW_AGENT_BUILD is false and window.__acAgent never appears (a TEST build's meta stamps still say "on").
          env: { ...process.env, ACJS_AGENT_TEST_BUILD: '1', VITE_ACJS_EDITION: 'dreamweave', NODE_OPTIONS: '--max-old-space-size=2048' },
        });
        children.push(vite);
        const base = `http://localhost:${port}/`;
        const up = await waitForHttp({ probe: () => fetch(base, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false), ms: 120_000, died: () => vite.exitCode !== null || vite.signalCode !== null });
        if (up !== 'up') { console.error(up === 'died' ? `vite exited (code ${vite.exitCode}) before answering on ${base}: is node_modules installed in this worktree?` : `vite did not answer on ${base} in 120 s`); return EXIT.SETUP; }
        process.env.AC_BASE = base;
        console.log(`[gate] serving this worktree as the agent TEST build on ${base}`);
      } else console.log(`[gate] using the page at AC_BASE=${process.env.AC_BASE} (it must be the agent TEST build; the identity check decides)`);

      // 2. The browser, through openSession like every live tool: persistent profile (AC_BROWSER_PROFILE_DIR) with its lock when we launch it, or the
      //    attached browser's own. A DevTools port lets the ac-agent daemon attach to the same tab.
      if (expiredAt('launching the browser')) return EXIT.SETUP;
      const devtoolsPort = args.attach ? 0 : await freePort(9360);
      const cdp = args.attach ?? `http://127.0.0.1:${devtoolsPort}`;
      const s = await openSession(args.attach ? { attach: args.attach, timeoutMs: 120_000 } : { extraArgs: [`--remote-debugging-port=${devtoolsPort}`], timeoutMs: 120_000 });
      session = s;
      const page = s.page;
      // Page errors and agent lines, kept for a failed daemon attach (see daemonAttachDiagnostics).
      const pageNotes: string[] = [];
      const note = (t: string): void => { pageNotes.push(t.slice(0, 400)); if (pageNotes.length > 60) pageNotes.shift(); };
      page.on('console', (m) => { const t = m.text(); if (m.type() === 'error' || /\[AC:Agent\]|agent/i.test(t)) note(`console.${m.type()}: ${t}`); });
      page.on('pageerror', (e) => note(`pageerror: ${e.message}`));
      const readIdentity = (): Promise<BuildIdentity> => readIdentityOf(page);

      if (args.dryRun) {
        const base = process.env.AC_BASE!;
        await page.goto(`${base}${base.includes('?') ? '&' : '?'}agent&debug&diag=1`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('meta[name="acjs-agent"]', { state: 'attached', timeout: 60_000 }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 5000)); // the page boots; the API may or may not be up before a world exists
        const id = await readIdentity();
        console.log(`[dry-run] identity ${JSON.stringify(id)}`);
        const bad = id.edition !== 'dreamweave' || id.agent !== 'on';
        console.log(bad ? `[dry-run] wrong build: ${identityProblem({ ...id, apiExposed: true, apiDataset: 'exposed' })}${buildHint}` : '[dry-run] meta stamps ok (dreamweave, acjs-agent=on); the runtime API is only checked in a real run');
        return bad ? EXIT.WRONG_BUILD : EXIT.PASS;
      }

      // 3. goto -> identity -> import the game files -> in world (bootPage fixes that order; a fresh profile sits on the first-run screen without the import).
      const url = gameUrl({ params: [['agent', '1'], ['debug', '1'], ['diag', '1']] });
      const urlRefused = shardTargetProblem([{ label: 'login URL', value: url }]);
      if (urlRefused) { console.error(urlRefused); return EXIT.SETUP; }
      console.log(`[gate] opening ${url.replace(/(password=)[^&]*/, '$1***')}`);
      if (expiredAt('opening the page')) return EXIT.SETUP;
      const boot = await bootPage({
        goto: async () => { await page.goto(url, { waitUntil: 'domcontentloaded' }); },
        readIdentity,
        importFiles: () => importDreamWeaveFilesIfRequested(page, { attached: !!args.attach }),
        inWorld: () => isTrue(page, IN_WORLD_JS),
        log: (l) => console.log(l),
      });
      if (boot) { console.error(boot.exit === EXIT.WRONG_BUILD ? boot.message + buildHint : boot.message); return boot.exit; }

      if (expiredAt('starting the daemon')) return EXIT.SETUP;
      // 4. The ac-agent daemon attaches to this tab (an attached daemon never logs in).
      const { info } = await startDaemon({ profile: args.profile, attach: cdp, attachCharacter: character, timeoutMs: 120_000 }).catch(async (e: unknown) => {
        // The daemon's log stays on the machine that ran the job; say here what its tab search would have seen.
        console.error(await daemonAttachDiagnostics(cdp, page, pageNotes).catch((d: unknown) => `(attach diagnostics failed: ${d instanceof Error ? d.message : String(d)})`));
        throw e;
      });
      if (expiredAt('running the gate')) return EXIT.SETUP;
      const chatLog = info.logFile.replace(/\.log$/, '.chat.log');
      const chat: ChatSource = args.chatSource === 'page' ? new PageConsoleChatSource(page) : new FileChatTail(chatLog);
      const control = new ShardControl({ send: acDebugSender(page as unknown as Parameters<typeof acDebugSender>[0]), chat, command: args.command });
      const tool = (name: string, a: Record<string, unknown>) => TOOL_BY_NAME.get(name)!.run({ ...a, profile: args.profile }).then((o) => ({ ok: !o.isError, text: o.text }));
      const agent: AgentPort = {
        walkTo: (target) => tool('ac_walk_to', { target, within: 3, timeout_s: 60 }),
        use: (target) => tool('ac_use', { target }),
        give: (item, target) => tool('ac_give', { item, target }),
        waitChat: (seconds) => tool('ac_wait', { types: 'chat', timeout_s: seconds }),
      };
      const ports: GatePorts = {
        control, agent, readIdentity, log: (l) => console.log(l), buildHint,
        dumpFailure: async (step, detail, tail) => {
          mkdirSync(runDir, { recursive: true });
          writeFileSync(join(runDir, 'failure.txt'), `step: ${step}\n${detail}\n`);
          writeFileSync(join(runDir, 'chat-tail.txt'), tail.join('\n') + '\n');
          await page.screenshot({ path: join(runDir, 'screenshot.png') }).catch(() => undefined);
          return runDir;
        },
      };
      const r = await runGate(ports, PHASE0_GUIDE, { ...DEFAULT_TIMEOUTS, stepMs: args.stepMs });
      console.log(r.message);
      if (r.dumpDir) console.log(`[gate] failure details: ${r.dumpDir}`);
      return r.exit;
    };
    try {
      // settleMs 135 s: startDaemon may be mid-way through its own 120 s wait, and its detached daemon must exist before the cleanup looks for it.
      return await withDeadline(args.runMs, (signal) => inner(signal).catch((e) => { console.error(`gate setup failed: ${(e as Error).stack ?? e}`); return EXIT.SETUP; }),
        () => { console.error(`the run did not finish within --run-timeout-s ${Math.round(args.runMs / 1000)} s (raise it for a first run on a fresh profile: the game-file import takes minutes)`); return EXIT.SETUP; }, 135_000);
    } finally {
      const d = findDaemon(args.profile);
      if (d) await new AgentClient(d).shutdown().catch(() => undefined);
      await session?.browser.close().catch(() => undefined);
      for (const c of children) if (c.pid) { try { process.kill(c.pid); } catch { /* already gone */ } }
    }
  };
  return args.dryRun ? body() : runLive(() => body());
}

if (process.argv[1] && /phase0-gate\.ts$/.test(process.argv[1])) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(EXIT.SETUP); });
}
