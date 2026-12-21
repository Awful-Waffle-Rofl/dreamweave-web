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
  const q = [`ace`, `bridge=${encodeURIComponent(s.bridge)}`, `account=${encodeURIComponent(s.account)}`, `password=${encodeURIComponent(s.password)}`];
  if (s.character) q.push(`character=${encodeURIComponent(s.character)}`);
  return `http://${host}:${s.port}/?${q.join('&')}`;
}

/** `playUrl` with the password hidden: the only form the tool prints. */
export function maskedUrl(s: TestPlaySettings, host = '127.0.0.1'): string {
  return playUrl({ ...s, password: '***' }, host);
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
 * How to open `url` in the owner's default browser: `explorer.exe` under WSL and on Windows (it takes the URL as one argument, `&` included), `open` on macOS,
 * `xdg-open` elsewhere. `isWsl` is whether the Linux kernel reports Microsoft (os.release()).
 */
export function openCommand(url: string, platform: NodeJS.Platform, isWsl: boolean): OpenCommand {
  if (platform === 'darwin') return { cmd: 'open', args: [url] };
  if (platform === 'win32' || isWsl) return { cmd: 'explorer.exe', args: [url] };
  return { cmd: 'xdg-open', args: [url] };
}

// This check proves the code (this change's source is being served), not which tree or branch is checked out.
/** A file only this tree serves, and a token that file contains once this change is in it. */
export const IDENTITY_PATH = '/packages/renderer/src/launcher/urlLogin.ts';
export const IDENTITY_MARK = 'matchUrlCharacter';

export type ServerProbe = 'ours' | 'other' | 'down';
type FetchLike = (url: string) => Promise<{ ok: boolean; text(): Promise<string> }>;

/**
 * Is the listener on `port` THIS tree's dev server? Other worktrees run Vite on 3000 too (tools/check-stack.ts), and a bare
 * 200 would send the browser to a different tree. 'down' = nothing answered; 'other' = something answered without our file.
 */
export async function probeServer(port: number, fetchFn: FetchLike, host = '127.0.0.1'): Promise<ServerProbe> {
  try {
    const r = await fetchFn(`http://${host}:${port}${IDENTITY_PATH}`);
    if (!r.ok) return 'other';
    return (await r.text()).includes(IDENTITY_MARK) ? 'ours' : 'other';
  } catch { return 'down'; }
}

/** The Vite dev server's argv (run `node_modules/.bin/vite` itself, so the spawned pid is Vite's): bound to loopback on the chosen port, and no fallback port (the printed URL must be the real one). */
export function viteArgs(port: number): string[] {
  return ['--host', '127.0.0.1', '--port', String(port), '--strictPort'];
}

/**
 * The environment for the dev server child: the edition define is dropped so the page is the plain dev client, which
 * reads the dats from dat/ and has no game-folder step (the DreamWeave edition's boot gate wants the files in the browser).
 */
export function viteEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out.VITE_ACJS_EDITION;
  return out;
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
