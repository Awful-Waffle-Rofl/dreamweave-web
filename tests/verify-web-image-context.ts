/**
 * The web image builds from an allowlisted context: deploy/web/Dockerfile copies named tools/ files, and each one must be re-included in
 * .dockerignore, named by tools/build-push-images.sh's `git archive` context paths (--print-context-paths) and watched by deploy/web/railway.json,
 * or the image build fails at COPY (or at the vite config's import). 2026-12-11 (dreamweave-web #422): tools/lib/agent-build.ts was added
 * to the Dockerfile and vite.config.ts and to none of the other three. This reads deploy files only, not packages/** source.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(__dirname, '..');
const read = (rel: string): string => readFileSync(join(REPO, rel), 'utf8');

/** Every `COPY tools/<path> ...` source in the web Dockerfile. */
function copiedTools(): string[] {
  return read('deploy/web/Dockerfile').split('\n').map((l) => /^COPY (tools\/\S+) /.exec(l)?.[1]).filter((x): x is string => !!x);
}
const covers = (paths: string[], file: string): boolean => paths.some((p) => file === p || file.startsWith(p.replace(/\/$/, '') + '/'));

describe('the web image build context carries every tools/ file its Dockerfile COPYs', () => {
  const files = copiedTools();
  it('finds the COPY tools/ lines (the scan is not empty, and includes the lib files vite.config.ts imports)', () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
    expect(files).toContain('tools/lib/agent-build.ts');
    expect(files).toContain('tools/lib/diag-build.ts');
  });
  it('.dockerignore re-includes each one (it excludes tools/ wholesale)', () => {
    const lines = read('.dockerignore').split('\n').map((l) => l.trim());
    expect(lines).toContain('tools');
    for (const f of files) expect(lines, `.dockerignore needs !${f}`).toContain(`!${f}`);
  });
  it('tools/build-push-images.sh archives each one (--print-context-paths)', () => {
    const paths = execFileSync('bash', [join(REPO, 'tools/build-push-images.sh'), '--print-context-paths'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    for (const f of files) expect(covers(paths, f), `CONTEXT_PATHS needs ${f}`).toBe(true);
  });
  it('deploy/web/railway.json watches each one', () => {
    const watch = (JSON.parse(read('deploy/web/railway.json')) as { build?: { watchPatterns?: string[] } }).build?.watchPatterns ?? [];
    expect(watch.length).toBeGreaterThan(0);
    for (const f of files) expect(covers(watch, f), `watchPatterns needs ${f}`).toBe(true);
  });
});
