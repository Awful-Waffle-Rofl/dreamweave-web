// Gate cache library: the vitest result cache and the tsc input stamp (owner-approved 2026-12-14).
//
// WHY. Every acgl2 gate runs on the sim queue, which is the bottleneck. Most pushes change a few modules, yet the wide vitest run
// re-executes every test file and `tsc -b` re-checks the whole tree. This library lets the CLIENT (the machine that submits the job)
// decide which test files may be skipped, and whether a tsc pass already exists for identical inputs.
//
// SOUNDNESS RULES (a wrong skip is worse than no cache):
//   * Only PASSES are stored. A failure, a skipped test inside a file, a timeout or a missing result is never stored.
//   * A stored entry is used only when BOTH hold: (1) the static key matches (test file + its full transitive import closure from a real
//     resolver, the vitest config closure, the lockfile, every package.json / tsconfig, the Node major and this tooling), and
//     (2) every file the test actually READ at run time (recorded by tools/lib/gate-cache-trace.mjs) still has the recorded content.
//   * Anything the tracer cannot account for (child processes, workers, non-loopback network, writes into the repo, recursive
//     directory scans, unknown environment variables, reads outside the repo and the dat folder, unresolved imports) makes the file
//     UNCACHEABLE: it always runs. Declared inputs (tools/gate-cache/declared-inputs.json) can widen or forbid caching per file.
//   * A missing, unreadable, truncated or edited store entry is a miss, never a hit (each entry carries a checksum of its own body).
//
// The store lives on the client: <git common dir>/acjs-gate/cache (ACJS_GATE_CACHE_DIR overrides). Sim machines never hold state:
// the client passes the skip list in the job command and pulls the job's results back with --pull, so a pass recorded on one
// machine counts on every other.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const STORE_VERSION = 1;
/** Directory names never part of a recorded directory listing (untracked build output a job tree may hold). */
export const LISTING_EXCLUDED = new Set(['node_modules', 'dist', '.git', '.vite', '.vitest', 'coverage', '.gate-cache-out']);

export function sha256(data) { return createHash('sha256').update(data).digest('hex'); }
export function sha1(data) { return createHash('sha1').update(data).digest('hex'); }

/** git blob id of the bytes (the id `git ls-tree` prints), so a job-side hash compares directly with the commit's tree. */
export function blobSha(buf) {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

/** Hash of a directory listing: sorted names, with LISTING_EXCLUDED names removed. */
export function listingHash(names) {
  return sha1([...names].filter((n) => !LISTING_EXCLUDED.has(n)).sort().join('\n'));
}

/** Stamp of a client dat file: size plus the first and last 64 KB (the dats change only when the game patches, which changes size). */
export function datStamp(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const n = Math.min(65536, size);
    const head = Buffer.alloc(n);
    const tail = Buffer.alloc(n);
    fs.readSync(fd, head, 0, n, 0);
    fs.readSync(fd, tail, 0, n, Math.max(0, size - n));
    return { size, h: sha1(Buffer.concat([head, tail])) };
  } finally { fs.closeSync(fd); }
}

/** The first folder that holds client_portal.dat (the same candidates tools/sim-vitest.sh uses). */
export function findDatDir(env = process.env) {
  for (const d of [env.ACJS_DAT_DIR, "/mnt/c/Turbine/Asheron's Call", path.join(os.homedir(), 'ace-dats')]) {
    if (d && fs.existsSync(path.join(d, 'client_portal.dat'))) return d;
  }
  return null;
}

export function git(repo, args, opts = {}) {
  return execFileSync('git', ['-C', repo, ...args], { maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

/** Map of tracked path -> blob id at <rev>. */
export function lsTree(repo, rev) {
  const out = git(repo, ['ls-tree', '-r', '-z', '--full-tree', rev]).toString('utf8');
  const m = new Map();
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const meta = rec.slice(0, tab).split(' ');
    if (meta[1] !== 'blob') continue; // symlinks (120000) are blobs too; submodules (commit) are skipped
    m.set(rec.slice(tab + 1), meta[2]);
  }
  return m;
}

export function gateDir(repo) {
  let common = git(repo, ['rev-parse', '--git-common-dir']).toString('utf8').trim();
  if (!path.isAbsolute(common)) common = path.resolve(repo, common);
  return path.join(common, 'acjs-gate');
}
export function cacheRoot(repo, env = process.env) {
  return env.ACJS_GATE_CACHE_DIR || path.join(gateDir(repo), 'cache');
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------------------------------------------- tsc

const TS_RE = /\.(ts|tsx|mts|cts)$/; // includes .d.ts and .d.mts
const CFG_RE = /(^|\/)(tsconfig[^/]*\.json|package(-lock)?\.json)$/;
export const TSC_KEY_VERSION = 1;

/**
 * Key of everything `tsc -b` reads at <rev>: every tracked TypeScript file (also the ones outside the tsconfig include globs, since
 * an import can reach them), every tsconfig / package.json / package-lock.json (the lockfile pins typescript and @types), and every
 * tracked .json file whose file name appears in a TypeScript file (resolveJsonModule imports; a name that is spelled nowhere cannot
 * be imported). Merges that change none of those hit; one changed character in any of them misses.
 */
export function tscKey(repo, rev) {
  const tree = lsTree(repo, rev);
  let names = new Set();
  try {
    const out = git(repo, ['grep', '-h', '-o', '-I', '-E', '[A-Za-z0-9_./@+-]+[.]json', rev, '--', '*.ts', '*.tsx', '*.mts', '*.cts']).toString('utf8');
    for (const line of out.split('\n')) if (line) names.add(path.posix.basename(line));
  } catch (e) {
    if (e.status !== 1) throw e; // status 1 = no match; anything else is a real failure
  }
  const lines = [];
  for (const [p, blob] of [...tree].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (TS_RE.test(p) || CFG_RE.test(p) || (p.endsWith('.json') && names.has(path.posix.basename(p)))) lines.push(`${p} ${blob}`);
  }
  return sha256(`tsc-key v${TSC_KEY_VERSION}\n${lines.join('\n')}\n`);
}

export function tscCacheHit(repo, key, env = process.env) {
  try { return fs.statSync(path.join(cacheRoot(repo, env), 'tsc', key)).size > 0; } catch { return false; }
}
export function tscCacheRecord(repo, key, sha, env = process.env) {
  writeAtomic(path.join(cacheRoot(repo, env), 'tsc', key), `${new Date().toISOString()} ${sha}\n`);
}

// -------------------------------------------------------------------------------------------------------------- vitest

export const VT_KEY_VERSION = 1;
/** Files whose content is part of the key of every test: the config, the tracer, this library. */
export const TOOL_FILES = [
  'tools/lib/gate-cache.mjs', 'tools/lib/gate-cache-closure.mjs', 'tools/lib/gate-cache-trace.mjs',
  'tools/gate-cache/trace-setup.mjs', 'tools/gate-cache/job-finish.mjs', 'tools/gate-cache/vitest.cache.config.mjs', 'tools/gate-cache/unhandled-reporter.mjs',
];
/** Extra entry points of the config closure: files vitest loads that vitest.config.ts only names as strings. */
export const CONFIG_ENTRIES = ['vitest.config.ts', 'tests/_harness/suite-guard.ts', 'tools/gate-cache/vitest.cache.config.mjs', 'tools/gate-cache/trace-setup.mjs'];
/**
 * Environment variables a test may read without becoming uncacheable: names that change no test's behaviour. EVERYTHING else a test
 * (or the code it loads) reads from process.env makes the file uncacheable, because an unprefixed switch (BRIDGE_ERA_PROBE, UB_MAP_*, ...)
 * can change a verdict as much as a prefixed one. TZ is pinned to UTC and CI unset by tools/sim-vitest.sh in cache mode, so both are
 * identical in every job. A new name that appears in tests/ must be classified (see the env-name ratchet in tests/verify-gate-cache.ts).
 */
export const ENV_ALLOW = [
  /^ACJS_DAT_(DIR|SETS_DIR)$/, /^ACJS_TEST_(LOCK|WORKERS)$/, /^ACJS_SKIP_PERF_SELFTESTS$/, /^ACJS_GATE_/, /^PERF_(RESTORE|GOD)_OWED_FILE$/,
  /^NODE(_|$)/, /^VITEST/, /^VITE_(USER_NODE_ENV|DEBUG_FILTER|NAME)$/, /^npm_/, /^(CI|HOME|USER|LOGNAME|PATH|PWD|OLDPWD|SHELL|TERM|COLORTERM|TZ|LANG|LANGUAGE|TMPDIR|TMP|TEMP|DEBUG|FORCE_COLOR|NO_COLOR|MODE|BASE_URL|PROD|DEV|SSR|TEST|INIT_CWD|SHLVL|_)$/,
  /^LC_/,
  // read by the libraries every worker loads (vite, ws, graceful-fs, chokidar, esbuild, playwright-core, ...): measured on the 485-file wide set
  // (a seed run flagged 266 files, 224 of them for these names alone), none of them is a project switch
  /^(WATCH_REPORT_DEPENDENCIES|WS_NO_BUFFER_UTIL|GRACEFUL_FS_PLATFORM|TEST_GRACEFUL_FS_GLOBAL_PATCH|DEBUG_FILE|DEBUG_FD|DEBUG_VITE_SOURCEMAP_COMBINE_FILTER|MAX_LOG_LENGTH|OSTYPE|__IS_WSL_TEST__|LOCALAPPDATA|COLOR|BROWSER|EDITOR|GIT_EDITOR|FORCE_TTY|NoDefaultCurrentDirectoryInExePath|INVOCATION_ID|TEAMCITY_VERSION|TERM_PROGRAM|WK_DISABLE_FRAME_SESSIONS|XDG_CACHE_HOME|ESBUILD_BINARY_PATH|ESBUILD_WORKER_THREADS|TINYGLOBBY_DEBUG|TSC_NONPOLLING_WATCHER|PWDEBUG|JEST_WORKER_ID|UNDICI_NO_FG)$/,
  /^(CHOKIDAR_|COREPACK_|PLAYWRIGHT_|PW_|PWTEST_)/,
];

export function envAllowed(name) { return ENV_ALLOW.some((re) => re.test(name)); }
/** A read of any name outside ENV_ALLOW makes the file uncacheable. */
export function envFlagged(name) { return !envAllowed(name); }

function dirIndex(tree) {
  // dir -> Set of immediate child names, and the set of all directories
  const kids = new Map();
  for (const p of tree.keys()) {
    const parts = p.split('/');
    for (let i = 0; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (!kids.has(dir)) kids.set(dir, new Set());
      kids.get(dir).add(parts[i]);
    }
  }
  return kids;
}

export function loadDeclaredFile(repo, rev) {
  try {
    const o = JSON.parse(git(repo, ['show', `${rev}:tools/gate-cache/declared-inputs.json`]).toString('utf8'));
    return o && typeof o === 'object' ? o : {};
  } catch { return {}; }
}
export function loadDeclared(repo, rev) {
  const o = loadDeclaredFile(repo, rev);
  return o.tests && typeof o.tests === 'object' ? o.tests : {};
}

/** Expand a declared input (a tracked path or a directory prefix ending in "/") to tracked paths. */
function expandDeclared(tree, spec) {
  if (spec.endsWith('/')) return [...tree.keys()].filter((p) => p.startsWith(spec));
  return tree.has(spec) ? [spec] : [];
}

/**
 * Static key of one test file. `closure` is the list of tracked files in its import closure (from tools/lib/gate-cache-closure.mjs).
 * Returns null when the closure is unknown (the caller then marks the file uncacheable).
 */
export function testKey({ test, closure, extras, tree, cfgHash, nodeMajor, declared }) {
  const files = [...new Set([...closure, ...extras])].sort().map((p) => [p, tree.get(p) ?? 'untracked']);
  let decl = null;
  if (declared && declared.inputs) {
    decl = declared.inputs.flatMap((s) => expandDeclared(tree, s)).sort().map((p) => [p, tree.get(p)]);
  }
  return sha256(JSON.stringify({ v: VT_KEY_VERSION, test, files, cfgHash, node: nodeMajor, decl }));
}

export function configHash(tree, cfgClosure) {
  const parts = [];
  for (const p of [...new Set([...cfgClosure, ...TOOL_FILES])].sort()) parts.push([p, tree.get(p) ?? 'absent']);
  for (const [p, b] of [...tree].sort((a, b2) => (a[0] < b2[0] ? -1 : 1))) {
    if (CFG_RE.test(p)) parts.push([p, b]); // lockfile, every package.json, every tsconfig
  }
  return sha256(JSON.stringify(parts));
}

// ---- store

function entryBody(e) { return JSON.stringify({ v: e.v, test: e.test, key: e.key, node: e.node, at: e.at, reads: e.reads, dats: e.dats, uncacheable: e.uncacheable ?? null }); }
function entryPath(root, key) { return path.join(root, 'vt', key.slice(0, 2), `${key}.json`); }

export function writeEntry(root, entry) {
  const body = entryBody(entry);
  writeAtomic(entryPath(root, entry.key), JSON.stringify({ body, sum: sha256(body) }));
}

/** The entry for <key>, or null when it is missing, unreadable, truncated, edited or from another store version. */
export function readEntry(root, key) {
  try {
    const raw = JSON.parse(fs.readFileSync(entryPath(root, key), 'utf8'));
    if (typeof raw.body !== 'string' || raw.sum !== sha256(raw.body)) return null;
    const e = JSON.parse(raw.body);
    if (e.v !== STORE_VERSION || e.key !== key || typeof e.test !== 'string') return null;
    if (e.uncacheable == null && (!Array.isArray(e.reads) || !Array.isArray(e.dats))) return null;
    return e;
  } catch { return null; }
}

/** Keep the newest entries per test path and drop everything older than <maxAgeDays> (called after a record step). */
export function pruneStore(root, { keepPerTest = 3, maxAgeDays = 30 } = {}) {
  const base = path.join(root, 'vt');
  const byTest = new Map();
  let dirs;
  try { dirs = fs.readdirSync(base); } catch { return 0; }
  for (const d of dirs) {
    let files;
    try { files = fs.readdirSync(path.join(base, d)); } catch { continue; }
    for (const f of files) {
      if (f.endsWith('.tmp')) continue; // another process's entry between writeFileSync and renameSync (writeAtomic)
      const full = path.join(base, d, f);
      try {
        const st = fs.statSync(full);
        const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
        const e = JSON.parse(raw.body);
        if (!byTest.has(e.test)) byTest.set(e.test, []);
        byTest.get(e.test).push({ full, mtime: st.mtimeMs });
      } catch { try { fs.rmSync(full, { force: true }); } catch { /* ignore */ } }
    }
  }
  let removed = 0;
  const cutoff = Date.now() - maxAgeDays * 86400000;
  for (const list of byTest.values()) {
    list.sort((a, b) => b.mtime - a.mtime);
    list.forEach((x, i) => { if (i >= keepPerTest || x.mtime < cutoff) { try { fs.rmSync(x.full, { force: true }); removed++; } catch { /* ignore */ } } });
  }
  return removed;
}

/**
 * Verify a stored entry's recorded reads against the commit tree (and the client's own dats for dat reads).
 * Returns null when every read still has the recorded content, else a short reason (the first mismatch).
 */
export function verifyReads(entry, ctx) {
  const { tree, kids, datDir } = ctx;
  for (const r of entry.reads) {
    if (r.t === 'f') { if (tree.get(r.p) !== r.h) return `read changed: ${r.p}`; }
    else if (r.t === 'a') { if (tree.has(r.p) || kids.has(r.p)) return `now exists: ${r.p}`; }
    else if (r.t === 'e') { if (!kids.has(r.p)) return `directory gone: ${r.p}`; }
    else if (r.t === 'd') {
      const k = kids.get(r.p);
      if (!k || listingHash(k) !== r.h) return `listing changed: ${r.p}`;
    } else return `unknown read kind ${r.t}`;
  }
  for (const d of entry.dats) {
    if (!datDir) return 'no client dats here to compare the dat stamp';
    let s;
    try { s = datStamp(path.join(datDir, d.p)); } catch { return `dat missing here: ${d.p}`; }
    if (s.size !== d.size || s.h !== d.h) return `dat changed: ${d.p}`;
  }
  return null;
}

/** Discover test files (tracked) that the vitest filters match. Any option-like argument disables the cache for the whole run. */
export function candidateTests(tree, filters) {
  const out = [];
  for (const p of tree.keys()) {
    const isTest = (p.startsWith('tests/') && p.endsWith('.ts') && !p.startsWith('tests/_harness/') && !p.startsWith('tests/fixtures/'))
      || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p);
    if (!isTest || p.includes('node_modules/')) continue;
    if (filters.length === 0 || filters.some((f) => p.includes(f))) out.push(p);
  }
  return out.sort();
}

export { dirIndex, writeAtomic };
