/**
 * perf-browser-pair - compare one Edge perf-ab result with one Firefox perf-ab result for the same base, cand and scenarios (Firefox lane design, Step 7).
 *
 *   npx tsx tools/perf-browser-pair.ts --edge <edge result.json> --firefox <firefox result.json> [--json]
 *
 * Compare-only: it reads two result.json files perf-ab already wrote (`perf-ab --browser edge`, then `perf-ab --browser firefox`, same --base/--cand/--scenarios) and
 * opens no browser, takes no live lock and runs nothing. It is NOT a live tool. A `--run` mode that drives both lanes was left out of v1.
 *
 * Per scenario: firefox-only regression, edge-only regression, both regressed, both improved, firefox-only improvement, edge-only improvement, agree neutral, or
 * not-comparable (either side not-comparable/undecidable/any other non-decided verdict, base or cand shas differ, a file's browser is not the one claimed, or the
 * scenario is in only one file: a scenario-set mismatch is per row, shared scenarios are still compared). Exactly one side pixels-changed gives
 * `<browser>-only pixel change`, both give `both pixels-changed`. A file whose kind is not `ab` is refused (exit 2). Each browser is judged against its own floor; the two sides' ms figures are printed separately and never combined (tools/lib/perf-browser-pair-lib.ts).
 *
 * Exit codes (the perf-lab ones, nothing new): 0 verdicts computed (even when a browser-only regression or pixel change was found: read the table or `--json`
 * `browserOnlyRegression` / `browserOnlyPixelChange`), 2 unexpected error (unreadable or malformed file), 64 usage.
 */
import { readFileSync } from 'node:fs';
import { formatPair, pair, type PairInput, type PairReport } from './lib/perf-browser-pair-lib.ts';

export const EXIT_OK = 0;
export const EXIT_ERROR = 2;
export const EXIT_USAGE = 64;

export interface PairArgs { edge: string; firefox: string; json: boolean }

/** Parse argv; throws a one-line message on bad input (exit 64). */
export function parseArgs(argv: readonly string[]): PairArgs {
  const vals = new Map<string, string>();
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--json') { json = true; continue; }
    if (a !== '--edge' && a !== '--firefox') throw new Error(`unknown argument ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a path`);
    vals.set(a.slice(2), v);
    i++;
  }
  const edge = vals.get('edge'), firefox = vals.get('firefox');
  if (!edge || !firefox) throw new Error('both --edge <result.json> and --firefox <result.json> are required');
  return { edge, firefox, json };
}

export interface PairDeps { readText: (path: string) => string; out: (line: string) => void; err: (line: string) => void }

export function main(argv: string[], deps: PairDeps = { readText: (p) => readFileSync(p, 'utf8'), out: (l) => console.log(l), err: (l) => console.error(l) }): number {
  let a: PairArgs;
  try { a = parseArgs(argv); } catch (e) { deps.err(`[perf-browser-pair] ${(e as Error).message}`); deps.err('usage: perf-browser-pair --edge <result.json> --firefox <result.json> [--json]'); return EXIT_USAGE; }
  let report: PairReport;
  try {
    const load = (p: string): PairInput => {
      const v: unknown = JSON.parse(deps.readText(p));
      if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`${p} is not a JSON object`);
      return v as PairInput;
    };
    report = pair(load(a.edge), load(a.firefox));
  } catch (e) { deps.err(`[perf-browser-pair] ${(e as Error).message}`); return EXIT_ERROR; }
  if (a.json) deps.out(JSON.stringify(report, null, 2));
  else for (const l of formatPair(report)) deps.out(l);
  return EXIT_OK;
}

if (process.argv[1] && /perf-browser-pair\.ts$/.test(process.argv[1])) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error(`[perf-browser-pair] ${(e as Error).stack ?? String(e)}`); process.exit(EXIT_ERROR); }
}
