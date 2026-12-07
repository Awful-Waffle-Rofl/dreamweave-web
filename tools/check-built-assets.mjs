#!/usr/bin/env node
// Build-time guard: every *.woff2 under packages/*/src must have an emitted copy
// `<stem>-<hash>.woff2` in the vite output assets dir. Vite only bundles an asset
// referenced as new URL(<string or template literal>, import.meta.url); a variable
// first argument works in dev and vitest but 404s in production.
// Usage: node tools/check-built-assets.mjs [outDir] [--root <dir>]   (outDir default dist/web, reads <outDir>/assets; root default = this repo)
import { existsSync, readdirSync } from 'node:fs';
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
  console.log(`check-built-assets: OK, ${findSourceFonts(root).length} source font(s) all emitted in ${assetsDir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
