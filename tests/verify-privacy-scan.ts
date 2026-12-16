/**
 * Privacy scan (2026-12-08): tools/privacy-scan.mjs, tools/privacy-scan-lib.mjs and the pre-push hook that runs
 * them. The repository is PUBLIC, so the guard keeps the owner's paths, hostnames and addresses out of pushes.
 *
 * Every private-looking fixture below is invented and BUILT AT RUNTIME (join / template pieces), so this file
 * itself passes the scan it tests; the last test scans the guard's own files to prove it. Never put a real value
 * from the owner's personal pattern file in here.
 *
 * The git plumbing is real: each case builds a bare "remote" and a working clone in a temp dir.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { scanLayerA, scanLayerB, loadLayerB, scanDiffStream, scanCredentials, CRED_NAMES, CRED_KEY_KINDS } from '../tools/privacy-scan-lib.mjs';
import { redactText, SECRET_NAMES } from '../tools/lib/trace-redact';

const ROOT = resolve(__dirname, '..');
const SCAN = join(ROOT, 'tools', 'privacy-scan.mjs');
const PREPUSH = join(ROOT, 'tools', 'githooks', 'pre-push');
const ZERO = '0'.repeat(40);
const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0',
  GIT_CONFIG_KEY_1: 'maintenance.auto', GIT_CONFIG_VALUE_1: 'false',
};

// Invented private-looking values, assembled so no line of this file contains one.
const unixHome = (u: string, rest = 'work/a.ts') => ['', 'home', u, rest].join('/');
const macHome = (u: string, rest = 'Documents') => ['', 'Users', u, rest].join('/');
const winHome = (u: string, sep = '\\') => ['C:', 'Users', u, 'AppData'].join(sep);
const lanIp = (...o: number[]) => o.join('.');
const mail = (local: string, domain: string) => [local, domain].join('@');
const USER_A = 'casey';
const HOME_A = unixHome(USER_A, '').slice(0, -1); // the text the scan reports: no trailing slash
const HOST_NAME = 'quux-pc'; // a personal hostname, only ever reached through a Layer B pattern

let dir: string;
let remote: string;
let work: string;
let patterns: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'privacy-scan-'));
  remote = join(dir, 'remote.git');
  work = join(dir, 'work');
  patterns = join(dir, 'private-patterns.txt');
  mkdirSync(work);
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'remote', 'add', 'origin', remote);
  write(work, 'README.md', 'hello\n');
  commit(work, 'init');
  git(work, 'push', '-q', 'origin', 'main');
  git(work, 'fetch', '-q', 'origin');
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', ['-C', cwd, ...args], { env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function write(repo: string, rel: string, body: string) {
  mkdirSync(join(repo, rel, '..'), { recursive: true });
  writeFileSync(join(repo, rel), body);
}
function commit(repo: string, msg: string) {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', msg);
  return git(repo, 'rev-parse', 'HEAD');
}
function envFor(extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env, ...GIT_ENV, HOME: dir, ...extra };
  // The ambient shell must not decide a test.
  if (!('DREAMWEAVE_ALLOW_PRIVATE_PUSH' in extra)) delete env.DREAMWEAVE_ALLOW_PRIVATE_PUSH;
  if (!('DREAMWEAVE_PRIVACY_NO_FETCH' in extra)) delete env.DREAMWEAVE_PRIVACY_NO_FETCH;
  // No patterns file unless a test sets one: HOME is the temp dir, so the default path does not exist.
  if (!('DREAMWEAVE_PRIVATE_PATTERNS' in extra)) delete env.DREAMWEAVE_PRIVATE_PATTERNS;
  return env as NodeJS.ProcessEnv;
}
/** Run the scan as git's pre-push hook would feed it: one row per pushed ref. */
function prePush(repo: string, refs: { ref: string; sha: string; remoteSha?: string }[], extra: Record<string, string> = {}) {
  const input = refs.map((r) => `${r.ref} ${r.sha} ${r.ref} ${r.remoteSha ?? ZERO}\n`).join('');
  const r = spawnSync('node', [SCAN, '--pre-push', '--repo', repo], { input, encoding: 'utf8', env: envFor(extra) });
  // The missing-file Layer B notice is checked on its own; every other assertion reads the rest.
  return { code: r.status, out: r.stdout, err: r.stderr.replace(/^privacy-scan: Layer B skipped.*\n/m, ''), raw: r.stderr };
}
function pushBranch(branch: string, extra: Record<string, string> = {}) {
  return prePush(work, [{ ref: `refs/heads/${branch}`, sha: git(work, 'rev-parse', branch) }], extra);
}
function branchWith(name: string, files: Record<string, string>) {
  git(work, 'checkout', '-q', '-b', name, 'main');
  for (const [f, body] of Object.entries(files)) write(work, f, body);
  return commit(work, `${name} work`);
}

describe('Layer A: the generic rules', () => {
  it('flags personal home paths in every shape: unix, macOS, WSL mount, Windows single / double / forward slash', () => {
    const lines = [
      unixHome(USER_A), macHome(USER_A), ['', 'mnt', 'c', 'Users', USER_A, 'x'].join('/'),
      winHome(USER_A), winHome(USER_A, '\\\\'), ['C:', 'Users', USER_A, 'x'].join('/'),
      `see ${unixHome(USER_A, '')}.`, `"${unixHome(USER_A, '')}"`,
    ];
    for (const l of lines) expect([l, scanLayerA(l).map((h) => h.kind)]).toEqual([l, ['home path']]);
  });
  it('lets placeholder users, the CI runner, system folders and single-letter names through', () => {
    for (const u of ['user', 'you', 'jdoe', 'example', 'runner', 'runneradmin', 'USER', 'x', 'u', 'ubuntu', 'Shared']) {
      for (const l of [unixHome(u), macHome(u), winHome(u), winHome(u, '\\\\')]) expect([l, scanLayerA(l)]).toEqual([l, []]);
    }
    // Unfilled templates and shell variables are not users.
    for (const l of [['', 'home', '<user>', 'x'].join('/'), ['', 'home', '$USER', 'x'].join('/'), ['', 'home', '*', 'x'].join('/'), 'C:\\Users\\%USERNAME%\\x']) {
      expect([l, scanLayerA(l)]).toEqual([l, []]);
    }
  });
  it('does not mistake a web route or a relative path for a home path', () => {
    for (const l of ['https://site.test/home/feed', 'GET /api/home/summary', '../home/casey-notes', 'import x from "./Users/list"']) {
      expect([l, scanLayerA(l)]).toEqual([l, []]);
    }
  });
  it('flags RFC 1918 addresses, allows documented examples, ignores public addresses and version strings', () => {
    for (const ip of [lanIp(10, 9, 8, 7), lanIp(192, 168, 7, 21), lanIp(172, 20, 3, 4)]) {
      expect([ip, scanLayerA(`host ${ip}:9000`).map((h) => h.text)]).toEqual([ip, [ip]]);
    }
    for (const ip of [lanIp(192, 168, 1, 50), lanIp(10, 0, 0, 7), lanIp(10, 0, 1, 11), lanIp(8, 8, 8, 8), lanIp(127, 0, 0, 1), lanIp(172, 32, 0, 1), lanIp(10, 0, 26100, 9818), '1.10.9.8.7']) {
      expect([ip, scanLayerA(`host ${ip}:9000`)]).toEqual([ip, []]);
    }
  });
  it('flags email addresses except example.com, noreply and file names like icon@2x.png', () => {
    expect(scanLayerA(`from ${mail('casey', 'corp.test')}`).map((h) => h.kind)).toEqual(['email']);
    for (const ok of [mail('a', 'example.com'), mail('12345+casey', 'users.noreply.github.com'), mail('noreply', 'anthropic.com'), mail('git', 'github.com'), 'sprite@2x.png', '@ac/shared', 'pkg@1.2.3']) {
      expect([ok, scanLayerA(`x ${ok}`)]).toEqual([ok, []]);
    }
  });
  it('honours a waiver only for the values it names, in file content, in Layer A only', () => {
    const named = `${unixHome(USER_A)} // privacy-scan: allow ${HOME_A}`;
    expect(scanLayerA(named)).toEqual([]);
    expect(scanLayerA(`${unixHome(USER_A)} // privacy-scan: allow`).map((h) => h.kind)).toEqual(['home path']); // a bare marker waives nothing
    const other = `${unixHome(USER_A)} ${lanIp(10, 9, 8, 7)} // privacy-scan: allow ${lanIp(10, 9, 8, 7)}`;
    expect(scanLayerA(other).map((h) => h.kind)).toEqual(['home path']); // the address is waived, the path is not
    expect(scanLayerA(named, { waiver: false }).length).toBeGreaterThan(0); // messages and file names never waive
    expect(scanLayerB(named, [/casey/gi]).length).toBeGreaterThan(0);
  });
});

describe('the pre-push scan over a real repo', () => {
  it('refuses a NEW branch that adds a private home path, naming file:line and the text', () => {
    branchWith('feat', { 'docs/notes.md': `one\nsaved to ${unixHome(USER_A)}\n` });
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain('BLOCKED');
    expect(r.err).toContain(`docs/notes.md:2: [home path] ${HOME_A}`);
  });
  it('passes a placeholder path and a documented example address', () => {
    branchWith('feat', { 'docs/notes.md': `saved to ${unixHome('jdoe')} on ${lanIp(192, 168, 1, 50)}\n` });
    const r = pushBranch('feat');
    expect([r.code, r.err.includes('BLOCKED')]).toEqual([0, false]);
  });
  it('ignores matches that are already on the base: only ADDED lines count', () => {
    // main already carries a private path (the real repo has old ones another task is cleaning up).
    write(work, 'old.md', `${unixHome(USER_A)}\nplain\n`);
    commit(work, 'old leak');
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'checkout', '-q', '-b', 'feat');
    write(work, 'old.md', `${unixHome(USER_A)}\nplain\nadded clean line\n`); // same file, leak line untouched
    write(work, 'new.md', 'clean\n');
    commit(work, 'clean work');
    const r = pushBranch('feat');
    expect([r.code, r.err]).toEqual([0, '']);
  });
  it('flags a leak on a line this branch edits, even when the file already had other leaks', () => {
    write(work, 'old.md', `${unixHome(USER_A)}\nplain\n`);
    commit(work, 'old leak');
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'checkout', '-q', '-b', 'feat');
    write(work, 'old.md', `${unixHome(USER_A)}\n${lanIp(10, 9, 8, 7)}\n`);
    commit(work, 'new leak');
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain('old.md:2: [private IP]');
    expect(r.err).not.toContain('old.md:1:');
  });
  it('cites only the new commits when the branch is already on the remote (a clean update passes)', () => {
    branchWith('feat', { 'a.md': 'clean\n' });
    const pushed = git(work, 'rev-parse', 'feat');
    git(work, 'push', '-q', '--no-verify', 'origin', 'feat');
    write(work, 'b.md', 'clean\n');
    commit(work, 'more');
    const r = prePush(work, [{ ref: 'refs/heads/feat', sha: git(work, 'rev-parse', 'feat'), remoteSha: pushed }]);
    expect([r.code, r.err]).toEqual([0, '']);
  });
  it('does not re-read a leak an earlier overridden push already published: the server has that commit', () => {
    branchWith('feat', { 'a.md': `${unixHome(USER_A)}\n` });
    const pushed = git(work, 'rev-parse', 'feat');
    git(work, 'push', '-q', '--no-verify', 'origin', 'feat');
    write(work, 'b.md', 'clean\n');
    commit(work, 'more');
    const r = prePush(work, [{ ref: 'refs/heads/feat', sha: git(work, 'rev-parse', 'feat'), remoteSha: pushed }]);
    expect([r.code, r.err]).toEqual([0, '']);
  });
  it('scans every commit, not only the net diff: a value added and then removed is still pushed', () => {
    git(work, 'checkout', '-q', '-b', 'feat');
    write(work, 'n.md', `${unixHome(USER_A)}\n`);
    const bad = commit(work, 'oops');
    write(work, 'n.md', 'fixed\n');
    commit(work, 'fix it');
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain(`n.md:1: [home path] ${HOME_A}`);
    expect(r.err).toContain(bad.slice(0, 10));
  });
  it('the override env pushes anyway with a loud warning that still lists the hits', () => {
    branchWith('feat', { 'n.md': `${lanIp(10, 9, 8, 7)}\n` });
    const r = pushBranch('feat', { DREAMWEAVE_ALLOW_PRIVATE_PUSH: '1' });
    expect(r.code).toBe(0);
    expect(r.err).toContain('WARNING: DREAMWEAVE_ALLOW_PRIVATE_PUSH=1');
    expect(r.err).toContain(lanIp(10, 9, 8, 7));
  });
  it('does nothing for a delete (zero local sha) and for a push with no new lines', () => {
    expect(prePush(work, [{ ref: 'refs/heads/gone', sha: ZERO }]).code).toBe(0);
    git(work, 'checkout', '-q', '-b', 'same', 'main');
    expect(pushBranch('same').code).toBe(0);
  });
  it('a failing scan is not a pass: an unknown commit exits 2', () => {
    const r = prePush(work, [{ ref: 'refs/heads/x', sha: 'f'.repeat(40) }]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('NOT cleared');
  });
});

describe('Layer B: the personal pattern file outside the repo', () => {
  it('hits patterns from the file, case-insensitively, printing the matched TEXT but never the pattern', () => {
    writeFileSync(patterns, `# my machines\n\nquux-(pc|laptop)\n`);
    branchWith('feat', { 'ops.md': `ssh into ${HOST_NAME.toUpperCase()} now\n` });
    const r = pushBranch('feat', { DREAMWEAVE_PRIVATE_PATTERNS: patterns });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`ops.md:1: [personal pattern] ${HOST_NAME.toUpperCase()}`);
    expect(r.err).not.toContain('quux-(pc|laptop)');
    expect(r.err).not.toContain('my machines');
  });
  it('is skipped with a one-line notice when the file is missing, and Layer A still runs', () => {
    branchWith('feat', { 'ops.md': `ssh into ${HOST_NAME}\n${unixHome(USER_A)}\n` });
    const r = pushBranch('feat'); // no patterns file at the default path
    expect(r.raw).toMatch(/Layer B skipped \(no personal patterns file/);
    expect(r.raw.match(/Layer B skipped/g)).toHaveLength(1);
    expect(r.code).toBe(1); // the home path
    expect(r.err).not.toContain(HOST_NAME);
    // and with only the personal hit it passes
    git(work, 'checkout', '-q', '-b', 'only-host', 'main');
    write(work, 'ops.md', `ssh into ${HOST_NAME}\n`);
    commit(work, 'host only');
    expect(pushBranch('only-host').code).toBe(0);
  });
  it('defaults to $HOME/.config/dreamweave/private-patterns.txt', () => {
    mkdirSync(join(dir, '.config', 'dreamweave'), { recursive: true });
    writeFileSync(join(dir, '.config', 'dreamweave', 'private-patterns.txt'), `${HOST_NAME}\n`);
    branchWith('feat', { 'ops.md': `ssh into ${HOST_NAME}\n` });
    const env: NodeJS.ProcessEnv = { ...envFor(), HOME: dir };
    delete env.DREAMWEAVE_PRIVATE_PATTERNS;
    const r = spawnSync('node', [SCAN, '--pre-push', '--repo', work], { input: `refs/heads/feat ${git(work, 'rev-parse', 'feat')} refs/heads/feat ${ZERO}\n`, encoding: 'utf8', env });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(HOST_NAME);
  });
  it('names a bad pattern by line NUMBER only, and blocks instead of skipping it', () => {
    writeFileSync(patterns, `(unclosed\n.*\n${HOST_NAME}\n`);
    expect(() => loadLayerB(patterns)).toThrow(/line 1 is not a valid regular expression; line 2 matches the empty string/);
    try { loadLayerB(patterns); } catch (e) { expect(String((e as Error).message)).not.toContain('unclosed'); }
  });
  it('--layer-a-only (CI) stays silent about Layer B', () => {
    branchWith('feat', { 'ops.md': 'fine\n' });
    const r = spawnSync('node', [SCAN, '--base', 'origin/main', '--head', 'feat', '--layer-a-only', '--repo', work], { encoding: 'utf8', env: envFor() });
    expect([r.status, r.stderr]).toEqual([0, '']);
  });
});

describe('CI mode: the PR diff', () => {
  it('scans merge-base(base, head)..head with Layer A only', () => {
    branchWith('feat', { 'a.md': `${unixHome(USER_A)}\n` });
    git(work, 'checkout', '-q', 'main'); // main moves on, then the PR head is judged against the merge-base
    write(work, 'later.md', 'x\n');
    commit(work, 'main moved');
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'fetch', '-q', 'origin');
    const r = spawnSync('node', [SCAN, '--base', 'origin/main', '--head', 'feat', '--layer-a-only', '--repo', work], { encoding: 'utf8', env: envFor() });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('a.md:1: [home path]');
  });
});

describe('commit messages and file names are scanned too', () => {
  /** A branch whose only change is clean content, committed with the given message and file path. */
  function branchMsg(name: string, message: string, path = 'docs/clean.md') {
    git(work, 'checkout', '-q', '-b', name, 'main');
    write(work, path, 'clean\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', message);
  }
  it('refuses a private value in a commit message, naming the commit and the line', () => {
    branchMsg('feat', `Tidy notes\n\nwritten from ${unixHome(USER_A)}\n\nCo-Authored-By: Claude <${mail('noreply', 'anthropic.com')}>`);
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(new RegExp(`commit [0-9a-f]{10} message:3: \\[home path\\] ${HOME_A}`));
    expect(r.err).not.toContain('noreply'); // the trailer is fine
  });
  it('a clean message with a noreply trailer passes', () => {
    branchMsg('feat', `Tidy notes\n\nCo-Authored-By: Claude <${mail('noreply', 'anthropic.com')}>`);
    expect(pushBranch('feat')).toMatchObject({ code: 0, err: '' });
  });
  it('checks every commit message, not just the tip', () => {
    branchMsg('feat', `first ${lanIp(10, 9, 8, 7)}`);
    write(work, 'more.md', 'x\n');
    commit(work, 'second, clean');
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain(`message:1: [private IP] ${lanIp(10, 9, 8, 7)}`);
  });
  it('Layer B patterns apply to messages and to NEW file names, printing the text only', () => {
    writeFileSync(patterns, `${HOST_NAME}\n`);
    branchMsg('msg', `ssh ${HOST_NAME}`);
    const m = pushBranch('msg', { DREAMWEAVE_PRIVATE_PATTERNS: patterns });
    expect(m.code).toBe(1);
    expect(m.err).toMatch(/message:1: \[personal pattern\] quux-pc/);
    branchMsg('name', 'clean message', `docs/${HOST_NAME}-notes.md`);
    const f = pushBranch('name', { DREAMWEAVE_PRIVATE_PATTERNS: patterns });
    expect(f.code).toBe(1);
    expect(f.err).toContain(`docs/${HOST_NAME}-notes.md (file name): [personal pattern] ${HOST_NAME}`);
  });
  it('Layer A applies to a new file name too', () => {
    branchMsg('feat', 'clean', `docs/${mail('casey', 'corp.test')}/x.md`);
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain('(file name): [email]');
  });
  it('flags a rename TO a private name, but not a file that already had one and is only edited', () => {
    writeFileSync(patterns, `${HOST_NAME}\n`);
    write(work, `docs/${HOST_NAME}-old.md`, 'old content that is long enough to be a rename\nsecond line\nthird line\n');
    write(work, 'docs/plain.md', 'plain content that is long enough to be a rename\nsecond line\nthird line\n');
    commit(work, 'pre-existing private name');
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'fetch', '-q', 'origin');
    git(work, 'checkout', '-q', '-b', 'edit');
    write(work, `docs/${HOST_NAME}-old.md`, 'old content that is long enough to be a rename\nsecond line\nthird line\nfourth\n');
    commit(work, 'edit only');
    expect(pushBranch('edit', { DREAMWEAVE_PRIVATE_PATTERNS: patterns })).toMatchObject({ code: 0, err: '' });
    git(work, 'checkout', '-q', '-b', 'rename', 'main');
    git(work, 'mv', 'docs/plain.md', `docs/${HOST_NAME}-new.md`);
    commit(work, 'rename');
    const r = pushBranch('rename', { DREAMWEAVE_PRIVATE_PATTERNS: patterns });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`docs/${HOST_NAME}-new.md (file name)`);
  });
  it('CI mode (Layer A only) reads messages and file names as well', () => {
    branchMsg('feat', `from ${unixHome(USER_A)}`);
    const r = spawnSync('node', [SCAN, '--base', 'origin/main', '--head', 'feat', '--layer-a-only', '--repo', work], { encoding: 'utf8', env: envFor() });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('message:1: [home path]');
  });
});

describe('CI runs the scanner from the BASE branch', () => {
  /** The `run:` script of the workflow's scan step, as GitHub Actions would execute it. */
  function ciScript() {
    const yml = readFileSync(join(ROOT, '.github', 'workflows', 'privacy-scan.yml'), 'utf8').split('\n');
    const at = yml.findIndex((l) => /^\s+run: \|$/.test(l));
    expect(at).toBeGreaterThan(-1);
    const body: string[] = [];
    for (let i = at + 1; i < yml.length && (yml[i] === '' || /^ {10}/.test(yml[i]!)); i++) body.push(yml[i]!.slice(10));
    return body.join('\n');
  }
  function runCi(headSha: string) {
    const r = spawnSync('bash', ['-c', ciScript()], {
      cwd: work, encoding: 'utf8',
      env: { ...envFor(), BASE_REF: 'main', HEAD_SHA: headSha, RUNNER_TEMP: join(dir, 'runner-tmp') },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  }
  const SCANNER_FILES = ['tools/privacy-scan.mjs', 'tools/privacy-scan-lib.mjs'];
  function installScannerOnMain() {
    for (const f of SCANNER_FILES) write(work, f, readFileSync(join(ROOT, f), 'utf8'));
    commit(work, 'scanner lands');
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'fetch', '-q', 'origin');
  }
  /** A PR that adds a leak and also neuters the scanner it ships. */
  function weakeningPr() {
    git(work, 'checkout', '-q', '-b', 'pr', 'main');
    write(work, 'tools/privacy-scan.mjs', 'process.exit(0);\n');
    write(work, 'docs/leak.md', `${unixHome(USER_A)}\n`);
    return commit(work, 'weaken the scan and leak');
  }

  it('the base copy judges the PR: a PR that rewrites the scanner to pass everything is still refused', () => {
    installScannerOnMain();
    const r = runCi(weakeningPr());
    expect(r.code).toBe(1);
    expect(r.out).toContain('using the scanner from origin/main');
    expect(r.err).toContain('docs/leak.md:1: [home path]');
  });
  it('a clean PR passes', () => {
    installScannerOnMain();
    git(work, 'checkout', '-q', '-b', 'pr', 'main');
    write(work, 'docs/ok.md', 'fine\n');
    const r = runCi(commit(work, 'clean'));
    expect([r.code, r.out.includes('using the scanner from origin/main')]).toEqual([0, true]);
  });
  it('no bootstrap unless the PR itself adds the scanner: a base that lost it fails the check', () => {
    git(work, 'checkout', '-q', '-b', 'pr', 'main');
    write(work, 'docs/ok.md', 'fine\n');
    const r = runCi(commit(work, 'unrelated change'));
    expect(r.code).toBe(1);
    expect(r.err + r.out).toContain('nothing can judge this PR');
    expect(r.out).not.toContain('BOOTSTRAP');
  });
  it('bootstrap: with no scanner on the base it falls back to the PR head copy and says so', () => {
    git(work, 'checkout', '-q', '-b', 'pr', 'main');
    for (const f of SCANNER_FILES) write(work, f, readFileSync(join(ROOT, f), 'utf8'));
    write(work, 'docs/leak.md', `${unixHome(USER_A)}\n`);
    const r = runCi(commit(work, 'scanner arrives with a leak'));
    expect(r.out).toContain('BOOTSTRAP');
    expect(r.code).toBe(1);
    expect(r.err).toContain('docs/leak.md:1: [home path]');
  });
});

describe('a history rewrite: branches built on the old main', () => {
  /** Rewrite the remote's main so it shares nothing (or only the first commit) with the old one. */
  function rewriteRemote(keepFirst: boolean) {
    const other = join(dir, 'rewriter');
    git(dir, 'clone', '-q', remote, other);
    if (keepFirst) {
      git(other, 'reset', '-q', '--hard', git(other, 'rev-list', '--max-parents=0', 'HEAD'));
      write(other, 'rewritten.md', 'new line of history\n');
      commit(other, 'new second commit');
    } else {
      git(other, 'checkout', '-q', '--orphan', 'fresh');
      write(other, 'README.md', 'hello\n');
      commit(other, 'fresh root');
      git(other, 'branch', '-M', 'main');
    }
    git(other, 'push', '-q', '--force', 'origin', 'main');
  }
  function oldMainWithBranch() {
    write(work, 'second.md', 'second\n');
    commit(work, 'old second');
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'checkout', '-q', '-b', 'old-feat');
    write(work, 'feat.md', 'clean feature\n');
    commit(work, 'feature on old main');
  }

  it('refuses a ref with no common history with origin/main and says to rebase onto the new main', () => {
    oldMainWithBranch();
    rewriteRemote(false);
    const r = pushBranch('old-feat'); // the hook refreshes origin/main first, so a stale local copy is no excuse
    expect(r.code).toBe(1);
    expect(r.err).toContain('pre-rewrite history');
    expect(r.err).toContain('Rebase it onto the new main');
    expect(r.err).toContain('DREAMWEAVE_ALLOW_PRIVATE_PUSH=1');
  });
  it('the refresh is what catches it when the local origin/main is stale', () => {
    oldMainWithBranch();
    rewriteRemote(false);
    const stale = pushBranch('old-feat', { DREAMWEAVE_PRIVACY_NO_FETCH: '1' });
    expect([stale.code, stale.err.includes('pre-rewrite')]).toEqual([0, false]); // the local ref still says old main
    expect(pushBranch('old-feat').code).toBe(1);
  });
  it('the override pushes the old-history ref anyway, with a warning', () => {
    oldMainWithBranch();
    rewriteRemote(false);
    const r = pushBranch('old-feat', { DREAMWEAVE_ALLOW_PRIVATE_PUSH: '1' });
    expect(r.code).toBe(0);
    expect(r.err).toContain('WARNING');
    expect(r.err).toContain('pre-rewrite history');
  });
  it('passes a branch rebased onto the new main', () => {
    oldMainWithBranch();
    rewriteRemote(false);
    git(work, 'fetch', '-q', 'origin');
    git(work, 'checkout', '-q', '-b', 'rebased', 'origin/main');
    write(work, 'feat.md', 'clean feature\n');
    commit(work, 'feature on new main');
    const r = pushBranch('rebased');
    expect([r.code, r.err]).toEqual([0, '']);
  });
  it('a partial rewrite shares the first commit, so old commits are scanned one by one', () => {
    // Old main: init, then "oops" adds a private path and "fix" removes it. The rewritten main keeps only init.
    write(work, 'n.md', `${unixHome(USER_A)}\n`);
    commit(work, 'oops');
    write(work, 'n.md', 'fixed\n');
    commit(work, 'fix');
    git(work, 'checkout', '-q', '-b', 'old-feat');
    write(work, 'feat.md', 'clean feature\n');
    commit(work, 'feature on old main');
    git(work, 'checkout', '-q', 'main');
    git(work, 'push', '-q', 'origin', 'main');
    rewriteRemote(true);
    const r = pushBranch('old-feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain(`n.md:1: [home path] ${HOME_A}`);
    expect(r.err).not.toContain('pre-rewrite'); // it does share a commit with the new main
  });
});

describe('tools/githooks/pre-push runs the scan first', () => {
  function hook(refs: string, extra: Record<string, string> = {}, ...args: string[]) {
    const r = spawnSync('bash', [PREPUSH, ...args], { cwd: work, input: refs, encoding: 'utf8', env: envFor(extra) });
    return { code: r.status, err: r.stderr };
  }
  it('blocks a private value, and passes a clean docs-only push (no tsc needed)', () => {
    branchWith('bad', { 'docs/a.md': `${unixHome(USER_A)}\n` });
    const bad = hook(`refs/heads/bad ${git(work, 'rev-parse', 'bad')} refs/heads/bad ${ZERO}\n`);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('docs/a.md:1: [home path]');
    branchWith('good', { 'docs/b.md': 'clean\n' });
    const good = hook(`refs/heads/good ${git(work, 'rev-parse', 'good')} refs/heads/good ${ZERO}\n`);
    expect([good.code, good.err.includes('BLOCKED')]).toEqual([0, false]);
  });
  it("passes git's remote name ($1) to the scan: a push to a second remote counts that remote's branches", () => {
    // `side` (with an old leak) is on the remote `pub` only, never on origin.
    const pub = join(dir, 'pub.git');
    git(dir, 'init', '-q', '--bare', '-b', 'main', pub);
    git(work, 'remote', 'add', 'pub', pub);
    git(work, 'checkout', '-q', '-b', 'side', 'main');
    write(work, 'old-leak.md', `${unixHome(USER_A)}\n`);
    commit(work, 'side old leak');
    git(work, 'push', '-q', '--no-verify', 'pub', 'side');
    git(work, 'fetch', '-q', 'pub');
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'docs/feat.md', 'clean\n');
    commit(work, 'feat work');
    const refs = `refs/heads/feat ${git(work, 'rev-parse', 'feat')} refs/heads/feat ${ZERO}\n`;
    const toPub = hook(refs, {}, 'pub', pub);
    expect([toPub.code, toPub.err.includes('BLOCKED')]).toEqual([0, false]);
    // Without the name the scan assumes origin, which does not have `side`: the same push is read in full.
    const noName = hook(refs);
    expect(noName.code).toBe(1);
    expect(noName.err).toContain('old-leak.md:1: [home path]');
  });
  it('the override env works through the hook too', () => {
    branchWith('bad', { 'docs/a.md': `${unixHome(USER_A)}\n` });
    const r = hook(`refs/heads/bad ${git(work, 'rev-parse', 'bad')} refs/heads/bad ${ZERO}\n`, { DREAMWEAVE_ALLOW_PRIVATE_PUSH: '1' });
    expect(r.code).toBe(0);
    expect(r.err).toContain('WARNING');
  });
});

describe('Layer A rules, review round: spellings, waiver, allowlists', () => {
  it('catches a path followed by sentence punctuation, and the Git Bash, Cygwin and WSL UNC spellings', () => {
    const cases = [
      `see ${HOME_A}.`, `${HOME_A}. Then`, `${HOME_A}-`, `${HOME_A}_`, ['C:', 'Users', 'casey.'].join('\\'),
      ['', 'c', 'Users', USER_A, 'source'].join('/'), ['', 'cygdrive', 'c', 'Users', USER_A, 'x'].join('/'),
      ['\\\\wsl$', 'Ubuntu', 'home', USER_A, 'x'].join('\\'), ['\\\\\\\\wsl$', 'Ubuntu', 'home', USER_A].join('\\\\'),
      ['\\\\wsl.localhost', 'Ubuntu', 'home', USER_A].join('\\'),
    ];
    for (const l of cases) expect([l, scanLayerA(l).map((h) => h.kind)]).toEqual([l, ['home path']]);
    // The reported text drops the trailing punctuation.
    expect(scanLayerA(`${HOME_A}. Then`)[0]!.text).toBe(HOME_A);
  });
  it('still lets placeholder users through in the new spellings', () => {
    for (const l of [['', 'c', 'Users', 'jdoe', 'x'].join('/'), ['\\\\wsl$', 'Ubuntu', 'home', 'user'].join('\\'), `${unixHome('runner', '')}.`]) {
      expect([l, scanLayerA(l)]).toEqual([l, []]);
    }
  });
  it('git@ and noreply@ pass only on the hosts that use them', () => {
    for (const ok of [mail('git', 'github.com'), mail('git', 'gitlab.com'), mail('noreply', 'github.com'), mail('noreply', 'anthropic.com')]) {
      expect([ok, scanLayerA(`x ${ok}`)]).toEqual([ok, []]);
    }
    for (const bad of [mail('git', 'git.corp-internal.net'), mail('noreply', 'corp-internal.net'), mail('no-reply', 'corp.test')]) {
      expect([bad, scanLayerA(`x ${bad}`).map((h) => h.kind)]).toEqual([bad, ['email']]);
    }
  });
  it('an extension only passes as a TLD when nothing dotted precedes it', () => {
    for (const bad of [mail('casey', 'mail.corp.test.md'), mail('casey', 'corp.test.sh'), mail('casey', 'corp.test.py'), mail('casey', 'mail.md'), mail('casey', 'corp.sh'), mail('casey', 'corp.py')]) {
      expect([bad, scanLayerA(`x ${bad}`).map((h) => h.kind)]).toEqual([bad, ['email']]);
    }
    expect(scanLayerA(`x ${mail('sprite', '2x.png')}`)).toEqual([]);
  });
  it('the waiver covers whole values only: a longer value or prose does not cover a shorter hit', () => {
    const ip = lanIp(10, 1, 1, 1);
    const longer = lanIp(10, 1, 1, 10);
    expect(scanLayerA(`real ${ip} // privacy-scan: allow ${longer}`).map((h) => h.text)).toEqual([ip]);
    const jo = ['', 'home', 'jo'].join('/');
    expect(scanLayerA(`${jo} // privacy-scan: allow ${jo}hn`).map((h) => h.text)).toEqual([jo]);
    const a = lanIp(10, 9, 9, 9);
    const b = lanIp(10, 8, 8, 8);
    expect(scanLayerA(`${a} ${b} // privacy-scan: allow ${a}, ${b}`)).toEqual([]);
    expect(scanLayerA(`${a} ${b} // privacy-scan: allow ${a} then ${b}`).map((h) => h.text)).toEqual([]); // two whole tokens, both named
    expect(scanLayerA(`${a} // privacy-scan: allow the address ${a}.`)).toEqual([]); // trailing punctuation is trimmed
    expect(scanLayerA(`${mail('x', 'corp.test')} // privacy-scan: allow ${mail('x', 'corp.test')}`)).toEqual([]);
  });
  it('a drive-letter segment counts only when it starts the path, not inside a URL route', () => {
    for (const ok of [`cd ${['', 'c', 'Users', USER_A, 'source'].join('/')}`, ['', 'mnt', 'd', 'Users', USER_A].join('/')]) {
      expect([ok, scanLayerA(ok).map((h) => h.kind)]).toEqual([ok, ['home path']]);
    }
    for (const no of [`https://site.test/s/home/${USER_A}`, `GET /v1/s/Users/${USER_A}`]) expect([no, scanLayerA(no)]).toEqual([no, []]);
  });
  it('catches an email on a short line', () => {
    expect(scanLayerA(mail('a', 'b.cc')).map((h) => h.kind)).toEqual(['email']);
  });
  it('allows exactly the documented 10.0.x test addresses, not their whole subnets', () => {
    for (const ip of [lanIp(10, 0, 0, 9), lanIp(10, 0, 0, 50), lanIp(10, 0, 1, 12), lanIp(10, 0, 2, 21)]) expect(scanLayerA(`h ${ip}`)).toEqual([]);
    for (const ip of [lanIp(10, 0, 0, 10), lanIp(10, 0, 0, 77), lanIp(10, 0, 1, 99), lanIp(10, 0, 3, 4)]) {
      expect([ip, scanLayerA(`h ${ip}`).map((h) => h.text)]).toEqual([ip, [ip]]);
    }
  });
  it('does not honour the waiver in a commit message or a file name', () => {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    write(work, 'docs/ok.md', 'clean\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', `from ${HOME_A} privacy-scan: allow ${HOME_A}`);
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain('message:1: [home path]');
  });
});

describe('what the diff shows: binary files and odd line endings', () => {
  it('scans a file git calls binary (a NUL byte), as text', () => {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    writeFileSync(join(work, 'nul.txt'), Buffer.from(`x\0\n${HOME_A}/y\n`));
    commit(work, 'nul');
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain(`nul.txt:2: [home path] ${HOME_A}`);
  });
  it('scans a file marked -diff in .gitattributes', () => {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    write(work, '.gitattributes', '*.dat -diff\n');
    write(work, 'x.dat', `${lanIp(10, 9, 8, 7)}\n`);
    commit(work, 'attr');
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain(`x.dat:1: [private IP] ${lanIp(10, 9, 8, 7)}`);
  });
  it('a lone CR inside an added line does not hide the lines after it', () => {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    writeFileSync(join(work, 'cr.txt'), `line one\rfoo\n${HOME_A}/a\n${lanIp(10, 9, 8, 7)}\n`);
    commit(work, 'cr');
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain(`cr.txt:2: [home path] ${HOME_A}`);
    expect(r.err).toContain(`cr.txt:3: [private IP] ${lanIp(10, 9, 8, 7)}`);
  });
});

describe('Layer B errors block (exit 2) and never show the pattern', () => {
  const PATTERN_SENTINEL = 'zebra-secret-pattern';
  function run(extra: Record<string, string>) {
    branchWith('feat', { 'ops.md': `note ${PATTERN_SENTINEL}-text quux\n` });
    return pushBranch('feat', extra);
  }
  it('an unreadable patterns file', () => {
    if (process.getuid?.() === 0) return; // root reads mode 000
    writeFileSync(patterns, `${PATTERN_SENTINEL}\n`, { mode: 0o000 });
    const r = run({ DREAMWEAVE_PRIVATE_PATTERNS: patterns });
    expect([r.code, r.err.includes('cannot be read'), r.err.includes(PATTERN_SENTINEL)]).toEqual([2, true, false]);
  });
  it('a directory where the file should be', () => {
    mkdirSync(patterns);
    expect(run({ DREAMWEAVE_PRIVATE_PATTERNS: patterns }).code).toBe(2);
  });
  it('an explicit path that is missing (the default path may be missing, an explicit one may not)', () => {
    const r = run({ DREAMWEAVE_PRIVATE_PATTERNS: join(dir, 'typo.txt') });
    expect([r.code, r.err.includes('does not exist')]).toEqual([2, true]);
  });
  it('an invalid pattern, a pattern that matches the empty string, and a zero-width pattern', () => {
    branchWith('feat', { 'ops.md': `note ${PATTERN_SENTINEL}-text quux\n` });
    for (const [body, want] of [[`(${PATTERN_SENTINEL}\n`, 'line 1 is not a valid'], [`${PATTERN_SENTINEL}|\n`, 'line 1 matches the empty string'], [`# c\n(?=${PATTERN_SENTINEL})\n`, 'line 2 matches zero-width']] as const) {
      writeFileSync(patterns, body);
      const r = pushBranch('feat', { DREAMWEAVE_PRIVATE_PATTERNS: patterns });
      expect([body, r.code, r.err.includes(want), r.err.includes(PATTERN_SENTINEL)]).toEqual([body, 2, true, false]);
    }
  });
  it('translates \\< and \\> to word edges, so the pattern means what an ERE user wrote', () => {
    writeFileSync(patterns, '\\<quux\\>\n');
    const l = loadLayerB(patterns);
    expect(scanLayerB('a quux b', l.regexes, l.lines)).toHaveLength(1);
    expect(scanLayerB('a quuxy b', l.regexes, l.lines)).toHaveLength(0);
  });
  it('a missing DEFAULT file is still just a skip', () => {
    branchWith('feat2', { 'ops.md': 'fine\n' });
    expect(pushBranch('feat2').code).toBe(0);
  });
});

describe('a failed refresh of origin/main blocks, and so do shallow and missing upstreams', () => {
  it('an unreachable remote exits 2 (the rewrite guard would prove nothing), and NO_FETCH=1 is the opt-out', () => {
    branchWith('feat', { 'ok.md': 'fine\n' });
    git(work, 'remote', 'set-url', 'origin', join(dir, 'does-not-exist.git'));
    const r = pushBranch('feat');
    expect(r.code).toBe(2);
    expect(r.err).toContain('could not refresh origin/main');
    expect(r.err).toContain('DREAMWEAVE_PRIVACY_NO_FETCH=1');
    expect(pushBranch('feat', { DREAMWEAVE_PRIVACY_NO_FETCH: '1' }).code).toBe(0);
  });
  it('a shallow clone exits 2, with the same opt-out', () => {
    const shallow = join(dir, 'shallow');
    git(dir, 'clone', '-q', '--depth', '1', `file://${remote}`, shallow);
    git(shallow, 'checkout', '-q', '-b', 'feat');
    write(shallow, 'a.md', 'x\n');
    commit(shallow, 'work');
    const sha = git(shallow, 'rev-parse', 'HEAD');
    const r = prePush(shallow, [{ ref: 'refs/heads/feat', sha }]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('shallow clone');
    expect(prePush(shallow, [{ ref: 'refs/heads/feat', sha }], { DREAMWEAVE_PRIVACY_NO_FETCH: '1' }).code).toBe(0);
  });
  it('a missing origin/main exits 2 unless NO_FETCH=1', () => {
    const lone = join(dir, 'lone');
    mkdirSync(lone);
    git(lone, 'init', '-q', '-b', 'main');
    write(lone, 'a.md', 'x\n');
    const sha = commit(lone, 'only');
    expect(prePush(lone, [{ ref: 'refs/heads/main', sha }]).code).toBe(2);
    expect(prePush(lone, [{ ref: 'refs/heads/main', sha }], { DREAMWEAVE_PRIVACY_NO_FETCH: '1' }).code).toBe(0);
  });
});

describe('a branch rebased onto a main that already carries matches', () => {
  /** main gains a commit with a leak (already public, another task cleans it); feat was pushed before that. */
  function setup(ownFile: string) {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    write(work, 'feat.md', 'clean feature\n');
    commit(work, 'feat 1');
    git(work, 'push', '-q', '--no-verify', 'origin', 'feat');
    const oldTip = git(work, 'rev-parse', 'feat');
    git(work, 'checkout', '-q', 'main');
    write(work, 'main-leak.md', `${HOME_A}\n${lanIp(10, 9, 8, 7)}\n`);
    commit(work, 'main moved, with old matches');
    git(work, 'push', '-q', '--no-verify', 'origin', 'main');
    git(work, 'fetch', '-q', 'origin');
    git(work, 'checkout', '-q', 'feat');
    git(work, 'rebase', '-q', 'origin/main');
    if (ownFile) { write(work, 'feat2.md', ownFile); commit(work, 'feat 2'); }
    return oldTip;
  }
  it('is judged by its own commits only: the matches main already has do not block it', () => {
    const oldTip = setup('more clean\n');
    const r = prePush(work, [{ ref: 'refs/heads/feat', sha: git(work, 'rev-parse', 'feat'), remoteSha: oldTip }]);
    expect([r.code, r.err]).toEqual([0, '']);
  });
  it('still catches a leak the branch adds itself, and names only that one', () => {
    const oldTip = setup(`${unixHome('dana')}\n`);
    const r = prePush(work, [{ ref: 'refs/heads/feat', sha: git(work, 'rev-parse', 'feat'), remoteSha: oldTip }]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('feat2.md:1: [home path]');
    expect(r.err).not.toContain('main-leak.md');
  });
});

describe('a NEW branch is measured against what any remote branch already has', () => {
  /** Publish `branch` to the remote the way an overridden push would, then refresh the remote-tracking copy. */
  function publish(branch: string) {
    git(work, 'push', '-q', '--no-verify', 'origin', branch);
    git(work, 'fetch', '-q', 'origin');
  }
  /** A long-lived side branch off main that carries an old leak and is already on the remote (acgl2 in the real repo). */
  function publishedSide(name = 'side') {
    git(work, 'checkout', '-q', '-b', name, 'main');
    write(work, 'old-leak.md', `${unixHome(USER_A)}\n`);
    commit(work, `${name} old leak ${lanIp(10, 9, 8, 7)}`); // the message is already public too
    publish(name);
  }
  const newRef = (branch: string, extra: Record<string, string> = {}) => pushBranch(branch, extra);

  it('passes a new branch cut from a remote side branch: its old leaks are already public', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'feat.md', 'clean\n');
    commit(work, 'feat work');
    const r = newRef('feat');
    expect([r.code, r.err]).toEqual([0, '']);
  });
  it('blocks a new branch off that side branch that adds a NEW leak, naming only the new one', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'feat.md', `${unixHome('dana')}\n`);
    commit(work, 'feat work');
    const r = newRef('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain('feat.md:1: [home path]');
    expect(r.err).not.toContain('old-leak.md');
  });
  it('blocks a leak in a commit that is on no remote branch, even though an older side commit is public', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'mid', 'side');
    write(work, 'mid.md', `${lanIp(172, 20, 3, 4)}\n`);
    commit(work, 'unpushed mid'); // never pushed anywhere
    git(work, 'checkout', '-q', '-b', 'feat', 'mid');
    write(work, 'feat.md', 'clean\n');
    commit(work, 'feat work');
    const r = newRef('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain(`mid.md:1: [private IP] ${lanIp(172, 20, 3, 4)}`);
    expect(r.err).not.toContain('old-leak.md');
  });
  it('still scans every commit: a value added in an unpublished commit and removed in the next is caught', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'n.md', `${unixHome('dana')}\n`);
    commit(work, 'oops');
    write(work, 'n.md', 'fixed\n');
    commit(work, 'fix it');
    const r = newRef('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain('n.md:1: [home path]');
  });
  it('blocks a private value in the message of a commit the remote does not have, and passes the public side messages', () => {
    publishedSide(); // its own message carries a private IP, already public
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'feat.md', 'clean\n');
    commit(work, `feat work, ssh ${mail('casey', 'corp.test')}`);
    const r = newRef('feat');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/commit [0-9a-f]{10} message:1: \[email\]/);
    expect(r.err).not.toContain(lanIp(10, 9, 8, 7));
  });
  it('blocks a leaked author identity on an unpublished commit of such a branch', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'feat.md', 'clean\n');
    git(work, 'add', '-A');
    git(work, '-c', `user.email=${mail('casey', 'corp.test')}`, '-c', 'user.name=casey', 'commit', '-q', '--author', `casey <${mail('casey', 'corp.test')}>`, '-m', 'feat work');
    const r = newRef('feat');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/commit [0-9a-f]{10} author: \[email\]/);
  });
  it('picks the nearest remote branch: a second remote branch stacked on the first is the boundary', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'side2', 'side');
    write(work, 'side2-leak.md', `${lanIp(192, 168, 7, 21)}\n`);
    commit(work, 'side2 old leak');
    publish('side2');
    git(work, 'checkout', '-q', '-b', 'feat', 'side2');
    write(work, 'feat.md', 'clean\n');
    commit(work, 'feat work');
    const r = newRef('feat');
    expect([r.code, r.err]).toEqual([0, '']);
  });
  it('a branch whose every commit is already on a remote branch has nothing to scan', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'alias', 'side');
    expect(newRef('alias')).toMatchObject({ code: 0, err: '' });
  });
  it('control: with no remote side branch, the old leak still blocks', () => {
    // Control: the same leak with no remote side branch is a block (the old behaviour the fix must keep).
    git(work, 'checkout', '-q', '-b', 'side', 'main');
    write(work, 'old-leak.md', `${unixHome(USER_A)}\n`);
    commit(work, 'side old leak');
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'feat.md', 'clean\n');
    commit(work, 'feat work');
    const r = newRef('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain('old-leak.md:1: [home path]');
  });
  it('a branch deleted or rewritten on the server is not public: a stale local tracking ref does not exempt it', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'feat.md', 'clean\n');
    commit(work, 'feat work');
    // The purge happens on the server only: `git push --delete` would drop the local tracking ref as well.
    git(remote, 'update-ref', '-d', 'refs/heads/side');
    expect(git(work, 'rev-parse', 'origin/side')).toBeTruthy(); // the stale copy is still here
    const r = newRef('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain('old-leak.md:1: [home path]');
  });
  it('DREAMWEAVE_PRIVACY_NO_FETCH=1 is the offline mode: it trusts the local tracking refs', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'feat.md', 'clean\n');
    commit(work, 'feat work');
    git(remote, 'update-ref', '-d', 'refs/heads/side');
    const r = newRef('feat', { DREAMWEAVE_PRIVACY_NO_FETCH: '1' });
    expect([r.code, r.err]).toEqual([0, '']);
  });
  it('when the remote cannot be asked (ls-remote fails), it falls back to the merge-base with main: more is scanned', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'feat.md', 'clean\n');
    commit(work, 'feat work');
    git(work, 'remote', 'add', 'dead', join(dir, 'no-such-remote.git'));
    const input = `refs/heads/feat ${git(work, 'rev-parse', 'feat')} refs/heads/feat ${ZERO}\n`;
    const r = spawnSync('node', [SCAN, '--pre-push', '--repo', work, '--remote', 'dead'], { input, encoding: 'utf8', env: envFor() });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('old-leak.md:1: [home path]');
  });
  it('a merge commit on a new ref: the unpublished side is scanned, a leak kept in the resolution is caught, the public side is not re-read', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'other', 'main');
    write(work, 'other.md', `${lanIp(172, 20, 3, 4)}\n`); // unpublished, merged in below
    commit(work, 'other work');
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    git(work, 'merge', '-q', '--no-commit', '--no-ff', 'other');
    write(work, 'res.md', `${unixHome('dana')}\n`); // added in the merge itself
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'merge other');
    const r = newRef('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain(`other.md:1: [private IP] ${lanIp(172, 20, 3, 4)}`);
    expect(r.err).toContain('res.md:1: [home path]');
    expect(r.err).not.toContain('old-leak.md');
  });
  it('a new tag: its message is scanned even on a published commit, and a tag on an unpublished leak is blocked', () => {
    publishedSide();
    git(work, 'tag', '-a', 'v-clean', 'side', '-m', 'clean release');
    expect(prePush(work, [{ ref: 'refs/tags/v-clean', sha: git(work, 'rev-parse', 'v-clean') }])).toMatchObject({ code: 0, err: '' });
    git(work, 'tag', '-a', 'v-msg', 'side', '-m', `released from ${HOME_A}`);
    const m = prePush(work, [{ ref: 'refs/tags/v-msg', sha: git(work, 'rev-parse', 'v-msg') }]);
    expect(m.code).toBe(1);
    expect(m.err).toMatch(new RegExp(`tag v-msg:\\d+: \\[home path\\] ${HOME_A}`));
    expect(m.err).not.toContain('old-leak.md');
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'feat.md', `${unixHome('dana')}\n`);
    commit(work, 'feat work');
    git(work, 'tag', '-a', 'v-leak', 'feat', '-m', 'clean release');
    const l = prePush(work, [{ ref: 'refs/tags/v-leak', sha: git(work, 'rev-parse', 'v-leak') }]);
    expect(l.code).toBe(1);
    expect(l.err).toContain('feat.md:1: [home path]');
    expect(l.err).not.toContain('old-leak.md');
  });
  describe('an EXISTING ref advanced to a merge of a published branch', () => {
    /** acgl2 (existing, on the remote) and pick (a PR branch already on the remote, with an old leak that stays). */
    function setup(extraCommits = 0) {
      git(work, 'checkout', '-q', '-b', 'acgl2', 'main');
      write(work, 'base.md', 'clean\n');
      commit(work, 'acgl2 base');
      for (let i = 0; i < extraCommits; i++) { write(work, `extra-${i}.md`, 'clean\n'); commit(work, `acgl2 extra ${i}`); }
      publish('acgl2');
      const oldTip = git(work, 'rev-parse', 'acgl2');
      git(work, 'checkout', '-q', '-b', 'pick', 'main');
      write(work, 'pick-leak.md', `${unixHome(USER_A)}\n`); // an old leak that is still in the file
      write(work, 'pick-gone.md', `${lanIp(10, 9, 8, 7)}\n`);
      commit(work, `pick 1 ssh ${mail('casey', 'corp.test')}`);
      write(work, 'pick-gone.md', 'removed again\n'); // a leak a later commit removes: only the per-commit scan sees it
      commit(work, 'pick 2');
      publish('pick');
      git(work, 'checkout', '-q', 'acgl2');
      return oldTip;
    }
    const advance = (oldTip: string) => prePush(work, [{ ref: 'refs/heads/acgl2', sha: git(work, 'rev-parse', 'acgl2'), remoteSha: oldTip }]);
    it('passes: the merge of a published branch with old leaks (even ones still in the tree) is not re-read', () => {
      const oldTip = setup();
      git(work, 'merge', '-q', '--no-ff', '-m', 'merge pick', 'pick');
      const r = advance(oldTip);
      expect([r.code, r.err]).toEqual([0, '']);
    });
    it('passes when the old-tip side of the merge is the long one: the net diff is judged against every server boundary, not only the nearest', () => {
      const oldTip = setup(5); // the acgl2 side has more commits than the picked branch, so it is not the nearest boundary
      git(work, 'merge', '-q', '--no-ff', '-m', 'merge pick', 'pick');
      const r = advance(oldTip);
      expect([r.code, r.err]).toEqual([0, '']);
    });
    it('blocks a new leak in a commit on top of that merge, and names only it', () => {
      const oldTip = setup();
      git(work, 'merge', '-q', '--no-ff', '-m', 'merge pick', 'pick');
      write(work, 'new.md', `${unixHome('dana')}\n`);
      commit(work, 'more work');
      const r = advance(oldTip);
      expect(r.code).toBe(1);
      expect(r.err).toContain('new.md:1: [home path]');
      expect(r.err).not.toContain('pick-leak.md');
      expect(r.err).not.toContain('pick-gone.md');
    });
    it('blocks a new leak in the merge resolution itself', () => {
      const oldTip = setup();
      git(work, 'merge', '-q', '--no-commit', '--no-ff', 'pick');
      write(work, 'res.md', `${unixHome('dana')}\n`);
      git(work, 'add', '-A');
      git(work, 'commit', '-q', '-m', 'merge pick');
      const r = advance(oldTip);
      expect(r.code).toBe(1);
      expect(r.err).toContain('res.md:1: [home path]');
      expect(r.err).not.toContain('pick-leak.md');
    });
    it('blocks a commit on the existing ref that no server branch has, even when the same text is public elsewhere', () => {
      const oldTip = setup();
      write(work, 'again.md', `${unixHome(USER_A)}\n`);
      commit(work, 'fresh copy of an old leak');
      const r = advance(oldTip);
      expect(r.code).toBe(1);
      expect(r.err).toContain('again.md:1: [home path]');
    });
    it('with ls-remote failing it reads the merged history again (the old behaviour, more not less)', () => {
      const oldTip = setup();
      git(work, 'merge', '-q', '--no-ff', '-m', 'merge pick', 'pick');
      git(work, 'remote', 'add', 'dead', join(dir, 'no-such-remote.git'));
      const input = `refs/heads/acgl2 ${git(work, 'rev-parse', 'acgl2')} refs/heads/acgl2 ${oldTip}\n`;
      const r = spawnSync('node', [SCAN, '--pre-push', '--repo', work, '--remote', 'dead'], { input, encoding: 'utf8', env: envFor() });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('could not ask dead');
      expect(r.stderr).toContain('pick-leak.md:1: [home path]');
    });
  });

  describe('cost: the remote is asked only for a new ref, in one batch, with nothing on the command line', () => {
    /** Many branches on the remote, so a per-tip git call or a tip list on the command line would show. */
    function manyHeads(n: number) {
      publishedSide();
      const tip = git(work, 'rev-parse', 'main');
      git(work, 'push', '-q', '--no-verify', 'origin', ...Array.from({ length: n }, (_, i) => `${tip}:refs/heads/bulk-${i}`));
    }
    function traced(branch: string, remoteSha?: string, extra: Record<string, string> = {}) {
      const trace = join(dir, `trace-${branch}.log`);
      const r = prePush(work, [{ ref: `refs/heads/${branch}`, sha: git(work, 'rev-parse', branch), remoteSha }], { GIT_TRACE: trace, ...extra });
      return { r, trace: existsSync(trace) ? readFileSync(trace, 'utf8') : '' };
    }
    const count = (text: string, re: RegExp) => (text.match(re) || []).length;

    it('R2: a new ref asks the remote once and checks the tips in one cat-file call, never one per tip', () => {
      manyHeads(40);
      git(work, 'checkout', '-q', '-b', 'feat', 'side');
      write(work, 'feat.md', 'clean\n');
      commit(work, 'feat work');
      const { r, trace } = traced('feat');
      expect([r.code, r.err]).toEqual([0, '']);
      expect(count(trace, /built-in: git ls-remote /g)).toBe(1);
      expect(count(trace, /built-in: git cat-file --batch-check/g)).toBe(1);
      expect(count(trace, /built-in: git cat-file -e/g)).toBe(0);
    });
    it('R2: the remote is asked once per push, however many refs it has, and not at all for a delete-only push', () => {
      publishedSide();
      git(work, 'checkout', '-q', '-b', 'feat', 'main');
      write(work, 'a.md', 'clean\n');
      commit(work, 'feat 1');
      git(work, 'checkout', '-q', '-b', 'feat2', 'main');
      write(work, 'b.md', 'clean\n');
      commit(work, 'feat2 work');
      const trace = join(dir, 'trace-two.log');
      const rows = [['feat', ZERO], ['feat2', ZERO]].map(([b, r]) => ({ ref: `refs/heads/${b}`, sha: git(work, 'rev-parse', b), remoteSha: r }));
      expect(prePush(work, rows, { GIT_TRACE: trace }).code).toBe(0);
      expect(count(readFileSync(trace, 'utf8'), /built-in: git ls-remote /g)).toBe(1);
      const del = join(dir, 'trace-del.log');
      expect(prePush(work, [{ ref: 'refs/heads/gone', sha: ZERO }], { GIT_TRACE: del }).code).toBe(0);
      expect(existsSync(del) ? count(readFileSync(del, 'utf8'), /built-in: git ls-remote /g) : 0).toBe(0);
    });
    it('R1: no commit id of the remote reaches a rev-list or log command line (they go in on stdin), even with 300 branches', () => {
      manyHeads(300);
      git(work, 'checkout', '-q', '-b', 'feat', 'side');
      write(work, 'feat.md', `${unixHome('dana')}\n`);
      commit(work, 'feat work');
      const { r, trace } = traced('feat');
      expect(r.code).toBe(1); // the scan still works with that many tips, and still finds the new leak
      expect(r.err).toContain('feat.md:1: [home path]');
      expect(r.err).not.toContain('old-leak.md');
      const lines = trace.split('\n').filter((l) => /built-in: git (rev-list|log) /.test(l) && !l.includes('--count'));
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines) {
        expect([l.includes('--stdin'), /[0-9a-f]{40}/.test(l)]).toEqual([true, false]);
      }
    });
    it('R3: when the remote cannot be asked, one line says so and the fallback reads more; not printed when it can', () => {
      publishedSide();
      git(work, 'checkout', '-q', '-b', 'feat', 'side');
      write(work, 'feat.md', 'clean\n');
      commit(work, 'feat work');
      git(work, 'checkout', '-q', '-b', 'feat2', 'side');
      write(work, 'feat2.md', 'clean\n');
      commit(work, 'feat2 work');
      git(work, 'remote', 'add', 'dead', join(dir, 'no-such-remote.git'));
      const rows = ['feat', 'feat2'].map((b) => `refs/heads/${b} ${git(work, 'rev-parse', b)} refs/heads/${b} ${ZERO}\n`).join('');
      const dead = spawnSync('node', [SCAN, '--pre-push', '--repo', work, '--remote', 'dead'], { input: rows, encoding: 'utf8', env: envFor() });
      expect(dead.status).toBe(1);
      expect(dead.stderr.match(/could not ask dead which branches it has/g)).toHaveLength(1); // two new refs, one line
      expect(dead.stderr).toContain('old-leak.md:1: [home path]');
      const ok = spawnSync('node', [SCAN, '--pre-push', '--repo', work, '--remote', 'origin'], { input: rows, encoding: 'utf8', env: envFor() });
      expect(ok.stderr).not.toContain('could not ask');
    });
  });
  it('--remote names the remote whose branches count; a URL there falls back to the upstream remote', () => {
    publishedSide();
    git(work, 'checkout', '-q', '-b', 'feat', 'side');
    write(work, 'feat.md', 'clean\n');
    commit(work, 'feat work');
    const input = `refs/heads/feat ${git(work, 'rev-parse', 'feat')} refs/heads/feat ${ZERO}\n`;
    for (const remoteArg of ['origin', remote]) {
      const r = spawnSync('node', [SCAN, '--pre-push', '--repo', work, '--remote', remoteArg], { input, encoding: 'utf8', env: envFor() });
      expect([remoteArg, r.status, r.stderr.replace(/^privacy-scan: Layer B skipped.*\n/m, '')]).toEqual([remoteArg, 0, '']);
    }
  });
});

describe('who published it: identities, tag messages and ref names', () => {
  function commitAs(name: string, email: string, msg: string) {
    git(work, 'add', '-A');
    const r = spawnSync('git', ['-C', work, 'commit', '-q', '-m', msg], { env: { ...process.env, ...GIT_ENV, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email }, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return git(work, 'rev-parse', 'HEAD');
  }
  it('Layer A flags a real-looking author email on a pushed commit', () => {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    write(work, 'a.md', 'x\n');
    const sha = commitAs('Casey', mail('casey', 'corp.test'), 'clean');
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain(`commit ${sha.slice(0, 10)} author: [email] ${mail('casey', 'corp.test')}`);
  });
  it('Layer B patterns apply to the author name and email', () => {
    writeFileSync(patterns, `${HOST_NAME}\n`);
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    write(work, 'a.md', 'x\n');
    commitAs(`Q ${HOST_NAME.toUpperCase()}`, 't@example.com', 'clean');
    const r = pushBranch('feat', { DREAMWEAVE_PRIVATE_PATTERNS: patterns });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/author: \[personal pattern\] QUUX-PC/);
    expect(r.err).not.toContain('(quux');
  });
  it('a placeholder identity passes, and CI mode does not look at identities', () => {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    write(work, 'a.md', 'x\n');
    commitAs('Casey', mail('casey', 'corp.test'), 'clean');
    const ci = spawnSync('node', [SCAN, '--base', 'origin/main', '--head', 'feat', '--layer-a-only', '--repo', work], { encoding: 'utf8', env: envFor() });
    expect([ci.status, ci.stderr]).toEqual([0, '']);
    git(work, 'checkout', '-q', '-b', 'ok', 'main');
    write(work, 'b.md', 'x\n');
    commitAs('Casey', mail('12345+casey', 'users.noreply.github.com'), 'clean');
    expect(pushBranch('ok')).toMatchObject({ code: 0 });
  });
  it('an annotated tag message is scanned', () => {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    write(work, 'a.md', 'x\n');
    commit(work, 'clean');
    git(work, 'tag', '-a', 'v1', '-m', `released from ${HOME_A}`);
    const r = prePush(work, [{ ref: 'refs/tags/v1', sha: git(work, 'rev-parse', 'v1') }]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(new RegExp(`tag v1:\\d+: \\[home path\\] ${HOME_A}`));
  });
  it('a ref name is scanned (Layer B)', () => {
    writeFileSync(patterns, `${HOST_NAME}\n`);
    branchWith(`fix-${HOST_NAME}`, { 'a.md': 'x\n' });
    const r = pushBranch(`fix-${HOST_NAME}`, { DREAMWEAVE_PRIVATE_PATTERNS: patterns });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`ref refs/heads/fix-${HOST_NAME}: [personal pattern] ${HOST_NAME}`);
  });
});

describe('merge flow, UTF-16, unreachable patterns, hook without timeout, rename bootstrap', () => {
  /** main gains a leak; feat was already pushed; main is then MERGED into feat (not rebased). */
  function mergeSetup(ownFile: string) {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    write(work, 'feat.md', 'clean feature\n');
    commit(work, 'feat 1');
    git(work, 'push', '-q', '--no-verify', 'origin', 'feat');
    const oldTip = git(work, 'rev-parse', 'feat');
    git(work, 'checkout', '-q', 'main');
    write(work, 'main-leak.md', `${HOME_A}\n`);
    commit(work, 'main moved, with old matches');
    git(work, 'push', '-q', '--no-verify', 'origin', 'main');
    git(work, 'fetch', '-q', 'origin');
    git(work, 'checkout', '-q', 'feat');
    git(work, 'merge', '-q', '--no-edit', 'origin/main');
    if (ownFile) { write(work, 'feat2.md', ownFile); commit(work, 'feat 2'); }
    return oldTip;
  }
  it('a branch updated by merging main is judged by its own content, not main\'s', () => {
    const oldTip = mergeSetup('');
    const r = prePush(work, [{ ref: 'refs/heads/feat', sha: git(work, 'rev-parse', 'feat'), remoteSha: oldTip }]);
    expect([r.code, r.err]).toEqual([0, '']);
  });
  it('and still catches a leak the merged branch adds itself, naming only that file', () => {
    const oldTip = mergeSetup(`${lanIp(10, 9, 8, 7)}\n`);
    const r = prePush(work, [{ ref: 'refs/heads/feat', sha: git(work, 'rev-parse', 'feat'), remoteSha: oldTip }]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('feat2.md:1: [private IP]');
    expect(r.err).not.toContain('main-leak.md');
  });

  it('scans a UTF-16LE file (PowerShell 5.1 writes one by default)', () => {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    writeFileSync(join(work, 'log.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${HOME_A}/x\n${lanIp(10, 55, 5, 5)}\n`, 'utf16le')]));
    commit(work, 'utf16');
    const r = pushBranch('feat');
    expect(r.code).toBe(1);
    expect(r.err).toContain(`[home path] ${HOME_A}`);
    expect(r.err).toContain(`[private IP] ${lanIp(10, 55, 5, 5)}`);
  });

  it('an unreadable parent directory of the default patterns file blocks instead of skipping Layer B', () => {
    if (process.getuid?.() === 0) return; // root reads everything
    const parent = join(dir, '.config', 'dreamweave');
    mkdirSync(parent, { recursive: true });
    writeFileSync(join(parent, 'private-patterns.txt'), `${HOST_NAME}\n`);
    chmodSync(parent, 0o000);
    try {
      branchWith('feat', { 'a.md': 'fine\n' });
      const r = pushBranch('feat');
      expect([r.code, r.err.includes('cannot be reached'), r.err.includes('Layer B skipped')]).toEqual([2, true, false]);
    } finally { chmodSync(parent, 0o755); }
  });

  it('warns when the hook has no timeout binary to bound the scan with, and still scans', () => {
    const bin = join(dir, 'nobin');
    mkdirSync(bin);
    for (const d of ['/usr/bin', '/bin']) {
      if (!existsSync(d)) continue;
      for (const f of readdirSync(d)) {
        if (f === 'timeout' || f === 'gtimeout' || existsSync(join(bin, f))) continue;
        try { symlinkSync(join(d, f), join(bin, f)); } catch { /* a duplicate across /bin and /usr/bin */ }
      }
    }
    const nodeBin = spawnSync('bash', ['-c', 'command -v node'], { encoding: 'utf8' }).stdout.trim();
    if (!existsSync(join(bin, 'node'))) symlinkSync(nodeBin, join(bin, 'node'));
    branchWith('feat', { 'a.md': 'fine\n' });
    const r = spawnSync('/bin/bash', [PREPUSH], {
      cwd: work, encoding: 'utf8', input: `refs/heads/feat ${git(work, 'rev-parse', 'feat')} refs/heads/feat ${ZERO}\n`,
      env: { ...envFor(), PATH: bin },
    });
    expect(r.stderr).toContain('no working timeout or gtimeout');
    expect(r.status).toBe(0);
  });

  it('a file renamed onto the scanner path does not earn the CI bootstrap', () => {
    const real = readFileSync(join(ROOT, 'tools', 'privacy-scan.mjs'), 'utf8');
    write(work, 'tools/old-scan.mjs', real);
    commit(work, 'some other file with the same content');
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'fetch', '-q', 'origin');
    git(work, 'checkout', '-q', '-b', 'pr', 'main');
    git(work, 'mv', 'tools/old-scan.mjs', 'tools/privacy-scan.mjs');
    write(work, 'tools/privacy-scan-lib.mjs', readFileSync(join(ROOT, 'tools', 'privacy-scan-lib.mjs'), 'utf8'));
    const sha = commit(work, 'rename onto the scanner');
    const yml = readFileSync(join(ROOT, '.github', 'workflows', 'privacy-scan.yml'), 'utf8').split('\n');
    const at = yml.findIndex((l) => /^\s+run: \|$/.test(l));
    const body: string[] = [];
    for (let i = at + 1; i < yml.length && (yml[i] === '' || /^ {10}/.test(yml[i]!)); i++) body.push(yml[i]!.slice(10));
    const r = spawnSync('bash', ['-c', body.join('\n')], { cwd: work, encoding: 'utf8', env: { ...envFor(), BASE_REF: 'main', HEAD_SHA: sha, RUNNER_TEMP: join(dir, 'runner-tmp') } });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('BOOTSTRAP');
    expect(r.stderr + r.stdout).toContain('nothing can judge this PR');
  });
});

describe('the pre-push hook is bounded in time', () => {
  it('a runaway personal pattern blocks the push instead of stalling it (timeout, exit 124)', () => {
    writeFileSync(patterns, '(a+)+$\n');
    branchWith('feat', { 'x.md': `${'a'.repeat(40)}!\n` });
    const r = spawnSync('bash', [PREPUSH], {
      cwd: work, encoding: 'utf8', timeout: 30000,
      input: `refs/heads/feat ${git(work, 'rev-parse', 'feat')} refs/heads/feat ${ZERO}\n`,
      env: envFor({ DREAMWEAVE_PRIVATE_PATTERNS: patterns, DREAMWEAVE_PRIVACY_TIMEOUT: '2' }),
    });
    expect(r.status).toBe(124);
    expect(r.stderr).toContain('timed out');
  });
});

describe('the diff parser', () => {
  async function added(diff: string) {
    const out: [string | null, number, string][] = [];
    await scanDiffStream(diff.split('\n'), (f, n, t) => { out.push([f, n, t]); });
    return out;
  }
  it('reports added lines with their new-file line numbers and skips removed and header lines', async () => {
    const diff = ['diff --git a/x.md b/x.md', '--- a/x.md', '+++ b/x.md', '@@ -3,2 +3,3 @@', '-old', '+one', '+two', '+three', '@@ -9 +10 @@', '-gone', '+++ looks like a header', '\\ No newline at end of file'].join('\n');
    expect(await added(diff)).toEqual([['x.md', 3, 'one'], ['x.md', 4, 'two'], ['x.md', 5, 'three'], ['x.md', 10, '++ looks like a header']]);
  });
  it('ignores deleted files and binary notices', async () => {
    const diff = ['diff --git a/x b/x', 'deleted file mode 100644', '--- a/x', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye', 'diff --git a/i.png b/i.png', 'Binary files a/i.png and b/i.png differ'].join('\n');
    expect(await added(diff)).toEqual([]);
  });
});

describe('credentials: a value written next to a credential name', () => {
  // Names and values are assembled so no line of this file holds a credential-shaped literal.
  const PW = ['pass', 'word'].join('');
  const VAL = ['Zq', '7', 'mK', '2xa'].join('');
  const kv = (name: string, value: string) => `${name}=${value}`;
  const kinds = (l: string) => scanCredentials(l).map((h) => h.kind);

  it('flags the old leak shape: a game URL carrying an account and a password', () => {
    const url = `http://localhost:3000/?ace&bridge=ws://localhost:9090&account=lab1&${kv(PW, VAL)}&cb=1`;
    expect(kinds(url)).toEqual(['credential']);
  });
  it('flags query and JSON shapes for every credential name', () => {
    for (const name of [PW, 'pass' + 'wd', 'p' + 'wd', 'sec' + 'ret', 'tok' + 'en', 'api' + 'key', 'api_' + 'key', 'auth', 'auth_token', 'Access-Key']) {
      expect([name, kinds(`GET /x?${kv(name, VAL)}&cb=1`)]).toEqual([name, ['credential']]);
      expect([name, kinds(`{"${name}": "${VAL}"}`)]).toEqual([name, ['credential']]);
    }
  });
  it('never prints the whole value', () => {
    const [h] = scanCredentials(kv(PW, VAL));
    expect(h!.text).not.toContain(VAL);
    expect(h!.text.startsWith(`${PW}=`)).toBe(true);
  });
  it('passes REDACTED, empty values, placeholders and shapes that are not credentials', () => {
    const ok = [
      kv(PW, 'REDACTED'), kv(PW, ''), `x?${PW}=&y=1`, kv(PW, '<' + PW + '>'), kv(PW, '***'), kv(PW, 'xxxx'), kv(PW, '${ENV_VALUE}'), kv(PW, '$PW_VAR'),
      `{"${PW}": "REDACTED"}`, `{"${PW}": ""}`, `{"${PW}": "<your-value>"}`, `{"${PW}": "…"}`,
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
      `const ${PW}: string = input.value;`, `type = x ? '${PW}' : 'text'`, 'PASS=FAIL', 'cacheKey=acRetailLighting:object', '"art_key": "placeholder-mage"',
    ];
    for (const l of ok) expect([l, kinds(l)]).toEqual([l, []]);
  });
  it('honours the allow marker for the exact name=value, in file content only', () => {
    const l = `// ${kv(PW, VAL)} privacy-scan: allow ${kv(PW, VAL)}`;
    expect(scanCredentials(l)).toEqual([]);
    expect(scanCredentials(l, { waiver: false }).map((h) => h.kind)).toContain('credential');
    expect(kinds(`${kv(PW, VAL)} privacy-scan: allow`)).toEqual(['credential']);
  });
  // The scanner's own list (CRED_NAMES, CRED_KEY_KINDS) and trace-redact's (SECRET_NAMES) are both exported, and each
  // is driven through the other, so a name added to either side without the other turns this red.
  const scannerNames = [...CRED_NAMES, ...CRED_KEY_KINDS.flatMap((k) => [`${k}_key`, `${k}key`])];
  it('every name the scanner flags is redacted by trace-redact', () => {
    for (const name of scannerNames) {
      expect([name, 'scanner', kinds(`?${kv(name, VAL)}`).length]).toEqual([name, 'scanner', 1]);
      expect([name, 'redact', redactText(`?${kv(name, VAL)}`)]).toEqual([name, 'redact', `?${name}=REDACTED`]);
    }
  });
  // A bare `key` (cacheKey, art_key) and a bare `pass` (PASS=FAIL) are credentials to trace-redact and deliberately not to the scanner.
  const SCANNER_EXCLUDES = new Set(['apikey', 'pass']);
  it('every credential name trace-redact redacts is flagged by the scanner', () => {
    for (const n of SECRET_NAMES.filter((x) => x.credential)) {
      expect([n.sample, 'redact', redactText(`?${kv(n.sample, VAL)}`)]).toEqual([n.sample, 'redact', `?${n.sample}=REDACTED`]);
      if (n.sample === 'apikey') { expect(kinds(`?${kv('api' + 'key', VAL)}`)).toEqual(['credential']); continue; }
      expect([n.sample, 'scanner', kinds(`?${kv(n.sample, VAL)}`).length]).toEqual([n.sample, 'scanner', 1]);
    }
    expect(SCANNER_EXCLUDES.has('pass')).toBe(true);
  });
  it('flags the wider shapes: spaced and colon separators, Bearer, URL-encoded, escaped JSON, prefixed names, 1-char values', () => {
    const shapes = [
      `DB_${PW.toUpperCase()}=${VAL}`, `MYSQL_P${'WD'}=${VAL}`, `GITHUB_${'TOKEN'}=${VAL}`, `access_${'token'}=${VAL}`, `refresh_${'token'}: ${VAL}`,
      `{"id_${'token'}":"${VAL}"}`, `{"client_${'secret'}":"${VAL}"}`, `{"${PW}_hash":"${VAL}"}`,
      `${PW}: ${VAL}`, `${PW} = ${VAL}`, `Authorization: Bearer ${VAL}`, `Authorization: Basic ${VAL}`,
      `x?${PW}%3D${VAL}`, `x%26${PW}%3D${VAL}`, `\u0026${PW}=${VAL}`, `a=1&${PW}=${VAL}&b=2`,
      `{"body":"{\"${PW}\":\"${VAL}\"}"}`, `{"${PW}":"it's ${VAL}"}`, `{"${PW}":"a\\b${VAL}"}`, `{"${PW}":"say \"${VAL}\""}`,
      kv(PW, 'x'), kv(PW, 'ab'), `{${PW}: "${VAL}"}`, `{"${PW}":1234567}`, `{"${PW}" : "${VAL}"}`,
    ];
    for (const l of shapes) expect([l, kinds(l)]).toEqual([l, ['credential']]);
  });
  it('stays quiet on code that only mentions the names, and on client string-table ids', () => {
    for (const l of [`${PW}: string;`, `const ${PW}: string = x;`, `token = getToken()`, 'this.auth.token', 'const author = 1;', 'tokens=5', `${PW} = input.value;`, `{ ${'token'}: 'ID_CharacterInfo_Foo' }`, `"SyncToken": "abc:1234"`]) {
      expect([l, kinds(l)]).toEqual([l, []]);
    }
  });
  it('prints only the name for a value under 8 characters, and 3 characters of a longer one', () => {
    expect(scanCredentials(kv(PW, 'pw1'))[0]!.text).toBe(`${PW}=...`);
    expect(scanCredentials(kv(PW, 'sevench'))[0]!.text).toBe(`${PW}=...`);
    expect(scanCredentials(kv(PW, VAL))[0]!.text).toBe(`${PW}=${VAL.slice(0, 3)}...`);
  });
  it('the allow marker waives query and JSON shapes alike (name=value, or the quoted JSON spelling), and not the marker text itself', () => {
    for (const l of [
      `x?${kv(PW, VAL)} // privacy-scan: allow ${kv(PW, VAL)}`,
      `{"${PW}":"${VAL}"} // privacy-scan: allow ${kv(PW, VAL)}`,
      `{"${PW}": "${VAL}"} // privacy-scan: allow "${PW}":"${VAL}"`,
    ]) expect([l, kinds(l)]).toEqual([l, []]);
    const other = `{"${PW}":"${VAL}"} // privacy-scan: allow ${kv(PW, 'different')}`;
    expect(kinds(other)).toEqual(['credential']);
  });
  it('a letters-only value after a spaced separator is a credential in a data file, and not in code', () => {
    const word = ['sword', 'fish'].join('');
    const lines = [`${PW}: ${word}`, `db_${PW} = ${word}`, `${PW}:  ${word}`];
    for (const f of ['notes.md', 'deploy/app.yml', 'a.yaml', 'x.json', 'x.jsonc', '.env', '.env.example', 'prod.env', 'db.ini', 'a.toml', 'n.txt', 'a.conf', 'a.cfg', 'tools/classicace/Config.js', 'fixtures/t.json.gz (gzip)']) {
      for (const l of lines) expect([f, l, scanCredentials(l, { file: f }).length]).toEqual([f, l, 1]);
    }
    for (const f of ['src/a.ts', 'tests/a.test.ts', 'tools/x.mjs', 'src/Settings.ts', undefined]) {
      for (const l of lines) expect([f, l, scanCredentials(l, f ? { file: f } : {}).length]).toEqual([f, l, 0]);
    }
    // type words and placeholders stay clean even in a data file
    for (const l of [`${PW}: string`, `${PW}: REDACTED`, `${PW}: <your-value>`, `${PW}:`]) expect([l, scanCredentials(l, { file: 'a.md' }).length]).toEqual([l, 0]);
  });
  it('ID_ (upper case) is a client string-table id; id_ is not, and sync_token is exempt only at a word or camel boundary', () => {
    const tk = 'tok' + 'en';
    expect(kinds(`?${tk}=ID_Zq7mK2xQ`)).toEqual([]);
    expect(kinds(`?${tk}=id_Zq7mK2xQ`)).toEqual(['credential']);
    for (const ok of [`"SyncToken": "abc:1234"`, `{"sync_${tk}":"v1"}`, `chromeSyncToken=abc12`]) expect([ok, kinds(ok)]).toEqual([ok, []]);
    for (const bad of [`{"async_${tk}":"v1"}`, `{"resync_${tk}":"v1"}`, `async${'Token'}=abc12`]) expect([bad, kinds(bad)]).toEqual([bad, ['credential']]);
    for (const n of ['auth_cookie', 'authentication', 'auth-cookie']) expect([n, kinds(`${n}=abc12`)]).toEqual([n, ['credential']]);
    expect(kinds('author=abc12')).toEqual([]);
  });
  it('a GitHub Actions id-token permission (write, read, none) in a workflow file is not a credential; any other value or file is', () => {
    const id = 'id-' + 'tok' + 'en';
    const wf = '.github/workflows/ci.yml';
    for (const v of ['write', 'read', 'none']) expect([v, scanCredentials(`    ${id}: ${v}`, { file: wf }).length]).toEqual([v, 0]);
    const random = 'Zq7mK2xaQ9rT4vB8nL3c'; // 20 characters
    expect(random).toHaveLength(20);
    expect(scanCredentials(`    ${id}: ${random}`, { file: wf }).length).toBe(1);
    expect(scanCredentials(`    ${id}: "${random}"`, { file: wf }).length).toBe(1);
    expect(scanCredentials(`    ${id}: write`, { file: 'notes.md' }).length).toBe(1); // only workflow YAML is exempt
    expect(scanCredentials(`    ${id}: Write`, { file: wf }).length).toBe(1);
  });
  it('the regex is built from CRED_NAMES: every name is flagged bare and with a prefix (one source, no name only in the regex)', () => {
    for (const n of CRED_NAMES) {
      const name = n.replace(/_/g, '-');
      expect([n, kinds(`${name}=${VAL}`)]).toEqual([n, ['credential']]);
      expect([n, kinds(`X_${n}=${VAL}`)]).toEqual([n, ['credential']]);
    }
  });
  it('applies to .json files in a PR, in CI mode (they are text, so the line scan sees them)', () => {
    branchWith('feat', { 'fixtures/run.json': `{"url": "http://h/?${kv(PW, VAL)}&cb=1"}\n` });
    const r = spawnSync('node', [SCAN, '--base', 'origin/main', '--head', 'feat', '--layer-a-only', '--repo', work], { encoding: 'utf8', env: envFor() });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('fixtures/run.json:1: [credential]');
    expect(r.stderr).not.toContain(VAL);
  });
});

describe('gzip files are unpacked and scanned', () => {
  const PW = ['pass', 'word'].join('');
  const VAL = ['Zq', '7', 'mK', '2xa'].join('');
  const gz = (text: string) => gzipSync(Buffer.from(text));
  function writeBin(rel: string, body: Buffer) {
    mkdirSync(join(work, rel, '..'), { recursive: true });
    writeFileSync(join(work, rel), body);
  }
  function ciScan(head = 'feat', extra: Record<string, string> = {}) {
    return spawnSync('node', [SCAN, '--base', 'origin/main', '--head', head, '--layer-a-only', '--repo', work], { encoding: 'utf8', env: envFor(extra) });
  }
  function featWithGz(rel: string, text: string) {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    writeBin(rel, gz(text));
    commit(work, 'add gz');
  }

  it('flags a credential inside a .gz (the leak shape of the trace fixture), naming file and line', () => {
    featWithGz('fixtures/trace.json.gz', `{"a": 1}\n{"url": "http://h/?account=lab1&${PW}=${VAL}&cb=1"}\n`);
    const r = ciScan();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('fixtures/trace.json.gz (gzip):2: [credential]');
    expect(r.stderr).not.toContain(VAL);
    expect(r.stderr).toContain('write REDACTED');
    expect(r.stderr).not.toContain('jdoe');
  });
  it('flags a home path inside a MODIFIED .gz with the ordinary Layer A rules', () => {
    git(work, 'checkout', '-q', '-b', 'seed', 'main');
    writeBin('fixtures/a.gz', gz('clean\n'));
    commit(work, 'seed gz');
    git(work, 'push', '-q', 'origin', 'seed:main');
    git(work, 'fetch', '-q', 'origin');
    git(work, 'checkout', '-q', '-b', 'feat2', 'seed');
    writeBin('fixtures/a.gz', gz(`at ${unixHome(USER_A)}\n`));
    commit(work, 'modify gz');
    const r = ciScan('feat2');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('fixtures/a.gz (gzip):1: [home path]');
  });
  it('a value added in one commit and removed in the next is still found in the gz', () => {
    featWithGz('fixtures/t.gz', `?${PW}=${VAL}\n`);
    writeBin('fixtures/t.gz', gz('clean\n'));
    commit(work, 'scrub');
    const r = ciScan();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[credential]');
  });
  it('passes a clean gz, and a gz whose credentials are REDACTED', () => {
    featWithGz('fixtures/ok.gz', `{"url": "http://h/?account=REDACTED&${PW}=REDACTED&cb=1", "ua": "Mozilla/5.0 (X11; Linux x86_64) Chrome/158.0.0.0"}\n`);
    const r = ciScan();
    expect([r.status, r.stderr]).toEqual([0, '']);
  });
  it('over the size cap is a finding, not a silent pass', () => {
    featWithGz('fixtures/big.gz', 'a'.repeat(5000) + '\n');
    const r = ciScan('feat', { DREAMWEAVE_PRIVACY_GZ_MAX_BYTES: '1000' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('fixtures/big.gz (gzip)');
    expect(r.stderr).toContain('[gzip]');
    expect(r.stderr).toContain('cap');
    expect(r.stderr).toContain('slice-trace.ts redacts');
    expect(r.stderr).not.toContain('jdoe');
  });
  it('a gzip inside a gzip is unpacked and scanned; four levels deep is a finding', () => {
    featWithGz('fixtures/two.gz', 'clean\n');
    writeBin('fixtures/two.gz', gzipSync(gz(`?${PW}=${VAL}\n`)));
    commit(work, 'double');
    const r = ciScan();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('fixtures/two.gz (gzip):1: [credential]');
    git(work, 'checkout', '-q', '-b', 'deep', 'main');
    writeBin('fixtures/four.gz', gzipSync(gzipSync(gzipSync(gz('clean\n')))));
    commit(work, 'deep');
    const d = ciScan('deep');
    expect(d.status).toBe(1);
    expect(d.stderr).toContain('nested more than 3 levels');
  });
  it('detects gzip by its magic bytes, whatever the file is called', () => {
    for (const name of ['fixtures/t.gzip', 'fixtures/t.bin', 'fixtures/noext']) {
      git(work, 'checkout', '-q', '-B', 'feat', 'main');
      writeBin(name, gz(`?${PW}=${VAL}\n`));
      commit(work, `renamed ${name}`);
      const r = ciScan();
      expect([name, r.status]).toEqual([name, 1]);
      expect(r.stderr).toContain(`${name} (gzip):1: [credential]`);
    }
  });
  it('a file named .gz that is not gzip is a finding too', () => {
    git(work, 'checkout', '-q', '-b', 'feat', 'main');
    writeBin('fixtures/fake.gz', Buffer.from('not a gzip stream at all\n'));
    commit(work, 'fake');
    const r = ciScan();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[gzip]');
    expect(r.stderr).toContain('LFS pointer');
  });
  it('--history scans gzip contents and credentials too', () => {
    featWithGz('fixtures/h.gz', `?${PW}=${VAL}\n`);
    const r = spawnSync('node', [SCAN, '--history', '5', '--rev', 'feat', '--repo', work], { encoding: 'utf8', env: envFor() });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('fixtures/h.gz (gzip):1 [A:credential]');
  });
});

describe('the guard keeps its own files clean', () => {
  it('Layer A finds nothing in the scan, its tests, the hook, the CI workflow or the docs section', () => {
    const files = ['tools/privacy-scan.mjs', 'tools/privacy-scan-lib.mjs', 'tools/privacy-scan-lib.d.mts', 'tests/verify-privacy-scan.ts', 'tools/githooks/pre-push', '.github/workflows/privacy-scan.yml'];
    for (const f of files) {
      const p = join(ROOT, f);
      if (!existsSync(p)) continue;
      const hits: string[] = [];
      readFileSync(p, 'utf8').split('\n').forEach((l, i) => { for (const h of [...scanLayerA(l), ...scanCredentials(l)]) hits.push(`${f}:${i + 1} ${h.kind}`); });
      expect([f, hits]).toEqual([f, []]);
    }
  });
  it('and so does the CLAUDE.md section that documents it (the rest of that file is not this guard\'s)', () => {
    const doc = readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8');
    const start = doc.indexOf('## Privacy scan');
    expect(start).toBeGreaterThan(-1);
    const rest = doc.slice(start + 3);
    const next = rest.indexOf('\n## ');
    const section = next < 0 ? rest : rest.slice(0, next);
    expect(section.split('\n').flatMap((l) => scanLayerA(l))).toEqual([]);
  });
});
