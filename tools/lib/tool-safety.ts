/**
 * Safety helpers shared by the owner-run tools that generate hosted content
 * (tools/build-chargen-set.ts, tools/build-world-map.ts).
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = resolve(import.meta.dirname, '..', '..');

export function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

export type GitVerdict = 'inside' | 'outside' | 'unknown';

/**
 * Is `p` inside this repository or any git work tree? Fails CLOSED: only
 * git's own "not a git repository" answer (exit 128, C locale) is 'outside';
 * git missing from PATH, a permissions failure or anything else is 'unknown',
 * and the caller refuses on both 'inside' and 'unknown'.
 */
export function insideGitWorktree(p: string): GitVerdict {
  let dir = resolve(p);
  while (!existsSync(dir)) dir = dirname(dir);
  const real = realpathSync(dir); // symlinks resolved before any prefix test
  const root = realpathSync(ROOT);
  if (real === root || real.startsWith(root + sep)) return 'inside';
  try {
    execFileSync('git', ['-C', real, 'rev-parse', '--show-toplevel'], { stdio: 'pipe', env: { ...process.env, LC_ALL: 'C' } });
    return 'inside';
  } catch (e) {
    const err = e as { status?: number | null; stderr?: Buffer };
    return err.status === 128 && /not a git repository/i.test(err.stderr?.toString() ?? '') ? 'outside' : 'unknown';
  }
}

export function sha256File(path: string): Promise<string> {
  return new Promise((res, rej) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (c) => h.update(c)).on('error', rej).on('end', () => res(h.digest('hex')));
  });
}
