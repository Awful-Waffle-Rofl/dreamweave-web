/**
 * Build cache for perf-ab: each sha is built ONCE into <cache>/<full sha>/ (default /home/danie/perf-lab/builds) and served statically afterwards
 * (plan option A). A build is a temporary detached worktree at the sha, `npm ci` there (node_modules is never symlinked between worktrees), then
 * `vite build` with VITE_ACJS_EDITION=dreamweave VITE_ACJS_URL_OVERRIDES=1 (a production-shaped bundle that keeps diagnostics, sourcemaps on), the
 * dist copied into the cache and the worktree removed. A half-written build is never visible: it is assembled in <sha>.partial and renamed, and a
 * `.complete` marker is written last, so an interrupted build is rebuilt rather than served.
 *
 * One build lock per sha (`<cache>/.locks/<sha>.lock`, tools/lib/file-lock.ts): two perf-ab runs (or two builds in one process) wanting the same sha serialise, and
 * the second finds the finished build after the lock and does not build again. The lock is NOT the live measurement lock: builds run after the screening and before any session.
 * `npm ci` and `vite build` run under `nice -n 19` (and `ionice -c3` where available) when `lowPriority` is set (the CLI sets it on Linux).
 *
 * Every process goes through the injected `exec`, so tests drive the sequence with a fake that creates the files a real build would.
 */
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withDirLock } from './file-lock.ts';

export const DEFAULT_BUILDS_DIR = join(homedir(), 'perf-lab', 'builds');
/** vite.config.ts writes here, relative to the worktree root. */
export const DIST_SUBDIR = join('dist', 'web');
export const BUILD_ENV = { VITE_ACJS_EDITION: 'dreamweave', VITE_ACJS_URL_OVERRIDES: '1' } as const;

export type Exec = (cmd: string, args: string[], opts: { cwd: string; env?: Record<string, string> }) => Promise<{ code: number; stdout: string }>;

export interface BuildCacheOpts {
  /** The repo whose history holds the shas (a checkout of dreamweave-web). */
  repoRoot: string;
  cacheDir?: string;
  exec: Exec;
  log?: (s: string) => void;
  now?: () => number;
  /**
   * Run the heavy build commands (`npm ci`, `vite build`) at low CPU and IO priority (`nice -n 19`, plus `ionice -c3` when available), so a build never competes with a
   * live measurement, the game server or the owner's session. Off by default (tests); the CLI turns it on where `nice` exists.
   */
  lowPriority?: LowPriority;
}

export interface LowPriority { nice: boolean; ionice: boolean }

/** The command line with the low-priority wrappers in front. Pure. */
export function withPriority(cmd: string, args: string[], p: LowPriority | undefined): { cmd: string; args: string[] } {
  if (!p || (!p.nice && !p.ionice)) return { cmd, args };
  const pre: string[] = [];
  if (p.nice) pre.push('nice', '-n', '19');
  if (p.ionice) pre.push('ionice', '-c3');
  return { cmd: pre[0], args: [...pre.slice(1), cmd, ...args] };
}

export interface BuildResult { sha: string; dir: string; cached: boolean; ms: number }

async function must(exec: Exec, cmd: string, args: string[], cwd: string, env?: Record<string, string>, priority?: LowPriority): Promise<string> {
  const w = withPriority(cmd, args, priority);
  const r = await exec(w.cmd, w.args, { cwd, env });
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.code} in ${cwd}: ${r.stdout.slice(-400)}`);
  return r.stdout;
}

/** The full 40-hex sha of any commit-ish (a short sha, a branch, origin/main). */
export async function resolveSha(rev: string, o: Pick<BuildCacheOpts, 'repoRoot' | 'exec'>): Promise<string> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(rev)) throw new Error(`not a usable revision: '${rev}'`);
  const out = (await must(o.exec, 'git', ['rev-parse', '--verify', `${rev}^{commit}`], o.repoRoot)).trim();
  if (!/^[0-9a-f]{40}$/.test(out)) throw new Error(`git rev-parse '${rev}' gave '${out}', not a 40-hex sha`);
  return out;
}

export function buildDirOf(sha: string, cacheDir = DEFAULT_BUILDS_DIR): string { return join(cacheDir, sha); }
export const isBuilt = (dir: string): boolean => existsSync(join(dir, '.complete')) && existsSync(join(dir, 'index.html'));

/** Build `rev` once. A cached build is returned as is (`cached: true`). */
export async function ensureBuild(rev: string, o: BuildCacheOpts): Promise<BuildResult> {
  const log = o.log ?? (() => undefined);
  const now = o.now ?? Date.now;
  const t0 = now();
  const cacheDir = o.cacheDir ?? DEFAULT_BUILDS_DIR;
  const sha = await resolveSha(rev, o);
  const dir = buildDirOf(sha, cacheDir);
  if (isBuilt(dir)) { log(`[build-cache] ${sha.slice(0, 9)}: cached`); return { sha, dir, cached: true, ms: 0 }; }
  return withDirLock(join(cacheDir, '.locks', `${sha}.lock`), async () => {
    // Another holder may have finished this sha while we waited.
    if (isBuilt(dir)) { log(`[build-cache] ${sha.slice(0, 9)}: cached (built while waiting for the lock)`); return { sha, dir, cached: true, ms: now() - t0 }; }
    const work = join(cacheDir, '.work', sha);
    const partial = `${dir}.partial`;
    mkdirSync(join(cacheDir, '.work'), { recursive: true });
    rmSync(work, { recursive: true, force: true });
    rmSync(partial, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
    log(`[build-cache] ${sha.slice(0, 9)}: building (worktree, npm ci, vite build)`);
    await must(o.exec, 'git', ['worktree', 'add', '--detach', work, sha], o.repoRoot);
    try {
      await must(o.exec, 'npm', ['ci', '--no-audit', '--no-fund'], work, undefined, o.lowPriority);
      await must(o.exec, 'npx', ['vite', 'build'], work, { ...BUILD_ENV }, o.lowPriority);
      const dist = join(work, DIST_SUBDIR);
      if (!existsSync(join(dist, 'index.html'))) throw new Error(`vite build left no ${join(DIST_SUBDIR, 'index.html')} in ${work}`);
      cpSync(dist, partial, { recursive: true });
      renameSync(partial, dir);
      writeFileSync(join(dir, '.complete'), `${sha}\n`);
    } finally {
      await o.exec('git', ['worktree', 'remove', '--force', work], { cwd: o.repoRoot }).catch(() => undefined);
      rmSync(work, { recursive: true, force: true });
      rmSync(partial, { recursive: true, force: true });
    }
    const ms = now() - t0;
    log(`[build-cache] ${sha.slice(0, 9)}: built in ${Math.round(ms / 1000)} s -> ${dir}`);
    return { sha, dir, cached: false, ms };
  }, { holder: 'build-cache' });
}
