/**
 * acgl2-milestone-perf: the milestone PERF A/B table. Reads the `verify-perf.json` files tools/acgl2-verify-ab.ts wrote for a three.js reference (`--parent-driver three`) against the acgl2 tip,
 * pools the per-frame CPU and CPU+sync times of every paired rep per arm, and prints per scene the median and p95 of CPU, CPU+sync (the finished-frame time) and sync (CPU+sync minus CPU, the
 * GPU proxy) for both builds, the candidate's change, and a flag where the candidate is worse by more than 10% in the median or the p95.
 *
 *   npx tsx tools/acgl2-milestone-perf.ts <runs-dir>/<label> [<runs-dir>/<label> ...] [--out perf-table.md]
 *
 * drawStats / renderer.info are NOT compared: the acgl2 counters are not comparable with three's. The reps are interleaved in one job on one machine (docs/acgl2-verify.md section 1).
 * Exit 0 when a table was written, 3 when an input has no usable chunks, 2 usage. The flag is information, it does not change the exit code.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { perfRows, perfTable, type PerfChunk, type PerfRow } from './lib/acgl2-milestone-lib.ts';

interface PerfFile { scenario: string; parent: string; candidate: string; drivers?: { parent: string; candidate: string }; chunks: PerfChunk[]; stopped?: string | null }

export function rowsOfFile(f: PerfFile): PerfRow[] { return perfRows(f.scenario, f.chunks); }

function main(argv: string[]): number {
  const outAt = argv.indexOf('--out');
  const out = outAt >= 0 ? argv[outAt + 1] : undefined;
  const dirs = argv.filter((a, i) => !a.startsWith('--') && (outAt < 0 || i !== outAt + 1));
  if (dirs.length === 0) { console.error('usage: acgl2-milestone-perf.ts <runs-dir>/<label>... [--out file.md]'); return 2; }
  const rows: PerfRow[] = [];
  const meta: string[] = [];
  let bad = 0;
  for (const d of dirs) {
    const p = existsSync(d) && d.endsWith('.json') ? d : join(d, 'verify-perf.json');
    if (!existsSync(p)) { console.error(`no verify-perf.json at ${p}`); bad++; continue; }
    const f = JSON.parse(readFileSync(p, 'utf8')) as PerfFile;
    if (!Array.isArray(f.chunks) || f.chunks.length === 0) { console.error(`${p}: no chunks`); bad++; continue; }
    rows.push(...rowsOfFile(f));
    meta.push(`${f.scenario}: reference ${f.parent} (${f.drivers?.parent ?? '?'}) vs candidate ${f.candidate} (${f.drivers?.candidate ?? '?'}), ${f.chunks.length / 2} paired reps${f.stopped ? `, STOPPED: ${f.stopped}` : ''}`);
  }
  const worse = rows.filter((r) => r.flagged);
  const text = `${meta.join('\n')}\n\nms per frame, pooled over the paired reps (median and p95 of the per-frame samples); cpu = main-thread time of the frame, total = CPU+sync (finished frame), sync = total - cpu (GPU proxy).\n\n${perfTable(rows)}\n\n${worse.length === 0 ? 'No scene worse than the reference by more than 10% in a median or p95.' : `WORSE THAN THE REFERENCE BY MORE THAN 10%: ${worse.map((r) => `${r.scene}/${r.column} (median ${r.deltaMedianPct.toFixed(1)}%, p95 ${r.deltaP95Pct.toFixed(1)}%)`).join('; ')}`}\n`;
  console.log(text);
  if (out) writeFileSync(out, text);
  return bad > 0 ? 3 : 0;
}

if (process.argv[1] && /acgl2-milestone-perf\.ts$/.test(process.argv[1])) process.exit(main(process.argv.slice(2)));
