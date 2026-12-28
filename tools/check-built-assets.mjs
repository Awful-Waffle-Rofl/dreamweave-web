#!/usr/bin/env node
// Build-time guard: every *.woff2 under packages/*/src must have an emitted copy
// `<stem>-<hash>.woff2` in the vite output assets dir, and every named DreamWeave worker
// (DREAMWEAVE_WORKERS below) must have an emitted chunk `<stem>-<hash>.js`. Vite only bundles an asset
// or worker referenced as new URL(<string or template literal>, import.meta.url); a variable
// first argument works in dev and vitest but 404s in production.
// A DreamWeave player bundle must also be free of the page agent API (findAgentSurface below; owner ruling 2026-12-11).
// Usage: node tools/check-built-assets.mjs [outDir] [--root <dir>] [--expect-agent]   (outDir default dist/web, reads <outDir>/assets; root default = this repo;
//   --expect-agent: the positive control, for an agent TEST build: the page must be stamped acjs-agent=on and the markers must be present)
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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

/**
 * The literals only an agent TEST build carries: the page agent API's exposure branch (main.ts `if (DW_AGENT_BUILD && exposeApi)`: the window
 * property and the dataset marker, which survive minification) and the `norender` URL param name (dreamweave/perf/noRender.ts). A player bundle
 * folds both gates to false, so the param is never read there and `?norender=1` cannot stop a player's draw loop; the literal surviving in a
 * player bundle would mean a call site stopped passing DW_AGENT_BUILD (the built-output positive control for that wiring). `dwAgentTravel` is the route
 * follower's agent-only surface (`__acAgent.travel`, dreamweave/autoplay/agentTravel.ts): the follower has no player entry point (owner ruling), so its
 * marker in a player bundle means it was pulled outside the DW_AGENT_BUILD branch. `dwDialogPolicy` is the strict playtest's dialog policy
 * (`__acAgent.dwDialogPolicy` / `dwPopupSweep`, dreamweave/dialogPolicy.ts): it answers game popups by itself, so it must never reach a player.
 * `dwAgentAutoplay` is the same for Auto Fight's agent bridge (`__acAgent.autoplay`, dreamweave/autoplay/agentAutoplay.ts).
 * `dwAgentRoute` is the agent walker's planned-route overlay's state stamp (main.ts, set inside the DW_AGENT_BUILD branch; dreamweave/autoplay/AgentRouteOverlay.ts): a marker in a player bundle means the overlay was wired outside that branch.
 * `__acRynth` is the RynthLink test peer (dreamweave/rynthlink/runtime.ts): a script that plays Rynth, so it must never reach a player.
 * `rynthwindows` is the address parameter that shows Rynth's own windows before their release (dreamweave/edition.ts).
 */
export const AGENT_MARKERS = ['__acAgent', 'dwAgentApi', 'norender', 'dwAgentTravel', 'dwDialogPolicy', 'dwAgentAutoplay', 'dwAgentRoute', '__acRynth', 'rynthwindows'];

/**
 * The page agent API check of a BUILT bundle (scans output, never source). Reads <outDir>/index.html: a page stamped
 * `acjs-edition=dreamweave`, or carrying any acjs-agent stamp, is checked (upstream's bundle keeps the API). The agent stamp is `acjs-agent` (on|off; vite.config.ts,
 * tools/lib/agent-build.ts). Scans assets/*.js only, never the .map files (a source map carries the source text, which names the markers).
 * Returns { applies, stamp, hits: [{ file, marker }], problems: string[] }; a DreamWeave page with no acjs-agent stamp is a problem
 * (fails closed). `expectAgent` inverts the check: the stamp must be `on` and every marker must be found (a positive control for the test build).
 */
export function findAgentSurface(outDir, { expectAgent = false } = {}) {
  const result = { applies: false, stamp: null, hits: [], problems: [] };
  const indexPath = join(outDir, 'index.html');
  const hasIndex = existsSync(indexPath);
  const html = hasIndex ? readFileSync(indexPath, 'utf8') : '';
  const edition = /<meta name="acjs-edition" content="([a-z]+)"/.exec(html)?.[1] ?? null;
  result.stamp = /<meta name="acjs-agent" content="([a-z]+)"/.exec(html)?.[1] ?? null;
  const assets = join(outDir, 'assets');
  const jsFiles = existsSync(assets) ? readdirSync(assets).filter((f) => f.endsWith('.js')).sort() : [];
  const found = new Set();
  for (const f of jsFiles) {
    const text = readFileSync(join(assets, f), 'utf8');
    for (const marker of AGENT_MARKERS) if (text.includes(marker)) { result.hits.push({ file: f, marker }); found.add(marker); }
  }
  // Checked when the page says DreamWeave or carries an acjs-agent stamp (whatever its edition meta says), or when --expect-agent asks, or when a
  // dir with no index.html has the markers in its JS (a page this tool cannot identify must not pass with the agent API in it). Upstream's bundle keeps the API.
  result.applies = edition === 'dreamweave' || result.stamp !== null || expectAgent || (!hasIndex && found.size > 0);
  if (!result.applies) return result;
  if (!hasIndex) result.problems.push(`no index.html in ${outDir} (the acjs-agent stamp cannot be read)`);
  if (jsFiles.length === 0) result.problems.push(`no assets/*.js in ${outDir}: nothing was scanned`);
  if (hasIndex && result.stamp === null) result.problems.push('index.html has no acjs-agent stamp (a DreamWeave page must say on or off; built before the stamp existed?)');
  if (expectAgent) {
    if (result.stamp !== 'on') result.problems.push(`expected an agent test build stamped acjs-agent=on, got ${result.stamp ?? '(none)'}`);
    for (const m of AGENT_MARKERS) if (!found.has(m)) result.problems.push(`expected marker ${m} in assets/*.js (the positive control), found none`);
  } else {
    if (result.stamp === 'on') result.problems.push('index.html is stamped acjs-agent=on: an agent TEST build is never a player bundle and must not deploy');
    for (const m of AGENT_MARKERS) if (found.has(m)) result.problems.push(`the page agent API marker ${m} is in the bundle (${result.hits.filter((h) => h.marker === m).map((h) => h.file).join(', ')})`);
  }
  return result;
}

function main() {
  const args = process.argv.slice(2);
  const ei = args.indexOf('--expect-agent');
  const expectAgent = ei >= 0;
  if (expectAgent) args.splice(ei, 1);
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
  const agent = findAgentSurface(outDir, { expectAgent });
  if (agent.problems.length > 0) {
    console.error(`check-built-assets: the DreamWeave bundle in ${outDir} fails the page agent API check${expectAgent ? ' (--expect-agent)' : ''}:`);
    for (const p of agent.problems) console.error(`  ${p}`);
    process.exit(1);
  }
  if (agent.applies) console.log(`check-built-assets: agent API check OK (DreamWeave page, acjs-agent=${agent.stamp}${expectAgent ? ', markers present as expected' : ', no marker in assets/*.js'})`);
  console.log(`check-built-assets: OK, ${findSourceFonts(root).length} source font(s) and ${DREAMWEAVE_WORKERS.length} worker chunk(s) all emitted in ${assetsDir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
