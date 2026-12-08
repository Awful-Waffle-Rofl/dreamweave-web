import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs tool, no types
import { DREAMWEAVE_WORKERS, findMissingFonts, findMissingWorkers, findSourceFonts } from '../tools/check-built-assets.mjs';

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
  it('takes a list: another named worker is checked the same way', () => {
    touch(join(root, 'packages/a/src/other.worker.ts'));
    const list = [{ name: 'dw-other', source: 'packages/a/src/other.worker.ts' }];
    expect(findMissingWorkers(root, assets, list)).toHaveLength(1);
    touch(join(assets, 'other.worker-ZZZZ9999.js'));
    expect(findMissingWorkers(root, assets, list)).toEqual([]);
  });
});
