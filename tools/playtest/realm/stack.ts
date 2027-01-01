/**
 * The release realm's processes: cache folders on the PC, a private MySQL, ACE servers, bridges and the Vite page.
 * Everything listens on loopback ports chosen at run time; no code here knows the owner's ports except to avoid them.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { appendFileSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { choosePorts, childEnv, mergeSettings, mysqlNetworkArgs, packHash, readyKey, renderConfig, RUN_LINE, settingsSql, staleEntries, staleRunFolder, viteReady, type Pack, type Settings } from './lib.ts';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, '..', '..', '..');
export const CACHE = process.env.DW_REALM_CACHE ?? join(homedir(), '.cache', 'dw-release-realm');

export const PACK = JSON.parse(readFileSync(join(HERE, 'pack.json'), 'utf8')) as Pack;
export const SETTINGS_TEXT = readFileSync(join(HERE, 'settings.json'), 'utf8');
export const packDir = (): string => join(CACHE, 'pack', packHash(PACK));
export const readyDir = (): string => join(CACHE, 'ready', readyKey(PACK, SETTINGS_TEXT));

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const secret = (): string => randomBytes(18).toString('base64url');

export class Timings {
  readonly entries: Array<[string, number]> = [];
  async run<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    const t0 = Date.now();
    try { return await fn(); } finally {
      this.entries.push([name, Math.round((Date.now() - t0) / 100) / 10]);
      console.log(`[realm] ${name}: ${this.entries.at(-1)![1]} s`);
    }
  }
}

/** Run a program to its end; throws with its last output on a non-zero exit. */
export function sh(cmd: string, args: string[], opts: { cwd?: string; input?: string | Buffer; env?: NodeJS.ProcessEnv; stdinFile?: string } = {}): string {
  const fd = opts.stdinFile ? openSync(opts.stdinFile, 'r') : null;
  try {
    const r = spawnSync(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, input: opts.input, stdio: [fd ?? 'pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`${cmd} ${args[0] ?? ''} failed (${r.status ?? r.signal ?? r.error?.message}): ${String(r.stderr ?? '').slice(-2000)}`);
    return String(r.stdout ?? '');
  } finally { if (fd !== null) closeSync(fd); }
}

// ---- ports ----

function tcpFree(port: number): Promise<boolean> {
  return new Promise((r) => { const s = createServer(); s.once('error', () => r(false)); s.listen(port, '127.0.0.1', () => s.close(() => r(true))); });
}
function udpFree(port: number): Promise<boolean> {
  return new Promise((r) => { const s = createSocket('udp4'); s.once('error', () => { s.close(); r(false); }); s.bind(port, '127.0.0.1', () => s.close(() => r(true))); });
}
const bothFree = async (p: number): Promise<boolean> => (await tcpFree(p)) && (await udpFree(p));

const takenPorts = new Set<number>();
export const freePort = async (width = 1): Promise<number> => (await choosePorts(1, width, bothFree, Math.random, takenPorts))[0];

export function tcpOpen(port: number): Promise<boolean> {
  return new Promise((r) => {
    const s = connect({ port, host: '127.0.0.1' });
    const done = (v: boolean): void => { s.destroy(); r(v); };
    s.setTimeout(1000, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

export async function waitUntil(what: string, ms: number, probe: () => Promise<boolean> | boolean, died?: () => string | null): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await probe()) return;
    const dead = died?.();
    if (dead) throw new Error(`${what}: ${dead}`);
    if (Date.now() > end) throw new Error(`${what}: not ready after ${Math.round(ms / 1000)} s`);
    await sleep(500);
  }
}

// ---- child processes ----

const children = new Set<ChildProcess>();

// A job killed outright (SIGKILL) runs no teardown, and children in their own groups outlive it: a small shell
// watches this process, then kills every group it was told of and every process that names a run folder in its
// environment (the daemons that left their group), and removes those folders.
const WATCHDOG = 'while kill -0 "$1" 2>/dev/null; do touch "$2"; sleep 2; done\n'
  + 'while read -r g; do kill -KILL -- "-$g" 2>/dev/null; done < "$2/groups"\n'
  + `grep -E '${RUN_LINE}' "$2/runs" > "$2/whole"\n`
  + 'if [ -s "$2/whole" ]; then\n'
  + '  grep -lF -f "$2/whole" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3 | while read -r p; do kill -KILL "$p" 2>/dev/null; done\n'
  + '  while read -r d; do rm -rf "$d"; done < "$2/whole"\n'
  + 'fi\n'
  + 'rm -rf "$2"';
let watchDir: string | null = null;
function watcher(): string {
  if (watchDir) return watchDir;
  mkdirSync(join(CACHE, 'run'), { recursive: true });
  // Named like a run folder, so pruneCache removes a left-over one. Not in /tmp: on some PCs that is memory.
  watchDir = mkdtempSync(join(CACHE, 'run', `${process.pid}-watch-`));
  writeFileSync(join(watchDir, 'groups'), '');
  writeFileSync(join(watchDir, 'runs'), '');
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TMPDIR; // it must not name a run folder itself, or it would be its own target
  // bash, not sh: dash's kill does not take a negative process group.
  spawn('bash', ['-c', WATCHDOG, 'bash', String(process.pid), watchDir], { env, stdio: 'ignore', detached: true }).unref();
  return watchDir;
}
/** A child that leads its own process group: it dies with this process, however this process ends. */
export function watch(pid: number | undefined): void { if (pid !== undefined) appendFileSync(join(watcher(), 'groups'), `${pid}\n`); }

/**
 * A job's own folder under the cache, and its temporary folder: every child's TMPDIR points into it, so the realm
 * leaves nothing in /tmp and a teardown or the watchdog removes it all.
 */
export function newRunDir(): string {
  const dir = join(CACHE, 'run', `${process.pid}-${randomBytes(3).toString('hex')}`);
  mkdirSync(join(dir, 't'), { recursive: true });
  appendFileSync(join(watcher(), 'runs'), `${dir}\n`);
  process.env.TMPDIR = join(dir, 't');
  return dir;
}

/** Every child in its own process group, so teardown takes its grandchildren too. */
export function start(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; log: string; stdin?: number | 'ignore' }): ChildProcess {
  const fd = openSync(opts.log, 'a');
  const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: [opts.stdin ?? 'ignore', fd, fd], detached: true });
  closeSync(fd);
  children.add(child);
  watch(child.pid);
  child.once('exit', () => children.delete(child));
  child.on('error', (e) => console.error(`[realm] ${cmd}: ${e.message}`));
  return child;
}

export const exited = (c: ChildProcess): boolean => c.exitCode !== null || c.signalCode !== null;

function signalGroup(c: ChildProcess, sig: NodeJS.Signals): void {
  if (c.pid === undefined || exited(c)) return;
  try { process.kill(-c.pid, sig); } catch { /* gone */ }
}

export async function stop(c: ChildProcess, ms = 15_000, sig: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  signalGroup(c, sig);
  const end = Date.now() + ms;
  while (!exited(c) && Date.now() < end) await sleep(200);
  signalGroup(c, 'SIGKILL');
}

/**
 * Kill whatever still carries `marker` (the run folder) in its environment: the command's helpers that made process
 * groups of their own, such as the ac-agent daemons of a runner that was ended.
 */
export function killByEnv(marker: string): void {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try { if (readFileSync(`/proc/${name}/environ`, 'utf8').includes(marker)) process.kill(Number(name), 'SIGKILL'); } catch { /* gone, or not ours */ }
  }
}

export async function stopAll(): Promise<void> { await Promise.all([...children].map((c) => stop(c, 10_000))); }
export function killAllNow(): void { for (const c of children) signalGroup(c, 'SIGKILL'); }

export const tail = (file: string, lines = 40): string => existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n') : `(no ${file})`;

// ---- MySQL ----

export class MySql {
  private child: ChildProcess | null = null;
  readonly socket: string;
  port = 0;
  readonly env: NodeJS.ProcessEnv;
  private readonly base = join(packDir(), 'mysql');

  constructor(readonly datadir: string, readonly runDir: string) {
    this.socket = join(mkdtempSync(join(runDir, 's-')), 'my.sock');
    // A unix socket path is limited to 107 characters.
    if (this.socket.length > 100) throw new Error(`the cache path is too long for a MySQL socket: ${this.socket}`);
    this.env = { ...process.env, LD_LIBRARY_PATH: [join(packDir(), 'syslib'), join(this.base, 'lib'), join(this.base, 'lib', 'private')].join(':'), MYSQL_PWD: '' };
  }

  get pid(): number | undefined { return this.child?.pid; }

  initialize(): void {
    sh(join(this.base, 'bin', 'mysqld'), ['--no-defaults', '--initialize-insecure', `--basedir=${this.base}`, `--datadir=${this.datadir}`, `--log-error=${join(this.runDir, 'mysql-init.log')}`], { env: this.env });
  }

  async start(): Promise<void> {
    this.port = await freePort();
    const log = join(this.runDir, 'mysql.log');
    this.child = start(join(this.base, 'bin', 'mysqld'), [
      '--no-defaults', `--basedir=${this.base}`, `--datadir=${this.datadir}`, `--socket=${this.socket}`, `--port=${this.port}`,
      ...mysqlNetworkArgs(), `--pid-file=${this.socket}.pid`, '--skip-log-bin',
      '--innodb-flush-log-at-trx-commit=0', '--innodb-doublewrite=OFF', '--innodb-buffer-pool-size=256M',
      '--performance-schema=OFF', '--max-connections=300', '--secure-file-priv=NULL',
    ], { env: this.env, log });
    const c = this.child;
    await waitUntil('mysqld', 120_000, () => this.tryExec('SELECT 1'), () => exited(c) ? `exited\n${tail(log)}` : null);
  }

  /** Always over this instance's own socket: there is no way to aim it at another server. */
  private args(extra: string[]): string[] { return ['--no-defaults', '--protocol=SOCKET', `--socket=${this.socket}`, '-u', 'root', '--default-character-set=utf8mb4', ...extra]; }
  exec(sql: string, extra: string[] = []): string { return sh(join(this.base, 'bin', 'mysql'), this.args(['-N', '-B', ...extra]), { env: this.env, input: sql }); }
  private tryExec(sql: string): boolean { try { this.exec(sql); return true; } catch { return false; } }
  load(file: string, schema?: string): void { sh(join(this.base, 'bin', 'mysql'), this.args(schema ? [schema] : []), { env: this.env, stdinFile: file }); }

  /** Copy one schema (tables, keys, rows) to a new name. */
  clone(from: string, to: string): void {
    const dump = join(this.runDir, `${to}.sql`);
    const out = sh(join(this.base, 'bin', 'mysqldump'), this.args(['--single-transaction', '--routines', '--triggers', from]), { env: this.env });
    writeFileSync(dump, out);
    this.exec(`CREATE DATABASE \`${to}\``);
    this.load(dump, to);
    rmSync(dump);
  }

  /** The server's login: a password made now, known only to this run. */
  grant(user: string, password: string): void {
    this.exec(`CREATE USER IF NOT EXISTS '${user}'@'127.0.0.1' IDENTIFIED BY '${password}'; ALTER USER '${user}'@'127.0.0.1' IDENTIFIED BY '${password}'; GRANT ALL ON *.* TO '${user}'@'127.0.0.1';`);
  }

  async stop(): Promise<void> {
    if (this.child) await stop(this.child, 30_000);
    this.child = null;
    rmSync(dirname(this.socket), { recursive: true, force: true });
  }
}

// ---- ACE ----

export interface AceOptions {
  n: number;
  dir: string;
  db: { port: number; user: string; password: string; authDb: string; shardDb: string; worldDb: string };
  datDir: string;
  applyDatabase: boolean;
}

export class Ace {
  private child: ChildProcess | null = null;
  udpPort = 0;
  marketPort = 0;
  readonly marketKey = secret();
  readonly log: string;
  readonly fifo: string;
  private fd = -1;

  constructor(readonly o: AceOptions) {
    this.log = join(dirname(o.dir), `ace${o.n}.log`);
    this.fifo = join(dirname(o.dir), `ace${o.n}.console`);
  }

  get pid(): number | undefined { return this.child?.pid; }
  get marketUrl(): string { return `http://127.0.0.1:${this.marketPort}`; }

  /** A server folder of its own: hard links to the pack's build, a real copy of the update ledger it writes to. */
  async prepare(ledger: string | null): Promise<void> {
    const src = join(packDir(), 'ace-server');
    sh('cp', ['-al', src, this.o.dir]);
    const scripts = join(this.o.dir, 'DatabaseSetupScripts');
    rmSync(scripts, { recursive: true, force: true });
    sh('cp', ['-a', ledger ?? join(src, 'DatabaseSetupScripts'), scripts]);
    this.udpPort = await freePort(2);
    this.marketPort = await freePort();
    mkdirSync(join(this.o.dir, 'Mods'));
    writeFileSync(join(this.o.dir, 'Config.js'), renderConfig(readFileSync(join(src, 'Config.js.example'), 'utf8'), {
      udpPort: this.udpPort, datDir: this.o.datDir, modsDir: join(this.o.dir, 'Mods'), db: this.o.db,
      market: { port: this.marketPort, sharedKey: this.marketKey }, applyDatabase: this.o.applyDatabase,
    }), { mode: 0o600 });
    sh('mkfifo', ['-m', '600', this.fifo]);
    // Read and write, so the console never sees end of file while writers come and go.
    this.fd = openSync(this.fifo, constants.O_RDWR);
  }

  async start(timeoutMs = 600_000): Promise<void> {
    const dotnetRoot = process.env.DOTNET_ROOT ?? join(homedir(), '.dotnet');
    const dotnet = existsSync(join(dotnetRoot, 'dotnet')) ? join(dotnetRoot, 'dotnet') : 'dotnet';
    const env: NodeJS.ProcessEnv = { ...childEnv(process.env, 'ACE_'), DOTNET_ROOT: dotnetRoot };
    const from = existsSync(this.log) ? statSync(this.log).size : 0;
    this.child = start(dotnet, ['ACE.Server.dll'], { cwd: this.o.dir, env, log: this.log, stdin: this.fd });
    const c = this.child;
    // The Market listener opens last, just before the world does.
    await waitUntil(`ACE server ${this.o.n}`, timeoutMs, () => tcpOpen(this.marketPort), () => exited(c) ? `exited\n${tail(this.log, 60)}` : null);
    await this.command('fetchbool market_enabled', /market_enabled/i, 60_000, from);
    await sleep(1500);
  }

  logSince(offset: number): string { return readFileSync(this.log).subarray(offset).toString('utf8'); }

  send(line: string): void { writeSync(this.fd, `${line}\n`); }

  /** Send a console command and wait for the server log to answer with `reply`. */
  async command(line: string, reply: RegExp, ms = 30_000, from = statSync(this.log).size): Promise<string> {
    this.send(line);
    let found = '';
    await waitUntil(`console '${line.split(' ')[0]}'`, ms, () => { found = this.logSince(from).split('\n').find((l) => reply.test(l)) ?? ''; return found !== ''; },
      () => this.child && exited(this.child) ? 'the server exited' : null);
    return found;
  }

  async shutdown(ms = 120_000): Promise<void> {
    const c = this.child;
    if (!c || exited(c)) return;
    this.send('set-shutdown-interval 0');
    this.send('shutdown');
    const end = Date.now() + ms;
    while (!exited(c) && Date.now() < end) await sleep(500);
    if (!exited(c)) console.warn(`[realm] ACE server ${this.o.n} did not shut down in ${ms / 1000} s; killing it`);
    await stop(c, 5_000);
  }

  async kill(): Promise<void> { if (this.child) await stop(this.child, 3_000); }
  close(): void { if (this.fd >= 0) { closeSync(this.fd); this.fd = -1; } }
}

// ---- bridge and page ----

export async function startBridge(udpPort: number, log: string): Promise<string> {
  const port = await freePort();
  const env = childEnv(process.env, 'BRIDGE_');
  const child = start('node', ['node_modules/.bin/tsx', 'services/ws-tcp-bridge/src/bridge.ts', String(port), '127.0.0.1', String(udpPort)], { cwd: REPO, env, log });
  await waitUntil('bridge', 60_000, () => tcpOpen(port), () => exited(child) ? `exited\n${tail(log)}` : null);
  return `ws://127.0.0.1:${port}`;
}

/** The fixed page ports: an origin the browser has seen keeps its imported game files. */
const PAGE_PORTS = [3310, 3311, 3312, 3313, 3314, 3315, 3316, 3317];

/**
 * The queue's own page port for the browser slot AC_ATTACH names (the rule of the release check's slotVitePort): the
 * slot's profile already holds the game files for that origin, so no job imports 1.3 GB again.
 */
export function slotPagePort(attach: string | undefined): number | null {
  const n = Number(/:(\d+)\/?$/.exec(attach ?? '')?.[1] ?? NaN) % 100;
  if (n === 0) return 3290;
  return n >= 1 && n <= 40 ? 3300 + n - 1 : null;
}

/** This worktree as the agent TEST build, as tools/playtest/session.ts serves it. */
export async function startPage(log: string): Promise<string> {
  const slot = slotPagePort(process.env.AC_ATTACH);
  for (const port of [...(slot ? [slot] : []), ...PAGE_PORTS]) {
    if (!(await tcpFree(port))) continue;
    const child = start('node', ['node_modules/.bin/vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
      cwd: REPO, log,
      env: { ...process.env, ACJS_VITE_NO_RELOAD: '1', ACJS_AGENT_TEST_BUILD: '1', VITE_ACJS_EDITION: 'dreamweave', NODE_OPTIONS: '--max-old-space-size=2048' },
    });
    const base = `http://127.0.0.1:${port}/`;
    try {
      // Our own Vite, not whatever answers on the port: it must have printed this address and still run.
      const ours = async (): Promise<boolean> => existsSync(log) && viteReady(readFileSync(log, 'utf8'), port) && !exited(child)
        && fetch(base, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false);
      await waitUntil('vite', 180_000, ours, () => exited(child) ? `exited\n${tail(log)}` : null);
      return base;
    } catch (e) {
      // Another job took the port between the check and the bind.
      if (!exited(child)) throw e;
    }
  }
  throw new Error(`no page port free in ${PAGE_PORTS[0]}-${PAGE_PORTS.at(-1)}`);
}

// ---- cache ----

export function touch(dir: string): void { const now = new Date(); utimesSync(dir, now, now); }

const lockFile = (name: string): string => { mkdirSync(join(CACHE, 'locks'), { recursive: true }); return join(CACHE, 'locks', `${name}.lock`); };

/**
 * Hold a shared lock on a cache folder's name for this process's life, so no other job's prune removes it. The lock
 * belongs to a `cat` on a pipe from here: it ends, and frees the lock, when this process does.
 */
export async function holdShared(kind: 'pack' | 'ready', name: string): Promise<void> {
  const child = spawn('flock', ['-s', lockFile(`${kind}-${name}`), 'sh', '-c', 'echo; exec cat'], { stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('exit', (code) => reject(new Error(`could not lock the cached ${kind} (flock exit ${code})`)));
  });
  child.removeAllListeners('exit');
  child.unref();
  for (const pipe of [child.stdin, child.stdout]) (pipe as unknown as { unref(): void }).unref();
}
export const holdCache = async (): Promise<void> => {
  await holdShared('pack', packHash(PACK));
  await holdShared('ready', readyKey(PACK, SETTINGS_TEXT));
};

/** Delete `dir` unless some job holds `lock`. */
function removeUnlocked(lock: string, dir: string): void { spawnSync('flock', ['-x', '-n', lock, 'rm', '-rf', dir], { stdio: 'ignore' }); }

export function pruneCache(): void {
  for (const [kind, inUse] of [['pack', packHash(PACK)], ['ready', readyKey(PACK, SETTINGS_TEXT)]] as const) {
    const dir = join(CACHE, kind);
    if (!existsSync(dir)) continue;
    const entries: Array<{ name: string; usedAt: number }> = [];
    for (const name of readdirSync(dir)) {
      try { entries.push({ name, usedAt: statSync(join(dir, name)).mtimeMs }); } catch { /* another job removed it */ }
    }
    for (const name of staleEntries(entries, [inUse])) removeUnlocked(lockFile(`${kind}-${name}`), join(dir, name));
    // A half-made folder left by a dead job goes only when nothing is making one: fill.sh and the build hold these.
    for (const { name } of entries.filter((e) => e.name.includes('.part'))) {
      removeUnlocked(kind === 'pack' ? lockFile(`fill-${name.replace(/\.part$/, '')}`) : join(CACHE, 'build.lock'), join(dir, name));
    }
  }
  // Run folders of jobs that are gone (a job killed outright cannot clean up).
  const runs = join(CACHE, 'run');
  if (!existsSync(runs)) return;
  for (const name of readdirSync(runs)) {
    const pid = Number(name.split('-')[0]);
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    try { if (staleRunFolder(name, alive, Date.now() - statSync(join(runs, name)).mtimeMs)) rmSync(join(runs, name), { recursive: true, force: true }); } catch { /* another job removed it */ }
  }
}

/** The client dat files for the server, on the PC's own disk (reading them over /mnt/c is slow). */
export function datDir(): string {
  const names = ['client_portal.dat', 'client_cell_1.dat', 'client_local_English.dat', 'client_highres.dat'];
  const has = (d: string): boolean => names.slice(0, 3).every((n) => existsSync(join(d, n)));
  const local = join(homedir(), 'ace-dats');
  if (has(local)) return local;
  const cached = join(CACHE, 'dats');
  if (has(cached)) return cached;
  const from = [process.env.ACE_DAT_PATH, process.env.AC_DW_FILES_DIR, "/mnt/c/Turbine/Asheron's Call"].find((d): d is string => !!d && has(d));
  if (!from) throw new Error('no client dat files on this PC (ACE_DAT_PATH, AC_DW_FILES_DIR or ~/ace-dats)');
  const part = `${cached}.part-${process.pid}`;
  mkdirSync(part, { recursive: true });
  for (const n of names) if (existsSync(join(from, n))) copyFileSync(join(from, n), join(part, n));
  try { renameSync(part, cached); } catch { rmSync(part, { recursive: true, force: true }); }
  return cached;
}

// ---- the ready database ----

export interface Secrets { characters: Array<{ key: string; account: string; password: string; name: string; access: number; level: number; mule: boolean }> }

export function assertPack(): void {
  if (!existsSync(join(packDir(), 'pack.ok'))) {
    throw new Error(`this PC has no pack ${packHash(PACK)} in ${CACHE}. Fill it once from the main PC: npx tsx tools/playtest/realm/push-pack.ts --from <pack folder>`);
  }
  touch(packDir());
}

/** World loaded, base schemas migrated, settings seeded and Content applied: built once per pack on this PC. */
export async function buildReady(runDir: string, t: Timings): Promise<void> {
  const final = readyDir();
  if (existsSync(join(final, 'ready.ok'))) return;
  const build = `${final}.part`;
  rmSync(build, { recursive: true, force: true });
  mkdirSync(build, { recursive: true });
  const mysql = new MySql(join(build, 'datadir'), runDir);
  const server = join(runDir, 'template-server');
  let ace: Ace | null = null;
  try {
    await t.run('build: mysql initialize', async () => { mysql.initialize(); await mysql.start(); });
    const scripts = join(packDir(), 'ace-server', 'DatabaseSetupScripts');
    await t.run('build: base schemas', () => {
      mysql.load(join(scripts, 'Base', 'AuthenticationBase.sql'));
      mysql.load(join(scripts, 'Base', 'ShardBase.sql'));
    });
    await t.run('build: world dump', () => {
      mysql.exec('CREATE DATABASE ace_world');
      const sql = join(runDir, 'world.sql');
      sh('sh', ['-c', 'gzip -dc "$1" > "$2"', 'sh', join(packDir(), PACK.worldDump), sql]);
      mysql.load(sql, 'ace_world');
      rmSync(sql);
    });
    const settings = mergeSettings(JSON.parse(SETTINGS_TEXT) as Settings);
    mysql.exec(settingsSql('ace_shard', settings));
    const password = secret();
    mysql.grant('ace', password);
    await t.run('build: first boot (migrations and content)', async () => {
      ace = new Ace({ n: 0, dir: server, datDir: datDir(), applyDatabase: true, db: { port: mysql.port, user: 'ace', password, authDb: 'ace_auth', shardDb: 'ace_shard', worldDb: 'ace_world' } });
      await ace.prepare(null);
      await ace.start(1_200_000);
      const log = readFileSync(ace.log, 'utf8');
      const bad = log.split('\n').filter((l) => /\[DBPATCH\] Failed|content plan is INVALID|Unable to apply patch|SQL scripts import aborted/.test(l));
      if (bad.length) throw new Error(`the first boot could not apply the database:\n${bad.slice(0, 10).join('\n')}`);
      copyFileSync(ace.log, join(build, 'first-boot.log'));
      await ace.shutdown();
    });
    sh('cp', ['-a', join(server, 'DatabaseSetupScripts'), join(build, 'ledger')]);
    await mysql.stop();
    rmSync(final, { recursive: true, force: true });
    writeFileSync(join(build, 'ready.ok'), new Date().toISOString());
    renameSync(build, final);
  } finally {
    const a = ace as Ace | null;
    if (a) { await a.kill(); a.close(); }
    await mysql.stop();
    rmSync(server, { recursive: true, force: true });
  }
}
