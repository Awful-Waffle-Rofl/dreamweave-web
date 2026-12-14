// Runs at the end of a cache-mode vitest job (tools/sim-vitest.sh --cache-trace): joins vitest's JSON result with the per-file
// read traces into one small file the client pulls back (--pull .gate-cache-out/results.json).
// usage: node tools/gate-cache/job-finish.mjs <vitest json> <trace dir> <out file> <vitest exit code> <unhandled-errors json>
// vitest's JSON reporter does not carry unhandled errors or rejections (a test that passes and then throws from a timer leaves
// status "passed" in the JSON while vitest exits 1), so two more inputs decide whether this job may be recorded at all:
// the exit code, and the count tools/gate-cache/unhandled-reporter.mjs wrote. A job with unhandled errors, with no readable
// count, or one that exited non-zero without any failed file is TAINTED: every file is reported not-passed and nothing is stored.
// A file is "passed" only when vitest reports it passed AND every test in it passed: skipped, todo, pending, failed, timed out
// or a file-level error all count as not passed. Only passed files carry a trace.
import fs from 'node:fs';
import path from 'node:path';
import { sha1 } from '../lib/gate-cache.mjs';

const [jsonFile, traceDir, outFile, rcArg, unhandledFile] = process.argv.slice(2);
const root = process.cwd();
const files = {};
let parsed = null;
try { parsed = JSON.parse(fs.readFileSync(jsonFile, 'utf8')); } catch { /* no result file: the job reports nothing */ }
for (const tr of (parsed && parsed.testResults) || []) {
  const rel = path.relative(root, tr.name).split(path.sep).join('/');
  const as = tr.assertionResults || [];
  const passed = tr.status === 'passed' && as.length > 0 && as.every((a) => a.status === 'passed') && !tr.message;
  let trace = null;
  if (passed) {
    try { trace = JSON.parse(fs.readFileSync(path.join(traceDir, `${sha1(rel)}.json`), 'utf8')); } catch { trace = null; }
  }
  files[rel] = { status: passed ? 'passed' : (tr.status === 'failed' ? 'failed' : 'notpassed'), tests: as.length, trace };
}
let taint = null;
let unhandled = null;
try { unhandled = Number(JSON.parse(fs.readFileSync(unhandledFile, 'utf8')).count); } catch { /* handled below */ }
if (!Number.isFinite(unhandled)) taint = 'no unhandled-error count from the reporter';
else if (unhandled > 0) taint = `${unhandled} unhandled error(s) in the run`;
const rc = rcArg === undefined || rcArg === '' ? NaN : Number(rcArg);
const anyFailed = Object.values(files).some((f) => f.status === 'failed' || f.status === 'notpassed');
if (!taint && (!Number.isFinite(rc))) taint = 'no vitest exit code';
if (!taint && rc !== 0 && !anyFailed) taint = `vitest exited ${rc} with no failed file`;
if (taint) for (const f of Object.values(files)) { if (f.status === 'passed') f.status = 'notpassed'; f.trace = null; }
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify({ v: 1, node: Number(process.versions.node.split('.')[0]), files, ...(taint ? { tainted: taint } : {}) }));
if (taint) console.log(`CACHE_JOB tainted: ${taint}; nothing from this job will be recorded`);
const n = Object.keys(files).length;
const p = Object.values(files).filter((f) => f.status === 'passed').length;
console.log(`CACHE_JOB files=${n} passed=${p} traced=${Object.values(files).filter((f) => f.trace).length}`);
