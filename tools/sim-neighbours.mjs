#!/usr/bin/env node
// sim-neighbours: did any other job share the machine while a sim job ran? The neighbour check of a paired perf A/B submitted --class batch
// (a batch job does not own the machine; an --class exclusive one does, per the sim queue doctrine).
//
//   node tools/sim-neighbours.mjs <job id> [--since 2d]
//
// Reads `sim-history --json` (written to a temp FILE, not a pipe: the report is cut at 64 KiB when stdout is a pipe), takes the job's attempt (machine, started_at, ended_at), and lists every OTHER
// job attempt on that machine whose run window overlaps it, with its class, label and the overlap in seconds. It also prints the machine facts the manager recorded at the grant: units_used
// (heavy units in use on the machine, this job included) and foreign_heavy (heavy work the manager does not own, such as the owner's own build). The job's window is the whole run, a superset of its
// arms, so a clean result covers every arm and "dirty" is conservative.
// Limits: it sees only jobs the queue knows (a process the owner starts by hand shows only as foreign_heavy at the grant, never later). Exit 0 no overlap and no foreign load at the grant,
// 1 an overlap or foreign load (printed), 2 usage or the job is not in the history.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, openSync, closeSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const id = args.find((a) => !a.startsWith('--'));
const si = args.indexOf('--since');
const since = si >= 0 ? args[si + 1] : '2d';
if (!id) { console.error('usage: node tools/sim-neighbours.mjs <job id> [--since 2d]'); process.exit(2); }

const dir = mkdtempSync(join(tmpdir(), 'simnb-'));
const file = join(dir, 'h.json');
const fd = openSync(file, 'w');
const r = spawnSync('sim-history', ['--since', since, '--json'], { stdio: ['ignore', fd, 'inherit'] });
closeSync(fd);
let jobs;
try { if (r.status !== 0) throw new Error(`sim-history exited ${r.status}`); jobs = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { console.error(`sim-neighbours: ${e.message}`); process.exit(2); } finally { rmSync(dir, { recursive: true, force: true }); }

const mine = jobs.find((j) => j.id === id || j.id.endsWith(id));
if (!mine) { console.error(`sim-neighbours: job ${id} is not in the last ${since} of history`); process.exit(2); }
const att = (j) => (j.attempts ?? []).filter((a) => a.started_at && a.ended_at);
const last = att(mine).at(-1);
if (!last) { console.error('sim-neighbours: the job has no finished attempt (still running?)'); process.exit(2); }
const t = (ms) => new Date(ms).toISOString().slice(11, 19);
console.log(`job ${mine.id} (${mine.class}, ${mine.label}) on ${last.machine}: ${t(last.started_at)}..${t(last.ended_at)} UTC`);
console.log(`at the grant: units_used=${last.facts?.units_used} of ${last.facts?.units_max}, foreign_heavy=${last.facts?.foreign_heavy}, machine_state=${last.facts?.machine_state}`);
let dirty = (last.facts?.foreign_heavy ?? 0) > 0;
for (const j of jobs) {
  if (j.id === mine.id) continue;
  for (const a of att(j)) {
    if (a.machine !== last.machine) continue;
    const ov = Math.min(a.ended_at, last.ended_at) - Math.max(a.started_at, last.started_at);
    if (ov <= 0) continue;
    dirty = true;
    console.log(`  OVERLAP ${Math.round(ov / 1000)} s: ${j.id} (${j.class}, ${j.label}) ${t(a.started_at)}..${t(a.ended_at)}`);
  }
}
console.log(dirty ? 'NEIGHBOURS: another job or foreign heavy load shared the machine (see above): the numbers are not clean' : 'NEIGHBOURS: none (no other queue job overlapped the run on this machine, no foreign heavy load at the grant)');
process.exit(dirty ? 1 : 0);
