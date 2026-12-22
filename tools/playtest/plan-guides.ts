/**
 * plan-guides: print the quest-playtest plans for guides in a playbook, plus a coverage table. No browser, no shard, no network: it only reads the
 * playbook file.
 *
 * Usage: npx tsx tools/playtest/plan-guides.ts --playbook <file> (--guide a,b | --all | --tier A|B|C) [--optional] [--travel] [--pickups] [--json] [--help]
 *   --guide   comma-separated guide ids, planned in the order given
 *   --all     every guide in the playbook, sorted by id
 *   --tier    every guide of that tier, sorted by id
 *   --optional  plan optional steps as ordinary steps (default: mode skip)
 *   --travel  in-step gotos become shard navto + agent travel (goto kept as the fallback); setup gotos stay
 *   --pickups stamp leaves with no usable writer and hasItem leaves become a ground pickup when the playbook (schema 2) knows a placed/generated source
 *   --json    print { guidesSha, plans, coverage } as JSON instead of text
 * Exit: 0 ok | 2 usage, unreadable or invalid playbook, unknown guide.
 */
import { loadPlaybookFile, PlaybookError, type Playbook } from './playbook.ts';
import { coverageRowFor, planGuides, planLines, selectGuides, type CoverageRow, type Plan, type PlanOptions, type Selection, type StepMode } from './planner.ts';
import type { GuideTier } from './playbook.ts';

export interface CliArgs {
  playbook: string;
  selection: Selection;
  optional: boolean;
  travel: boolean;
  pickups: boolean;
  json: boolean;
  help: boolean;
}

export class UsageError extends Error {}

export const USAGE = 'usage: plan-guides.ts --playbook <file> (--guide a,b | --all | --tier A|B|C) [--optional] [--travel] [--pickups] [--json]';

export function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { playbook: '', selection: {}, optional: false, travel: false, pickups: false, json: false, help: false };
  const need = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    return v;
  };
  const chosen: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--playbook':
        out.playbook = need(i++, a);
        break;
      case '--guide': {
        const ids = need(i++, a).split(',').map((s) => s.trim()).filter((s) => s !== '');
        if (ids.length === 0) throw new UsageError('--guide needs at least one id');
        out.selection.ids = ids;
        chosen.push(a);
        break;
      }
      case '--all':
        out.selection.all = true;
        chosen.push(a);
        break;
      case '--tier': {
        const t = need(i++, a);
        if (t !== 'A' && t !== 'B' && t !== 'C') throw new UsageError(`--tier must be A, B or C, not ${t}`);
        out.selection.tier = t as GuideTier;
        chosen.push(a);
        break;
      }
      case '--optional':
        out.optional = true;
        break;
      case '--travel':
        out.travel = true;
        break;
      case '--pickups':
        out.pickups = true;
        break;
      case '--json':
        out.json = true;
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      default:
        throw new UsageError(`unknown argument ${a}`);
    }
  }
  if (out.help) return out;
  if (out.playbook === '') throw new UsageError('--playbook is required');
  if (chosen.length !== 1) throw new UsageError('give exactly one of --guide, --all, --tier');
  return out;
}

const MODES: StepMode[] = ['real', 'kill', 'shortcut', 'skip', 'gap'];

/** The coverage table: one row per guide, then a total row. Columns are padded to the widest cell. */
export function formatCoverage(rows: CoverageRow[]): string[] {
  // travel / pickups columns exist only when the plans were made with those options (the default table is unchanged).
  const extra: Array<'travel' | 'pickups'> = (['travel', 'pickups'] as const).filter((k) => rows.some((r) => r[k] !== undefined));
  // Its own column, so a parked guide keeps its mode and gap count in view. Only when a row is parked: the table is otherwise unchanged.
  const parked = rows.filter((r) => r.parked === true);
  const mark = (cell: string): string[] => (parked.length > 0 ? [cell] : []);
  const header = ['guide', 'tier', 'mode', 'steps', ...MODES, ...extra, ...mark('parked')];
  const body = rows.map((r) => [r.guideId, r.tier, r.mode, String(r.steps), ...MODES.map((m) => String(r.counts[m])), ...extra.map((k) => String(r[k] ?? 0)), ...mark(r.parked === true ? 'parked' : '')]);
  const total = ['TOTAL', '', '', String(rows.reduce((n, r) => n + r.steps, 0)), ...MODES.map((m) => String(rows.reduce((n, r) => n + r.counts[m], 0))), ...extra.map((k) => String(rows.reduce((n, r) => n + (r[k] ?? 0), 0))), ...mark(String(parked.length))];
  const guideModes = new Map<string, number>();
  for (const r of rows) guideModes.set(r.mode, (guideModes.get(r.mode) ?? 0) + 1);
  const all = [header, ...body, total];
  const widths = header.map((_, c) => Math.max(...all.map((row) => row[c].length)));
  const fmt = (row: string[]): string => row.map((cell, c) => (c >= 3 ? cell.padStart(widths[c]) : cell.padEnd(widths[c]))).join('  ').trimEnd();
  const lines = [fmt(header), widths.map((w) => '-'.repeat(w)).join('  '), ...body.map(fmt), widths.map((w) => '-'.repeat(w)).join('  '), fmt(total)];
  lines.push(`guides by mode: ${['full', 'wired', 'partial-gap', 'none'].map((m) => `${m}=${guideModes.get(m) ?? 0}`).join(' ')}`);
  if (parked.length > 0) lines.push(`parked (not run): ${parked.length}, of them partial-gap: ${parked.filter((r) => r.mode === 'partial-gap').length}`);
  return lines;
}

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Run the tool; returns the exit code. `load` is injectable so tests need no files. */
export function run(argv: string[], io: Io, load: (path: string) => Playbook = loadPlaybookFile): number {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.err(`${e.message}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    io.out(USAGE);
    return 0;
  }
  let pb: Playbook;
  try {
    pb = load(args.playbook);
  } catch (e) {
    io.err(e instanceof PlaybookError ? `${args.playbook}: ${e.message}` : `cannot read ${args.playbook}: ${(e as Error).message}`);
    return 2;
  }
  if (args.pickups && pb.schema < 2) io.err('note: --pickups has no effect on a schema 1 playbook (no carriers or items)');
  const opts: PlanOptions = { includeOptional: args.optional };
  if (args.travel) opts.travel = true;
  if (args.pickups) opts.pickups = true;
  let plans: Plan[];
  try {
    plans = planGuides(pb, selectGuides(pb, args.selection), opts);
  } catch (e) {
    io.err((e as Error).message);
    return 2;
  }
  const rows = plans.map((p) => coverageRowFor(p, opts));
  if (args.json) {
    io.out(JSON.stringify({ guidesSha: pb.guidesSha, plans, coverage: rows }, null, 2));
    return 0;
  }
  for (const p of plans) {
    for (const l of planLines(p)) io.out(l);
    io.out('');
  }
  for (const l of formatCoverage(rows)) io.out(l);
  return 0;
}

if (process.argv[1] && /plan-guides\.ts$/.test(process.argv[1])) {
  process.exit(run(process.argv.slice(2), { out: (l) => console.log(l), err: (l) => console.error(l) }));
}
