/**
 * The release realm's pure logic: pack and cache keys, port choice, ACE's Config.js, the settings SQL and the
 * ready-made characters. No I/O here (tests/verify-release-realm.ts covers it); stack.ts does the work.
 */
import { createHash } from 'node:crypto';

/** Bump to throw away every cached database (a change in how the cache is built). */
export const CACHE_FORMAT = 1;

// ---- the pack ----

export interface PackFile { name: string; sha256: string; size: number }
export interface Pack { aceCommit: string; worldDump: string; mysql: string; aceServer: string; files: PackFile[] }

const sha = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** The pack's identity: its file names and contents, whatever order they are listed in. */
export function packHash(pack: Pick<Pack, 'files'>): string {
  return sha(pack.files.map((f) => `${f.name}:${f.sha256}`).sort().join('\n'));
}

/** The key of a cached, ready database: the pack, the settings seeded into it and the cache format. */
export function readyKey(pack: Pick<Pack, 'files'>, settingsText: string, format = CACHE_FORMAT): string {
  return sha(`${format}\n${packHash(pack)}\n${sha(settingsText)}`);
}

/** Which cache entries to delete: all but the `keep` most recently used, never one in `inUse`. */
export function staleEntries(entries: ReadonlyArray<{ name: string; usedAt: number }>, inUse: ReadonlyArray<string>, keep = 2): string[] {
  // A `.part` is being built or filled: it neither counts as a kept version nor goes by age.
  const ordered = entries.filter((e) => !e.name.includes('.part')).sort((a, b) => (inUse.includes(b.name) ? 1 : 0) - (inUse.includes(a.name) ? 1 : 0) || b.usedAt - a.usedAt);
  return ordered.slice(keep).map((e) => e.name).filter((n) => !inUse.includes(n));
}

// ---- ports ----

/** Never handed out: the owner's MySQL, ACE, bridge and market ports, so a mistake cannot reach them. */
export const RESERVED_PORTS: readonly number[] = [3306, 9000, 9001, 9090, 5090];

/**
 * `count` distinct first ports, each with `width` consecutive free ports (ACE takes two UDP ports), drawn from
 * [20000, 29999] (below Linux's ephemeral range, so a client socket does not take one in between).
 */
export async function choosePorts(count: number, width: number, isFree: (port: number) => Promise<boolean>, rng: () => number = Math.random, taken: Set<number> = new Set()): Promise<number[]> {
  const out: number[] = [];
  for (let tries = 0; out.length < count; tries++) {
    if (tries > 500) throw new Error('no free ports found');
    const first = 20000 + Math.floor(rng() * (10000 - width));
    const block = Array.from({ length: width }, (_, i) => first + i);
    if (block.some((p) => taken.has(p) || RESERVED_PORTS.includes(p))) continue;
    let free = true;
    for (const p of block) if (free && !(await isFree(p))) free = false;
    if (!free) continue;
    for (const p of block) taken.add(p);
    out.push(first);
  }
  return out;
}

// ---- the server build ----

/**
 * The commit ACE.Server.dll was built from: the queue builds a commit in a folder named `sha-<commit>`, and the
 * compiler writes that path into the assembly. Null when the assembly names none. (ACE's own ServerBuildInfo is a
 * committed file and does not follow the build.)
 */
export const buildCommit = (dll: string): string | null => /\/sha-([0-9a-f]{40})\//.exec(dll)?.[1] ?? null;

/** Why this server must not be used, or null. `asked` is the command's own `--server-build`, when it is a commit id. */
export function buildMismatch(actual: string | null, packed: string, command: readonly string[]): string | null {
  if (!actual) return `ACE.Server.dll names no commit, so it cannot be shown to be ${packed} (build it through the queue with --source commit:<sha>)`;
  if (!actual.startsWith(packed)) return `the server was built from ${actual.slice(0, 9)}, but pack.json says ${packed}`;
  const i = command.findIndex((w) => w === '--server-build' || w.startsWith('--server-build='));
  const asked = i < 0 ? '' : command[i].includes('=') ? command[i].slice(command[i].indexOf('=') + 1) : command[i + 1] ?? '';
  if (/^[0-9a-f]{7,40}$/.test(asked) && !actual.startsWith(asked)) return `the command asks for server build ${asked}, the pack holds ${actual.slice(0, 9)}`;
  return null;
}

// ---- the page server ----

/** Vite printed its own address on this port: some other server answering there is not ours. */
export const viteReady = (log: string, port: number): boolean =>
  new RegExp(`Local:\\s+http://127\\.0\\.0\\.1:${port}/`).test(log.replace(/\u001b\[[0-9;]*m/g, ''));

// ---- realms ----

/** The realm of a saved position: ACE keeps it in the instance id's upper bits; no instance is the base world. */
export const realmOfInstance = (instance: number): number => (instance >>> 16) & 0x7fff;

/** The realm of the last `[REALM] id=N ...` line ACE sent this client, or null when it sent none. */
export function lastRealmId(chat: readonly string[]): number | null {
  for (let i = chat.length - 1; i >= 0; i--) {
    const m = /\[REALM\] id=(\d+)/.exec(chat[i]);
    if (m) return Number(m[1]);
  }
  return null;
}

// ---- run folders ----

/** A line of the watchdog's list is a run folder only when it ends like this: a half-written one would match more. */
export const RUN_LINE = '/run/[0-9]+-[0-9a-f]{6}$';

/**
 * Whether a folder under run/ may be removed: its job is gone. A watch folder must also be a minute stale, because its
 * watchdog reads it just after the job dies (and touches it every 2 s until then).
 */
export const staleRunFolder = (name: string, alive: boolean, ageMs: number): boolean => !alive && (!name.includes('-watch-') || ageMs > 60_000);

// ---- what children get ----

/** The environment without the variables that would reconfigure a child (ACE reads ACE_*, the bridge BRIDGE_*). */
export function childEnv(env: NodeJS.ProcessEnv, prefix: 'ACE_' | 'BRIDGE_'): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of Object.keys(out)) if (k.startsWith(prefix)) delete out[k];
  return out;
}

/**
 * MySQL listens on loopback only, and matches a TCP client by address, never by name: so the password-less
 * `root@localhost` exists over the instance's own socket alone.
 */
export const mysqlNetworkArgs = (): string[] => ['--bind-address=127.0.0.1', '--mysqlx=OFF', '--skip-name-resolve'];

// ---- Config.js ----

/** JSON with // and block comments (ACE's Config.js) parsed; comment markers inside strings are left alone. */
export function parseJsonWithComments(text: string): Record<string, unknown> {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/^\uFEFF/, '').replace(/,(\s*[}\]])/g, '$1')) as Record<string, unknown>;
}

export interface ServerConfigInput {
  udpPort: number;
  datDir: string;
  modsDir: string;
  db: { port: number; user: string; password: string; authDb: string; shardDb: string; worldDb: string };
  market: { port: number; sharedKey: string };
  /** The first boot of a fresh database: apply migrations and Content SQL. A job's copy is already current. */
  applyDatabase: boolean;
}

type Obj = Record<string, any>;

/** The release's own Config.js.example with the realm's values laid over it. */
export function renderConfig(exampleText: string, o: ServerConfigInput): string {
  const c = parseJsonWithComments(exampleText) as Obj;
  c.Server.WorldName = 'ReleaseRealm';
  Object.assign(c.Server.Network, { Host: '127.0.0.1', Port: o.udpPort, MaximumAllowedSessionsPerIPAddress: -1 });
  // As on the local server and in ACE's example config: a login with a new account name creates it. The release
  // check makes each new plain character that way (the console's accountcreate stays the way to choose an access level).
  c.Server.Accounts.AllowAutoAccountCreation = true;
  Object.assign(c.Server, { DatFilesDirectory: o.datDir, ModsDirectory: o.modsDir, AutoTestCommandsAllowed: true, ShutdownInterval: '0' });
  for (const [key, database] of [['Authentication', o.db.authDb], ['Shard', o.db.shardDb], ['World', o.db.worldDb]] as const) {
    Object.assign(c.MySql[key], { Host: '127.0.0.1', Port: o.db.port, Database: database, Username: o.db.user, Password: o.db.password });
  }
  if (c.MySql.Analytics) Object.assign(c.MySql.Analytics, { Host: '127.0.0.1', Port: o.db.port, Username: o.db.user, Password: o.db.password });
  Object.assign(c.Offline, {
    AutoServerUpdateCheck: false,
    AutoUpdateWorldDatabase: false,
    AutoApplyDatabaseUpdates: o.applyDatabase,
    AutoApplyWorldCustomizations: o.applyDatabase,
  });
  Object.assign(c.Market, { Enabled: true, ListenUrl: `http://127.0.0.1:${o.market.port}`, SharedKey: o.market.sharedKey, LoginRatePerMinutePerAccount: 60, LoginRatePerMinutePerIp: 300 });
  return JSON.stringify(c, null, 2);
}

// ---- server settings ----

export type SettingKind = 'bool' | 'long' | 'double' | 'string';
export type SettingTable = Partial<Record<SettingKind, Record<string, boolean | number | string>>>;
export interface Settings { prod: SettingTable; overrides: SettingTable }

const TABLES: Record<SettingKind, string> = { bool: 'boolean', long: 'long', double: 'double', string: 'string' };

/** The prod values with the realm's overrides on top. */
export function mergeSettings(s: Settings): SettingTable {
  const out: SettingTable = {};
  for (const kind of Object.keys(TABLES) as SettingKind[]) out[kind] = { ...s.prod[kind], ...s.overrides[kind] };
  return out;
}

function sqlValue(v: boolean | number | string): string {
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error(`bad number ${v}`); return String(v); }
  return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/** Upserts into config_properties_*; `key` and `value` are the shard's column names. */
export function settingsSql(schema: string, table: SettingTable): string {
  const lines: string[] = [];
  for (const kind of Object.keys(TABLES) as SettingKind[]) {
    for (const [key, value] of Object.entries(table[kind] ?? {})) {
      if (!/^[a-z0-9_]+$/.test(key)) throw new Error(`bad setting name ${key}`);
      lines.push(`INSERT INTO \`${schema}\`.config_properties_${TABLES[kind]} (\`key\`, \`value\`) VALUES ('${key}', ${sqlValue(value)}) ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`);`);
    }
  }
  return lines.join('\n') + '\n';
}

// ---- ready-made characters ----

export interface CharacterSpec {
  /** Stable key a case asks for. */
  key: string;
  /** Account name without the per-realm suffix. */
  account: string;
  name: string;
  /** ACE access level: 0 Player, 4 Developer, 5 Admin. */
  access: 0 | 4 | 5;
  level: number;
  mule?: boolean;
}

export const CHARACTERS: readonly CharacterSpec[] = [
  { key: 'admin1', account: 'admina', name: 'Realmadmin', access: 5, level: 275 },
  { key: 'admin2', account: 'adminb', name: 'Realmwarden', access: 5, level: 275 },
  { key: 'dev1', account: 'deva', name: 'Realmsmith', access: 4, level: 275 },
  { key: 'dev2', account: 'devb', name: 'Realmtinker', access: 4, level: 275 },
  { key: 'plain10', account: 'plaina', name: 'Tenfold', access: 0, level: 10 },
  { key: 'plain50', account: 'plainb', name: 'Fiftyfold', access: 0, level: 50 },
  { key: 'plain80', account: 'plainc', name: 'Eightyfold', access: 0, level: 80 },
  { key: 'plain150', account: 'plaind', name: 'Onefiftyfold', access: 0, level: 150 },
  { key: 'plain225', account: 'plaine', name: 'Twotwentyfold', access: 0, level: 225 },
  { key: 'plain275', account: 'plainf', name: 'Capstone', access: 0, level: 275 },
  { key: 'mule', account: 'mulea', name: 'Packbearer', access: 0, level: 50, mule: true },
];

export interface ReadyCharacter { key: string; account: string; password: string; name: string; access: number; level: number; mule: boolean }

/** The environment a command gets for the first four accounts: an admin, the level 275 plain character, a level 80 and a second admin. */
export function accountEnv(characters: ReadonlyArray<ReadyCharacter>, order: readonly string[] = ['admin1', 'plain275', 'plain80', 'admin2']): Record<string, string> {
  const env: Record<string, string> = {};
  let n = 1;
  for (const key of order) {
    const c = characters.find((x) => x.key === key);
    if (!c) continue;
    const suffix = n === 1 ? '' : `_${n}`;
    env[`AC_ACCOUNT${suffix}`] = c.account;
    env[`AC_PASSWORD${suffix}`] = c.password;
    env[`AC_CHARACTER${suffix}`] = c.name;
    n++;
  }
  return env;
}

/** `rlm` account names for one realm run: two jobs on one PC share the account lock directory, so each run gets its own. */
export function runAccountName(account: string, tag: string): string {
  return `${account}${tag}`;
}
