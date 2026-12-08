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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { scanLayerA, scanLayerB, loadLayerB, scanDiffStream } from '../tools/privacy-scan-lib.mjs';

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
  const env: Record<string, string | undefined> = { ...process.env, ...GIT_ENV, HOME: dir, DREAMWEAVE_PRIVATE_PATTERNS: join(dir, 'no-such-patterns.txt'), ...extra };
  // The ambient shell must not decide a test.
  if (!('DREAMWEAVE_ALLOW_PRIVATE_PUSH' in extra)) delete env.DREAMWEAVE_ALLOW_PRIVATE_PUSH;
  if (!('DREAMWEAVE_PRIVACY_NO_FETCH' in extra)) delete env.DREAMWEAVE_PRIVACY_NO_FETCH;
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
  it('honours the waiver marker on the same line, in Layer A only', () => {
    const line = `${unixHome(USER_A)} // privacy-scan: allow`;
    expect(scanLayerA(line)).toEqual([]);
    expect(scanLayerB(line, [/casey/gi]).length).toBe(1);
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
  it('scans only the new commits when the branch is already on the remote', () => {
    branchWith('feat', { 'a.md': `${unixHome(USER_A)}\n` });
    const leaked = git(work, 'rev-parse', 'feat');
    git(work, 'push', '-q', '--no-verify', 'origin', 'feat');
    write(work, 'b.md', 'clean\n');
    commit(work, 'more');
    const r = prePush(work, [{ ref: 'refs/heads/feat', sha: git(work, 'rev-parse', 'feat'), remoteSha: leaked }]);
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
    const r = pushBranch('feat'); // DREAMWEAVE_PRIVATE_PATTERNS points at a missing file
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
  it('names a bad line by NUMBER only, ignores it, and keeps the other patterns', () => {
    writeFileSync(patterns, `(unclosed\n.*\n${HOST_NAME}\n`);
    const l = loadLayerB(patterns);
    expect(l.regexes).toHaveLength(1);
    expect(l.warnings).toEqual(['line 1 is not a valid regular expression and was ignored', 'line 2 matches the empty string and was ignored']);
    expect(scanLayerB(`x ${HOST_NAME}`, l.regexes)).toEqual([{ kind: 'personal pattern', text: HOST_NAME }]);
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
  function hook(refs: string, extra: Record<string, string> = {}) {
    const r = spawnSync('bash', [PREPUSH], { cwd: work, input: refs, encoding: 'utf8', env: envFor(extra) });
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
  it('the override env works through the hook too', () => {
    branchWith('bad', { 'docs/a.md': `${unixHome(USER_A)}\n` });
    const r = hook(`refs/heads/bad ${git(work, 'rev-parse', 'bad')} refs/heads/bad ${ZERO}\n`, { DREAMWEAVE_ALLOW_PRIVATE_PUSH: '1' });
    expect(r.code).toBe(0);
    expect(r.err).toContain('WARNING');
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

describe('the guard keeps its own files clean', () => {
  it('Layer A finds nothing in the scan, its tests, the hook, the CI workflow or the docs section', () => {
    const files = ['tools/privacy-scan.mjs', 'tools/privacy-scan-lib.mjs', 'tools/privacy-scan-lib.d.mts', 'tests/verify-privacy-scan.ts', 'tools/githooks/pre-push', '.github/workflows/privacy-scan.yml'];
    for (const f of files) {
      const p = join(ROOT, f);
      if (!existsSync(p)) continue;
      const hits: string[] = [];
      readFileSync(p, 'utf8').split('\n').forEach((l, i) => { for (const h of scanLayerA(l)) hits.push(`${f}:${i + 1} ${h.kind}`); });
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
