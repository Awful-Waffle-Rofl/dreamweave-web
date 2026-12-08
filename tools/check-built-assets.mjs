#!/usr/bin/env node
// Build-time guard: every *.woff2 under packages/*/src must have an emitted copy
// `<stem>-<hash>.woff2` in the vite output assets dir, and every named DreamWeave worker
// (DREAMWEAVE_WORKERS below) must have an emitted chunk `<stem>-<hash>.js`. Vite only bundles an asset
// or worker referenced as new URL(<string or template literal>, import.meta.url); a variable
// first argument works in dev and vitest but 404s in production.
// Usage: node tools/check-built-assets.mjs [outDir] [--root <dir>]   (outDir default dist/web, reads <outDir>/assets; root default = this repo)
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Every *.woff2 under <root>/packages/<pkg>/src, as absolute paths. */
export function findSourceFonts(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.woff2')) out.push(p);
    }
  };
  const pkgs = join(root, 'packages');
  if (!existsSync(pkgs)) return out;
  for (const pkg of readdirSync(pkgs, { withFileTypes: true })) {
    const src = join(pkgs, pkg.name, 'src');
    if (pkg.isDirectory() && existsSync(src)) walk(src);
  }
  return out.sort();
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Fonts under Vite's assetsInlineLimit (4096 B) are inlined as data URIs, not emitted, so this check would flag them.
/** Source fonts with no `<stem>-<hash>.woff2` in assetsDir (hash = 8 chars of [A-Za-z0-9_-]). */
export function findMissingFonts(root, assetsDir) {
  const emitted = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
  return findSourceFonts(root).filter((font) => {
    const re = new RegExp('^' + escapeRegExp(basename(font, '.woff2')) + '-[A-Za-z0-9_-]{8}\\.woff2$');
    return !emitted.some((f) => re.test(f));
  });
}

/**
 * The DreamWeave workers the page starts with `new Worker(new URL('<file>.ts', import.meta.url), { type: 'module', name })`:
 * each needs an emitted chunk `<stem>-<hash>.js` (stem = the file's name without `.ts`). Add a worker here when it is added to the
 * source; a source path that no longer exists is reported too, so a deleted worker cannot leave a stale entry that passes.
 * `maxBytes` (optional): a ceiling on the emitted chunk. The planner worker is about 212 KB; three.js alone is about 44 KB of what
 * a stray import of routePath.ts pulled in, and the agent stack (AgentApi, RoutineEngine) took it past a megabyte.
 */
export const DREAMWEAVE_WORKERS = [
  { name: 'dw-autoplay-planner', source: 'packages/renderer/src/dreamweave/autoplay/planner/planner.worker.ts', maxBytes: 240_000 },
];

/** The listed workers (default DREAMWEAVE_WORKERS) with no emitted, non-empty `<stem>-<hash>.js` chunk in assetsDir, whose source file is gone, or whose chunk is over its `maxBytes`. */
export function findMissingWorkers(root, assetsDir, workers = DREAMWEAVE_WORKERS) {
  const emitted = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
  return workers.flatMap((w) => {
    if (!existsSync(join(root, w.source))) return [{ ...w, why: 'its source file is gone: remove it from DREAMWEAVE_WORKERS' }];
    const stem = basename(w.source).replace(/\.ts$/, '');
    const re = new RegExp('^' + escapeRegExp(stem) + '-[A-Za-z0-9_-]{8}\\.js$');
    const chunk = emitted.find((f) => re.test(f) && statSync(join(assetsDir, f)).size > 0);
    if (!chunk) return [{ ...w, why: `no emitted chunk ${stem}-<hash>.js in ${assetsDir}` }];
    const size = statSync(join(assetsDir, chunk)).size;
    if (w.maxBytes !== undefined && size > w.maxBytes) {
      return [{ ...w, why: `chunk ${chunk} is ${size} bytes, over its ${w.maxBytes} byte ceiling: a heavy module (three.js, AgentApi, RoutineEngine, routePath.ts) was probably imported into the worker's graph; keep the worker's imports to the pure planning modules` }];
    }
    return [];
  });
}

function main() {
  const args = process.argv.slice(2);
  const ri = args.indexOf('--root');
  let rootArg;
  if (ri >= 0) {
    rootArg = args[ri + 1];
    if (!rootArg) { console.error('check-built-assets: --root needs a directory'); process.exit(2); }
    args.splice(ri, 2);
  }
  const root = rootArg ? resolve(rootArg) : resolve(fileURLToPath(import.meta.url), '..', '..');
  const outDir = resolve(args[0] ?? join(root, 'dist/web'));
  const assetsDir = join(outDir, 'assets');
  if (!existsSync(assetsDir)) {
    console.error(`check-built-assets: no assets dir at ${assetsDir} (did vite build run?)`);
    process.exit(1);
  }
  if (findSourceFonts(root).length === 0) {
    console.error(`check-built-assets: found 0 source .woff2 under ${root}/packages/*/src; the scan is broken or the fonts moved`);
    process.exit(1);
  }
  const missing = findMissingFonts(root, assetsDir);
  if (missing.length > 0) {
    console.error(`check-built-assets: ${missing.length} source font(s) not emitted by vite build into ${assetsDir}:`);
    for (const m of missing) console.error(`  ${m.slice(root.length + 1)}`);
    console.error('Reference each font as new URL(<string or template literal>, import.meta.url); a variable argument is not bundled.');
    process.exit(1);
  }
  const missingWorkers = findMissingWorkers(root, assetsDir);
  if (missingWorkers.length > 0) {
    console.error(`check-built-assets: ${missingWorkers.length} DreamWeave worker(s) missing or over their size ceiling in ${assetsDir}:`);
    for (const w of missingWorkers) console.error(`  ${w.name} (${w.source}): ${w.why}`);
    console.error("Start each worker with new Worker(new URL('<string literal>', import.meta.url), { type: 'module', name }); a variable URL is not bundled. A chunk over its ceiling means the worker's import graph grew.");
    process.exit(1);
  }
  console.log(`check-built-assets: OK, ${findSourceFonts(root).length} source font(s) and ${DREAMWEAVE_WORKERS.length} worker chunk(s) all emitted in ${assetsDir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
