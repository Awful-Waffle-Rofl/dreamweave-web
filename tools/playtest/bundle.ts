/**
 * The page a parallel run plays: the agent TEST build made once with `vite build` and served by ONE static server, so every tab shares one origin (the
 * game files live in the browser's per-origin private file system, so one origin means one 1.3 GB import for all tabs) and no Vite dev server runs per
 * session (a built bundle instead of the dev server saved about 145 MB per session, measured 2026-12-12).
 *
 * `--dist <dir>` serves a build the caller already has (it must be the agent TEST build: the page identity check at boot refuses anything else). Without
 * it, the worktree is built into dist/web with the test-build environment, and that build is reused while HEAD and the tracked changes are what they were
 * (the stamp in dist/web/.agent-test-stamp); untracked files are not part of the stamp, so `--rebuild` after adding one.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BUILD_ENV } from '../lib/build-cache.ts';
import { startStaticServer, type StaticServer } from '../lib/static-server.ts';

/** The environment of a test-bundle build: the dreamweave edition, URL logins on, the page agent API on (tools/lib/agent-build.ts requires the first two with the third). */
export const TEST_BUNDLE_ENV: Readonly<Record<string, string>> = { ...BUILD_ENV, ACJS_AGENT_TEST_BUILD: '1', NODE_OPTIONS: '--max-old-space-size=4096' };

export const STAMP_FILE = '.agent-test-stamp';

/** The stamp a build of this tree gets: HEAD plus a hash of the tracked changes. Pure. */
export function buildStamp(headSha: string, trackedDiff: string): string {
  return `${headSha}:${createHash('sha1').update(trackedDiff).digest('hex').slice(0, 12)}`;
}

/** Whether a finished build may be reused: it has an index.html and its stamp is this tree's. */
export function canReuse(o: { hasIndex: boolean; stamp: string | null; wanted: string; rebuild: boolean }): boolean {
  return !o.rebuild && o.hasIndex && o.stamp === o.wanted;
}

export interface BundleDeps {
  git(args: string[], cwd: string): string;
  /** Run a build command to completion with output passed through; resolves its exit code. */
  run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number>;
  exists(path: string): boolean;
  read(path: string): string | null;
  write(path: string, text: string): void;
}

export const realBundleDeps: BundleDeps = {
  git: (args, cwd) => { try { return spawnSyncText('git', args, cwd); } catch { return ''; } },
  run: (cmd, args, cwd, env) => new Promise((res) => { const c = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'inherit', 'inherit'] }); c.once('error', () => res(127)); c.once('exit', (code) => res(code ?? 1)); }),
  exists: existsSync,
  read: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } },
  write: (p, t) => writeFileSync(p, t),
};

function spawnSyncText(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
}

export interface BundleOptions { repo: string; dist: string | null; rebuild: boolean; log: (line: string) => void }

/** The folder to serve: `--dist` as given, else the worktree's dist/web (built now unless an equal build is already there). Throws with the reason on a failed build. */
export async function ensureAgentBundle(o: BundleOptions, deps: BundleDeps = realBundleDeps): Promise<{ dir: string; built: boolean }> {
  if (o.dist !== null) {
    const dir = resolve(o.dist);
    if (!deps.exists(join(dir, 'index.html'))) throw new Error(`--dist ${dir} has no index.html`);
    o.log(`[run] serving the build in ${dir}`);
    return { dir, built: false };
  }
  const dir = join(o.repo, 'dist', 'web');
  const wanted = buildStamp(deps.git(['rev-parse', 'HEAD'], o.repo).trim() || 'unknown', deps.git(['diff', 'HEAD'], o.repo));
  if (canReuse({ hasIndex: deps.exists(join(dir, 'index.html')), stamp: deps.read(join(dir, STAMP_FILE))?.trim() ?? null, wanted, rebuild: o.rebuild })) {
    o.log(`[run] reusing the agent test build in ${dir} (${wanted}); pass --rebuild to build again`);
    return { dir, built: false };
  }
  o.log(`[run] building the agent test bundle into ${dir} (once for all sessions)`);
  const code = await deps.run(process.execPath, [join(o.repo, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], o.repo, { ...process.env, ...TEST_BUNDLE_ENV });
  if (code !== 0) throw new Error(`vite build exited ${code}`);
  if (!deps.exists(join(dir, 'index.html'))) throw new Error(`vite build left no ${join(dir, 'index.html')}`);
  deps.write(join(dir, STAMP_FILE), wanted + '\n');
  return { dir, built: true };
}

/** Serve `dir` on the first free port from `from` (it binds the port itself, so a probe-and-release race cannot hand the same port to two runs). */
export async function serveBundle(dir: string, from: number, start: typeof startStaticServer = startStaticServer): Promise<StaticServer> {
  let last: unknown;
  for (let p = from; p < from + 50; p++) {
    try { return await start(p, resolve(dir)); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      last = e;
    }
  }
  throw new Error(`no free port from ${from} for the static server: ${(last as Error | undefined)?.message ?? ''}`);
}
