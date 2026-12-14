#!/usr/bin/env node
// Gate cache CLI (client side; see tools/lib/gate-cache.mjs for the design and the soundness rules).
//
//   node tools/gate-cache.mjs tsc-check <rev> [--repo DIR]      prints "KEY <key>" then HIT or MISS; exit 0 = HIT, 1 = MISS, 2 = error (treat as MISS)
//   node tools/gate-cache.mjs tsc-record <rev> [--repo DIR]     records a tsc pass for <rev>'s inputs
//   node tools/gate-cache.mjs plan --rev R --out FILE [--set wide|milestone] [--no-cache] [--node-major N] [--repo DIR] -- <vitest filters...>
//   node tools/gate-cache.mjs record --plan FILE --results FILE [--repo DIR]
//   node tools/gate-cache.mjs stats [--repo DIR]
//
// `plan` decides, for every test file the filters match, hit / run / uncacheable and writes the plan (and FILE.skipgz, the skip list
// gzipped and base64-encoded, for the job command). `record` joins a finished job's results.json with the plan and stores the passes.
// Any failure inside `plan` degrades to "run everything"; it never produces a skip it cannot justify.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import {
  CONFIG_ENTRIES, STORE_VERSION, cacheRoot, candidateTests, configHash, dirIndex, findDatDir, git, loadDeclared, loadDeclaredFile, lsTree, pruneStore,
  readEntry, testKey, tscCacheHit, tscCacheRecord, tscKey, verifyReads, writeAtomic, writeEntry,
} from './lib/gate-cache.mjs';
import { computeClosures, workspaceNamesOf } from './lib/gate-cache-closure.mjs';

const SETS_FILE = 'tools/gate-cache/sets.json';

function parseArgs(argv) {
  const o = { _: [], rest: [] };
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { o.rest = argv.slice(i + 1); break; }
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (['no-cache', 'no-record'].includes(k)) o[k] = true;
      else o[k] = argv[++i];
    } else o._.push(a);
  }
  return o;
}

function resolveRev(repo, rev) { return git(repo, ['rev-parse', '-q', '--verify', `${rev}^{commit}`]).toString('utf8').trim(); }

function loadEsbuild(extraDir) {
  const tries = [import.meta.url, ...(extraDir ? [path.join(extraDir, 'noop.js')] : []), ...(process.env.ACJS_GATE_ESBUILD_FROM ? [path.join(process.env.ACJS_GATE_ESBUILD_FROM, 'noop.js')] : [])];
  for (const t of tries) {
    try { return createRequire(t.startsWith('file:') ? t : `file://${t}`)('esbuild'); } catch { /* next */ }
  }
  return null;
}

export function readSets(repo, rev) {
  try { return JSON.parse(git(repo, ['show', `${rev}:${SETS_FILE}`]).toString('utf8')); } catch { return null; }
}

/** Build a plan. Never throws for a cache problem: any internal failure returns a plan with no skips and a `warn`. */
export async function makePlan({ repo, rev, filters, set = null, noCache = false, nodeMajor = Number(process.versions.node.split('.')[0]), env = process.env, esbuild = undefined }) {
  const sha = resolveRev(repo, rev);
  const tree = lsTree(repo, sha);
  const sets = readSets(repo, sha);
  let milestoneFiles = [];
  let effFilters = [...filters];
  if (set) {
    if (!sets || !sets[set]) throw new Error(`no such set "${set}" in ${SETS_FILE}`);
    milestoneFiles = sets.milestone ? sets.milestone.files : [];
    if (set === 'wide') effFilters = [...sets.wide.filters, ...filters];
    else if (set === 'milestone') effFilters = [...sets.milestone.files, ...filters];
  }
  const plan = { v: STORE_VERSION, sha, set, nodeMajor, filters: effFilters, noCache, tests: {}, skip: [], milestoneExcluded: [], milestone: null, warn: [], counts: { hits: 0, miss: 0, uncacheable: 0, stale: 0 } };
  const cands = candidateTests(tree, effFilters.filter((f) => !f.startsWith('-')));
  const optionLike = effFilters.some((f) => f.startsWith('-'));
  const mset = new Set(set === 'wide' ? milestoneFiles : []);
  const live = [];
  for (const c of cands) {
    if (mset.has(c)) { plan.milestoneExcluded.push(c); continue; }
    live.push(c);
  }
  plan.skip.push(...plan.milestoneExcluded);
  const mark = (rel, st, why, key = null) => { plan.tests[rel] = { st, why, key }; if (st === 'hit') plan.counts.hits++; else if (st === 'miss') plan.counts.miss++; else plan.counts.uncacheable++; };

  let tmpDir = null;
  try {
    if (noCache) { plan.warn.push('--no-cache: running everything (passes are still recorded)'); }
    if (optionLike) plan.warn.push('vitest options present: the cache is off for this run');
    const root = cacheRoot(repo, env);
    let eb = esbuild === undefined ? loadEsbuild(repo) : esbuild;
    if (!eb) plan.warn.push('esbuild not found: the cache is off for this run (install deps in this checkout or set ACJS_GATE_ESBUILD_FROM)');
    if (optionLike || !eb) { for (const rel of live) mark(rel, 'miss', 'cache off'); return finalize(plan); }

    // not os.tmpdir(): esbuild lists every parent directory of the tree it resolves in, and a temp dir can hold hundreds of thousands of files
    fs.mkdirSync(path.join(root, 'work'), { recursive: true });
    tmpDir = fs.mkdtempSync(path.join(root, 'work', 'plan-'));
    execFileSync('sh', ['-c', 'git -C "$1" archive "$2" | tar -x -C "$3"', 'sh', repo, sha, tmpDir], { stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 1 << 28 });
    const blobText = (p) => fs.readFileSync(path.join(tmpDir, p), 'utf8');
    const workspaceNames = workspaceNamesOf(tree, blobText);
    const cfgEntries = CONFIG_ENTRIES.filter((p) => tree.has(p));
    const sources = [...tree.keys()].filter((p) => /^(packages|services|tests|tools|perf-lab)\//.test(p) || !p.includes('/'));
    // a wide run also keys the milestone files it leaves out, only to report how many have no recorded pass (MILESTONE stale=N)
    const mlive = set === 'wide' ? milestoneFiles.filter((f) => tree.has(f)) : [];
    const closures = await computeClosures({ esbuild: eb, root: tmpDir, entries: [...new Set([...cfgEntries, ...live, ...mlive])], workspaceNames, sources, allowComputed: new Set(Object.keys(loadDeclaredFile(repo, sha).computedImportOk || {})) });
    const cfgClosure = new Set();
    for (const e of cfgEntries) for (const f of closures.get(e).files) cfgClosure.add(f);
    for (const e of cfgEntries) if (closures.get(e).reasons.length) plan.warn.push(`config closure flagged: ${closures.get(e).reasons.join(',')}`);
    const cfgH = configHash(tree, [...cfgClosure]);
    const declaredAll = loadDeclared(repo, sha);
    const kids = dirIndex(tree);
    const datDir = findDatDir(env);
    const ctx = { tree, kids, datDir };
    const maxAgeDays = Number(env.ACJS_GATE_MAX_AGE_DAYS) > 0 ? Number(env.ACJS_GATE_MAX_AGE_DAYS) : 7;
    const maxAgeMs = maxAgeDays * 86400000;
    const evalTest = (rel) => {
      const cl = closures.get(rel);
      const declared = declaredAll[rel];
      if (declared && declared.uncacheable) return { st: 'uncacheable', why: `declared: ${declared.why || 'uncacheable'}`, key: null };
      if (!cl || cl.reasons.length) return { st: 'uncacheable', why: cl ? cl.reasons.join(',') : 'no closure', key: null };
      // vitest reads <dir>/__snapshots__/<file>.snap in its main process, where the tracer cannot see it
      const snap = `${path.posix.dirname(rel)}/__snapshots__/${path.posix.basename(rel)}.snap`;
      const key = testKey({ test: rel, closure: cl.files, extras: tree.has(snap) ? [snap] : [], tree, cfgHash: cfgH, nodeMajor, declared });
      const entry = readEntry(root, key);
      if (!entry) return { st: 'miss', why: 'no entry', key };
      if (entry.uncacheable) return { st: 'uncacheable', why: `recorded: ${entry.uncacheable}`, key };
      // a pass is only trusted for a week (ACJS_GATE_MAX_AGE_DAYS): the lander's uncached run per batch is what refreshes it
      const age = Date.now() - Date.parse(entry.at);
      if (!Number.isFinite(age) || age > maxAgeMs) return { st: 'miss', why: 'stale entry', key, stale: true };
      const bad = verifyReads(entry, ctx);
      if (bad) return { st: 'miss', why: bad, key };
      if (noCache) return { st: 'miss', why: 'cached pass ignored (--no-cache)', key };
      return { st: 'hit', why: 'cached pass', key };
    };
    for (const rel of live) {
      const r = evalTest(rel);
      mark(rel, r.st, r.why, r.key);
      if (r.stale) plan.counts.stale++;
      if (r.st === 'hit') plan.skip.push(rel);
    }
    if (mlive.length) {
      // fresh = a pass recorded for exactly the milestone file's current key whose reads still match; anything else is stale
      const stale = [];
      for (const rel of mlive) { const r = evalTest(rel); if (!(r.st === 'hit' || (r.st === 'miss' && r.why === 'cached pass ignored (--no-cache)'))) stale.push(rel); }
      plan.milestone = { total: mlive.length, stale };
    }
  } catch (e) {
    plan.warn.push(`planner failed, running everything: ${String(e && e.message ? e.message : e).split('\n')[0]}`);
    plan.skip = [...plan.milestoneExcluded];
    plan.counts = { hits: 0, miss: 0, uncacheable: 0, stale: 0 };
    plan.milestone = null;
    for (const rel of live) mark(rel, 'miss', 'planner failed');
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return finalize(plan);
}

function finalize(plan) {
  plan.counts.total = Object.keys(plan.tests).length;
  return plan;
}

/** Store the passes of a finished job. Returns the final summary numbers. */
export function recordResults({ repo, plan, results, env = process.env, noRecord = false }) {
  const sum = { hits: plan.counts.hits, runs: 0, uncacheable: 0, recorded: 0, rejected: [], warn: [] };
  if (!results || results.v !== 1 || typeof results.files !== 'object') { sum.warn.push('no usable results.json: nothing recorded'); return sum; }
  sum.runs = Object.keys(results.files).length;
  if (results.tainted) { sum.warn.push(`the job is tainted (${results.tainted}): nothing recorded`); return sum; }
  for (const rel of plan.skip) if (results.files[rel]) sum.warn.push(`${rel} was skipped yet ran`);
  if (results.node !== plan.nodeMajor) { sum.warn.push(`job ran Node ${results.node}, the plan assumed ${plan.nodeMajor}: nothing recorded`); return sum; }
  const root = cacheRoot(repo, env);
  const tree = lsTree(repo, plan.sha);
  const declaredAll = loadDeclared(repo, plan.sha);
  for (const [rel, r] of Object.entries(results.files)) {
    const p = plan.tests[rel];
    if (p && p.st === 'uncacheable' && !(p.why || '').startsWith('recorded:')) { sum.uncacheable++; continue; }
    if (r.status !== 'passed' || !r.trace || !p || !p.key) continue;
    const t = r.trace;
    const decl = declaredAll[rel];
    let flags = t.flags || [];
    if (decl && decl.inputs) flags = flags.filter((f) => f !== 'spawn' && f !== 'worker');
    if (flags.length) {
      sum.uncacheable++;
      if (!noRecord) { try { writeEntry(root, { v: STORE_VERSION, test: rel, key: p.key, node: plan.nodeMajor, at: new Date().toISOString(), reads: [], dats: [], uncacheable: flags.join(',') }); } catch (e) { sum.warn.push(`${rel}: could not store the entry (${String(e && e.message || e).split('\n')[0]})`); } }
      continue;
    }
    const mismatch = (t.reads || []).find((x) => x.t === 'f' && tree.get(x.p) !== x.h);
    if (mismatch) { sum.rejected.push(`${rel}: read of ${mismatch.p} differs from the commit`); continue; }
    if (noRecord) continue;
    try { writeEntry(root, { v: STORE_VERSION, test: rel, key: p.key, node: plan.nodeMajor, at: new Date().toISOString(), reads: t.reads, dats: t.dats || [] }); sum.recorded++; } catch (e) { sum.warn.push(`${rel}: could not store the entry (${String(e && e.message || e).split('\n')[0]})`); }
  }
  try { pruneStore(root); } catch { /* pruning is best effort */ }
  return sum;
}

export function summaryLine(sum) { return `CACHE hits=${sum.hits} runs=${sum.runs} uncacheable=${sum.uncacheable}`; }

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  const a = parseArgs(argv);
  const repo = path.resolve(a.repo || process.cwd());
  if (cmd === 'tsc-check' || cmd === 'tsc-record') {
    const sha = resolveRev(repo, a._[0] || 'HEAD');
    const key = tscKey(repo, sha);
    if (cmd === 'tsc-record') { tscCacheRecord(repo, key, sha); console.log(`KEY ${key}`); return 0; }
    console.log(`KEY ${key}`);
    const hit = tscCacheHit(repo, key);
    console.log(hit ? 'HIT' : 'MISS');
    return hit ? 0 : 1;
  }
  if (cmd === 'plan') {
    const plan = await makePlan({
      repo, rev: a.rev || 'HEAD', filters: a.rest, set: a.set || null, noCache: !!a['no-cache'],
      nodeMajor: a['node-major'] ? Number(a['node-major']) : undefined,
    });
    const out = a.out;
    writeAtomic(out, JSON.stringify(plan));
    writeAtomic(`${out}.skipgz`, plan.skip.length ? zlib.gzipSync(plan.skip.join('\n')).toString('base64') : '');
    for (const w of plan.warn) console.error(`gate-cache: ${w}`);
    console.log(`CACHE plan hits=${plan.counts.hits} runs=${plan.counts.miss + plan.counts.uncacheable} uncacheable=${plan.counts.uncacheable} stale=${plan.counts.stale} milestone-excluded=${plan.milestoneExcluded.length}`);
    if (plan.milestone) {
      console.log(`MILESTONE stale=${plan.milestone.stale.length} total=${plan.milestone.total}`);
      for (const f of plan.milestone.stale) console.log(`MILESTONE stale: ${f}`);
    }
    return 0;
  }
  if (cmd === 'record') {
    const plan = JSON.parse(fs.readFileSync(a.plan, 'utf8'));
    let results = null;
    try { results = JSON.parse(fs.readFileSync(a.results, 'utf8')); } catch { /* handled below */ }
    const sum = recordResults({ repo, plan, results, noRecord: !!a['no-record'] });
    for (const w of sum.warn) console.error(`gate-cache: ${w}`);
    for (const r of sum.rejected) console.error(`gate-cache: not recorded: ${r}`);
    console.log(`${summaryLine(sum)} recorded=${sum.recorded}`);
    return 0;
  }
  if (cmd === 'stats') {
    const root = cacheRoot(repo);
    let n = 0;
    try { for (const d of fs.readdirSync(path.join(root, 'vt'))) n += fs.readdirSync(path.join(root, 'vt', d)).length; } catch { /* empty */ }
    let t = 0;
    try { t = fs.readdirSync(path.join(root, 'tsc')).length; } catch { /* empty */ }
    console.log(`store ${root}: vitest entries=${n} tsc stamps=${t}`);
    return 0;
  }
  console.error('usage: gate-cache.mjs tsc-check|tsc-record <rev> | plan --rev R --out F [--set S] [--no-cache] -- <filters> | record --plan F --results F | stats');
  return 2;
}

// Compare real paths: `file://${argv[1]}` never matches a path with a space (%20 in import.meta.url), and Node puts the REAL path of the
// main module in import.meta.url, so a symlinked checkout never matched argv[1] either; main would silently never run.
const isMain = (() => { try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) {
  main().then((c) => process.exit(c), (e) => { console.error(`gate-cache: ${e && e.message ? e.message : e}`); process.exit(2); });
}
