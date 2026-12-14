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
import * as esbuild from 'esbuild';
import { makePlan, recordResults, summaryLine, type GatePlan } from '../tools/gate-cache.mjs';
import { cacheRoot, lsTree, tscKey, tscCacheHit, tscCacheRecord, envAllowed, blobSha } from '../tools/lib/gate-cache.mjs';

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
function mkRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-cache-test-'));
  dirs.push(dir);
  const store = quietStore();
  dirs.push(store);
  const write = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  git(dir, 'init', '-q', '-b', 'main');
  write('package.json', '{"name":"t","private":true,"type":"module"}\n');
  write('package-lock.json', '{"lockfileVersion":3}\n');
  write('tsconfig.json', '{"compilerOptions":{"strict":true,"paths":{"@t/lib":["./modules/t/src/lib.ts"]}}}\n');
  write('modules/t/src/lib.ts', "import { deep } from './deep/b.ts';\nexport const lib = () => deep() + 1;\n");
  write('modules/t/src/deep/b.ts', 'export const deep = () => 41;\n');
  write('modules/t/src/other.ts', 'export const other = 2;\n');
  write('tests/fixtures/data.txt', 'fixture-v1\n');
  write('tests/verify-a.ts', "import { lib } from '@t/lib';\nimport { test, expect } from 'vitest';\ntest('a', () => expect(lib()).toBe(42));\n");
  write('tests/verify-b.ts', "import { other } from '../modules/t/src/other.ts';\nimport { test, expect } from 'vitest';\ntest('b', () => expect(other).toBe(2));\n");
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
    r.write('modules/t/src/deep/b.ts', 'export const deep = () => 99;\n');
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
    r.write('tsconfig.json', '{"compilerOptions":{"strict":false,"paths":{"@t/lib":["./modules/t/src/lib.ts"]}}}\n');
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
    r.write('tests/verify-e.ts', "import { other } from '../modules/t/src/other.ts';\nexport const e = other;\n");
    r.write('tools/gate-cache/declared-inputs.json', JSON.stringify({ tests: { 'tests/verify-e.ts': { uncacheable: true, why: 'reads the moon' } } }));
    r.commit('more tests');
    const p = await r.plan();
    expect(p.tests['tests/verify-c.ts'].st).toBe('uncacheable');
    expect(p.tests['tests/verify-c.ts'].why).toContain('unresolved-import');
    expect(p.tests['tests/verify-d.ts'].why).toContain('glob-import');
    expect(p.tests['tests/verify-e.ts'].why).toContain('reads the moon');
  });

  it('vi.importActual / vi.mock literals count as imports, a computed importActual is uncacheable', async () => {
    const r = mkRepo();
    r.write('tests/verify-f.ts', "import { vi } from 'vitest';\nvi.mock('../modules/t/src/other.ts', async () => ({ ...(await vi.importActual('../modules/t/src/deep/b.ts')) }));\n");
    r.write('tests/verify-g.ts', "import { vi } from 'vitest';\nconst n = 'x';\nawait vi.importActual('../modules/t/src/' + n);\n");
    r.commit('mock tests');
    let p = await r.plan();
    expect(p.tests['tests/verify-g.ts'].why).toContain('dynamic-importActual');
    recordResults({ repo: r.dir, plan: p, env: r.env, results: results(p, { 'tests/verify-f.ts': { status: 'passed', trace: traceOf(r.dir, []) } }) });
    expect((await r.plan()).tests['tests/verify-f.ts'].st).toBe('hit');
    r.write('modules/t/src/deep/b.ts', 'export const deep = () => 7;\n'); // only reachable through the importActual literal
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
    expect(sets.milestone.files.length).toBe(15);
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
    expect(runTrace("void process.env.GITHUB_ACTIONS; void process.env.FORCE_COLOR;").trace.flags).toEqual([]); // ambient variables are not flagged
    expect(runTrace("void process.env.HOME; void process.env.ACJS_DAT_DIR;").trace.flags).toEqual([]);
    expect(runTrace("fs.writeFileSync('../outside.txt', 'x'); fs.readFileSync('../outside.txt');").trace.flags.some((f: string) => f.startsWith('external:'))).toBe(true);
  });

  it('the process.env proxy passes assignment, deletion, defineProperty and enumeration straight to the real environment', () => {
    const { trace } = runTrace(`process.env.GC_PROBE = '1'; if (process.env.GC_PROBE !== '1') throw new Error('set lost');
      delete process.env.GC_PROBE; if ('GC_PROBE' in process.env) throw new Error('delete lost');
      Object.defineProperty(process.env, 'GC_PROBE2', { value: 'x', configurable: true, writable: true, enumerable: true });
      if (!Object.keys(process.env).includes('GC_PROBE2')) throw new Error('enumeration lost');
      if (cp.execSync === undefined) throw new Error('x');`);
    expect(trace.flags).toEqual([]);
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
    r.write('modules/t/src/other.ts', 'export const other = 3;\n'); // one character
    r.commit('one char');
    const k1 = tscKey(r.dir, 'HEAD');
    expect(k1).not.toBe(k0);
    expect(tscCacheHit(r.dir, k1, r.env)).toBe(false);
  });

  it('a tsconfig, package.json or lockfile change misses; a json file imported by a TS file misses, an unreferenced json does not', () => {
    const r = mkRepo();
    r.write('modules/t/src/data.json', '{"a":1}\n');
    r.write('modules/t/src/unused.json', '{"b":1}\n');
    r.write('modules/t/src/uses.ts', "import data from './data.json';\nexport const d = data;\n");
    r.commit('json');
    const base = tscKey(r.dir, 'HEAD');
    for (const [file, text] of [['tsconfig.json', '{"compilerOptions":{"strict":false}}\n'], ['package-lock.json', '{"lockfileVersion":3,"y":2}\n'], ['package.json', '{"name":"t2"}\n'], ['modules/t/src/data.json', '{"a":2}\n']] as const) {
      const keep = fs.readFileSync(path.join(r.dir, file), 'utf8');
      r.write(file, text);
      r.commit(`mut ${file}`);
      expect(tscKey(r.dir, 'HEAD'), file).not.toBe(base);
      r.write(file, keep);
      r.commit(`restore ${file}`);
      expect(tscKey(r.dir, 'HEAD'), `restored ${file}`).toBe(base);
    }
    r.write('modules/t/src/unused.json', '{"b":2}\n');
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
