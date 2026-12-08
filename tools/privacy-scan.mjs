#!/usr/bin/env node
/**
 * Privacy scan CLI (see tools/privacy-scan-lib.mjs for the rules). Scans the lines a push or a PR ADDS.
 *
 *   node tools/privacy-scan.mjs --pre-push [--upstream origin/main]    reads git's pre-push stdin
 *   node tools/privacy-scan.mjs --base origin/main --head <sha>        a PR: merge-base(base, head)..head
 *   node tools/privacy-scan.mjs --history 200 [--rev origin/main]      noise measurement, always exits 0
 *   --layer-a-only   skip Layer B without a notice (CI: the personal file cannot exist there)
 *   --repo <dir>     repository to scan (default: the current directory)
 *
 * Besides file content it scans the message of every new commit and the path of every file the push adds or
 * renames to (Layer A and B alike).
 *
 * --pre-push also (1) refreshes origin/main first (DREAMWEAVE_PRIVACY_NO_FETCH=1 skips), (2) refuses a ref that
 * shares no history with origin/main (a branch built on pre-rewrite history), and (3) scans every commit the push
 * adds as well as the net diff, so a value added in one commit and removed in the next is still caught.
 *
 * Exit 0 clean (or overridden with DREAMWEAVE_ALLOW_PRIVATE_PUSH=1, loudly), 1 hits, 2 the scan itself failed.
 * A failed scan is never read as clean.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { loadLayerB, patternsPath, scanDiffStream, scanLayerA, scanLayerB } from './privacy-scan-lib.mjs';

const ZERO = '0'.repeat(40);
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_PRINTED = 60;

function git(repo, args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout || '').trim() };
}

/** The commit a pushed ref's new content is measured against: what the remote already has. */
function resolveBase(repo, lsha, rsha, upstream) {
  if (rsha && rsha !== ZERO && git(repo, ['cat-file', '-e', `${rsha}^{commit}`]).ok) {
    const mb = git(repo, ['merge-base', rsha, lsha]);
    if (mb.ok && mb.out) return { base: mb.out, note: null };
  }
  const mb = git(repo, ['merge-base', lsha, upstream]);
  if (mb.ok && mb.out) return { base: mb.out, note: null };
  const parent = git(repo, ['rev-parse', '--verify', '-q', `${lsha}~1`]);
  return {
    base: parent.ok ? parent.out : EMPTY_TREE,
    note: `no base found for ${lsha.slice(0, 12)} (no remote copy, no ${upstream}); scanning the tip commit only`,
  };
}

/** Stream a git command's stdout as lines; rejects on a non-zero exit. */
function gitLines(repo, args) {
  const child = spawn('git', ['-C', repo, '-c', 'core.quotepath=off', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args[0]} failed (${code}): ${err.trim()}`))));
  });
  return { lines: createInterface({ input: child.stdout, crlfDelay: Infinity }), done };
}

/** Best-effort fetch of the upstream branch, so a rewritten main is judged by what the remote has now. */
function refreshUpstream(repo, upstream) {
  if (process.env.DREAMWEAVE_PRIVACY_NO_FETCH === '1') return;
  const [remote, ...rest] = upstream.split('/');
  if (!rest.length) return;
  const r = spawnSync('git', ['-C', repo, 'fetch', '--quiet', '--no-tags', remote, rest.join('/')], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0) console.error(`privacy-scan: could not refresh ${upstream} (offline?); judging against the local copy`);
}

/**
 * A pushed ref with no common ancestor with the upstream branch is built on history the upstream no longer has
 * (a rewrite), and pushing it would bring the old commits back. Returns the refusal text, or null.
 */
function rewriteRefusal(repo, ref, head, upstream) {
  if (!git(repo, ['rev-parse', '--verify', '-q', `${upstream}^{commit}`]).ok) return null; // nothing to compare against
  if (git(repo, ['rev-parse', '--is-shallow-repository']).out === 'true') return null; // a shallow clone has no usable merge-base
  if (git(repo, ['merge-base', head, upstream]).ok) return null;
  return `${ref} (${head.slice(0, 12)}) shares no history with ${upstream}: it is based on the pre-rewrite history of main.\n`
    + `  Rebase it onto the new main (git fetch origin, then git rebase --onto ${upstream} <the old main commit your work starts after> <branch>),\n`
    + '  or cherry-pick its commits onto a fresh branch from the new main. Pushing it as is would bring the old commits back.';
}

/** stdout of a git command; throws when it fails (a failed scan is never a pass). */
function gitOut(repo, args) {
  const r = spawnSync('git', ['-C', repo, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed (${r.status}): ${(r.stderr || '').trim()}`);
  return r.stdout;
}

/**
 * What a push publishes besides file content: the message of every new commit, and the path of every file the
 * push adds or renames to (a path already on the base is not re-reported when the file is merely edited).
 */
function scanMetadata(repo, base, head, collect) {
  const range = base === EMPTY_TREE ? ['-n', '1', head] : [head, '--not', base];
  for (const rec of gitOut(repo, ['log', '-z', '--format=%H%n%B', ...range]).split('\0')) {
    const nl = rec.indexOf('\n');
    const sha = (nl < 0 ? rec : rec.slice(0, nl)).trim();
    if (!sha) continue;
    (nl < 0 ? [] : rec.slice(nl + 1).split('\n')).forEach((text, i) => collect(`commit ${sha.slice(0, 10)} message`, i + 1, text, null));
  }
  const names = [
    ...gitOut(repo, ['log', '--no-merges', '-M', '--name-status', '--diff-filter=AR', '--format=COMMIT:%H', ...range]).split('\n'),
    ...(base === EMPTY_TREE ? [] : gitOut(repo, ['diff', '--name-status', '--diff-filter=AR', '-M', '--ignore-submodules', base, head]).split('\n')),
  ];
  const seen = new Set();
  for (const row of names) {
    const cols = row.split('\t');
    if (cols.length < 2 || !/^[AR]/.test(cols[0])) continue; // COMMIT: markers and blanks
    const path = cols[cols.length - 1];
    if (seen.has(path)) continue;
    seen.add(path);
    collect(`${path} (file name)`, null, path, null);
  }
}

async function scanRange(repo, base, head, layerB) {
  const hits = [];
  const collect = (file, line, text, commit) => {
    for (const h of scanLayerA(text)) hits.push({ file, line, layer: 'A', commit, ...h });
    if (layerB.regexes.length) for (const h of scanLayerB(text, layerB.regexes)) hits.push({ file, line, layer: 'B', commit, ...h });
  };
  // Every commit the push adds, one by one (a value added in one commit and removed in the next never reaches
  // the net diff below). Merge commits show no diff here; their resolution is covered by the net diff.
  const logArgs = ['log', '-p', '-U0', '--no-merges', '--no-color', '--no-ext-diff', '--no-textconv', '--format=COMMIT:%H'];
  const gl = base === EMPTY_TREE ? gitLines(repo, [...logArgs, '-n', '1', head]) : gitLines(repo, [...logArgs, head, '--not', base]);
  await scanDiffStream(gl.lines, collect);
  await gl.done;
  const g = gitLines(repo, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules', base, head]);
  await scanDiffStream(g.lines, (file, line, text) => collect(file, line, text, null));
  await g.done;
  scanMetadata(repo, base, head, collect);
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
  const o = { upstream: 'origin/main', repo: process.cwd(), rev: 'origin/main' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pre-push') o.prePush = true;
    else if (a === '--layer-a-only') o.layerAOnly = true;
    else if (['--base', '--head', '--upstream', '--repo', '--history', '--rev'].includes(a)) o[a.slice(2)] = argv[++i];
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
  const g = gitLines(o.repo, ['log', '-p', '-U0', '--first-parent', '--no-color', '--no-ext-diff', '--no-textconv', '-n', String(n), '--format=COMMIT:%H', o.rev]);
  const hits = [];
  const commits = new Set();
  await scanDiffStream(g.lines, (file, line, text, commit) => {
    const all = scanLayerA(text).map((h) => ({ file, line, layer: 'A', commit, ...h }));
    if (layerB.regexes.length) all.push(...scanLayerB(text, layerB.regexes).map((h) => ({ file, line, layer: 'B', commit, ...h })));
    for (const h of all) { hits.push(h); commits.add(commit); }
  });
  await g.done;
  const byKind = {};
  for (const h of hits) byKind[`${h.layer}:${h.kind}`] = (byKind[`${h.layer}:${h.kind}`] || 0) + 1;
  console.log(JSON.stringify({ commitsScanned: n, commitsWithHits: commits.size, hitLines: hits.length, byKind }, null, 2));
  for (const h of hits) console.log(`${h.commit.slice(0, 10)} ${h.file}:${h.line} [${h.layer}:${h.kind}] ${h.text}`);
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const bPath = patternsPath();
  const layerB = o.layerAOnly ? { regexes: [], skipped: null, warnings: [] } : loadLayerB(bPath);
  if (layerB.skipped) console.error(`privacy-scan: Layer B skipped (${layerB.skipped}; expected at ${tilde(bPath)}). Layer A still ran.`);
  for (const w of layerB.warnings) console.error(`privacy-scan: personal patterns ${w}`);

  if (o.history) { await history(o, layerB); return 0; }

  /** @type {{base: string, head: string, label: string}[]} */
  const ranges = [];
  const refusals = [];
  if (o.prePush) {
    refreshUpstream(o.repo, o.upstream);
    for (const row of (await readStdin()).split('\n')) {
      const [lref, lsha, , rsha] = row.trim().split(/\s+/);
      if (!lsha || lsha === ZERO) continue; // a delete pushes no content
      const { base, note } = resolveBase(o.repo, lsha, rsha, o.upstream);
      if (note) console.error(`privacy-scan: ${note}`);
      const refusal = rewriteRefusal(o.repo, lref, lsha, o.upstream);
      if (refusal) refusals.push(refusal);
      ranges.push({ base, head: lsha, label: lref });
    }
  } else if (o.base && o.head) {
    const mb = git(o.repo, ['merge-base', o.base, o.head]);
    if (!mb.ok || !mb.out) throw new Error(`no merge-base between ${o.base} and ${o.head}`);
    ranges.push({ base: mb.out, head: o.head, label: o.head });
  } else {
    throw new Error('give --pre-push, or --base and --head, or --history N');
  }

  const hits = [];
  for (const r of ranges) hits.push(...(await scanRange(o.repo, r.base, r.head, layerB)));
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
  console.error(`BLOCKED: ${hits.length} private-looking value(s) in the lines this push adds (the repository is PUBLIC):`);
  report(hits);
  console.error('Remove or replace them (jdoe, /home/jdoe and 192.168.1.50 are the usual placeholders), then push again.');
  console.error('A documented example that must look real: put "privacy-scan: allow" on the same line (Layer A only).');
  console.error('Override, loudly: DREAMWEAVE_ALLOW_PRIVATE_PUSH=1 git push ...');
  return 1;
}

main().then((code) => process.exit(code), (e) => {
  console.error(`privacy-scan: the scan itself failed, so the push is NOT cleared: ${e.message}`);
  process.exit(2);
});
