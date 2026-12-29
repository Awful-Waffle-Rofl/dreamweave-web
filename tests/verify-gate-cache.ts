/**
 * Gate cache (owner-approved 2026-12-14): the vitest result cache (tools/gate-cache.mjs, tools/lib/gate-cache*.mjs) and the tsc input stamp.
 *
 * Every test builds a throwaway git repo, plans against it with the REAL planner and the real esbuild resolver, feeds `recordResults`
 * the shape of a finished job (what tools/gate-cache/job-finish.mjs writes), then mutates the repo and plans again. The mutation tests
 * are the proof the cache never skips a test it should have run:
 *   deep transitive dependency / referenced fixture / lockfile / failing test / flagged test / corrupt or edited store.
 * The tracer is driven in a child process (it patches fs for the whole process).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import * as esbuild from 'esbuild';
import { makePlan, recordResults, summaryLine, type GatePlan } from '../tools/gate-cache.mjs';
import { cacheRoot, lsTree, tscKey, tscCacheHit, tscCacheRecord, envAllowed, envFlagged, blobSha, pruneStore, readEntry, writeEntry } from '../tools/lib/gate-cache.mjs';
import UnhandledReporter from '../tools/gate-cache/unhandled-reporter.mjs';

vi.setConfig({ testTimeout: 120000 });
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { env: GIT_ENV, encoding: 'utf8' }).trim();
}

/**
 * The planner exports the commit under <store>/work, and esbuild lists every parent of the tree it resolves in: under a temp dir that can
 * hold hundreds of thousands of entries each resolve takes about a second. The real store sits in the clone's .git; here it sits under
 * the home cache dir (a job tree has no .git, and esbuild ignores tsconfig paths for anything under node_modules).
 */
function quietStore(): string {
  const d = path.join(os.homedir(), '.cache', 'acjs-gate-tests', `store-${process.pid}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** A tiny repo shaped like ours: two tests, a shared module chain, a fixture, a lockfile, a tsconfig. */
function mkRepo(spaced = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), spaced ? 'gate cache test-' : 'gate-cache-test-'));
  dirs.push(dir);
  const store = quietStore();
  dirs.push(store);
  const write = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  git(dir, 'init', '-q', '-b', 'main');
  write('package.json', '{"name":"t","private":true,"type":"module"}\n');
  write('package-lock.json', '{"lockfileVersion":3}\n');
  write('tsconfig.json', '{"compilerOptions":{"strict":true,"paths":{"@t/lib":["./services/t/src/lib.ts"]}}}\n');
  write('services/t/src/lib.ts', "import { deep } from './deep/b.ts';\nexport const lib = () => deep() + 1;\n");
  write('services/t/src/deep/b.ts', 'export const deep = () => 41;\n');
  write('services/t/src/other.ts', 'export const other = 2;\n');
  write('tests/fixtures/data.txt', 'fixture-v1\n');
  write('tests/verify-a.ts', "import { lib } from '@t/lib';\nimport { test, expect } from 'vitest';\ntest('a', () => expect(lib()).toBe(42));\n");
  write('tests/verify-b.ts', "import { other } from '../services/t/src/other.ts';\nimport { test, expect } from 'vitest';\ntest('b', () => expect(other).toBe(2));\n");
  write('docs/notes.md', 'notes\n');
  const commit = (msg: string) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '--allow-empty', '-m', msg); return git(dir, 'rev-parse', 'HEAD'); };
  commit('init');
  const env = { ACJS_GATE_CACHE_DIR: store, HOME: dir };
  const plan = (filters = ['tests/verify-'], extra: Partial<Parameters<typeof makePlan>[0]> = {}) => makePlan({ repo: dir, rev: 'HEAD', filters, env, esbuild, nodeMajor: 22, ...extra });
  return { dir, store, write, commit, env, plan };
}

type Trace = { reads: Array<{ t: string; p: string; h?: string }>; dats: unknown[]; flags: string[] };
function traceOf(dir: string, rels: string[], flags: string[] = []): Trace {
  const reads = rels.map((p) => ({ t: 'f', p, h: git(dir, 'rev-parse', `HEAD:${p}`) }));
  return { reads, dats: [], flags };
}
function results(plan: GatePlan, files: Record<string, { status: string; trace: Trace | null }>, node = plan.nodeMajor) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(files)) out[k] = { status: v.status, tests: 1, trace: v.trace };
  return { v: 1, node, files: out };
}
/** Plan, then record that both tests passed (a's trace reads its fixture). */
async function warm(r: ReturnType<typeof mkRepo>) {
  const p = await r.plan();
  const sum = recordResults({ repo: r.dir, plan: p, env: r.env, results: results(p, {
    'tests/verify-a.ts': { status: 'passed', trace: traceOf(r.dir, ['tests/fixtures/data.txt']) },
    'tests/verify-b.ts': { status: 'passed', trace: traceOf(r.dir, []) },
  }) });
  return { p, sum };
}

describe('vitest result cache: plan and record', () => {
  it('a cold plan runs everything, a warm plan on the identical commit skips both files', async () => {
    const r = mkRepo();
    const { p, sum } = await warm(r);
    expect(p.counts).toMatchObject({ hits: 0, miss: 2, uncacheable: 0 });
    expect(sum.recorded).toBe(2);
    const again = await r.plan();
    expect(again.counts).toMatchObject({ hits: 2, miss: 0 });
    expect(again.skip.sort()).toEqual(['tests/verify-a.ts', 'tests/verify-b.ts']);
    expect(summaryLine({ hits: 2, runs: 0, uncacheable: 0 })).toBe('CACHE hits=2 runs=0 uncacheable=0');
  });

  it('a new commit that changes no input (docs only, or empty) is still all hits', async () => {
    const r = mkRepo();
    await warm(r);
    r.write('docs/notes.md', 'changed notes\n');
    r.commit('docs only');
    expect((await r.plan()).counts.hits).toBe(2);
  });

  it('MUTATION deep transitive dependency: only the test that imports it reruns', async () => {
    const r = mkRepo();
    await warm(r);
    r.write('services/t/src/deep/b.ts', 'export const deep = () => 99;\n');
    r.commit('change a module two imports deep');
    const p = await r.plan();
    expect(p.tests['tests/verify-a.ts'].st).toBe('miss');
    expect(p.tests['tests/verify-b.ts'].st).toBe('hit');
  });

  it('MUTATION referenced fixture: the test that read it reruns, the other does not', async () => {
    const r = mkRepo();
    await warm(r);
    r.write('tests/fixtures/data.txt', 'fixture-v2\n');
    r.commit('change the fixture');
    const p = await r.plan();
    expect(p.tests['tests/verify-a.ts']).toMatchObject({ st: 'miss' });
    expect(p.tests['tests/verify-a.ts'].why).toContain('tests/fixtures/data.txt');
    expect(p.tests['tests/verify-b.ts'].st).toBe('hit');
  });

  it('MUTATION a read that was absent and now exists, and a directory listing that changed, both rerun', async () => {
    const r = mkRepo();
    const p0 = await r.plan();
    recordResults({ repo: r.dir, plan: p0, env: r.env, results: results(p0, {
      'tests/verify-a.ts': { status: 'passed', trace: { reads: [{ t: 'a', p: 'tests/fixtures/maybe.txt' }, { t: 'd', p: 'tests/fixtures', h: 'stale' }], dats: [], flags: [] } },
    }) });
    // the recorded listing hash is deliberately wrong: the very first verification must already fail
    expect((await r.plan()).tests['tests/verify-a.ts'].why).toContain('listing changed');
  });

  it('MUTATION a vitest snapshot file (read by vitest itself, invisible to the tracer) is part of the key', async () => {
    const r = mkRepo();
    r.write('tests/__snapshots__/verify-a.ts.snap', 'snap-v1\n');
    r.commit('snapshot');
    await warm(r);
    expect((await r.plan()).counts.hits).toBe(2);
    r.write('tests/__snapshots__/verify-a.ts.snap', 'snap-v2\n');
    r.commit('change snapshot');
    const p = await r.plan();
    expect(p.tests['tests/verify-a.ts'].st).toBe('miss');
    expect(p.tests['tests/verify-b.ts'].st).toBe('hit');
  });

  it('MUTATION lockfile: everything reruns', async () => {
    const r = mkRepo();
    await warm(r);
    r.write('package-lock.json', '{"lockfileVersion":3,"x":1}\n');
    r.commit('bump the lockfile');
    const p = await r.plan();
    expect(p.counts).toMatchObject({ hits: 0, miss: 2 });
  });

  it('MUTATION a package.json, a tsconfig or the Node major invalidates everything', async () => {
    const r = mkRepo();
    await warm(r);
    expect((await r.plan(['tests/verify-'], { nodeMajor: 24 })).counts.hits).toBe(0);
    r.write('tsconfig.json', '{"compilerOptions":{"strict":false,"paths":{"@t/lib":["./services/t/src/lib.ts"]}}}\n');
    r.commit('tsconfig');
    expect((await r.plan()).counts.hits).toBe(0);
  });

  it('MUTATION a failing test is never cached, neither is a file with a skipped test, nor one with no trace', async () => {
    const r = mkRepo();
    const p = await r.plan();
    const sum = recordResults({ repo: r.dir, plan: p, env: r.env, results: results(p, {
      'tests/verify-a.ts': { status: 'failed', trace: traceOf(r.dir, []) },
      'tests/verify-b.ts': { status: 'notpassed', trace: traceOf(r.dir, []) },
    }) });
    expect(sum.recorded).toBe(0);
    expect((await r.plan()).counts.hits).toBe(0);
    const p2 = await r.plan();
    recordResults({ repo: r.dir, plan: p2, env: r.env, results: results(p2, { 'tests/verify-a.ts': { status: 'passed', trace: null } }) });
    expect((await r.plan()).counts.hits).toBe(0);
  });

  it('a flagged trace (spawn, env, write-in-repo, ...) is recorded as uncacheable and always runs', async () => {
    const r = mkRepo();
    const p = await r.plan();
    const sum = recordResults({ repo: r.dir, plan: p, env: r.env, results: results(p, {
      'tests/verify-a.ts': { status: 'passed', trace: traceOf(r.dir, [], ['spawn']) },
      'tests/verify-b.ts': { status: 'passed', trace: traceOf(r.dir, []) },
    }) });
    expect(sum).toMatchObject({ recorded: 1, uncacheable: 1 });
    const again = await r.plan();
    expect(again.tests['tests/verify-a.ts']).toMatchObject({ st: 'uncacheable' });
    expect(again.tests['tests/verify-a.ts'].why).toContain('spawn');
    expect(again.tests['tests/verify-b.ts'].st).toBe('hit');
    expect(again.skip).toEqual(['tests/verify-b.ts']);
  });

  it('MUTATION corrupted store: truncated, garbled or hand-edited entries and a store that is a file all mean run everything', async () => {
    const r = mkRepo();
    await warm(r);
    const entries: string[] = [];
    const walk = (d: string) => { for (const f of fs.readdirSync(d)) { const full = path.join(d, f); if (fs.statSync(full).isDirectory()) walk(full); else entries.push(full); } };
    walk(path.join(cacheRoot(r.dir, r.env), 'vt'));
    expect(entries.length).toBe(2);
    fs.writeFileSync(entries[0], fs.readFileSync(entries[0], 'utf8').slice(0, 40)); // truncated
    const raw = JSON.parse(fs.readFileSync(entries[1], 'utf8'));
    raw.body = raw.body.replace('"reads":[', '"reads":[{"t":"a","p":"zzz"},'); // edited without fixing the checksum
    fs.writeFileSync(entries[1], JSON.stringify(raw));
    expect((await r.plan()).counts).toMatchObject({ hits: 0, miss: 2 });
    fs.rmSync(r.store, { recursive: true, force: true });
    fs.writeFileSync(r.store, 'not a directory'); // the whole store replaced by a file
    expect((await r.plan()).counts.hits).toBe(0);
    fs.rmSync(r.store, { force: true });
    fs.mkdirSync(path.join(r.store, 'vt', 'ab'), { recursive: true });
    fs.writeFileSync(path.join(r.store, 'vt', 'ab', 'x.json'), '\u0000\u0001garbage');
    expect((await r.plan()).counts.hits).toBe(0);
  });

  it('a job that ran another Node major than the plan records nothing', async () => {
    const r = mkRepo();
    const p = await r.plan();
    const sum = recordResults({ repo: r.dir, plan: p, env: r.env, results: results(p, { 'tests/verify-b.ts': { status: 'passed', trace: traceOf(r.dir, []) } }, 20) });
    expect(sum.recorded).toBe(0);
    expect(sum.warn.join(' ')).toContain('Node');
    expect((await r.plan()).counts.hits).toBe(0);
  });

  it('a trace whose reads differ from the commit (an untracked or modified file on the job) is rejected, not stored', async () => {
    const r = mkRepo();
    const p = await r.plan();
    const sum = recordResults({ repo: r.dir, plan: p, env: r.env, results: results(p, {
      'tests/verify-a.ts': { status: 'passed', trace: { reads: [{ t: 'f', p: 'tests/fixtures/data.txt', h: 'deadbeef' }], dats: [], flags: [] } },
    }) });
    expect(sum.rejected.length).toBe(1);
    expect((await r.plan()).counts.hits).toBe(0);
  });

  it('--no-cache ignores a recorded pass (and still records); an option-like filter turns the cache off', async () => {
    const r = mkRepo();
    await warm(r);
    const nc = await r.plan(['tests/verify-'], { noCache: true });
    expect(nc.counts.hits).toBe(0);
    expect(nc.skip).toEqual([]);
    expect(nc.tests['tests/verify-a.ts'].key).toBeTruthy(); // keys are kept so the run can record
    const opt = await r.plan(['tests/verify-', '-t', 'something']);
    expect(opt.skip).toEqual([]);
    expect(opt.warn.join(' ')).toContain('options');
  });

  it('an unresolvable import, a declared uncacheable file and a risky construct are uncacheable', async () => {
    const r = mkRepo();
    r.write('tests/verify-c.ts', "import './missing-file.ts';\n");
    r.write('tests/verify-d.ts', "const mods = import.meta.glob('./x/*.ts');\nexport {};\n");
    r.write('tests/verify-e.ts', "import { other } from '../services/t/src/other.ts';\nexport const e = other;\n");
    r.write('tools/gate-cache/declared-inputs.json', JSON.stringify({ tests: { 'tests/verify-e.ts': { uncacheable: true, why: 'reads the moon' } } }));
    // the shape of tests/verify-bug-invented-portal-burst-and-spell-effects.ts: a module that must stay deleted, named by a concatenation
    r.write('tests/verify-h.ts', "import { expect, test } from 'vitest';\ntest('h', async () => { await expect(import('../services/t/src/' + 'PortalEffect.js')).rejects.toThrow(); });\n");
    r.write('tests/verify-i.ts', "import { test } from 'vitest';\nconst n = 'other';\ntest('i', async () => { await import(`../services/t/src/${n}.ts`); await import(n); });\n");
    r.write('tests/verify-j.ts', "import { test } from 'vitest';\ntest('j', async () => { await import('../services/t/src/other.ts'); await import('../services/t/src/other.ts', { with: {} }); });\n");
    r.commit('more tests');
    const p = await r.plan();
    expect(p.tests['tests/verify-h.ts'].st).toBe('uncacheable');
    expect(p.tests['tests/verify-h.ts'].why).toContain('computed-dynamic-import');
    expect(p.tests['tests/verify-i.ts'].why).toContain('computed-dynamic-import');
    expect(p.tests['tests/verify-j.ts'].st).toBe('miss'); // positive control: plain literal dynamic imports stay cacheable
    expect(p.tests['tests/verify-c.ts'].st).toBe('uncacheable');
    expect(p.tests['tests/verify-c.ts'].why).toContain('unresolved-import');
    expect(p.tests['tests/verify-d.ts'].why).toContain('glob-import');
    expect(p.tests['tests/verify-e.ts'].why).toContain('reads the moon');
  });

  it('vi.importActual / vi.mock literals count as imports, a computed importActual is uncacheable', async () => {
    const r = mkRepo();
    r.write('tests/verify-f.ts', "import { vi } from 'vitest';\nvi.mock('../services/t/src/other.ts', async () => ({ ...(await vi.importActual('../services/t/src/deep/b.ts')) }));\n");
    r.write('tests/verify-g.ts', "import { vi } from 'vitest';\nconst n = 'x';\nawait vi.importActual('../services/t/src/' + n);\n");
    r.commit('mock tests');
    let p = await r.plan();
    expect(p.tests['tests/verify-g.ts'].why).toContain('dynamic-importActual');
    recordResults({ repo: r.dir, plan: p, env: r.env, results: results(p, { 'tests/verify-f.ts': { status: 'passed', trace: traceOf(r.dir, []) } }) });
    expect((await r.plan()).tests['tests/verify-f.ts'].st).toBe('hit');
    r.write('services/t/src/deep/b.ts', 'export const deep = () => 7;\n'); // only reachable through the importActual literal
    r.commit('change what importActual loads');
    p = await r.plan();
    expect(p.tests['tests/verify-f.ts'].st).toBe('miss');
  });

  it('the milestone set: wide leaves the milestone files out, milestone runs only them', async () => {
    const r = mkRepo();
    r.write('tools/gate-cache/sets.json', JSON.stringify({ wide: { filters: ['tests/verify-'] }, milestone: { files: ['tests/verify-b.ts'] } }));
    r.commit('sets');
    const wide = await r.plan([], { set: 'wide' });
    expect(Object.keys(wide.tests)).toEqual(['tests/verify-a.ts']);
    expect(wide.milestoneExcluded).toEqual(['tests/verify-b.ts']);
    expect(wide.skip).toContain('tests/verify-b.ts');
    const ms = await r.plan([], { set: 'milestone' });
    expect(Object.keys(ms.tests)).toEqual(['tests/verify-b.ts']);
    expect(ms.milestoneExcluded).toEqual([]);
  });

  it('the shipped sets.json: every milestone file exists, and no milestone file is also in the wide filter list by exact name', () => {
    const sets = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tools/gate-cache/sets.json'), 'utf8'));
    // 16: verify-agent-colier-way-round (a whole-dungeon walk on real dats) joined the slow files.
    // 17: verify-agent-leap-advance-dat (walks over two real dungeons' leaps).
    expect(sets.milestone.files.length).toBe(17);
    for (const f of sets.milestone.files) expect(fs.existsSync(path.join(REPO_ROOT, f)), f).toBe(true);
    for (const must of ['verify-bug-dungeon-login-black', 'verify-dreamweave-folder-dat-version', 'verify-stream-shops', 'verify-bug-remote-running-jump-snapback']) {
      expect(sets.milestone.files.some((f: string) => f.includes(must)), must).toBe(true);
    }
    for (const f of sets.wide.filters) expect(sets.milestone.files.includes(f)).toBe(false);
  });
});

describe('run-time read tracer (child process)', () => {
  function runTrace(body: string, env: Record<string, string> = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-trace-'));
    dirs.push(root);
    const scratch = path.join(root, '_scratch');
    fs.mkdirSync(scratch, { recursive: true });
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'tests/fixtures'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tests/fixtures/data.txt'), 'hello\n');
    fs.writeFileSync(path.join(repo, 'tests/fixtures/other.txt'), 'other\n');
    const script = path.join(root, 'child.mjs');
    const mod = path.join(REPO_ROOT, 'tools/lib/gate-cache-trace.mjs');
    fs.writeFileSync(script, `import fs from 'node:fs';\nimport cp from 'node:child_process';\nimport { startTrace } from ${JSON.stringify(mod)};\n`
      + `const t = startTrace({ root: process.cwd(), datDir: process.env.GC_DAT || null });\n${body}\nconsole.log(JSON.stringify(t.finish('tests/verify-x.ts')));\nt.stop();\n`);
    const out = spawnSync(process.execPath, [script], { cwd: repo, env: { ...process.env, TMPDIR: scratch, ...env }, encoding: 'utf8' });
    expect(out.status, out.stderr).toBe(0);
    return { trace: JSON.parse(out.stdout.trim().split('\n').pop()!), repo };
  }

  it('records a file read (git blob id), an absent probe and a directory listing; leaves a clean trace', () => {
    const { trace } = runTrace("fs.readFileSync('tests/fixtures/data.txt'); fs.existsSync('tests/fixtures/nope.txt'); fs.readdirSync('tests/fixtures');");
    expect(trace.flags).toEqual([]);
    const f = trace.reads.find((x: { p: string }) => x.p === 'tests/fixtures/data.txt');
    expect(f).toMatchObject({ t: 'f', h: blobSha(Buffer.from('hello\n')) });
    expect(trace.reads.find((x: { p: string }) => x.p === 'tests/fixtures/nope.txt')).toMatchObject({ t: 'a' });
    expect(trace.reads.find((x: { p: string }) => x.p === 'tests/fixtures')).toMatchObject({ t: 'd' });
  });

  it('flags child processes, repo writes, recursive directory scans, unknown env vars and outside reads', () => {
    expect(runTrace("cp.spawnSync('true');").trace.flags).toContain('spawn');
    expect(runTrace("fs.writeFileSync('generated.txt', 'x');").trace.flags).toContain('write-in-repo');
    expect(runTrace("fs.readdirSync('.', { recursive: true });").trace.flags).toContain('recursive-readdir');
    expect(runTrace("void process.env.ACJS_SOME_NEW_SWITCH;").trace.flags).toContain('env:ACJS_SOME_NEW_SWITCH');
    // the gate is inverted: any name outside the inert allowlist flags the file, prefixed or not
    expect(runTrace("void process.env.BRIDGE_ERA_PROBE;").trace.flags).toContain('env:BRIDGE_ERA_PROBE');
    expect(runTrace("void process.env.UB_MAP_SOMETHING; void process.env.JUDDER_REPORT;").trace.flags).toEqual(expect.arrayContaining(['env:UB_MAP_SOMETHING', 'env:JUDDER_REPORT']));
    expect(runTrace("void process.env.FORCE_COLOR; void process.env.TZ; void process.env.CI;").trace.flags).toEqual([]);
    // VITE_ is not allowed wholesale: the project's own switches flag, the names Vite itself reads do not
    expect(runTrace("void process.env.VITE_ACJS_EDITION; void process.env.VITE_ACJS_URL_OVERRIDES;").trace.flags).toEqual(expect.arrayContaining(['env:VITE_ACJS_EDITION', 'env:VITE_ACJS_URL_OVERRIDES']));
    expect(runTrace("void process.env.VITE_USER_NODE_ENV; void process.env.VITE_DEBUG_FILTER;").trace.flags).toEqual([]);
    expect(runTrace("void process.env.HOME; void process.env.ACJS_DAT_DIR;").trace.flags).toEqual([]);
    expect(runTrace("fs.writeFileSync('../outside.txt', 'x'); fs.readFileSync('../outside.txt');").trace.flags.some((f: string) => f.startsWith('external:'))).toBe(true);
  });

  it('the process.env proxy passes assignment, deletion, defineProperty and enumeration straight to the real environment', () => {
    const { trace } = runTrace(`process.env.GC_PROBE = '1'; if (process.env.GC_PROBE !== '1') throw new Error('set lost');
      delete process.env.GC_PROBE; if ('GC_PROBE' in process.env) throw new Error('delete lost');
      Object.defineProperty(process.env, 'GC_PROBE2', { value: 'x', configurable: true, writable: true, enumerable: true });
      if (!Object.keys(process.env).includes('GC_PROBE2')) throw new Error('enumeration lost');
      if (cp.execSync === undefined) throw new Error('x');`);
    expect(trace.flags.filter((f: string) => !f.startsWith('env:GC_PROBE'))).toEqual([]); // GC_PROBE* are unclassified names, so they flag; nothing else may
  });

  it('stamps a client dat read instead of flagging it, and a write to the temp dir is not a repo write', () => {
    const datDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-dat-'));
    dirs.push(datDir);
    fs.writeFileSync(path.join(datDir, 'client_portal.dat'), Buffer.alloc(200000, 7));
    const { trace } = runTrace(`fs.readFileSync(${JSON.stringify(path.join(datDir, 'client_portal.dat'))}); fs.writeFileSync(process.env.TMPDIR + '/scratch.txt', 'x');`, { GC_DAT: datDir });
    expect(trace.flags).toEqual([]);
    expect(trace.dats).toHaveLength(1);
    expect(trace.dats[0]).toMatchObject({ p: 'client_portal.dat', size: 200000 });
  });

  it('the env allowlist keeps ordinary variables cache-neutral', () => {
    expect(envAllowed('ACJS_DAT_DIR')).toBe(true);
    expect(envAllowed('VITEST_WORKER_ID')).toBe(true);
    expect(envAllowed('PERF_ACCOUNT')).toBe(false);
    expect(envAllowed('BRIDGE_ERA_PROBE')).toBe(false);
    expect(envFlagged('BRIDGE_ERA_PROBE')).toBe(true);
    expect(envFlagged('UB_MAP_X')).toBe(true);
    expect(envFlagged('TZ')).toBe(false);
  });

  it('RATCHET env names: every process.env name that tests/ reads is either inert (ENV_ALLOW) or a classified switch (tools/gate-cache/env-switches.json)', () => {
    const switches = new Set<string>(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tools/gate-cache/env-switches.json'), 'utf8')).names);
    const unclassified = new Set<string>();
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules') walk(f); continue; }
        if (!/\.(ts|tsx|mts|js|mjs)$/.test(e.name)) continue;
        const t = fs.readFileSync(f, 'utf8');
        for (const m of t.matchAll(/process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g)) if (!envAllowed(m[1]) && !switches.has(m[1])) unclassified.add(m[1]);
        for (const m of t.matchAll(/process\.env\[\s*['"`]([A-Za-z_][A-Za-z0-9_]*)['"`]\s*\]/g)) if (!envAllowed(m[1]) && !switches.has(m[1])) unclassified.add(m[1]);
      }
    };
    walk(path.join(REPO_ROOT, 'tests'));
    expect([...unclassified].sort(), 'add each new name to tools/gate-cache/env-switches.json (a behaviour switch: tests reading it never cache) or to ENV_ALLOW (it changes nothing)').toEqual([]);
    for (const n of switches) expect(envAllowed(n), `${n} is listed as a switch but ENV_ALLOW calls it inert`).toBe(false);
  });

  it('MUTATION fs.glob / fs.globSync (invisible to readdir) make the file uncacheable', () => {
    const { trace } = runTrace("if (typeof fs.globSync !== 'function') throw new Error('this Node has no fs.globSync'); fs.globSync('tests/fixtures/*.txt');");
    expect(trace.flags).toContain('recursive-readdir');
  });
});

describe('tsc input stamp', () => {
  it('an unchanged tree hits, a one-character change in any TypeScript input misses, a non-TypeScript change still hits', () => {
    const r = mkRepo();
    const k0 = tscKey(r.dir, 'HEAD');
    expect(tscCacheHit(r.dir, k0, r.env)).toBe(false);
    tscCacheRecord(r.dir, k0, git(r.dir, 'rev-parse', 'HEAD'), r.env);
    expect(tscCacheHit(r.dir, k0, r.env)).toBe(true);
    r.write('docs/notes.md', 'edited\n');
    r.commit('docs');
    expect(tscKey(r.dir, 'HEAD')).toBe(k0);
    r.write('services/t/src/other.ts', 'export const other = 3;\n'); // one character
    r.commit('one char');
    const k1 = tscKey(r.dir, 'HEAD');
    expect(k1).not.toBe(k0);
    expect(tscCacheHit(r.dir, k1, r.env)).toBe(false);
  });

  it('a tsconfig, package.json or lockfile change misses; a json file imported by a TS file misses, an unreferenced json does not', () => {
    const r = mkRepo();
    r.write('services/t/src/data.json', '{"a":1}\n');
    r.write('services/t/src/unused.json', '{"b":1}\n');
    r.write('services/t/src/uses.ts', "import data from './data.json';\nexport const d = data;\n");
    r.commit('json');
    const base = tscKey(r.dir, 'HEAD');
    for (const [file, text] of [['tsconfig.json', '{"compilerOptions":{"strict":false}}\n'], ['package-lock.json', '{"lockfileVersion":3,"y":2}\n'], ['package.json', '{"name":"t2"}\n'], ['services/t/src/data.json', '{"a":2}\n']] as const) {
      const keep = fs.readFileSync(path.join(r.dir, file), 'utf8');
      r.write(file, text);
      r.commit(`mut ${file}`);
      expect(tscKey(r.dir, 'HEAD'), file).not.toBe(base);
      r.write(file, keep);
      r.commit(`restore ${file}`);
      expect(tscKey(r.dir, 'HEAD'), `restored ${file}`).toBe(base);
    }
    r.write('services/t/src/unused.json', '{"b":2}\n');
    r.commit('unreferenced json');
    expect(tscKey(r.dir, 'HEAD')).toBe(base);
  });
});

describe('shell wiring (fake sim)', () => {
  function fakeSim(dir: string, log: string, body = 'exit 0') {
    const f = path.join(dir, 'fakesim');
    fs.writeFileSync(f, `#!/bin/bash\nprintf '%s\\n' "$@" > ${JSON.stringify(log)}.$$\nprintf 'ARGS\\n' >> ${JSON.stringify(log)}\ncat ${JSON.stringify(log)}.$$ >> ${JSON.stringify(log)}\nrm -f ${JSON.stringify(log)}.$$\n${body}\n`, { mode: 0o755 });
    return f;
  }

  it('sim-tsc.sh: a recorded pass for identical inputs records the stamp without calling sim; --no-cache calls sim', () => {
    const r = mkRepo();
    const sha = git(r.dir, 'rev-parse', 'HEAD');
    tscCacheRecord(r.dir, tscKey(r.dir, sha), sha, r.env);
    const log = path.join(r.dir, 'sim.log');
    const sim = fakeSim(r.dir, log, 'exit 9');
    const tool = path.join(REPO_ROOT, 'tools/sim-tsc.sh');
    // the script sources tools/lib next to itself and runs in the repo under test
    const run = (...args: string[]) => spawnSync('bash', [tool, ...args], { cwd: r.dir, env: { ...GIT_ENV, ...r.env, SIM_TSC_BIN: sim }, encoding: 'utf8' });
    const hit = run(sha);
    expect(hit.status, hit.stdout + hit.stderr).toBe(0);
    expect(hit.stdout).toContain('CACHE HIT');
    expect(fs.existsSync(log)).toBe(false);
    expect(fs.readdirSync(path.join(r.dir, '.git/acjs-gate/tsc')).length).toBe(1); // the pre-push stamp for this tree
    // a different tree with the same TypeScript inputs: no job, stamp for the new tree
    r.write('docs/notes.md', 'x\n');
    const sha2 = r.commit('docs');
    const hit2 = run(sha2);
    expect(hit2.stdout).toContain('CACHE HIT');
    expect(fs.readdirSync(path.join(r.dir, '.git/acjs-gate/tsc')).length).toBe(2);
    fs.rmSync(path.join(r.dir, '.git/acjs-gate/tsc'), { recursive: true, force: true });
    const cold = run('--no-cache', sha2);
    expect(cold.status).toBe(9);
    expect(fs.existsSync(log)).toBe(true);
    expect(fs.existsSync(path.join(r.dir, '.git/acjs-gate/tsc'))).toBe(false); // the fake sim failed: nothing stamped
  });

  it('gate-vitest.sh: submits one job with the tracer, the commit source and the pull; --no-cache sends no skip list; --submit stops after queueing', () => {
    const r = mkRepo();
    for (const f of ['tools/gate-vitest.sh', 'tools/gate-cache.mjs', 'tools/lib/gate-cache.mjs', 'tools/lib/gate-cache-closure.mjs', 'tools/lib/gate-cache-trace.mjs']) {
      fs.mkdirSync(path.dirname(path.join(r.dir, f)), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, f), path.join(r.dir, f));
    }
    const head = r.commit('tools');
    const log = path.join(r.dir, 'submit.args');
    const sim = path.join(r.dir, 'fakesim');
    fs.writeFileSync(sim, `#!/bin/bash\ncase "$1" in\n  submit) printf '%s\\n' "$@" > ${JSON.stringify(log)}; echo JOBFAKE ;;\n  wait) exit 0 ;;\n  artifacts) echo "no artifacts" ;;\nesac\n`, { mode: 0o755 });
    const env = { ...GIT_ENV, ...r.env, SIM_VT_BIN: sim, ACJS_GATE_ESBUILD_FROM: REPO_ROOT };
    const run = (...a: string[]) => spawnSync('bash', [path.join(r.dir, 'tools/gate-vitest.sh'), ...a], { cwd: r.dir, env, encoding: 'utf8' });
    const out = run('--rev', head, '--no-cache', '--label', 'gc-test', '--', 'tests/verify-a.ts');
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(out.stdout).toContain('JOB JOBFAKE');
    expect(out.stdout).toContain('CACHE hits=0');
    const args = fs.readFileSync(log, 'utf8');
    expect(args).toContain(`commit:${head}`);
    expect(args).toContain('.gate-cache-out/results.json');
    expect(args).toContain('--cache-trace');
    expect(args).toContain('tests/verify-a.ts');
    expect(args).not.toContain('--cache-skip-gz');
    const sub = run('--rev', head, '--submit', '--', 'tests/verify-a.ts');
    expect(sub.status, sub.stdout + sub.stderr).toBe(0);
    expect(sub.stdout).toContain('JOB JOBFAKE');
    expect(sub.stdout).not.toContain('CACHE hits'); // --submit does not wait or record
    expect(run('--bogus').status).toBe(2);
  });

  it('lsTree names blobs the way the tracer hashes them', () => {
    const r = mkRepo();
    expect(lsTree(r.dir, 'HEAD').get('tests/fixtures/data.txt')).toBe(blobSha(Buffer.from('fixture-v1\n')));
  });
});

describe('gate-vitest.sh exit status (fake sim that runs the submitted job)', () => {
  /** A fixture clone with the real tool files, a stub tools/sim-vitest.sh (exit $STUB_VT_RC) and a fake sim whose `submit` RUNS the job command and whose `wait` exits with the job's status. */
  function gvFixture(spaced: boolean) {
    const r = mkRepo(spaced);
    for (const f of ['tools/gate-vitest.sh', 'tools/gate-cache.mjs', 'tools/lib/gate-cache.mjs', 'tools/lib/gate-cache-closure.mjs', 'tools/lib/gate-cache-trace.mjs']) {
      fs.mkdirSync(path.dirname(path.join(r.dir, f)), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, f), path.join(r.dir, f));
    }
    r.write('tools/sim-vitest.sh', '#!/bin/bash\necho "STUB sim-vitest ran"\nexit "${STUB_VT_RC:-0}"\n');
    const head = r.commit('tools');
    const sim = path.join(r.dir, 'fakesim');
    fs.writeFileSync(sim, [
      '#!/bin/bash',
      'case "$1" in',
      '  submit) shift; : > "$0.flags"; while [ "$1" != "--" ]; do echo "$1" >> "$0.flags"; shift; done; shift; "$@" > "$0.job" 2>&1; echo $? > "$0.rc"; echo JOBFAKE ;;',
      '  wait) exit "$(cat "$0.rc")" ;;',
      '  artifacts) echo "no artifacts" ;;',
      'esac', ''].join('\n'), { mode: 0o755 });
    const run = (args: string[], stubRc = 0) => {
      const out = spawnSync('bash', [path.join(r.dir, 'tools/gate-vitest.sh'), '--rev', head, ...args, '--', 'tests/verify-a.ts'], {
        cwd: r.dir, encoding: 'utf8',
        env: { ...GIT_ENV, ...r.env, SIM_VT_BIN: sim, ACJS_GATE_ESBUILD_FROM: REPO_ROOT, STUB_VT_RC: String(stubRc) },
      });
      const job = fs.existsSync(`${sim}.job`) ? fs.readFileSync(`${sim}.job`, 'utf8') : '';
      const flags = fs.existsSync(`${sim}.flags`) ? fs.readFileSync(`${sim}.flags`, 'utf8').trim().split('\n') : [];
      return { status: out.status, out: out.stdout + out.stderr, job, flags };
    };
    return { run };
  }

  it('MUTATION a failing --pre fails the job even when vitest passes (and set -e makes the first failing command count); a passing --pre does not', () => {
    const { run } = gvFixture(false);
    let r = run(['--pre', 'exit 7']);
    expect(r.job).toContain('PRE_EXIT=7');
    expect(r.job).toContain('STUB sim-vitest ran'); // vitest still runs, so its passes can be recorded
    expect(r.status, r.out).toBe(7);
    r = run(['--pre', 'false; true']);
    expect(r.status, r.out).not.toBe(0);
    r = run(['--pre', 'true; echo ok']);
    expect(r.job).toContain('PRE_EXIT=0');
    expect(r.status, r.out).toBe(0);
    r = run([]);
    expect(r.status, r.out).toBe(0);
  });

  it('the job status is vitest\'s when --pre passed, and gate-vitest.sh exits with the status of `sim wait`', () => {
    const { run } = gvFixture(false);
    const r = run(['--pre', 'true'], 3);
    expect(r.job).toContain('VT_EXIT=3');
    expect(r.status, r.out).toBe(3);
    expect(run([], 5).status).toBe(5);
  });

  it('keeps the job off the GitHub machine, which has no client dats, with and without the cache', () => {
    const { run } = gvFixture(false);
    expect(run([]).flags).toContain('--no-offload');
    expect(run(['--no-cache']).flags).toContain('--no-offload');
  });

  it('MUTATION a checkout path with a space still works (the planner and the sim binary are quoted)', () => {
    const { run } = gvFixture(true);
    const r = run(['--pre', 'exit 4']);
    expect(r.out).toContain('CACHE plan');
    expect(r.status, r.out).toBe(4);
    expect(run([]).status).toBe(0);
  });
});

describe('job-finish.mjs and the unhandled-error reporter', () => {
  const JOB_FINISH = path.join(REPO_ROOT, 'tools/gate-cache/job-finish.mjs');
  function finish(files: Record<string, string[]>, rc: number | null, unhandled: number | null) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-jf-'));
    dirs.push(root);
    const tests = Object.entries(files).map(([rel, statuses]) => ({
      name: path.join(root, rel), status: statuses.every((x) => x === 'passed') ? 'passed' : 'failed',
      assertionResults: statuses.map((x) => ({ status: x })),
    }));
    fs.writeFileSync(path.join(root, 'vitest.json'), JSON.stringify({ testResults: tests }));
    fs.mkdirSync(path.join(root, 'trace'), { recursive: true });
    for (const rel of Object.keys(files)) fs.writeFileSync(path.join(root, 'trace', `${sha1Hex(rel)}.json`), JSON.stringify({ reads: [], dats: [], flags: [] }));
    if (unhandled !== null) fs.writeFileSync(path.join(root, 'unhandled.json'), JSON.stringify({ count: unhandled }));
    const out = spawnSync(process.execPath, [JOB_FINISH, path.join(root, 'vitest.json'), path.join(root, 'trace'), path.join(root, 'results.json'), String(rc ?? ''), path.join(root, 'unhandled.json')], { cwd: root, encoding: 'utf8' });
    expect(out.status, out.stderr).toBe(0);
    return JSON.parse(fs.readFileSync(path.join(root, 'results.json'), 'utf8'));
  }
  const sha1Hex = (x: string) => createHash('sha1').update(x).digest('hex');

  it('positive control: a clean run (exit 0, no unhandled errors) reports its passes with their traces', () => {
    const res = finish({ 'tests/verify-a.ts': ['passed'] }, 0, 0);
    expect(res.tainted).toBeUndefined();
    expect(res.files['tests/verify-a.ts']).toMatchObject({ status: 'passed' });
    expect(res.files['tests/verify-a.ts'].trace).not.toBeNull();
  });

  it('MUTATION unhandled errors taint the job: every file reads not-passed and carries no trace (vitest\'s JSON still says passed)', () => {
    const res = finish({ 'tests/verify-a.ts': ['passed'], 'tests/verify-b.ts': ['passed'] }, 1, 2);
    expect(res.tainted).toContain('unhandled');
    for (const f of Object.values(res.files) as Array<{ status: string; trace: unknown }>) { expect(f.status).toBe('notpassed'); expect(f.trace).toBeNull(); }
  });

  it('MUTATION a non-zero exit with no failed file taints the job; a non-zero exit explained by a failed file does not', () => {
    const tainted = finish({ 'tests/verify-a.ts': ['passed'] }, 1, 0);
    expect(tainted.tainted).toContain('exited 1');
    expect(tainted.files['tests/verify-a.ts'].status).toBe('notpassed');
    const ok = finish({ 'tests/verify-a.ts': ['passed'], 'tests/verify-b.ts': ['passed', 'failed'] }, 1, 0);
    expect(ok.tainted).toBeUndefined();
    expect(ok.files['tests/verify-a.ts'].status).toBe('passed');
    expect(ok.files['tests/verify-b.ts'].status).toBe('failed');
  });

  it('MUTATION a missing unhandled-error count (reporter did not run) or exit code taints the job', () => {
    expect(finish({ 'tests/verify-a.ts': ['passed'] }, 0, null).tainted).toContain('no unhandled-error count');
    expect(finish({ 'tests/verify-a.ts': ['passed'] }, null, 0).tainted).toContain('no vitest exit code');
  });

  it('a tainted results.json records nothing', async () => {
    const r = mkRepo();
    const p = await r.plan();
    const res = { ...results(p, { 'tests/verify-a.ts': { status: 'passed', trace: traceOf(r.dir, []) } }), tainted: 'unit test' };
    const sum = recordResults({ repo: r.dir, plan: p, env: r.env, results: res });
    expect(sum.recorded).toBe(0);
    expect(sum.warn.join(' ')).toContain('tainted');
    expect((await r.plan()).counts.hits).toBe(0);
  });

  it('the reporter writes the number of unhandled errors it is given', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-rep-')), 'sub', 'unhandled.json');
    dirs.push(path.dirname(path.dirname(f)));
    const saved = process.env.ACJS_GATE_UNHANDLED_FILE;
    process.env.ACJS_GATE_UNHANDLED_FILE = f;
    try {
      new UnhandledReporter().onTestRunEnd([], [new Error('a'), new Error('b')]);
      expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ count: 2 });
      new UnhandledReporter().onTestRunEnd([], []);
      expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ count: 0 });
    } finally { if (saved === undefined) delete process.env.ACJS_GATE_UNHANDLED_FILE; else process.env.ACJS_GATE_UNHANDLED_FILE = saved; }
  });
});

describe('store hygiene, entry age and the milestone report', () => {
  it('MUTATION pruning leaves another process\'s in-flight temp file alone (and still removes garbage)', async () => {
    const r = mkRepo();
    await warm(r);
    const sub = fs.readdirSync(path.join(r.store, 'vt'))[0];
    const tmp = path.join(r.store, 'vt', sub, 'x.json.123.abc.tmp');
    const junk = path.join(r.store, 'vt', sub, 'garbage.json');
    fs.writeFileSync(tmp, 'half written');
    fs.writeFileSync(junk, 'not json');
    pruneStore(r.store);
    expect(fs.existsSync(tmp)).toBe(true);
    expect(fs.existsSync(junk)).toBe(false);
  });

  it('MUTATION one entry that cannot be stored does not drop the others (the failure is a warning)', async () => {
    const r = mkRepo();
    let p = await r.plan();
    for (let i = 0; i < 20 && p.tests['tests/verify-a.ts'].key!.slice(0, 2) === p.tests['tests/verify-b.ts'].key!.slice(0, 2); i++) { r.write('tests/verify-b.ts', `// ${i}\nimport { other } from '../services/t/src/other.ts';\nimport { test, expect } from 'vitest';\ntest('b', () => expect(other).toBe(2));\n`); r.commit(`b ${i}`); p = await r.plan(); }
    expect(p.tests['tests/verify-a.ts'].key!.slice(0, 2)).not.toBe(p.tests['tests/verify-b.ts'].key!.slice(0, 2));
    fs.mkdirSync(path.join(r.store, 'vt'), { recursive: true });
    fs.writeFileSync(path.join(r.store, 'vt', p.tests['tests/verify-a.ts'].key!.slice(0, 2)), 'a file where the shard directory should be');
    const sum = recordResults({ repo: r.dir, plan: p, env: r.env, results: results(p, {
      'tests/verify-a.ts': { status: 'passed', trace: traceOf(r.dir, []) },
      'tests/verify-b.ts': { status: 'passed', trace: traceOf(r.dir, []) },
    }) });
    expect(sum.recorded).toBe(1);
    expect(sum.warn.join(' ')).toContain('could not store');
    expect((await r.plan()).tests['tests/verify-b.ts'].st).toBe('hit');
  });

  it('MUTATION an entry older than 7 days is a miss ("stale entry"); ACJS_GATE_MAX_AGE_DAYS widens it', async () => {
    const r = mkRepo();
    const { p } = await warm(r);
    for (const rel of ['tests/verify-a.ts', 'tests/verify-b.ts']) {
      const e = readEntry(r.store, p.tests[rel].key!);
      writeEntry(r.store, { ...e, at: new Date(Date.now() - 10 * 86400000).toISOString() });
    }
    const old = await r.plan();
    expect(old.counts).toMatchObject({ hits: 0, stale: 2 });
    expect(old.tests['tests/verify-a.ts']).toMatchObject({ st: 'miss', why: 'stale entry' });
    const wide = await r.plan(['tests/verify-'], { env: { ...r.env, ACJS_GATE_MAX_AGE_DAYS: '30' } });
    expect(wide.counts).toMatchObject({ hits: 2, stale: 0 });
  });

  it('MUTATION the wide plan reports how many milestone files have no recorded pass for their current key', async () => {
    const r = mkRepo();
    r.write('tools/gate-cache/sets.json', JSON.stringify({ wide: { filters: ['tests/verify-'] }, milestone: { files: ['tests/verify-b.ts'] } }));
    r.commit('sets');
    let wide = await r.plan([], { set: 'wide' });
    expect(wide.milestone).toEqual({ total: 1, stale: ['tests/verify-b.ts'] });
    const ms = await r.plan([], { set: 'milestone' });
    recordResults({ repo: r.dir, plan: ms, env: r.env, results: results(ms, { 'tests/verify-b.ts': { status: 'passed', trace: traceOf(r.dir, []) } }) });
    wide = await r.plan([], { set: 'wide' });
    expect(wide.milestone).toEqual({ total: 1, stale: [] });
    r.write('services/t/src/other.ts', 'export const other = 3;\n'); // an input of the milestone file changes
    r.commit('change what the milestone file imports');
    wide = await r.plan([], { set: 'wide' });
    expect(wide.milestone).toEqual({ total: 1, stale: ['tests/verify-b.ts'] });
    expect(Object.keys(wide.tests)).toEqual(['tests/verify-a.ts']); // the report does not put it back into the run
  });

  it('the cell-geometry split: the hermetic synthetic half is a separate wide file, only the real-dat half is a milestone file', () => {
    const sets = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tools/gate-cache/sets.json'), 'utf8'));
    const synth = 'tests/verify-world-geom-cellgeom-synthetic.ts';
    expect(fs.existsSync(path.join(REPO_ROOT, synth))).toBe(true);
    expect(sets.milestone.files).not.toContain(synth);
    expect(sets.milestone.files).toContain('tests/verify-world-geom-cellgeom.ts');
    expect(sets.wide.filters.some((f: string) => synth.startsWith(f))).toBe(true);
  });
});

describe('job environment pins and CLI entry through a symlink', () => {
  it('MUTATION cache mode pins TZ, LANG and LC_ALL and unsets CI whatever the machine had', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-pin-'));
    dirs.push(d);
    fs.mkdirSync(path.join(d, 'tools'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'tools/sim-vitest.sh'), path.join(d, 'tools/sim-vitest.sh'));
    fs.mkdirSync(path.join(d, 'node_modules/.bin'), { recursive: true });
    fs.writeFileSync(path.join(d, 'node_modules/.bin/vitest'), '#!/bin/bash\n', { mode: 0o755 });
    fs.mkdirSync(path.join(d, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(d, 'bin/npx'), '#!/bin/bash\necho "PIN TZ=$TZ LANG=$LANG LC_ALL=$LC_ALL CI=${CI-unset}"\nexit 0\n', { mode: 0o755 });
    fs.mkdirSync(path.join(d, 'dats'), { recursive: true });
    fs.writeFileSync(path.join(d, 'dats/client_portal.dat'), 'x');
    const out = spawnSync('bash', [path.join(d, 'tools/sim-vitest.sh'), '--cache-trace', '--', 'tests/verify-x.ts'], {
      cwd: d, encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(d, 'bin')}:${process.env.PATH}`, CI: '1', TZ: 'America/Los_Angeles', LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', ACJS_DAT_DIR: path.join(d, 'dats') },
    });
    expect(out.stdout + out.stderr).toContain('PIN TZ=UTC LANG=C.UTF-8 LC_ALL=C.UTF-8 CI=unset');
  });

  it('--tsc gives node a larger heap than its default, and keeps a size the caller set', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-heap-'));
    dirs.push(d);
    for (const f of ['tools', 'node_modules/.bin', 'bin']) fs.mkdirSync(path.join(d, f), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'tools/sim-vitest.sh'), path.join(d, 'tools/sim-vitest.sh'));
    fs.writeFileSync(path.join(d, 'node_modules/.bin/vitest'), '#!/bin/bash\n', { mode: 0o755 });
    fs.writeFileSync(path.join(d, 'bin/npx'), '#!/bin/bash\necho "NPX $* [$NODE_OPTIONS]"\nexit 3\n', { mode: 0o755 });
    const run = (opts: string | undefined, heap?: string): string => {
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${path.join(d, 'bin')}:${process.env.PATH}`, NODE_OPTIONS: opts, SIM_TSC_HEAP_MB: heap };
      const out = spawnSync('bash', [path.join(d, 'tools/sim-vitest.sh'), '--tsc', '--pretty', 'false'], { cwd: d, encoding: 'utf8', env });
      expect(out.status, out.stderr).toBe(3);
      return out.stdout;
    };
    expect(run(undefined)).toContain('NPX tsc -p . --noEmit --pretty false [--max-old-space-size=6144]');
    expect(run('--no-warnings')).toContain('[--no-warnings --max-old-space-size=6144]');
    expect(run('--max-old-space-size=3072')).toContain('[--max-old-space-size=3072]');
    expect(run('--max_old_space_size=3072')).toContain('[--max_old_space_size=3072]');
    expect(run(undefined, '8192')).toContain('[--max-old-space-size=8192]');
  });

  it('MUTATION the CLI runs when its checkout is reached through a symlink (and through a path with a space)', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gate cli-'));
    dirs.push(base);
    const real = path.join(base, 'real');
    fs.mkdirSync(path.join(real, 'tools/lib'), { recursive: true });
    for (const f of ['tools/gate-cache.mjs', 'tools/lib/gate-cache.mjs', 'tools/lib/gate-cache-closure.mjs']) fs.copyFileSync(path.join(REPO_ROOT, f), path.join(real, f));
    const link = path.join(base, 'link');
    fs.symlinkSync(real, link);
    const store = path.join(base, 'store');
    for (const root of [real, link]) {
      const out = spawnSync(process.execPath, [path.join(root, 'tools/gate-cache.mjs'), 'stats'], { cwd: base, encoding: 'utf8', env: { ...process.env, ACJS_GATE_CACHE_DIR: store } });
      expect(out.status, out.stderr).toBe(0);
      expect(out.stdout, `via ${root}`).toContain('vitest entries=');
    }
  });
});
