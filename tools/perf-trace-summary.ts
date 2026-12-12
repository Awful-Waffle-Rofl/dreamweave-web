/**
 * perf-trace-summary - turn a Chrome trace into a per-frame cost split (the parts: tools/lib/trace-summary.ts, which says what each measure is built from).
 *
 *   npx tsx tools/perf-trace-summary.ts <trace.json[.gz]> [--out <dir>] [--json] [--refresh-ms <n>]
 *
 * Writes summary.json and summary.md into --out (default: the trace's own folder) and prints the markdown (or, with --json, the JSON). `--refresh-ms` pins the refresh interval
 * instead of deriving it.
 * A bundled, minified build names its functions with mangled identifiers and puts three.js and our code in one script, so they cannot be told apart: the summary warns when one
 * script holds over 30% of the sampled JS. Trace a dev-server build (unminified modules) for the split. (Resolving frames through source maps is not built: no test could drive it.)
 *
 * Exit codes: 0 summarized; 3 the trace lacks the renderer main thread or the GPU process main thread (the summary still says what it found); 64 bad arguments or an unreadable trace.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { formatSummaryMd, readTraceFile, summarizeTrace, type TraceSummary } from './lib/trace-summary.ts';

export const EXIT_USAGE = 64;
export const EXIT_MISSING_THREADS = 3;

export interface SummaryArgs { trace: string; out: string; json: boolean; refreshMs?: number }

export function parseSummaryArgs(argv: string[]): SummaryArgs {
  let trace: string | null = null, out: string | null = null, json = false, refreshMs: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--out' || a === '--refresh-ms') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      if (a === '--out') out = v;
      else { const n = Number(v); if (!(n > 0) || !Number.isFinite(n)) throw new Error(`--refresh-ms must be a positive number, got '${v}'`); refreshMs = n; }
    } else if (a.startsWith('--')) throw new Error(`unknown flag '${a}'`);
    else if (trace === null) trace = a;
    else throw new Error(`unexpected argument '${a}'`);
  }
  if (trace === null) throw new Error('a trace file is required');
  return { trace: resolve(trace), out: resolve(out ?? dirname(trace)), json, ...(refreshMs !== undefined ? { refreshMs } : {}) };
}

/** Summarize a trace file and write summary.json and summary.md into `out`. */
export function summarizeFile(a: Pick<SummaryArgs, 'trace' | 'out' | 'refreshMs'>): { summary: TraceSummary; md: string } {
  const events = readTraceFile(a.trace);
  const summary = summarizeTrace(events, { source: a.trace.split('/').pop() ?? a.trace, ...(a.refreshMs !== undefined ? { refreshMs: a.refreshMs } : {}) });
  const md = formatSummaryMd(summary);
  if (!existsSync(a.out)) mkdirSync(a.out, { recursive: true });
  writeFileSync(resolve(a.out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  writeFileSync(resolve(a.out, 'summary.md'), md);
  return { summary, md };
}

export async function main(argv: string[]): Promise<number> {
  let args: SummaryArgs;
  try { args = parseSummaryArgs(argv); } catch (e) {
    console.error(`[perf-trace-summary] ${(e as Error).message}`);
    console.error('usage: perf-trace-summary <trace.json[.gz]> [--out dir] [--json] [--refresh-ms n]');
    return EXIT_USAGE;
  }
  let r: { summary: TraceSummary; md: string };
  try { r = summarizeFile(args); } catch (e) { console.error(`[perf-trace-summary] ${(e as Error).message}`); return EXIT_USAGE; }
  if (args.json) console.log(JSON.stringify(r.summary, null, 2)); else console.log(r.md);
  console.error(`[perf-trace-summary] wrote ${resolve(args.out, 'summary.json')} and summary.md`);
  return r.summary.problems.length > 0 ? EXIT_MISSING_THREADS : 0;
}

if (process.argv[1] && /perf-trace-summary\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).then((c) => process.exit(c), (e: unknown) => { console.error(`[perf-trace-summary] ${(e as Error).stack ?? String(e)}`); process.exit(1); });
}
