/**
 * The page a parallel run plays: the agent TEST build made once with `vite build` and served by ONE static server, so every tab shares one origin (the
 * game files live in the browser's per-origin private file system, so one origin means one 1.3 GB import for all tabs) and no Vite dev server runs per
 * session (a built bundle instead of the dev server saved about 145 MB per session, measured 2026-12-12).
 *
 * `--dist <dir>` serves a build the caller already has (it must be the agent TEST build: the page identity check at boot refuses anything else). Without
 * it, the worktree is built with the test-build environment into dist/playtest/<stamp>, one folder per stamp (HEAD, a hash of the tracked changes and a hash of the
 * VITE_* / ACJS_* environment), so two runs never build into, or empty, a folder the other is serving: a build is made in a private folder and renamed into place
 * only when finished, and a stamp that already exists is reused. With no HEAD to stamp (a copied tree or a snapshot with no git history) a build is never reused,
 * and `--rebuild` always builds again into a folder of its own; untracked files are not part of the stamp, so `--rebuild` after adding one. This is a diagnostics-on
 * TEST build (the agent API, URL logins): never a deploy artifact.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BUILD_ENV } from '../lib/build-cache.ts';
import { startStaticServer, type StaticServer } from '../lib/static-server.ts';

/** The environment of a test-bundle build: the dreamweave edition, URL logins on, the page agent API on (tools/lib/agent-build.ts requires the first two with the third). */
export const TEST_BUNDLE_ENV: Readonly<Record<string, string>> = { ...BUILD_ENV, ACJS_AGENT_TEST_BUILD: '1', NODE_OPTIONS: '--max-old-space-size=4096' };

export const STAMP_FILE = '.agent-test-stamp';

/** The stamp a build of this tree gets: HEAD, a hash of the tracked changes and (when given) a hash of the build environment. Pure. */
export function buildStamp(headSha: string, trackedDiff: string, envHash = ''): string {
  return `${headSha}:${createHash('sha1').update(trackedDiff).digest('hex').slice(0, 12)}${envHash ? `:${envHash}` : ''}`;
}

/** A hash of the environment variables a build reads (VITE_* and ACJS_*, which Vite bakes into the bundle), so a build made under other values is not reused. Pure. */
export function envFingerprint(env: NodeJS.ProcessEnv): string {
  const keys = Object.keys(env).filter((k) => /^(VITE_|ACJS_)/.test(k) && env[k] !== undefined).sort();
  return createHash('sha1').update(keys.map((k) => `${k}=${env[k]}`).join('\n')).digest('hex').slice(0, 8);
}

/** The folder of a stamp under the repo. Pure. */
export const bundleDirFor = (repo: string, stamp: string): string => join(repo, 'dist', 'playtest', stamp.replace(/[^A-Za-z0-9._-]/g, '-'));

/** How many finished builds stay in dist/playtest (the newest by modification time, and the one in use). */
export const KEEP_BUILDS = 4;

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
  /** Move a folder; throws when the target exists and is not empty. */
  rename(from: string, to: string): void;
  remove(path: string): void;
  list(dir: string): Array<{ name: string; mtimeMs: number }>;
  /** A suffix no other run (or call) shares. */
  uniq(): string;
  /** Set a folder's modification time to now (a run that reuses a build marks it in use). */
  touch(path: string): void;
  now(): number;
}

export const realBundleDeps: BundleDeps = {
  git: (args, cwd) => { try { return spawnSyncText('git', args, cwd); } catch { return ''; } },
  run: (cmd, args, cwd, env) => new Promise((res) => { const c = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'inherit', 'inherit'] }); c.once('error', () => res(127)); c.once('exit', (code) => res(code ?? 1)); }),
  exists: existsSync,
  read: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } },
  write: (p, t) => writeFileSync(p, t),
  rename: (a, b) => renameSync(a, b),
  remove: (p) => rmSync(p, { recursive: true, force: true }),
  list: (d) => { try { return readdirSync(d).map((name) => ({ name, mtimeMs: statSync(join(d, name)).mtimeMs })); } catch { return []; } },
  uniq: () => `${process.pid}-${Date.now()}`,
  touch: (p) => { const t = new Date(); utimesSync(p, t, t); },
  now: () => Date.now(),
};

function spawnSyncText(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
}

export interface BundleOptions { repo: string; dist: string | null; rebuild: boolean; log: (line: string) => void }

/** The folder to serve: `--dist` as given, else this tree's build under dist/playtest (built now unless an equal one is already there). Throws with the reason on a failed build. */
export async function ensureAgentBundle(o: BundleOptions, deps: BundleDeps = realBundleDeps, env: NodeJS.ProcessEnv = process.env): Promise<{ dir: string; built: boolean }> {
  if (o.dist !== null) {
    const dir = resolve(o.dist);
    if (!deps.exists(join(dir, 'index.html'))) throw new Error(`--dist ${dir} has no index.html`);
    o.log(`[run] serving the build in ${dir}`);
    return { dir, built: false };
  }
  const head = deps.git(['rev-parse', 'HEAD'], o.repo).trim();
  // No HEAD (git failed: a snapshot or a copied tree): nothing says what this tree is, so no stamp can vouch for a reused build.
  const wanted = head ? buildStamp(head, deps.git(['diff', 'HEAD'], o.repo), envFingerprint({ ...env, ...TEST_BUNDLE_ENV })) : null;
  const root = join(o.repo, 'dist', 'playtest');
  const final = wanted === null ? null : bundleDirFor(o.repo, wanted);
  if (final !== null && wanted !== null && canReuse({ hasIndex: deps.exists(join(final, 'index.html')), stamp: deps.read(join(final, STAMP_FILE))?.trim() ?? null, wanted, rebuild: o.rebuild })) {
    o.log(`[run] reusing the agent test build in ${final} (${wanted}); pass --rebuild to build again`);
    try { deps.touch(final); } catch { /* the folder is serveable either way */ }
    prune(root, final, deps);
    return { dir: final, built: false };
  }
  // Build in a folder only this run knows, so nothing another run serves is emptied. A normal miss renames it to the stamp's folder when done; a build nothing may
  // reuse (--rebuild, no HEAD) stays where it is, under a name of its own.
  const own = join(root, `build-${deps.uniq()}`);
  o.log(`[run] building the agent test bundle into ${own} (once for all sessions)`);
  const code = await deps.run(process.execPath, [join(o.repo, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', own, '--emptyOutDir'], o.repo, { ...process.env, ...TEST_BUNDLE_ENV });
  if (code !== 0) { deps.remove(own); throw new Error(`vite build exited ${code}`); }
  if (!deps.exists(join(own, 'index.html'))) { deps.remove(own); throw new Error(`vite build left no ${join(own, 'index.html')}`); }
  if (final === null || wanted === null || o.rebuild) {
    prune(root, own, deps);
    return { dir: own, built: true };
  }
  deps.write(join(own, STAMP_FILE), wanted + '\n');
  try { deps.rename(own, final); } catch {
    // Another run finished the same stamp first: its folder is the one to serve, ours is surplus.
    deps.remove(own);
    if (!deps.exists(join(final, 'index.html'))) throw new Error(`could not move the finished build to ${final}`);
  }
  prune(root, final, deps);
  return { dir: final, built: true };
}

/** A build folder younger than this is never deleted: a run that reused it touched it when it started, and runs are shorter than a day. */
export const PRUNE_MIN_AGE_MS = 24 * 3600_000;

/** Delete the folders of dist/playtest beyond the newest KEEP_BUILDS that are also older than PRUNE_MIN_AGE_MS, never `keep`. Never throws. */
function prune(root: string, keep: string, deps: BundleDeps): void {
  try {
    const dirs = deps.list(root).filter((d) => join(root, d.name) !== keep).sort((a, b) => b.mtimeMs - a.mtimeMs);
    const now = deps.now();
    for (const d of dirs.slice(Math.max(0, KEEP_BUILDS - 1))) if (now - d.mtimeMs > PRUNE_MIN_AGE_MS) deps.remove(join(root, d.name));
  } catch { /* leftovers are harmless */ }
}

/** The requested port is taken and the run may not move to another (a different port is a different origin). */
export class PortBusyError extends Error {}

/**
 * Serve `dir` on the first free port from `from` (it binds the port itself, so a probe-and-release race cannot hand the same port to two runs). `strict`: only
 * `from` itself; a busy port throws PortBusyError, because another port is another origin and the browser profile would import the 1.3-1.8 GB of game files again for it.
 */
export async function serveBundle(dir: string, from: number, start: typeof startStaticServer = startStaticServer, strict = false): Promise<StaticServer> {
  let last: unknown;
  for (let p = from; p < (strict ? from + 1 : from + 50); p++) {
    try { return await start(p, resolve(dir)); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      last = e;
    }
  }
  if (strict) throw new PortBusyError(`port ${from} is already in use, so the test bundle cannot be served from the origin this browser profile has the game files for. Another port is another origin and would import the 1.3-1.8 GB of game files again into the shared profile: free port ${from}, or pass --port, or set AC_BROWSER_PROFILE_DIR to a folder of your own for this run (then a busy port moves to the next free one).`);
  throw new Error(`no free port from ${from} for the static server: ${(last as Error | undefined)?.message ?? ''}`);
}
