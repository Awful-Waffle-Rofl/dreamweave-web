#!/usr/bin/env node
// Build-time guard: every *.woff2 under packages/*/src must have an emitted copy
// `<stem>-<hash>.woff2` in the vite output assets dir. Vite only bundles an asset
// referenced as new URL(<string or template literal>, import.meta.url); a variable
// first argument works in dev and vitest but 404s in production.
// Usage: node tools/check-built-assets.mjs [outDir]   (default dist/web; reads <outDir>/assets)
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

/** Source fonts with no `<stem>-<hash>.woff2` in assetsDir (hash = non-empty, no dots or slashes). */
export function findMissingFonts(root, assetsDir) {
  const emitted = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
  return findSourceFonts(root).filter((font) => {
    const stem = basename(font, '.woff2');
    return !emitted.some((f) => f.startsWith(`${stem}-`) && f.endsWith('.woff2') && /^[^./\\]+$/.test(f.slice(stem.length + 1, -'.woff2'.length)));
  });
}

function main() {
  const root = resolve(fileURLToPath(import.meta.url), '..', '..');
  const outDir = resolve(process.argv[2] ?? join(root, 'dist/web'));
  const assetsDir = join(outDir, 'assets');
  if (!existsSync(assetsDir)) {
    console.error(`check-built-assets: no assets dir at ${assetsDir} (did vite build run?)`);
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
