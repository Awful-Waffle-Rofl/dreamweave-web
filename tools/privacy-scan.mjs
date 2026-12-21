#!/usr/bin/env node
/**
 * Privacy scan CLI (see tools/privacy-scan-lib.mjs for the rules). Scans what a push or a PR ADDS.
 *
 *   node tools/privacy-scan.mjs --pre-push [--upstream origin/main] [--remote origin]    reads git's pre-push stdin
 *   node tools/privacy-scan.mjs --base origin/main --head <sha>        a PR: merge-base(base, head)..head
 *   node tools/privacy-scan.mjs --history 200 [--rev origin/main]      noise measurement, always exits 0
 *   --layer-a-only   skip Layer B without a notice (CI: the personal file cannot exist there)
 *   --repo <dir>     repository to scan (default: the current directory)
 *
 * What is scanned: the added lines (binary files included, as text), the text inside every .gz file added or
 * modified (unpacked up to 64 MB; an unreadable or larger one is a finding), a credential written as a value, the message of every new commit, and the
 * path of every file added or renamed to. --pre-push also scans the author and committer identity of every new
 * commit, annotated tag messages and the pushed ref names; a PR run does not (an outside contributor's own
 * address is theirs to publish).
 *
 * --pre-push also (1) refreshes origin/main first, (2) refuses a ref that shares no history with it (a branch
 * built on pre-rewrite history), and (3) scans every new commit as well as the net diff, so a value added in one
 * commit and removed in the next is still caught. A commit that is already on origin/main is never scanned, so a
 * branch rebased onto a main that carries old matches is judged by its own commits only.
 *
 * Exit 0 clean (or overridden with DREAMWEAVE_ALLOW_PRIVATE_PUSH=1, loudly), 1 hits, 2 the scan itself failed:
 * a git error, an unusable Layer B file or pattern, a failed refresh of origin/main, a shallow clone or a missing
 * origin/main. A failed scan is never read as clean. DREAMWEAVE_PRIVACY_NO_FETCH=1 accepts a stale or missing
 * origin/main (no refresh, no rewrite check).
 *
 * A pushed ref, new or existing, is measured against what the remote's branches already have: the commits
 * scanned are `git rev-list <head> --not <the old tip's merge-base, if any> <upstream> <the tips git ls-remote
 * --heads <remote> reports, that exist here>` (the local remote-tracking refs only under
 * DREAMWEAVE_PRIVACY_NO_FETCH=1; when ls-remote fails the scan falls back to the old-tip merge-base, or for a new ref
 * the merge-base with the upstream, which reads more). The net diff is taken against each server-side boundary
 * commit and only what all of them show is reported. A branch cut from, or a ref advanced to a merge of, a long-lived
 * remote side branch is therefore judged by its own commits, not by that branch's history, which is already public.
 * The revisions go to git on stdin (a remote can have hundreds of branches). --remote names the remote being pushed
 * to (the hook passes git's own argument); default: the upstream's remote.
 */
import { spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { loadLayerB, patternsPath, scanCredentials, scanDiffStream, scanLayerA, scanLayerB } from './privacy-scan-lib.mjs';

const ZERO = '0'.repeat(40);
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_PRINTED = 60;
/** A gzip file is unpacked up to this many bytes (DREAMWEAVE_PRIVACY_GZ_MAX_BYTES overrides it, for tests); more is a finding. */
const GZ_MAX_BYTES = () => Number(process.env.DREAMWEAVE_PRIVACY_GZ_MAX_BYTES) || 64 * 1024 * 1024;
const NO_FETCH = () => process.env.DREAMWEAVE_PRIVACY_NO_FETCH === '1';

function git(repo, args, input) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', ...(input == null ? {} : { input }), maxBuffer: 256 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout || '').trim() };
}

/** At most this many server-side boundary commits serve as net-diff bases (fewest commits first); fewer bases only read more. */
const MAX_BASES = 8;

/**
 * The commits a server branch has that border the new ones: `rev-list --boundary head --not [base] upstream tips`.
 * Returns { nothing: true } when every commit is already on a server branch, { bases } (fewest commits up to head
 * first) otherwise, or null when git cannot tell (the caller then reads more).
 */
function boundaryBases(repo, lsha, base, upstream, exclude) {
  const rng = rangeSpec(lsha, base, upstream, exclude);
  const rl = git(repo, ['rev-list', '--boundary', ...rng.args], rng.input);
  if (!rl.ok) return null;
  if (!rl.out) return { nothing: true };
  const found = rl.out.split('\n').filter((l) => l.startsWith('-')).map((l) => l.slice(1).trim()).filter(Boolean);
  const counted = [];
  for (const b of found) {
    const n = Number(git(repo, ['rev-list', '--count', `${b}..${lsha}`]).out);
    if (Number.isFinite(n)) counted.push({ b, n });
  }
  counted.sort((x, y) => x.n - y.n);
  const bases = counted.slice(0, MAX_BASES).map((x) => x.b);
  return bases.length ? { bases } : null;
}

/**
 * What a pushed ref's new content is measured against: what the remote already has. Both for an existing ref and
 * for a NEW one, the commits to scan are exactly those no branch the remote has (`exclude`, see remoteExclude; nor
 * the upstream) has, so a branch cut from, or a ref advanced to a merge of, a long-lived remote side branch is judged
 * by its own commits, not by that side branch's history (already public). For an existing ref the merge-base with
 * its old tip stays the lower bound. The net diff is taken against the server-side boundary commits (`diffBases`,
 * see scanRange). No usable exclude set (null: unknown remote, ls-remote failed) falls back: an existing ref to the
 * merge-base with its old tip, a new one to the merge-base with the upstream (over-scan, never under).
 */
function resolveBase(repo, lsha, rsha, upstream, exclude) {
  if (rsha && rsha !== ZERO && git(repo, ['cat-file', '-e', `${rsha}^{commit}`]).ok) {
    const mb = git(repo, ['merge-base', rsha, lsha]);
    if (mb.ok && mb.out) {
      if (exclude) {
        const bb = boundaryBases(repo, lsha, mb.out, upstream, exclude);
        if (bb && bb.nothing) return { base: lsha, note: null, exclude, diffBases: [lsha] };
        if (bb) return { base: mb.out, note: null, exclude, diffBases: bb.bases };
      }
      return { base: mb.out, note: null, exclude: [] };
    }
  }
  if (exclude) {
    const bb = boundaryBases(repo, lsha, null, upstream, exclude);
    if (bb && bb.nothing) return { base: lsha, note: null, exclude, diffBases: [lsha] }; // every commit is already on a remote
    if (bb) return { base: bb.bases[0], note: null, exclude, diffBases: bb.bases };
  }
  const mb = git(repo, ['merge-base', lsha, upstream]);
  if (mb.ok && mb.out) return { base: mb.out, note: null, exclude: [] };
  const parent = git(repo, ['rev-parse', '--verify', '-q', `${lsha}~1`]);
  return {
    base: parent.ok ? parent.out : EMPTY_TREE,
    note: `no base found for ${lsha.slice(0, 12)} (no remote copy, no ${upstream}); scanning the tip commit only`,
    exclude: [],
  };
}

/**
 * The commits that stand for "what the remote has already": the tips `git ls-remote --heads <remote>` reports, which
 * exist locally (one `cat-file --batch-check` call for all of them). The server is asked, not the local
 * remote-tracking refs, because a branch deleted or force-pushed on the server (a purged leak) stays in a stale local
 * `refs/remotes/<remote>/*`, and a branch cut from it would then be read as public. A tip the server has and this
 * clone lacks is skipped (over-scan). Returns null when it cannot be known (no remote, ls-remote fails or times out):
 * the caller then falls back to the merge-base with the upstream, which scans more. DREAMWEAVE_PRIVACY_NO_FETCH=1 is
 * the offline mode and uses the local remote-tracking tips. The tips reach git on stdin (see rangeSpec).
 */
function remoteExclude(repo, remote) {
  if (!remote) return null;
  if (NO_FETCH()) {
    const r = git(repo, ['for-each-ref', '--format=%(objectname)', `refs/remotes/${remote}/`]);
    return r.ok ? [...new Set(r.out.split('\n').filter(Boolean))] : null;
  }
  const r = spawnSync('git', ['-C', repo, 'ls-remote', '--heads', remote], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0) return null;
  const shas = new Set();
  for (const row of (r.stdout || '').split('\n')) {
    const sha = row.split(/\s+/)[0];
    if (/^[0-9a-f]{40,64}$/.test(sha)) shas.add(sha);
  }
  if (shas.size === 0) return [];
  const bc = git(repo, ['cat-file', '--batch-check'], `${[...shas].join('\n')}\n`);
  const have = [];
  for (const row of bc.out.split('\n')) {
    const [sha, type] = row.split(' ');
    if (type === 'commit') have.push(sha);
  }
  return have;
}

/**
 * Stream a git command's stdout as lines, split on \n ONLY: readline also splits on a lone \r, which cut an added
 * line short and made the parser drop the rest of its hunk. Rejects on a non-zero exit.
 */
function gitLines(repo, args, input) {
  const child = spawn('git', ['-C', repo, '-c', 'core.quotepath=off', ...args], { stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  if (input != null) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args[0]} failed (${code}): ${err.trim()}`))));
  });
  async function* split() {
    const dec = new TextDecoder('utf-8');
    let rest = '';
    for await (const chunk of child.stdout) {
      rest += dec.decode(chunk, { stream: true });
      let nl;
      let from = 0;
      while ((nl = rest.indexOf('\n', from)) >= 0) { yield rest.slice(from, nl); from = nl + 1; }
      rest = rest.slice(from);
    }
    rest += dec.decode();
    if (rest) yield rest;
  }
  return { lines: split(), done };
}

/** stdout of a git command; throws when it fails (a failed scan is never a pass). */
function gitOut(repo, args, input) {
  const r = spawnSync('git', ['-C', repo, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...(input == null ? {} : { input }) });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed (${r.status}): ${(r.stderr || '').trim()}`);
  return r.stdout;
}

/**
 * Refresh the upstream branch, so a rewritten main is judged by what the remote has now. A failed refresh throws:
 * the rewrite guard against a stale copy proves nothing. DREAMWEAVE_PRIVACY_NO_FETCH=1 is the explicit opt-out.
 */
function refreshUpstream(repo, upstream) {
  if (NO_FETCH()) return;
  const [remote, ...rest] = upstream.split('/');
  if (!rest.length) return;
  const r = spawnSync('git', ['-C', repo, 'fetch', '--quiet', '--no-tags', remote, rest.join('/')], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0) {
    throw new Error(`could not refresh ${upstream} (offline, or the fetch timed out), so a rewritten main cannot be ruled out. Set DREAMWEAVE_PRIVACY_NO_FETCH=1 to accept the local copy`);
  }
}

/**
 * A pushed ref with no common ancestor with the upstream branch is built on history the upstream no longer has
 * (a rewrite), and pushing it would bring the old commits back. Returns the refusal text, or null. Throws when the
 * check cannot be made (shallow clone, no upstream), unless the NO_FETCH opt-out is set.
 */
function rewriteRefusal(repo, ref, head, upstream) {
  if (!git(repo, ['rev-parse', '--verify', '-q', `${upstream}^{commit}`]).ok) {
    if (NO_FETCH()) return null;
    throw new Error(`${upstream} does not exist here, so the rewrite check cannot run. Set DREAMWEAVE_PRIVACY_NO_FETCH=1 to skip it`);
  }
  if (git(repo, ['rev-parse', '--is-shallow-repository']).out === 'true') {
    if (NO_FETCH()) return null;
    throw new Error('this is a shallow clone, so the rewrite check cannot run. Set DREAMWEAVE_PRIVACY_NO_FETCH=1 to skip it');
  }
  if (git(repo, ['merge-base', head, upstream]).ok) return null;
  return `${ref} (${head.slice(0, 12)}) shares no history with ${upstream}: it is based on the pre-rewrite history of main.\n`
    + `  Rebase it onto the new main (git fetch origin, then git rebase --onto ${upstream} <the old main commit your work starts after> <branch>),\n`
    + '  or cherry-pick its commits onto a fresh branch from the new main. Pushing it as is would bring the old commits back.';
}

/** The range a scan covers, as git args plus the stdin they need: head, minus what the remote branch, the upstream and (a new ref) the remote's branches already have. */
function rangeSpec(head, base, upstream, exclude = []) {
  if (base === EMPTY_TREE) return { args: ['-n', '1', head], input: null };
  // The revisions go in on stdin (`^x` excludes x), never on the command line: a remote with hundreds of branches
  // would pass the Windows command-line limit.
  const lines = [head, ...(base ? [`^${base}`] : []), ...(upstream ? [`^${upstream}`] : []), ...exclude.map((x) => `^${x}`)];
  return { args: ['--stdin'], input: `${lines.join('\n')}\n` };
}

/**
 * What a push publishes besides file content: the message of every new commit, the path of every file it adds or
 * renames to (a path already on the base is not re-reported when the file is merely edited) and, for a push, the
 * identity on every new commit.
 * @param {(file: string, line: number|null, text: string, commit: string|null, waiver: boolean, layerAOnly?: boolean) => void} collect
 */
function scanMetadata(repo, base, diffBases, head, upstream, exclude, identity, collect) {
  const range = rangeSpec(head, base, upstream, exclude);
  for (const rec of gitOut(repo, ['log', '-z', '--format=%H%n%an <%ae>%n%cn <%ce>%n%B', ...range.args], range.input).split('\0')) {
    const lines = rec.split('\n');
    const sha = (lines[0] || '').trim();
    if (!sha) continue;
    const label = `commit ${sha.slice(0, 10)}`;
    if (identity) {
      collect(`${label} author`, null, lines[1] || '', null, false);
      if (lines[2] !== lines[1]) collect(`${label} committer`, null, lines[2] || '', null, false);
    }
    lines.slice(3).forEach((text, i) => collect(`${label} message`, i + 1, text, null, false));
  }
  const names = [
    ...gitOut(repo, ['log', '--no-merges', '-M', '--name-status', '--diff-filter=AR', '--format=COMMIT:%H', ...range.args], range.input).split('\n'),
    ...(base === EMPTY_TREE ? [] : netNames(repo, diffBases, head)),
  ];
  const seen = new Set();
  for (const row of names) {
    const cols = row.split('\t');
    if (cols.length < 2 || !/^[AR]/.test(cols[0])) continue; // COMMIT: markers and blanks
    const path = cols[cols.length - 1];
    if (seen.has(path)) continue;
    seen.add(path);
    collect(`${path} (file name)`, null, path, null, false);
  }
}

/** Name-status rows of the net diff against every base (a path counts only when each shows it added or renamed to). */
function netNames(repo, bases, head) {
  const runs = bases.map((b) => gitOut(repo, ['diff', '--name-status', '--diff-filter=AR', '-M', '--ignore-submodules', b, head]).split('\n'));
  const pathOf = (row) => row.split('\t').pop();
  const sets = runs.map((rows) => new Set(rows.map(pathOf)));
  return runs[0].filter((row) => sets.every((set) => set.has(pathOf(row))));
}

/** An annotated tag's own message and tagger line, and the ref name, as text. */
function scanRefMetadata(repo, ref, sha, collect) {
  collect(`ref ${ref}`, null, ref, null, false);
  if (ref.startsWith('refs/tags/') && git(repo, ['cat-file', '-t', sha]).out === 'tag') {
    gitOut(repo, ['cat-file', '-p', sha]).split('\n').forEach((text, i) => collect(`tag ${ref.slice(10)}`, i + 1, text, null, false));
  }
}

const GZ_MAX_DEPTH = 3;
const isGzip = (buf) => buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;

/**
 * Scan every gzip file the range adds or modifies, as the text it holds. git's diff shows a .gz as binary noise,
 * so the line scan cannot see inside one. A file is gzip when its name ends in .gz OR its first two bytes are 1f 8b
 * (a renamed file is still unpacked); a gzip inside a gzip is unpacked again, up to GZ_MAX_DEPTH levels. Unreadable,
 * over-cap and too-deeply-nested files are findings, never a silent pass. `rev` is where to read the blob from.
 */
function scanGzips(repo, rev, paths, collect, finding) {
  const cap = GZ_MAX_BYTES();
  for (const path of paths) {
    const label = `${path} (gzip)`;
    const r = spawnSync('git', ['-C', repo, 'show', `${rev}:${path}`], { maxBuffer: 1024 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git show ${rev.slice(0, 10)}:${path} failed: ${String(r.stderr || '').trim()}`);
    let buf = r.stdout;
    if (!/\.gz$/i.test(path) && !isGzip(buf)) continue;
    let depth = 0;
    let failed = false;
    while (true) {
      try {
        buf = gunzipSync(buf, { maxOutputLength: cap });
      } catch (e) {
        const tooBig = /** @type {NodeJS.ErrnoException} */ (e).code === 'ERR_BUFFER_TOO_LARGE';
        finding(label, tooBig ? `gzip file unpacks past the ${cap}-byte cap, so it cannot be scanned` : `not a readable gzip file (${e.code || e.message}; an LFS pointer, a truncated or renamed file?), so it cannot be scanned`);
        failed = true;
        break;
      }
      if (!isGzip(buf)) break;
      if (++depth >= GZ_MAX_DEPTH) { finding(label, `gzip nested more than ${GZ_MAX_DEPTH} levels deep, so it cannot be scanned`); failed = true; break; }
    }
    if (failed) continue;
    buf.toString('utf8').split('\n').forEach((l, i) => collect(label, i + 1, l, null, false));
  }
}

/** Paths the range adds or modifies that git calls binary (numstat prints `-` for them) or that end in .gz. */
function gzCandidates(numstat) {
  const out = new Set();
  for (const l of numstat.split('\n')) {
    const m = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(l);
    if (m && (m[1] === '-' || /\.gz$/i.test(m[3]))) out.add(m[3]);
  }
  return [...out];
}

async function scanRange(repo, base, head, layerB, { upstream, identity, ref, exclude = [], diffBases = null }) {
  const hits = [];
  const mkCollect = (hits) => (file, line, text, commit, waiver = true) => {
    // A UTF-16 file (PowerShell 5.1 writes one by default) reaches us as text full of NULs: scan it with them stripped too.
    for (const t of text.includes('\0') ? [text, text.replace(/\0/g, '')] : [text]) {
      const have = (layer, h) => hits.some((x) => x.file === file && x.line === line && x.layer === layer && x.text === h.text);
      for (const h of scanLayerA(t, { waiver })) if (!have('A', h)) hits.push({ file, line, layer: 'A', commit, ...h });
      if (!String(file).endsWith('(file name)')) for (const h of scanCredentials(t, { waiver, file })) if (!have('A', h)) hits.push({ file, line, layer: 'A', commit, ...h });
      if (layerB.regexes.length) for (const h of scanLayerB(t, layerB.regexes, layerB.lines)) if (!have('B', h)) hits.push({ file, line, layer: 'B', commit, ...h });
    }
  };
  const collect = mkCollect(hits);
  // Every commit the push adds, one by one (a value added in one commit and removed in the next never reaches
  // the net diff below). Merge commits show no diff here; their resolution is covered by the net diff. --text
  // makes git show a file it calls binary (one NUL byte is enough) as the text it also is.
  const common = ['-U0', '--text', '--no-color', '--no-ext-diff', '--no-textconv'];
  const rs = rangeSpec(head, base, upstream, exclude);
  const gl = gitLines(repo, ['log', '-p', ...common, '--no-merges', '--format=COMMIT:%H', ...rs.args], rs.input);
  await scanDiffStream(gl.lines, collect);
  await gl.done;
  // The net diff starts where the branch leaves the upstream, so what main already has (after a rebase or a
  // merge from main) is not re-read. The cost: a leak an earlier, overridden push already published is read again.
  // When the server's branches are known (diffBases: the commits on a server branch next to the new ones), the net
  // diff is taken against EACH of them and only what every one of them shows is reported: a line that is on any
  // server branch is public, a line that is on none of them is new, so nothing new is missed.
  let bases = diffBases;
  if (!bases) {
    let diffBase = base;
    if (upstream && base !== EMPTY_TREE) {
      const mb = git(repo, ['merge-base', head, upstream]);
      if (mb.ok && mb.out) diffBase = mb.out;
    }
    bases = [diffBase];
  }
  const netRuns = [];
  for (const b of bases) {
    const tmp = [];
    const c = mkCollect(tmp);
    const g = gitLines(repo, ['diff', ...common, '--ignore-submodules', b, head]);
    await scanDiffStream(g.lines, (file, line, text) => c(file, line, text, null));
    await g.done;
    netRuns.push(tmp);
  }
  const loose = (h) => `${h.file}\0${h.layer}\0${h.text}`;
  const inEvery = netRuns.slice(1).map((run) => new Set(run.map(loose)));
  for (const h of netRuns[0] || []) if (inEvery.every((set) => set.has(loose(h)))) hits.push(h);
  // Gzip content: each commit's own copy (a value added in one commit and removed in the next), then the net result.
  {
    const per = gitOut(repo, ['log', '--no-merges', '--no-renames', '--numstat', '--diff-filter=AM', '--format=COMMIT:%H', ...rs.args], rs.input);
    let sha = null;
    const chunks = new Map();
    for (const l of per.split('\n')) {
      if (l.startsWith('COMMIT:')) { sha = l.slice(7); continue; }
      if (sha && l) chunks.set(sha, `${chunks.get(sha) || ''}${l}\n`);
    }
    for (const [c, ns] of chunks) scanGzips(repo, c, gzCandidates(ns), (f, ln, t, _c, w) => collect(f, ln, t, c, w), (f, t) => hits.push({ file: f, line: null, layer: 'A', commit: c, kind: 'gzip', text: t }));
    const netSets = base === EMPTY_TREE ? [] : bases.map((b) => new Set(gzCandidates(gitOut(repo, ['diff', '--numstat', '--no-renames', '--diff-filter=AM', '--ignore-submodules', b, head]))));
    const net = netSets.length ? [...netSets[0]].filter((x) => netSets.every((set) => set.has(x))) : [];
    scanGzips(repo, head, net, collect, (f, t) => hits.push({ file: f, line: null, layer: 'A', commit: null, kind: 'gzip', text: t }));
  }
  scanMetadata(repo, base, bases, head, upstream, exclude, identity, collect);
  if (ref) scanRefMetadata(repo, ref, head, collect);
  // The net diff repeats most of what the per-commit pass found: keep one report per file and text.
  const seen = new Set();
  return hits.filter((h) => {
    const key = `${h.file}\0${h.layer}\0${h.text}\0${h.line}`;
    const loose = `${h.file}\0${h.layer}\0${h.text}`;
    if (!h.commit && seen.has(loose)) return false;
    seen.add(key); seen.add(loose);
    return true;
  });
}

function tilde(p) {
  const home = process.env.HOME || homedir();
  return home && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

function report(hits) {
  for (const h of hits.slice(0, MAX_PRINTED)) {
    // Layer B never says which pattern matched: it only reports the text.
    console.error(`  ${h.file}${h.line == null ? '' : `:${h.line}`}: [${h.kind}] ${h.text}${h.commit ? `  (commit ${h.commit.slice(0, 10)})` : ''}`);
  }
  if (hits.length > MAX_PRINTED) console.error(`  ... and ${hits.length - MAX_PRINTED} more`);
}

function parseArgs(argv) {
  const o = { upstream: 'origin/main', repo: process.cwd(), rev: 'origin/main', remote: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pre-push') o.prePush = true;
    else if (a === '--layer-a-only') o.layerAOnly = true;
    else if (['--base', '--head', '--upstream', '--repo', '--history', '--rev', '--remote'].includes(a)) o[a.slice(2)] = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function history(o, layerB) {
  const n = Number(o.history);
  const g = gitLines(o.repo, ['log', '-p', '-U0', '--text', '--first-parent', '--no-color', '--no-ext-diff', '--no-textconv', '-n', String(n), '--format=COMMIT:%H', o.rev]);
  const hits = [];
  const commits = new Set();
  await scanDiffStream(g.lines, (file, line, text, commit) => {
    const all = [...scanLayerA(text), ...scanCredentials(text, { file })].map((h) => ({ file, line, layer: 'A', commit, ...h }));
    if (layerB.regexes.length) all.push(...scanLayerB(text, layerB.regexes, layerB.lines).map((h) => ({ file, line, layer: 'B', commit, ...h })));
    for (const h of all) { hits.push(h); commits.add(commit); }
  });
  await g.done;
  // Gzip contents of the same commits (a diff shows a .gz as noise).
  const add = (commit) => (file, line, text) => {
    const all = [...scanLayerA(text), ...scanCredentials(text, { waiver: false, file })].map((h) => ({ file, line, layer: 'A', commit, ...h }));
    if (layerB.regexes.length) all.push(...scanLayerB(text, layerB.regexes, layerB.lines).map((h) => ({ file, line, layer: 'B', commit, ...h })));
    for (const h of all) { hits.push(h); commits.add(commit); }
  };
  let sha = null;
  const chunks = new Map();
  for (const l of gitOut(o.repo, ['log', '--first-parent', '--no-renames', '--numstat', '--diff-filter=AM', '-n', String(n), '--format=COMMIT:%H', o.rev]).split('\n')) {
    if (l.startsWith('COMMIT:')) { sha = l.slice(7); continue; }
    if (sha && l) chunks.set(sha, `${chunks.get(sha) || ''}${l}\n`);
  }
  for (const [c, ns] of chunks) {
    const a = add(c);
    scanGzips(o.repo, c, gzCandidates(ns), (f, ln, t) => a(f, ln, t), (f, t) => { hits.push({ file: f, line: null, layer: 'A', commit: c, kind: 'gzip', text: t }); commits.add(c); });
  }
  const byKind = {};
  for (const h of hits) byKind[`${h.layer}:${h.kind}`] = (byKind[`${h.layer}:${h.kind}`] || 0) + 1;
  console.log(JSON.stringify({ commitsScanned: n, commitsWithHits: commits.size, hitLines: hits.length, byKind }, null, 2));
  for (const h of hits) console.log(`${h.commit.slice(0, 10)} ${h.file}:${h.line} [${h.layer}:${h.kind}] ${h.text}`);
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const bPath = patternsPath();
  const layerB = o.layerAOnly ? { regexes: [], lines: [], skipped: null } : loadLayerB(bPath);
  if (layerB.skipped) console.error(`privacy-scan: Layer B skipped (${layerB.skipped}; expected at ${tilde(bPath)}). Layer A still ran.`);

  if (o.history) { await history(o, layerB); return 0; }

  /** @type {{base: string, head: string, label: string, upstream?: string, identity?: boolean, ref?: string, exclude?: string[], diffBases?: string[]}[]} */
  const ranges = [];
  const refusals = [];
  if (o.prePush) {
    refreshUpstream(o.repo, o.upstream);
    const upstream = git(o.repo, ['rev-parse', '--verify', '-q', `${o.upstream}^{commit}`]).ok ? o.upstream : undefined;
    // What the remote has already, asked once, on the first pushed ref that is not a delete. The remote being pushed to is the name git hands the hook (a URL is not one), else the upstream's.
    let remoteTips;
    let asked = false;
    const serverTips = () => {
      if (asked) return remoteTips;
      asked = true;
      const named = o.remote && git(o.repo, ['remote', 'get-url', o.remote]).ok ? o.remote : '';
      const remote = named || (o.upstream.includes('/') ? o.upstream.split('/')[0] : '');
      remoteTips = remoteExclude(o.repo, remote);
      if (!remoteTips) {
        console.error(`privacy-scan: could not ask ${remote || 'any remote'} which branches it has (${remote ? 'git ls-remote failed or timed out' : 'no remote is known'}), so this push is measured against the old tip of each ref (or ${o.upstream} for a new one) instead: commits a side branch already published are read again.`);
      }
      return remoteTips;
    };
    for (const row of (await readStdin()).split('\n')) {
      const [lref, lsha, , rsha] = row.trim().split(/\s+/);
      if (!lsha || lsha === ZERO) continue; // a delete pushes no content
      const { base, note, exclude, diffBases } = resolveBase(o.repo, lsha, rsha, o.upstream, serverTips());
      if (note) console.error(`privacy-scan: ${note}`);
      const refusal = rewriteRefusal(o.repo, lref, lsha, o.upstream);
      if (refusal) refusals.push(refusal);
      ranges.push({ base, head: lsha, label: lref, upstream, identity: true, ref: lref, exclude, diffBases });
    }
  } else if (o.base && o.head) {
    const mb = git(o.repo, ['merge-base', o.base, o.head]);
    if (!mb.ok || !mb.out) throw new Error(`no merge-base between ${o.base} and ${o.head}`);
    ranges.push({ base: mb.out, head: o.head, label: o.head });
  } else {
    throw new Error('give --pre-push, or --base and --head, or --history N');
  }

  const hits = [];
  for (const r of ranges) hits.push(...(await scanRange(o.repo, r.base, r.head, layerB, r)));
  if (hits.length === 0 && refusals.length === 0) return 0;

  if (process.env.DREAMWEAVE_ALLOW_PRIVATE_PUSH === '1') {
    console.error('################################################################');
    console.error(`WARNING: DREAMWEAVE_ALLOW_PRIVATE_PUSH=1: pushing ${hits.length} private-looking value(s) to a PUBLIC repository${refusals.length ? ' and a ref built on pre-rewrite history' : ''}:`);
    for (const r of refusals) console.error(r);
    report(hits);
    console.error('Once pushed they are public for good. Say so in the session report.');
    console.error('################################################################');
    return 0;
  }
  for (const r of refusals) console.error(`BLOCKED: ${r}`);
  if (hits.length === 0) {
    console.error('Override, loudly: DREAMWEAVE_ALLOW_PRIVATE_PUSH=1 git push ...');
    return 1;
  }
  console.error(`BLOCKED: ${hits.length} private-looking value(s) in what this push adds (the repository is PUBLIC):`);
  report(hits);
  const kinds = new Set(hits.map((h) => h.kind));
  const other = [...kinds].some((k) => k !== 'credential' && k !== 'gzip');
  if (other) {
    console.error('Remove or replace them (jdoe, /home/jdoe and 192.168.1.50 are the usual placeholders), then push again.');
    console.error('A documented example in file content that must look real: add "privacy-scan: allow <the exact value>" on the same line (Layer A only).');
  }
  if (kinds.has('credential')) {
    console.error('A credential: write REDACTED instead of the value, or move the secret to local config or an environment variable (a lab account password is a credential too).');
    console.error('A fixture that needs a fake one: build the string from pieces, or add "privacy-scan: allow <name>=<value>" on the same line (not inside a gzip file).');
  }
  if (kinds.has('gzip')) {
    console.error('A [gzip] finding: regenerate the file as a plain gzip under the cap with the secrets redacted BEFORE compressing (tools/slice-trace.ts redacts), or store it uncompressed. An allow marker cannot live inside a gzip file.');
  }
  console.error('Override, loudly: DREAMWEAVE_ALLOW_PRIVATE_PUSH=1 git push ...');
  return 1;
}

main().then((code) => process.exit(code), (e) => {
  console.error(`privacy-scan: the scan itself failed, so the push is NOT cleared: ${e.message}`);
  process.exit(2);
});
