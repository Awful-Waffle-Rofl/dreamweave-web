/**
 * The dev server must notice a workspace package source that is REPLACED (a new inode: what `git checkout` and a save-by-rename do) outside its root.
 *
 * 2026-12-21: a preview moved from one commit to a later one under a running server served the later renderer files (inside the root, directories watched) over the earlier acgl2 files (outside it,
 * watched only by the inode they had when first transformed), so the owner's page ran a mix: the books read a counter the served core never set, and the grass looked as it had before.
 * Drives a real Vite dev server (middleware mode) over a scratch root and a scratch package beside it, as vite.config.ts lays them out.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Plugin, type ViteDevServer } from 'vite';
import { WORKSPACE_SOURCE_DIRS, workspaceSourceWatchPlugin, workspaceWatchDirs } from '../tools/lib/vite-workspace-watch';

const REPO = join(__dirname, '..');
let tmp = '';
let server: ViteDevServer | null = null;
afterEach(async () => {
  await server?.close(); server = null;
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = '';
});

/** A root (`app/`) with a module under it and a package (`pkg/src/`, outside the root) with one, a server over them with the plugins given, and each module fetched once as a page load does. */
async function rig(plugins: Plugin[]) {
  tmp = mkdtempSync(join(tmpdir(), 'acjs-ws-watch-'));
  const app = join(tmp, 'app'), pkg = join(tmp, 'pkg', 'src');
  mkdirSync(app, { recursive: true }); mkdirSync(pkg, { recursive: true });
  const inFile = join(app, 'in.ts'), outFile = join(pkg, 'out.ts');
  writeFileSync(inFile, 'export const V = "old";\n'); writeFileSync(outFile, 'export const V = "old";\n');
  server = await createServer({ configFile: false, root: app, logLevel: 'silent', server: { middlewareMode: true, hmr: false, ws: false, fs: { allow: [tmp] } }, plugins, optimizeDeps: { noDiscovery: true } });
  const fetchCode = async (file: string): Promise<string> => (await server!.transformRequest(`/@fs${file}`))?.code ?? '';
  expect(await fetchCode(inFile)).toContain('"old"');
  expect(await fetchCode(outFile)).toContain('"old"');
  return { pkg, inFile, outFile, fetchCode };
}
/** Replace a file the way `git checkout` does: unlink the old one, create a new one (a new inode). */
function replaceFile(file: string, text: string): void { writeFileSync(`${file}.new`, text); rmSync(file); renameSync(`${file}.new`, file); }
/** Fetch until the module shows `needle` or the deadline passes; returns whether it did. A real watcher event is the thing waited for. */
async function becomes(fetchCode: (f: string) => Promise<string>, file: string, needle: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if ((await fetchCode(file)).includes(needle)) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('the dev server and a package source replaced outside its root', () => {
  it('positive control: with no workspace watch the replaced file outside the root stays stale and the one inside is fresh (the bug, reproduced)', async () => {
    const r = await rig([]);
    replaceFile(r.outFile, 'export const V = "new";\n');
    replaceFile(r.inFile, 'export const V = "new";\n');
    expect(await becomes(r.fetchCode, r.inFile, '"new"', 5000)).toBe(true); // the control for the rig: the root's own file is noticed
    expect(await becomes(r.fetchCode, r.outFile, '"new"', 1500)).toBe(false);
  }, 20000);

  it('with the workspace watch plugin the replaced file outside the root is served fresh', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'acjs-ws-watch-dirs-'));
    // The plugin takes the watched directories from a root that has them: make the same layout under the scratch root, then point it at the scratch package.
    const root = join(tmp, 'repo');
    mkdirSync(join(root, 'packages', 'acgl2', 'src'), { recursive: true });
    const out = join(root, 'packages', 'acgl2', 'src', 'out.ts');
    const inn = join(root, 'packages', 'renderer', 'src', 'in.ts');
    mkdirSync(join(root, 'packages', 'renderer', 'src'), { recursive: true });
    writeFileSync(out, 'export const V = "old";\n'); writeFileSync(inn, 'export const V = "old";\n');
    server = await createServer({
      configFile: false, root: join(root, 'packages', 'renderer'), logLevel: 'silent', server: { middlewareMode: true, hmr: false, ws: false, fs: { allow: [tmp] } },
      plugins: [workspaceSourceWatchPlugin(root) as Plugin], optimizeDeps: { noDiscovery: true },
    });
    const fetchCode = async (file: string): Promise<string> => (await server!.transformRequest(`/@fs${file}`))?.code ?? '';
    expect(await fetchCode(out)).toContain('"old"');
    replaceFile(out, 'export const V = "new";\n');
    expect(await becomes(fetchCode, out, '"new"', 8000)).toBe(true);
  }, 30000);
});

describe('workspaceWatchDirs and the plugin', () => {
  it('lists only the package source directories that exist, as absolute paths under the root', () => {
    const have = new Set([join('/r', 'packages/acgl2/src'), join('/r', 'packages/shared/src')]);
    expect(workspaceWatchDirs('/r', (p) => have.has(p))).toEqual([join('/r', 'packages/shared/src'), join('/r', 'packages/acgl2/src')]);
    expect(workspaceWatchDirs('/r', () => false)).toEqual([]);
  });

  it('adds those directories to the server watcher when the server starts, and only when serving', () => {
    const added: Array<string | readonly string[]> = [];
    const plugin = workspaceSourceWatchPlugin('/r', () => true);
    expect(plugin.apply).toBe('serve');
    plugin.configureServer({ watcher: { add: (p) => { added.push(p); } } });
    expect(added).toEqual([WORKSPACE_SOURCE_DIRS.map((d) => join('/r', d))]);
  });

  it('every package source directory vite.config.ts aliases outside the dev root is on the watch list, and the config wires the plugin in', () => {
    const cfg = readFileSync(join(REPO, 'vite.config.ts'), 'utf8');
    const aliased = [...cfg.matchAll(/'@ac\/[a-z0-9-]+':\s*resolve\(__dirname,\s*'(packages\/[a-z0-9-]+\/src)'\)/g)].map((m) => m[1]!);
    expect(aliased.length).toBeGreaterThanOrEqual(5);
    for (const dir of aliased) if (dir !== 'packages/renderer/src') expect(WORKSPACE_SOURCE_DIRS, `${dir} is served through an alias outside the dev root`).toContain(dir);
    expect(cfg).toContain('workspaceSourceWatchPlugin(__dirname)');
    expect(workspaceWatchDirs(REPO)).toHaveLength(WORKSPACE_SOURCE_DIRS.length); // every listed directory exists in the repo
  });
});
