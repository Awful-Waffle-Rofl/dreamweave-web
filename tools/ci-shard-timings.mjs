#!/usr/bin/env node
// Regenerates tests/_harness/shard-timings.json, the per-file seconds that tests/_harness/shard-sequencer.ts
// uses to balance the CI test shards by duration.
//
// How to run (about once a month, or when a CI run shows one shard far slower than the rest):
//   1. Download the vitest reports of a few recent green CI runs on main or on a PR (3 is enough: the median
//      of several runs smooths out runner noise):
//        gh run download <run id> -R Awful-Waffle-Rofl/dreamweave-web -D /tmp/shard-timings/<run id> -p 'vitest-shard-*'
//   2. node tools/ci-shard-timings.mjs /tmp/shard-timings/<run1> /tmp/shard-timings/<run2> /tmp/shard-timings/<run3>
//      (each argument is a directory searched recursively for shard-<n>.json; --out <file> overrides the target)
//   3. Commit the rewritten file. A stale file only costs balance, never correctness: files missing from it get the
//      median, and the shards always cover every test file.
//
// A file's time is the JSON reporter's endTime - startTime, as tools/ci-report.mjs prints it; the value kept is the
// median over the runs given. Seconds are rounded to 0.1.
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const oi = argv.indexOf('--out');
const out = oi >= 0 ? resolve(argv.splice(oi, 2)[1]) : join(REPO, 'tests/_harness/shard-timings.json');
const dirs = argv;
if (!dirs.length) {
  console.error('usage: node tools/ci-shard-timings.mjs [--out <file>] <reports dir> [<reports dir> ...]');
  process.exit(2);
}

const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const median = (v) => { const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const norm = (p) => p.replace(/\\/g, '/');

const perFile = new Map(); // repo-relative path -> seconds, one entry per run
for (const dir of dirs) {
  const reports = walk(dir).filter((f) => /shard-\d+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(f, 'utf8')));
  if (!reports.length) { console.error(`no shard-<n>.json under ${dir}`); process.exit(2); }
  const results = reports.flatMap((r) => r.testResults);
  // CI paths are absolute (/home/runner/work/<repo>/<repo>/tests/x.ts): cut at the first top-level source folder.
  const cut = (n) => { const m = /^(.*?)\/((?:tests|packages|services|tools)\/.+)$/.exec(n); return m ? m[2] : n; };
  for (const t of results) {
    const key = cut(norm(t.name));
    const s = (t.endTime - t.startTime) / 1000;
    if (!perFile.has(key)) perFile.set(key, []);
    perFile.get(key).push(s);
  }
}
const files = {};
for (const k of [...perFile.keys()].sort()) files[k] = Math.round(median(perFile.get(k)) * 10) / 10;
writeFileSync(out, JSON.stringify({ _comment: 'Per-file seconds for tests/_harness/shard-sequencer.ts. Regenerate with tools/ci-shard-timings.mjs (see its header).', runs: dirs.length, files }, null, 1) + '\n');
console.log(`${Object.keys(files).length} files, ${dirs.length} run(s) -> ${out}`);
