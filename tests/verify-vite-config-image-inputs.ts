/**
 * The image build loads vite.config.ts, so every local file it imports must reach the build context. Four lists
 * decide that: deploy/web/Dockerfile's COPY lines, .dockerignore's re-allows (it ignores `tools`), the build
 * context tools/build-push-images.sh archives (CONTEXT_PATHS) and the web service's Railway watchPatterns.
 *
 * Review of #153 (2026-12-03): vite.config.ts gained an import of tools/lib/diag-build.ts that none of the four
 * named, so every image build would have failed at `npx vite build` with `Could not resolve "./tools/lib/diag-build"`.
 * The import list here is DERIVED (esbuild resolves the config's module graph), so a new import fails this test
 * until all four lists name it.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';

const ROOT = resolve(__dirname, '..');
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8');

/** A glob as Docker / Railway write them: `**` any depth, `*` within a segment. */
function globRe(glob: string): RegExp {
  const s = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp(`^${s}$`);
}
/** `file` is `pattern`, matches it as a glob, or sits under it as a directory. */
const covers = (pattern: string, file: string): boolean => {
  const p = pattern.replace(/^\.\//, '').replace(/\/$/, '');
  return p === file || globRe(p).test(file) || file.startsWith(`${p}/`);
};

/** The repo files vite.config.ts loads (itself included), relative to the repo root; npm modules left out (external). */
async function viteConfigInputs(): Promise<string[]> {
  const r = await build({
    entryPoints: [resolve(ROOT, 'vite.config.ts')], absWorkingDir: ROOT, bundle: true, write: false, metafile: true,
    platform: 'node', format: 'esm', logLevel: 'silent',
    // Bare specifiers (vite, node:path) stay external: only the repo's own files are followed.
    plugins: [{ name: 'bare-external', setup(b) { b.onResolve({ filter: /^[^./]/ }, (a) => ({ path: a.path, external: true })); } }],
  });
  return Object.keys(r.metafile.inputs).filter((f) => !f.includes('node_modules')).sort();
}

/** Dockerfile build-stage COPY sources (`COPY a b ./` and `COPY a ./a`), without `--from` copies. */
function dockerCopySources(dockerfile: string): string[] {
  return dockerfile.split('\n').filter((l) => /^COPY\s/.test(l) && !/--from=/.test(l))
    .flatMap((l) => { const parts = l.trim().split(/\s+/).slice(1).filter((x) => !x.startsWith('--')); return parts.slice(0, -1); });
}

/** Whether .dockerignore leaves `file` in the context: the last matching line wins, `!` re-allows. */
function dockerAllows(ignore: string, file: string): boolean {
  let allowed = true;
  for (const raw of ignore.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const neg = line.startsWith('!');
    const pat = neg ? line.slice(1) : line;
    const parts = file.split('/');
    const hit = covers(pat, file) || parts.some((_, i) => globRe(pat).test(parts.slice(0, i + 1).join('/')));
    if (hit) allowed = neg;
  }
  return allowed;
}

describe('vite.config.ts reaches the image build', () => {
  it('derives a non-trivial import list (the config and its tools/lib helpers)', async () => {
    const inputs = await viteConfigInputs();
    expect(inputs).toContain('vite.config.ts');
    expect(inputs).toContain('tools/lib/diag-build.ts');
    expect(inputs.length).toBeGreaterThanOrEqual(5);
  });

  it('every file it loads is copied by the Dockerfile, allowed by .dockerignore, archived by build-push-images.sh and watched by Railway', async () => {
    const inputs = await viteConfigInputs();
    const copies = dockerCopySources(read('deploy/web/Dockerfile'));
    const ignore = read('.dockerignore');
    const context = execFileSync('bash', [resolve(ROOT, 'tools/build-push-images.sh'), '--print-context-paths'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const watch: string[] = JSON.parse(read('deploy/web/railway.json')).build.watchPatterns;
    for (const f of inputs) {
      expect(copies.some((c) => covers(c, f)), `deploy/web/Dockerfile copies ${f}`).toBe(true);
      expect(dockerAllows(ignore, f), `.dockerignore allows ${f}`).toBe(true);
      expect(context.some((c) => covers(c, f)), `build-push-images.sh CONTEXT_PATHS has ${f}`).toBe(true);
      expect(watch.some((w) => covers(w, f)), `deploy/web/railway.json watchPatterns has ${f}`).toBe(true);
    }
  });

  it('every build-stage COPY source in deploy/web/Dockerfile is archived by CONTEXT_PATHS and allowed by .dockerignore', () => {
    const copies = dockerCopySources(read('deploy/web/Dockerfile'));
    const ignore = read('.dockerignore');
    const context = execFileSync('bash', [resolve(ROOT, 'tools/build-push-images.sh'), '--print-context-paths'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    expect(copies.length).toBeGreaterThan(5);
    for (const c of copies) {
      const glob = c.includes('*');
      // A glob source is covered when a context path matches it; a plain source when a context path covers it.
      expect(context.some((p) => covers(p, c) || (glob && covers(c, p))), `build-push-images.sh CONTEXT_PATHS covers COPY ${c}`).toBe(true);
      if (!glob) expect(dockerAllows(ignore, c), `.dockerignore allows COPY ${c}`).toBe(true);
    }
  });

  it('the helpers model the lists the way Docker does (a re-allow after an ignore; a dir copy covers its files)', () => {
    expect(dockerAllows('tools\n!tools/lib/a.ts\n', 'tools/lib/a.ts')).toBe(true);
    expect(dockerAllows('tools\n!tools/lib/a.ts\n', 'tools/lib/b.ts')).toBe(false);
    expect(dockerCopySources('COPY a.json b.json ./\nCOPY srcdir ./srcdir\nCOPY --from=x / /srv/\n')).toEqual(['a.json', 'b.json', 'srcdir']);
    expect(covers('tsconfig*.json', 'tsconfig.base.json')).toBe(true);
    expect(covers('services/**', 'services/ws-tcp-bridge/src/a.ts')).toBe(true);
  });
});
