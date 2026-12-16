/**
 * The web image builds from an allowlisted context: deploy/web/Dockerfile copies named tools/ files, and each one must be re-included in
 * .dockerignore, named by tools/build-push-images.sh's `git archive` context paths (--print-context-paths) and watched by deploy/web/railway.json,
 * or the image build fails at COPY (or at the vite config's import). 2026-12-11 (dreamweave-web #422): tools/lib/agent-build.ts was added
 * to the Dockerfile and vite.config.ts and to none of the other three. This reads deploy files only, not packages/** source.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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
  it('finds the COPY tools/ lines: every tools/ file vite.config.ts imports, and every tools/ script a Dockerfile RUN node-runs, is COPYed (and nothing else is expected: the list is derived, not counted)', () => {
    // vite.config.ts is loaded by `npx vite build` in the image, so each `./tools/...` module it imports must exist there. An import written without an extension (`./tools/lib/diag-build`)
    // resolves to the one COPYed file that starts with that name.
    const imported = [...read('vite.config.ts').matchAll(/from '\.\/(tools\/[^']+)'/g)].map((m) => m[1]);
    expect(imported.length, 'vite.config.ts imports tools/ modules (the scan found none)').toBeGreaterThanOrEqual(5);
    for (const imp of imported) {
      const hit = files.filter((f) => f === imp || f.startsWith(imp + '.'));
      expect(hit.length, `the Dockerfile must COPY ${imp} (vite.config.ts imports it)`).toBe(1);
    }
    // a script the build runs (`RUN node tools/x.mjs`) must be COPYed too
    const ran = [...read('deploy/web/Dockerfile').matchAll(/^RUN (?:[A-Z_]+="[^"]*" )*node (tools\/\S+)/gm)].map((m) => m[1]);
    expect(ran).toContain('tools/check-built-assets.mjs');
    for (const r of ran) expect(files, `the Dockerfile RUNs ${r} but never COPYs it`).toContain(r);
    // and the COPY list holds nothing the build does not use (a stale COPY of a deleted file is what broke the image build, 2026-12-16)
    const used = new Set<string>([...ran, ...imported.map((i) => files.find((f) => f === i || f.startsWith(i + '.'))!)]);
    expect([...files].sort()).toEqual([...used].sort());
    for (const f of files) expect(existsSync(join(REPO, f)), `${f} is COPYed but does not exist in the repo`).toBe(true);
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
