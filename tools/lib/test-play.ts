/**
 * test-play (tools/test-play.ts): the pure parts. TEST-ONLY quick login for the repo owner: one command lands a known
 * character in the world on the Vite dev server, with no folder picking, login form or character select.
 *
 * It rides on the URL login (packages/renderer/src/launcher/urlLogin.ts), which the page honours only where URL overrides
 * are on (config/urlOverrides.ts: the Vite dev server, or a VITE_ACJS_URL_OVERRIDES=1 build). A deployed build never reads
 * these parameters, so this tool cannot log anyone in there.
 *
 * Settings come from the gitignored `.test-login.json` (template: `.test-login.example.json`) and from TEST_PLAY_* env
 * vars, which win. The password goes into the URL handed to the browser and nowhere else: every line the tool prints uses
 * maskedUrl().
 */

import { isAbsolute, join, resolve } from 'node:path';

export interface TestPlaySettings {
  account: string;
  password: string;
  /** The character to enter; null enters the account's last-entered or first character. */
  character: string | null;
  /** The bridge's WebSocket URL. */
  bridge: string;
  /** A folder holding client_portal.dat (and the other dats): linked as dat/ when the repo has none. null = use dat/ as it is. */
  datDir: string | null;
  /** The Vite dev server's port. */
  port: number;
}

/** Loopback by address: Vite in WSL binds IPv4 only, and Windows resolves `localhost` to ::1 first. */
export const DEFAULT_BRIDGE = 'ws://127.0.0.1:9090';
/** Vite's own default (vite.config.ts server.port). The live ACE stack's 3241 is a different service. */
export const DEFAULT_PORT = 3000;
export const SETTINGS_FILE = '.test-login.json';

const ENV_KEYS = {
  account: 'TEST_PLAY_ACCOUNT',
  password: 'TEST_PLAY_PASSWORD', // privacy-scan: allow password=TEST_PLAY_PASSWORD
  character: 'TEST_PLAY_CHARACTER',
  bridge: 'TEST_PLAY_BRIDGE',
  datDir: 'TEST_PLAY_DAT_DIR',
  port: 'TEST_PLAY_PORT',
} as const;

/** Placeholder values of `.test-login.example.json`: a run that still has them has not been set up. */
export const PLACEHOLDER_ACCOUNT = 'your-account-name';
export const PLACEHOLDER_PASSWORD = 'your-password';

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * Merge the settings file (`file`: its parsed JSON, or null) with the environment, env first. Throws a message naming
 * every missing or invalid field (never a value: the password is not echoed).
 */
export function resolveSettings(file: unknown, env: NodeJS.ProcessEnv): TestPlaySettings {
  const f = file && typeof file === 'object' ? (file as Record<string, unknown>) : {};
  const account = str(env[ENV_KEYS.account]) ?? str(f.account);
  // A password may legitimately start or end with a space: only the emptiness check trims.
  const rawPw = env[ENV_KEYS.password] ?? (typeof f.password === 'string' ? f.password : undefined);
  const password = rawPw && rawPw.trim() ? rawPw : null;
  const portRaw = env[ENV_KEYS.port] ?? f.port;
  const port = portRaw === undefined || portRaw === '' ? DEFAULT_PORT : Number(portRaw);
  const problems: string[] = [];
  if (!account) problems.push(`account (${ENV_KEYS.account} or "account" in ${SETTINGS_FILE})`);
  else if (account === PLACEHOLDER_ACCOUNT) problems.push(`account is still the placeholder from the example file`);
  if (!password) problems.push(`password (${ENV_KEYS.password} or "password" in ${SETTINGS_FILE})`);
  else if (password === PLACEHOLDER_PASSWORD) problems.push(`password is still the placeholder from the example file`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('port must be an integer 1-65535');
  const bridge = str(env[ENV_KEYS.bridge]) ?? str(f.bridge) ?? DEFAULT_BRIDGE;
  if (!/^wss?:\/\//.test(bridge)) problems.push('bridge must start with ws:// or wss://');
  if (problems.length) throw new Error(`test-play: fix these settings: ${problems.join('; ')}`);
  return {
    account: account as string,
    password: password as string,
    character: str(env[ENV_KEYS.character]) ?? str(f.character),
    bridge,
    datDir: ((d) => (d && !isAbsolute(d) ? resolve(d) : d))(str(env[ENV_KEYS.datDir]) ?? str(f.datDir)),
    port,
  };
}

/** The page URL that logs in and enters the character. `?ace` selects the ACE bridge, as the probes' URLs do (tools/lib/playthrough.ts). */
export function playUrl(s: TestPlaySettings, host = '127.0.0.1'): string {
  const q = [`ace`, `bridge=${encodeURIComponent(s.bridge)}`, `account=${encodeURIComponent(s.account)}`];
  if (s.password) q.push(`password=${encodeURIComponent(s.password)}`);
  if (s.character) q.push(`character=${encodeURIComponent(s.character)}`);
  return `http://${host}:${s.port}/?${q.join('&')}`;
}

/** `playUrl` with the password hidden: the only form the tool prints. */
export function maskedUrl(s: TestPlaySettings, host = '127.0.0.1'): string {
  return playUrl({ ...s, password: s.password ? '***' : '' }, host);
}

/** Redact the password from any text before it is printed (a spawned process's output, an error message). */
export function redactPassword(text: string, s: Pick<TestPlaySettings, 'password'>): string {
  if (!s.password) return text;
  let out = text.split(s.password).join('***');
  const enc = encodeURIComponent(s.password);
  if (enc !== s.password) out = out.split(enc).join('***');
  return out;
}

export interface OpenCommand { cmd: string; args: string[] }

/**
 * How to open `url` in the owner's default browser: `rundll32.exe url.dll,FileProtocolHandler` under WSL and on Windows (the URL is one argument,
 * `&` and `?` included; `explorer.exe <url>` with a query string opened a File Explorer window at Documents instead, seen live 2026-12-21), `open` on macOS,
 * `xdg-open` elsewhere. `isWsl` is whether the Linux kernel reports Microsoft (os.release()).
 */
export function openCommand(url: string, platform: NodeJS.Platform, isWsl: boolean): OpenCommand {
  if (platform === 'darwin') return { cmd: 'open', args: [url] };
  if (platform === 'win32' || isWsl) return { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] };
  return { cmd: 'xdg-open', args: [url] };
}

/**
 * The identity check: ask the server for `urlLogin.ts` ROOT-relative with `?raw` (the dev root is packages/renderer, vite.config.ts),
 * so the answer is that server's own file, and compare it with this tree's copy. Vite answers `?raw` as
 * `export default <JSON string of the file>`; an unknown path gets the SPA page (200, no match). A `/@fs/<abs path>` probe was
 * dropped: an ancestor checkout's Vite (a worktree under .claude/worktrees) serves this tree's files through its own fs.allow.
 * Two trees with an identical file still read as the same; the check proves the code being served, which is what matters here.
 */
export const IDENTITY_FILE = 'packages/renderer/src/launcher/urlLogin.ts';
export const IDENTITY_URL = '/src/launcher/urlLogin.ts?raw';

export type ServerProbe = 'ours' | 'other' | 'down';

/** The listener's pid from `ss -ltnpH 'sport = :<port>'` output (`users:(("node",pid=24573,fd=24))`), or null. */
export function listenerPid(ssOutput: string): number | null {
  const m = /pid=(\d+)/.exec(ssOutput);
  return m ? Number(m[1]) : null;
}

/**
 * The content check proves the code, not the tree: once a change merges, every checkout serves the same urlLogin.ts, so main's
 * Vite would pass for a worktree. Where the listener's working directory can be read (Linux/WSL: ss + /proc), it must be this
 * tree too. `listenerCwd` null = unknown (other platforms): the content check alone decides.
 */
export function treeVerdict(content: ServerProbe, listenerCwd: string | null, repoRoot: string): ServerProbe {
  if (content !== 'ours' || listenerCwd === null) return content;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  return norm(listenerCwd) === norm(repoRoot) ? 'ours' : 'other';
}
type FetchLike = (url: string) => Promise<{ ok: boolean; text(): Promise<string> }>;

/**
 * Is the listener on `port` THIS tree's dev server? Other worktrees run Vite on 3000 too (tools/check-stack.ts), and a bare
 * 200 would send the browser to a different tree. 'down' = nothing answered; 'other' = something answered without our file.
 */
export async function probeServer(port: number, fetchFn: FetchLike, localSource: string, host = '127.0.0.1'): Promise<ServerProbe> {
  try {
    const r = await fetchFn(`http://${host}:${port}${IDENTITY_URL}`);
    if (!r.ok) return 'other';
    return (await r.text()).includes(JSON.stringify(localSource)) ? 'ours' : 'other';
  } catch { return 'down'; }
}

/** The Vite dev server's argv (run `node_modules/.bin/vite` itself, so the spawned pid is Vite's): bound to loopback on the chosen port, and no fallback port (the printed URL must be the real one). */
export function viteArgs(port: number): string[] {
  return ['--host', '127.0.0.1', '--port', String(port), '--strictPort'];
}

/**
 * The environment for the dev server child: the DreamWeave edition (title, branding, HUD), whatever the caller's environment says.
 * Its game-files gate is off on this page: a URL login with overrides on (the fast test boot, boot/fastTestBoot.ts useLocalGameFiles)
 * reads the dats from dat/ over HTTP, so there is no first-run screen, import or folder prompt.
 */
export function viteEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, VITE_ACJS_EDITION: 'dreamweave' };
}

/** What to do about `dat/` at the repo root: `ok` (portal dat reachable), `link` (create the symlink to datDir), or `fail` with why. */
export type DatPlan = { kind: 'ok' } | { kind: 'link'; target: string; replaceExistingLink: boolean } | { kind: 'fail'; why: string };

export interface DatProbe {
  /** dat/client_portal.dat is readable. */
  portalReachable: boolean;
  /** dat exists and is a symlink (even a dangling one). */
  datIsSymlink: boolean;
  /** dat exists and is a real directory. */
  datIsDirectory: boolean;
  /** datDir holds client_portal.dat. */
  datDirHasPortal: boolean;
}

export function planDat(datDir: string | null, probe: DatProbe): DatPlan {
  // dat/ already serves the dats (a link or a real folder from an earlier setup): leave it alone.
  if (probe.portalReachable) return { kind: 'ok' };
  if (datDir && !probe.datDirHasPortal) return { kind: 'fail', why: `datDir ${datDir} has no client_portal.dat (name the folder that holds the .dat files themselves)` };
  if (!datDir) return { kind: 'fail', why: 'dat/ has no client_portal.dat: set datDir to your Asheron\'s Call folder (the one holding client_portal.dat)' };
  if (probe.datIsDirectory && !probe.datIsSymlink) return { kind: 'fail', why: `dat/ is a real folder without client_portal.dat; move it away or copy the .dat files in, then rerun` };
  return { kind: 'link', target: datDir, replaceExistingLink: probe.datIsSymlink };
}

/** Where the dev server's log goes when this tool starts it: outside the tree, nothing tracked. */
export function viteLogPath(tmp: string, port: number): string { return join(tmp, `test-play-vite-${port}.log`); }

// ── Pool mode: the login comes from a `sim lease` of the shared test-account pool ───────────────────────────────────

export interface CliArgs { print: boolean; pool: boolean; account: string | null; character: string | null }

const ACCOUNT_NAME = /^[A-Za-z0-9_-]{1,32}$/;

/** `--print`, `--pool`, `--account <name>`, `--character <name>` (also `--flag=value`). Throws on a missing or odd value. */
export function parseCliArgs(argv: readonly string[]): CliArgs {
  const out: CliArgs = { print: false, pool: false, account: null, character: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    const value = (): string => {
      const v = eq > 0 && a.startsWith('--') ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || !v.trim() || v.startsWith('--')) throw new Error(`test-play: ${flag} needs a value`);
      return v.trim();
    };
    if (a === '--print') out.print = true;
    else if (a === '--pool') out.pool = true;
    else if (flag === '--account') { out.account = value(); if (!ACCOUNT_NAME.test(out.account)) throw new Error('test-play: --account must be a pool account name such as simb04'); }
    else if (flag === '--character') out.character = value();
  }
  if (out.account) out.pool = true;
  return out;
}

export type Mode = 'pool' | 'file';

/** `--pool` always pools; otherwise an existing settings file wins; with no file, pool when `sim` is on PATH. */
export function chooseMode(a: { pool: boolean; settingsFileExists: boolean; simOnPath: boolean }): Mode {
  if (a.pool) return 'pool';
  if (a.settingsFileExists) return 'file';
  return a.simOnPath ? 'pool' : 'file';
}

/** Is an executable `name` in one of the PATH directories (`exists` is the file check)? */
export function onPath(name: string, pathEnv: string | undefined, exists: (p: string) => boolean, sep = ':'): boolean {
  return (pathEnv ?? '').split(sep).filter(Boolean).some((d) => exists(join(d, name)));
}

/** The `sim lease` argv for the owner's attended test session (optionally pinning one pool account). */
export function leaseArgs(account: string | null): string[] {
  return ['lease', '--class', 'batch', '--budget', '3h', '--source', 'none', '--no-page', '--machine', 'main', '--priority', 'attended', '--label', 'test-play', ...(account ? ['--account', account] : [])];
}

/** One `export K='V'` line (V single-quoted, an embedded quote written `'\''`), or null for any other line. */
export function parseExportLine(line: string): [string, string] | null {
  const m = /^export ([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
  if (!m) return null;
  const rest = m[2];
  let val = '';
  let i = 0;
  while (i < rest.length) {
    if (rest[i] === "'") {
      const close = rest.indexOf("'", i + 1);
      if (close < 0) return null;
      val += rest.slice(i + 1, close);
      i = close + 1;
    } else if (rest[i] === '\\' && rest[i + 1] === "'") { val += "'"; i += 2; }
    else if (rest[i] === '\\' && i + 1 < rest.length) { val += rest[i + 1]; i += 2; }
    else { val += rest[i]; i++; }
  }
  return [m[1], val];
}

/** The `# sim lease <job> ready` line: the job id, or null. */
export function leaseReadyJob(line: string): string | null {
  return /^# sim lease (\S+) ready\b/.exec(line.trim())?.[1] ?? null;
}

/** The pool account the sim config keeps without a password; its password is the client's dev default (DEV_DEFAULT_PASSWORD). */
export const PASSWORDLESS_POOL_ACCOUNT = 'testacjs';

/**
 * Settings from a lease's variables: AC_ACCOUNT, AC_PASSWORD, AC_BRIDGE and AC_DW_FILES_DIR (as `datDir`). The pool has no
 * character names, so `character` is the caller's (null = the client enters the last-used or first one). Never names a value in an error.
 * Only PASSWORDLESS_POOL_ACCOUNT may come without a password: the URL then carries no password= and the client uses its default.
 */

export function settingsFromLease(vars: Readonly<Record<string, string>>, character: string | null, port: number): TestPlaySettings {
  const account = vars.AC_ACCOUNT?.trim();
  if (!account) throw new Error('test-play: the lease granted no AC_ACCOUNT');
  const password = vars.AC_PASSWORD ?? '';
  if (!password && account !== PASSWORDLESS_POOL_ACCOUNT) throw new Error(`test-play: the lease granted ${account} with no AC_PASSWORD (does the sim config give this account a password?)`);
  return { account, password, character, bridge: vars.AC_BRIDGE?.trim() || DEFAULT_BRIDGE, datDir: vars.AC_DW_FILES_DIR?.trim() || null, port };
}
