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
import { join } from 'node:path';
import { findDaemon } from '../ac-agent/client.ts';
import { runLive } from '../lib/perf-preflight.ts';
import { REPO } from '../lib/game-session.ts';
import { DEFAULT_TIMEOUTS, EXIT, identityProblem, PHASE0_GUIDE, wrongBuildHint, runGate, shardTargetProblem, withDeadline, type GatePorts } from './phase0-gate-lib.ts';
import { makeDumpFailure, utcStamp } from './runner-core.ts';
import { openPlaytestSession, SessionResources } from './session.ts';
import { DEFAULT_COMMAND } from './shard-control.ts';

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
    const resources = new SessionResources();
    const runDir = join(REPO, 'verification', 'playtest', utcStamp());
    const inner = async (signal: { expired: boolean }): Promise<number> => {
      // 1-2 (and for a real run 3-4): the page, the browser, the world, the daemon. A dry run stops once the browser is open.
      const opened = await openPlaytestSession({ port: args.port, attach: args.attach, profile: args.profile, character, chatSource: args.chatSource, command: args.command, pageOnly: args.dryRun, resources, signal, buildHint });
      if (!opened.ok) return opened.exit;
      const { page, readIdentity, control, agent } = opened.session;

      // A `pageOnly` (dry-run) session has no shard control; a full one always does, so past this branch `control` is a ShardControl.
      if (args.dryRun || control === null) {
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

      const ports: GatePorts = { control, agent, readIdentity, log: (l) => console.log(l), buildHint, dumpFailure: makeDumpFailure(page, runDir) };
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
      await resources.close(args.profile);
    }
  };
  return args.dryRun ? body() : runLive(() => body());
}

if (process.argv[1] && /phase0-gate\.ts$/.test(process.argv[1])) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(EXIT.SETUP); });
}
