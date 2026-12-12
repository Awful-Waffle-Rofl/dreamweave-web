/**
 * Phase 0 gate for automated live playtests: ONE talk step and ONE hand-in step of a real quest guide, driven through tools/ac-agent against
 * the agent-enabled DreamWeave TEST build, with ACE's `/test` commands (WaffleACE #2657) for setup and assertions. LOCAL and SIM shards only.
 *
 * Usage: npx tsx tools/playtest/phase0-gate.ts --character "<Developer-access character>" [--attach <cdp>] [--command @test|/test]
 *          [--profile <daemon profile>] [--port <vite port>] [--chat-source daemon|page] [--step-timeout-s <n>] [--dry-run] [--help]
 * Env:   AC_ACCOUNT / AC_PASSWORD / AC_BRIDGE (the login; see tools/lib/game-session.ts gameUrl), AC_BASE (an already served TEST build, e.g.
 *        from a sim grant; otherwise this script serves THIS worktree), AC_ATTACH (same as --attach), AC_CHARACTER (same as --character).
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
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { AgentClient, findDaemon, startDaemon } from '../ac-agent/client.ts';
import { TOOL_BY_NAME } from '../ac-agent/tools.ts';
import { runLive } from '../lib/perf-preflight.ts';
import { gameUrl, IN_WORLD_JS, isTrue, MUTE_ARGS, openSession, REMOTE_CHROMIUM, REPO, SWIFTSHADER_ARGS } from '../lib/game-session.ts';
import {
  DEFAULT_TIMEOUTS, EXIT, IDENTITY_JS, identityProblem, PHASE0_GUIDE, runGate,
  type AgentPort, type BuildIdentity, type GatePorts,
} from './phase0-gate-lib.ts';
import { acDebugSender, DEFAULT_COMMAND, FileChatTail, PageConsoleChatSource, ShardControl, type ChatSource } from './shard-control.ts';

interface Args { character: string | null; attach: string | undefined; command: string; profile: string; port: number; chatSource: 'daemon' | 'page'; stepMs: number; help: boolean; dryRun: boolean }

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): Args | string {
  const get = (k: string): string | undefined => { const i = argv.indexOf(`--${k}`); return i > -1 ? argv[i + 1] : undefined; };
  const known = new Set(['character', 'attach', 'command', 'profile', 'port', 'chat-source', 'step-timeout-s', 'help', 'dry-run']);
  for (const a of argv) if (a.startsWith('--') && !known.has(a.slice(2))) return `unknown option ${a}`;
  const command = get('command') ?? DEFAULT_COMMAND;
  if (command !== '@test' && command !== '/test') return `--command must be @test or /test (got ${command})`;
  const chatSource = get('chat-source') ?? 'daemon';
  if (chatSource !== 'daemon' && chatSource !== 'page') return `--chat-source must be daemon or page (got ${chatSource})`;
  const port = Number(get('port') ?? 3231);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return `--port must be 1024-65535 (got ${get('port')})`;
  const stepS = Number(get('step-timeout-s') ?? DEFAULT_TIMEOUTS.stepMs / 1000);
  if (!Number.isFinite(stepS) || stepS < 5) return '--step-timeout-s must be at least 5';
  const attach = get('attach') ?? (argv.includes('--attach') ? 'http://localhost:9222' : env.AC_ATTACH || undefined);
  return { character: get('character') ?? env.AC_CHARACTER ?? null, attach, command, profile: get('profile') ?? 'playtest-gate', port, chatSource, stepMs: stepS * 1000, help: argv.includes('--help'), dryRun: argv.includes('--dry-run') };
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

async function waitHttp(url: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fetch(url, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

const readIdentityOf = (page: Page): Promise<BuildIdentity> => page.evaluate(IDENTITY_JS) as Promise<BuildIdentity>;

const utcStamp = (): string => new Date().toISOString().replace(/[:.]/g, '-');

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args === 'string') { console.error(`${args}\n${USAGE}`); return EXIT.SETUP; }
  if (args.help) { console.log(USAGE); return EXIT.PASS; }
  if (!args.character && !args.dryRun) { console.error(`--character (or AC_CHARACTER) is required: the Developer-access character the gate plays\n${USAGE}`); return EXIT.SETUP; }
  const character = args.character ?? '';
  if (!args.dryRun && findDaemon(args.profile)) { console.error(`a daemon for profile "${args.profile}" is already running: stop it first (npx tsx tools/ac-agent/cli.ts stop --profile ${args.profile}) or pass --profile`); return EXIT.SETUP; }

  const body = async (): Promise<number> => {
    const children: ChildProcess[] = [];
    let ownBrowser: Browser | null = null;
    let session: { browser: Browser; page: Page } | null = null;
    const runDir = join(REPO, 'verification', 'playtest', utcStamp());
    try {
      // 1. The page: an already served TEST build (AC_BASE, a sim grant), or this worktree on a free port.
      if (!process.env.AC_BASE) {
        const port = await freePort(args.port);
        const vite = spawn('node', ['node_modules/.bin/vite', '--port', String(port), '--strictPort'], {
          cwd: REPO, stdio: ['ignore', 'inherit', 'inherit'],
          env: { ...process.env, ACJS_AGENT_TEST_BUILD: '1', VITE_ACJS_EDITION: 'dreamweave', ACJS_VITE_NO_RELOAD: '1', NODE_OPTIONS: '--max-old-space-size=2048' },
        });
        children.push(vite);
        process.env.AC_BASE = `http://localhost:${port}/`;
        if (!(await waitHttp(process.env.AC_BASE, 120_000))) { console.error(`vite did not answer on ${process.env.AC_BASE} in 120 s`); return EXIT.SETUP; }
        console.log(`[gate] serving this worktree as the agent TEST build on ${process.env.AC_BASE}`);
      } else console.log(`[gate] using the page at AC_BASE=${process.env.AC_BASE} (it must be the agent TEST build; the identity check decides)`);

      // 2. The browser: attached, or our own Chromium with a DevTools port, so the daemon can attach to the same tab.
      let cdp = args.attach;
      if (!cdp) {
        const dtPort = await freePort(9360);
        ownBrowser = await chromium.launch({ args: [...SWIFTSHADER_ARGS, ...MUTE_ARGS, `--remote-debugging-port=${dtPort}`], ...(existsSync(REMOTE_CHROMIUM) ? { executablePath: REMOTE_CHROMIUM } : {}) });
        cdp = `http://127.0.0.1:${dtPort}`;
      }
      const s = await openSession({ attach: cdp, timeoutMs: 120_000 });
      session = s;
      const page = s.page;

      if (args.dryRun) {
        const base = process.env.AC_BASE!;
        await page.goto(`${base}${base.includes('?') ? '&' : '?'}agent&debug&diag=1`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('meta[name="acjs-agent"]', { state: 'attached', timeout: 60_000 }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 5000)); // the page boots; the API may or may not be up before a world exists
        const id = await readIdentityOf(page);
        console.log(`[dry-run] identity ${JSON.stringify(id)}`);
        const bad = id.edition !== 'dreamweave' || id.agent !== 'on';
        console.log(bad ? `[dry-run] wrong build: ${identityProblem({ ...id, apiExposed: true, apiDataset: 'exposed' })}` : '[dry-run] meta stamps ok (dreamweave, acjs-agent=on); the runtime API is only checked in a real run');
        return bad ? EXIT.WRONG_BUILD : EXIT.PASS;
      }

      // 3. Enter the world with the agent API and diagnostics on (and acDebug, for the sender).
      const url = gameUrl({ params: [['agent', '1'], ['debug', '1'], ['diag', '1']] });
      console.log(`[gate] opening ${url.replace(/(password=)[^&]*/, '$1***')}`);
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      const readIdentity = (): Promise<BuildIdentity> => readIdentityOf(page);
      const early = await readIdentity();
      if (early.edition !== 'dreamweave' || early.agent !== 'on') {
        console.error(`wrong build: ${identityProblem({ ...early, apiExposed: true, apiDataset: 'exposed' })}`);
        return EXIT.WRONG_BUILD;
      }
      const deadline = Date.now() + 300_000;
      while (Date.now() < deadline && !(await isTrue(page, IN_WORLD_JS))) await new Promise((r) => setTimeout(r, 2000));
      if (!(await isTrue(page, IN_WORLD_JS))) { console.error('the character did not enter the world within 300 s'); return EXIT.SETUP; }

      // 4. The ac-agent daemon attaches to this tab (an attached daemon never logs in).
      const { info } = await startDaemon({ profile: args.profile, attach: cdp, attachCharacter: character, timeoutMs: 120_000 });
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
        control, agent, readIdentity, log: (l) => console.log(l),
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
    } catch (e) {
      console.error(`gate setup failed: ${(e as Error).stack ?? e}`);
      return EXIT.SETUP;
    } finally {
      const d = findDaemon(args.profile);
      if (d) await new AgentClient(d).shutdown().catch(() => undefined);
      await session?.browser.close().catch(() => undefined);
      await ownBrowser?.close().catch(() => undefined);
      for (const c of children) if (c.pid) { try { process.kill(c.pid); } catch { /* already gone */ } }
    }
  };
  return args.dryRun ? body() : runLive(() => body());
}

if (process.argv[1] && /phase0-gate\.ts$/.test(process.argv[1])) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(EXIT.SETUP); });
}
