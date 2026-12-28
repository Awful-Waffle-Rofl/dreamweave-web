import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs tool, no types
import { AGENT_MARKERS, DREAMWEAVE_WORKERS, findAgentSurface, findMissingFonts, findMissingWorkers, findSourceFonts } from '../tools/check-built-assets.mjs';

let root: string;
let assets: string;
const touch = (p: string) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, 'x'); };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'built-assets-'));
  assets = join(root, 'dist/web/assets');
  mkdirSync(assets, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('check-built-assets', () => {
  it('finds source fonts under packages/*/src only', () => {
    touch(join(root, 'packages/a/src/x/foo.woff2'));
    touch(join(root, 'packages/a/dist/ignored.woff2'));
    expect(findSourceFonts(root).map((p: string) => p.slice(root.length + 1))).toEqual(['packages/a/src/x/foo.woff2']);
  });
  it('passes a font with a hashed emitted copy', () => {
    touch(join(root, 'packages/a/src/foo.woff2'));
    touch(join(assets, 'foo-AbC123_x.woff2'));
    expect(findMissingFonts(root, assets)).toEqual([]);
  });
  it('fails a font that was never emitted', () => {
    touch(join(root, 'packages/a/src/foo.woff2'));
    expect(findMissingFonts(root, assets)).toHaveLength(1);
  });
  it('does not count a hashed name with a different stem', () => {
    touch(join(root, 'packages/a/src/foo.woff2'));
    touch(join(assets, 'foobar-AbC123.woff2'));
    touch(join(assets, 'other-foo-AbC123.woff2'));
    expect(findMissingFonts(root, assets)).toHaveLength(1);
  });
  it('fails when the assets dir is absent', () => {
    touch(join(root, 'packages/a/src/foo.woff2'));
    expect(findMissingFonts(root, join(root, 'nope'))).toHaveLength(1);
  });
  it('does not match a longer emitted stem that merely extends the source stem', () => {
    touch(join(root, 'packages/a/src/inter-latin.woff2'));
    touch(join(assets, 'inter-latin-wght-normal-AbCd1234.woff2'));
    expect(findMissingFonts(root, assets)).toHaveLength(1);
  });
  it('CLI: exit 0 when emitted, exit 1 when missing, exit 1 when zero source fonts', () => {
    const script = resolve(__dirname, '../tools/check-built-assets.mjs');
    const run = () => spawnSync('node', [script, join(root, 'dist/web'), '--root', root], { encoding: 'utf8' });
    expect(run().status).toBe(1); // zero source fonts
    touch(join(root, 'packages/a/src/foo.woff2'));
    const miss = run();
    expect(miss.status).toBe(1);
    expect(miss.stderr).toContain('foo.woff2');
    touch(join(assets, 'foo-AbCd1234.woff2'));
    // The fonts are all emitted; the listed workers are not (their sources and chunks are not in this root yet).
    const noWorker = run();
    expect(noWorker.status).toBe(1);
    expect(noWorker.stderr).toContain('dw-autoplay-planner');
    for (const w of DREAMWEAVE_WORKERS) touch(join(root, w.source));
    const noChunk = run();
    expect(noChunk.status).toBe(1);
    expect(noChunk.stderr).toContain('no emitted chunk planner.worker-<hash>.js');
    touch(join(assets, 'planner.worker-AbCd1234.js'));
    expect(run().status).toBe(0);
  });
});

describe('check-built-assets: DreamWeave workers', () => {
  const planner = DREAMWEAVE_WORKERS.find((w: { name: string }) => w.name === 'dw-autoplay-planner');
  const withSource = () => touch(join(root, planner.source));
  it('lists the auto-play planner worker, by the source path the page\'s new Worker(new URL(...)) names', () => {
    expect(planner).toBeDefined();
    expect(planner.source).toBe('packages/renderer/src/dreamweave/autoplay/planner/planner.worker.ts');
  });
  it('passes a worker with a hashed emitted chunk', () => {
    withSource();
    touch(join(assets, 'planner.worker-AbC123_x.js'));
    expect(findMissingWorkers(root, assets)).toEqual([]);
  });
  it('fails a worker that was never emitted, and names it', () => {
    withSource();
    const miss = findMissingWorkers(root, assets);
    expect(miss).toHaveLength(1);
    expect(miss[0].name).toBe('dw-autoplay-planner');
  });
  it('does not count a map file, an empty chunk, or another stem as the chunk', () => {
    withSource();
    touch(join(assets, 'planner.worker-AbC123_x.js.map'));
    writeFileSync(join(assets, 'planner.worker-EmptyEmp.js'), '');
    touch(join(assets, 'veilBake.worker-AbC123_x.js'));
    touch(join(assets, 'myplanner.worker-AbC123_x.js'));
    expect(findMissingWorkers(root, assets)).toHaveLength(1);
  });
  it('fails when the assets dir is absent, and for a listed worker whose source is gone (a stale entry)', () => {
    withSource();
    expect(findMissingWorkers(root, join(root, 'nope'))).toHaveLength(1);
    rmSync(join(root, planner.source));
    touch(join(assets, 'planner.worker-AbC123_x.js'));
    expect(findMissingWorkers(root, assets)[0].why).toContain('source file is gone');
  });
  it('the planner chunk has a 240000 byte ceiling: at it passes, one byte over fails naming the likely cause (a heavy import)', () => {
    withSource();
    expect(planner.maxBytes).toBe(240_000);
    writeFileSync(join(assets, 'planner.worker-AbC123_x.js'), Buffer.alloc(240_000, 120));
    expect(findMissingWorkers(root, assets)).toEqual([]); // exactly at the ceiling
    writeFileSync(join(assets, 'planner.worker-AbC123_x.js'), Buffer.alloc(240_001, 120));
    const over = findMissingWorkers(root, assets);
    expect(over).toHaveLength(1);
    expect(over[0].why).toContain('240001 bytes, over its 240000 byte ceiling');
    expect(over[0].why).toContain('three.js');
    // The CLI exits 1 and prints it, so the build step fails.
    mkdirSync(join(root, 'packages/a/src'), { recursive: true });
    touch(join(root, 'packages/a/src/foo.woff2'));
    touch(join(assets, 'foo-AbC123_x.woff2'));
    const cli = spawnSync(process.execPath, [resolve(__dirname, '..', 'tools', 'check-built-assets.mjs'), join(root, 'dist/web'), '--root', root], { encoding: 'utf8' });
    expect(cli.status).toBe(1);
    expect(cli.stderr).toContain('byte ceiling');
  });
  // The image build measures the real chunk, but only after a merge: this finds a heavy import in the PR that adds it.
  it('the planner worker loads neither three.js nor @ac/network, and fits its ceiling', async () => {
    const repo = resolve(__dirname, '..');
    const r = await build({
      entryPoints: [join(repo, planner.source)], bundle: true, minify: true, write: false, metafile: true, format: 'esm', logLevel: 'silent', absWorkingDir: repo,
      alias: Object.fromEntries(['shared', 'network', 'dat-parser', 'world-geom'].map((n) => [`@ac/${n}`, join(repo, 'packages', n, 'src')])),
    });
    const used = Object.entries(Object.values(r.metafile.outputs)[0]!.inputs).filter(([, v]) => v.bytesInOutput > 0).map(([f]) => f);
    expect(used.some((f) => f.endsWith('planner.worker.ts'))).toBe(true);
    expect(used.filter((f) => /node_modules\/three\/|packages\/network\//.test(f))).toEqual([]);
    // maxBytes is for vite's chunk, which is bigger than this bundle: measured on the same tree, esbuild here 201,346 bytes,
    // the built chunk 232,156. The ceiling is scaled by that ratio; re-measure both if either bundler changes.
    const ESBUILD_BYTES = 201_346, VITE_BYTES = 232_156;
    expect(r.outputFiles[0]!.contents.length).toBeLessThan(Math.floor(planner.maxBytes * ESBUILD_BYTES / VITE_BYTES));
  });
  it('a worker listed without maxBytes has no ceiling', () => {
    touch(join(root, 'packages/a/src/other.worker.ts'));
    writeFileSync(join(assets, 'other.worker-ZZZZ9999.js'), Buffer.alloc(5_000_000, 120));
    expect(findMissingWorkers(root, assets, [{ name: 'dw-other', source: 'packages/a/src/other.worker.ts' }])).toEqual([]);
  });
  it('takes a list: another named worker is checked the same way', () => {
    touch(join(root, 'packages/a/src/other.worker.ts'));
    const list = [{ name: 'dw-other', source: 'packages/a/src/other.worker.ts' }];
    expect(findMissingWorkers(root, assets, list)).toHaveLength(1);
    touch(join(assets, 'other.worker-ZZZZ9999.js'));
    expect(findMissingWorkers(root, assets, list)).toEqual([]);
  });
});

describe('check-built-assets: the page agent API in a DreamWeave bundle (fixture dirs built at runtime)', () => {
  const page = (edition: string | null, agent: 'on' | 'off' | null) =>
    `<html><head>${edition ? `<meta name="acjs-edition" content="${edition}" />` : ''}${agent ? `<meta name="acjs-agent" content="${agent}" />` : ''}</head></html>`;
  const dist = () => join(root, 'dist/web');
  const bundle = (html: string, js: Record<string, string>) => {
    writeFileSync(join(dist(), 'index.html'), html);
    for (const [name, text] of Object.entries(js)) writeFileSync(join(assets, name), text);
  };
  const CLEAN = 'const a=1;console.warn("x");';
  const AGENT = 'window.__acAgent=s;document.documentElement.dataset.dwAgentApi="exposed";new URLSearchParams(location.search).get("norender");console.log("[dwAgentTravel] x");s.dwDialogPolicy=f;console.log("[dwAgentAutoplay] x");document.documentElement.dataset.dwAgentRoute="on";globalThis.__acRynth=c;new URLSearchParams(location.search).get("rynthwindows");';

  it('passes a player bundle: stamped off and no marker', () => {
    bundle(page('dreamweave', 'off'), { 'index-AbCd1234.js': CLEAN });
    const r = findAgentSurface(dist());
    expect(r.applies).toBe(true);
    expect(r.problems).toEqual([]);
    expect(r.hits).toEqual([]);
  });
  it('fails a player bundle stamped off that still carries either marker, naming the marker and the file', () => {
    for (const marker of AGENT_MARKERS) {
      bundle(page('dreamweave', 'off'), { 'index-AbCd1234.js': CLEAN, 'chunk-Zz9Zz9Zz.js': `x="${marker}";` });
      const r = findAgentSurface(dist());
      expect(r.problems.join('\n'), marker).toContain(marker);
      expect(r.problems.join('\n')).toContain('chunk-Zz9Zz9Zz.js');
      expect(r.hits).toEqual([{ file: 'chunk-Zz9Zz9Zz.js', marker }]);
      rmSync(join(assets, 'chunk-Zz9Zz9Zz.js'));
    }
  });
  it('the norender param name is an agent-build-only literal: a player bundle carrying it fails, a test bundle without it fails the positive control', () => {
    bundle(page('dreamweave', 'off'), { 'index-AbCd1234.js': CLEAN, 'chunk-Zz9Zz9Zz.js': 'new URLSearchParams(location.search).get("norender");' });
    const asPlayer = findAgentSurface(dist());
    expect(asPlayer.problems.join('\n')).toContain('norender');
    expect(asPlayer.hits).toEqual([{ file: 'chunk-Zz9Zz9Zz.js', marker: 'norender' }]);
    rmSync(join(assets, 'chunk-Zz9Zz9Zz.js'));
    bundle(page('dreamweave', 'on'), { 'index-AbCd1234.js': 'window.__acAgent=s;document.documentElement.dataset.dwAgentApi="exposed";' });
    expect(findAgentSurface(dist(), { expectAgent: true }).problems.join('\n')).toContain('expected marker norender');
  });
  it('dwAgentTravel (the route follower\'s agent-only literal) in a player bundle fails; a test bundle without it fails the positive control', () => {
    bundle(page('dreamweave', 'off'), { 'index-AbCd1234.js': CLEAN, 'chunk-Zz9Zz9Zz.js': 'console.log("[dwAgentTravel] trip");' });
    const asPlayer = findAgentSurface(dist());
    expect(asPlayer.problems.join('\n')).toContain('dwAgentTravel');
    expect(asPlayer.hits).toEqual([{ file: 'chunk-Zz9Zz9Zz.js', marker: 'dwAgentTravel' }]);
    rmSync(join(assets, 'chunk-Zz9Zz9Zz.js'));
    bundle(page('dreamweave', 'on'), { 'index-AbCd1234.js': 'window.__acAgent=s;document.documentElement.dataset.dwAgentApi="exposed";new URLSearchParams(location.search).get("norender");console.log("[dwAgentTravel] x");' });
    expect(findAgentSurface(dist(), { expectAgent: true }).problems.join('\n')).toContain('expected marker dwDialogPolicy');
  });
  it('dwDialogPolicy (the strict playtest dialog policy\'s agent-only property) in a player bundle fails; a test bundle without it fails the positive control', () => {
    bundle(page('dreamweave', 'off'), { 'index-AbCd1234.js': CLEAN, 'chunk-Zz9Zz9Zz.js': 'agentSurface.dwDialogPolicy=(r)=>p.setRules(r);' });
    const asPlayer = findAgentSurface(dist());
    expect(asPlayer.problems.join('\n')).toContain('dwDialogPolicy');
    expect(asPlayer.hits).toEqual([{ file: 'chunk-Zz9Zz9Zz.js', marker: 'dwDialogPolicy' }]);
    rmSync(join(assets, 'chunk-Zz9Zz9Zz.js'));
    bundle(page('dreamweave', 'on'), { 'index-AbCd1234.js': 'window.__acAgent=s;document.documentElement.dataset.dwAgentApi="exposed";new URLSearchParams(location.search).get("norender");console.log("[dwAgentTravel] x");' });
    expect(findAgentSurface(dist(), { expectAgent: true }).problems.join('\n')).toContain('expected marker dwDialogPolicy');
  });
  it('dwAgentAutoplay (Auto Fight\'s agent-only bridge literal) in a player bundle fails; a test bundle without it fails the positive control', () => {
    bundle(page('dreamweave', 'off'), { 'index-AbCd1234.js': CLEAN, 'chunk-Zz9Zz9Zz.js': 'console.log("[dwAgentAutoplay] on");' });
    const asPlayer = findAgentSurface(dist());
    expect(asPlayer.problems.join('\n')).toContain('dwAgentAutoplay');
    expect(asPlayer.hits).toEqual([{ file: 'chunk-Zz9Zz9Zz.js', marker: 'dwAgentAutoplay' }]);
    rmSync(join(assets, 'chunk-Zz9Zz9Zz.js'));
    bundle(page('dreamweave', 'on'), { 'index-AbCd1234.js': 'window.__acAgent=s;document.documentElement.dataset.dwAgentApi="exposed";new URLSearchParams(location.search).get("norender");console.log("[dwAgentTravel] x");' });
    expect(findAgentSurface(dist(), { expectAgent: true }).problems.join('\n')).toContain('expected marker dwAgentAutoplay');
  });
  it('never reads a .map file: a source map names the markers and is not the bundle', () => {
    bundle(page('dreamweave', 'off'), { 'index-AbCd1234.js': CLEAN, 'index-AbCd1234.js.map': AGENT });
    expect(findAgentSurface(dist()).problems).toEqual([]);
  });
  it('fails closed: a DreamWeave page with no acjs-agent stamp, and a bundle with no JS to scan', () => {
    bundle(page('dreamweave', null), { 'index-AbCd1234.js': CLEAN });
    expect(findAgentSurface(dist()).problems.join('\n')).toContain('no acjs-agent stamp');
    rmSync(join(assets, 'index-AbCd1234.js'));
    bundle(page('dreamweave', 'off'), {});
    expect(findAgentSurface(dist()).problems.join('\n')).toContain('nothing was scanned');
  });
  it('fails a test bundle (stamped on, markers present) as a player bundle, and passes it with expectAgent', () => {
    bundle(page('dreamweave', 'on'), { 'index-AbCd1234.js': AGENT });
    const asPlayer = findAgentSurface(dist());
    expect(asPlayer.problems.join('\n')).toContain('acjs-agent=on');
    expect(asPlayer.problems.join('\n')).toContain('__acAgent');
    expect(findAgentSurface(dist(), { expectAgent: true }).problems).toEqual([]);
  });
  it('expectAgent is a real positive control: a player bundle, or a stamped-on bundle without the markers, fails it', () => {
    bundle(page('dreamweave', 'off'), { 'index-AbCd1234.js': CLEAN });
    expect(findAgentSurface(dist(), { expectAgent: true }).problems.join('\n')).toContain('expected an agent test build');
    bundle(page('dreamweave', 'on'), { 'index-AbCd1234.js': CLEAN });
    expect(findAgentSurface(dist(), { expectAgent: true }).problems.join('\n')).toContain('expected marker __acAgent');
  });
  it('an upstream or unstamped-edition page is not checked (its bundle keeps the API)', () => {
    for (const edition of ['webac', null]) {
      bundle(page(edition, null), { 'index-AbCd1234.js': AGENT });
      expect(findAgentSurface(dist())).toMatchObject({ applies: false, problems: [] });
    }
  });
  it('is checked whenever an acjs-agent stamp is present, whatever the edition meta says (or lacks)', () => {
    bundle(page(null, 'on'), { 'index-AbCd1234.js': AGENT });
    const r = findAgentSurface(dist());
    expect(r.applies).toBe(true);
    expect(r.problems.join('\n')).toContain('acjs-agent=on');
    bundle(page('webac', 'off'), { 'index-AbCd1234.js': AGENT });
    expect(findAgentSurface(dist()).problems.join('\n')).toContain('__acAgent');
    bundle(page(null, 'off'), { 'index-AbCd1234.js': CLEAN });
    expect(findAgentSurface(dist()).problems).toEqual([]);
  });
  it('a dir with no index.html: fails when its JS carries a marker, passes (not applicable) without one, fails under expectAgent', () => {
    writeFileSync(join(assets, 'index-AbCd1234.js'), AGENT);
    const bad = findAgentSurface(dist());
    expect(bad.problems.join('\n')).toContain('no index.html');
    expect(bad.problems.join('\n')).toContain('__acAgent');
    writeFileSync(join(assets, 'index-AbCd1234.js'), CLEAN);
    expect(findAgentSurface(dist())).toMatchObject({ applies: false, problems: [] });
    expect(findAgentSurface(dist(), { expectAgent: true }).problems.join('\n')).toContain('no index.html');
  });
  it('CLI: a player bundle with a marker exits 1 naming it; --expect-agent inverts it', () => {
    mkdirSync(join(root, 'packages/a/src'), { recursive: true });
    touch(join(root, 'packages/a/src/foo.woff2'));
    touch(join(assets, 'foo-AbCd1234.woff2'));
    for (const w of DREAMWEAVE_WORKERS) { touch(join(root, w.source)); touch(join(assets, 'planner.worker-AbCd1234.js')); }
    const script = resolve(__dirname, '..', 'tools', 'check-built-assets.mjs');
    const run = (...extra: string[]) => spawnSync(process.execPath, [script, dist(), '--root', root, ...extra], { encoding: 'utf8' });
    bundle(page('dreamweave', 'off'), { 'index-AbCd1234.js': CLEAN });
    expect(run().status).toBe(0);
    expect(run('--expect-agent').status).toBe(1);
    bundle(page('dreamweave', 'on'), { 'index-AbCd1234.js': AGENT });
    const bad = run();
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('__acAgent');
    expect(bad.stderr).toContain('dwAgentApi');
    expect(run('--expect-agent').status).toBe(0);
  });
});
