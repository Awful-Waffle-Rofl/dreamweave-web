/**
 * perf-ablate-replay - re-analyse STORED perf-ablate runs as if the refusal drop had been on, with the code the live run uses (tools/lib/perf-ablate-lib.ts: decideDrops, simulateRefusalDrop, analyze).
 * No browser, no live run: it reads <runs-dir>/<label>/{ablate.json,records.json}.
 *
 *   npx tsx tools/perf-ablate-replay.ts [--runs-dir D] [--run <label regex>] [--list-changes] [--json out.json] [--frame-rate [--refresh-ms <n>]]
 *
 * `--frame-rate` skips the refusal-drop replay and prints what the player saw (effective fps and slow-frame %, base and every row, with delta, ci95 and floor) rebuilt from records.json with the code the live run uses, so a run stored before perf-ablate reported them still answers.
 *
 * For each run it analyses the full stored slices (today's verdicts, which must reproduce ablate.json: a run that does not is counted and left out), replays the cycles dropping each row whose refusal is settled,
 * and compares row by row. Two claims are checked:
 *   1. a DROPPED row ends with the same refusal today's full run gives it (same vacuous flag, same reason class);
 *   2. a row that is still measured keeps its verdict, and in fact its whole analysis: only the dropped row's ablation slices are removed, every base slice stays, so the floor, delta and CI of a measured row are
 *      the full run's. Any measured row whose outcome moves is listed as CHANGED (there should be none).
 * A row ablation that no longer exists in the catalog gets a stub control (zero expected): its verdict replicates, its refusal wording may not, so the run is marked `stub`.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ablationByName, type Ablation } from './lib/ablations.ts';
import { analyze, frameRateHeader, frameRateRowLine, refreshWarning, simulateRefusalDrop, type AblationRow, type RowDrop, type SliceRecord } from './lib/perf-ablate-lib.ts';

export interface Stored { options: { ablate: string[]; slices: number; seed: number }; refusalDrop?: { rows?: Record<string, Pick<RowDrop, 'cycles'>> }; ablations: Record<string, { refused: boolean; vacuous?: boolean; reason?: string; work?: { verdict: string; deltaMs: number } }> }

/** A row's outcome as one comparable token: its verdict, or `refused:vacuous` / `refused:<its reason with the numbers masked>`. */
export function outcomeOf(row: Pick<AblationRow, 'refused' | 'vacuous' | 'reason' | 'work'>): string {
  if (!row.refused) return row.work?.verdict ?? 'none';
  if (row.vacuous) return 'refused:vacuous';
  return `refused:${(row.reason ?? '').replace(/-?[0-9.]+/g, '#').slice(0, 60)}`;
}

export interface RowReplay { run: string; row: string; today: string; early: string; droppedAfter: number | null; reasonSame: boolean | null; deltaToday: number | null; deltaEarly: number | null; changed: boolean }
export interface RunReplay { run: string; cycles: number; rows: number; stub: boolean; todaySlices: number; earlySlices: number; rowReplays: RowReplay[]; skipped?: string }

export function replayRun(label: string, stored: Stored, records: SliceRecord[]): RunReplay {
  const cycles = stored.options.slices;
  let stub = false;
  const ablations: Ablation[] = stored.options.ablate.map((n) => {
    try { return ablationByName(n); } catch { stub = true; return { name: n, control: { expect: { kind: 'zero' }, quantity: 'stub', observe: '' } } as unknown as Ablation; }
  });
  const base: RunReplay = { run: label, cycles, rows: ablations.length, stub, todaySlices: records.length, earlySlices: records.length, rowReplays: [] };
  // A run recorded with the drop on holds partial records for its dropped rows: there is no full run in it to compare with.
  if (stored.refusalDrop?.rows && Object.keys(stored.refusalDrop.rows).length > 0) return { ...base, skipped: 'recorded with the refusal drop on (nothing to replay)' };
  let today;
  try { today = analyze(records, ablations, { cycles, seed: stored.options.seed }); } catch (e) { return { ...base, skipped: `today's analysis failed: ${String((e as Error).message).slice(0, 80)}` }; }
  // Replication gate: today's analysis of the stored slices must give the stored result, or the replay says nothing.
  for (const a of ablations) {
    const s = stored.ablations[a.name];
    const t = today.ablations[a.name];
    if (!s) return { ...base, skipped: `row ${a.name} missing in ablate.json` };
    if (s.refused !== t.refused || (!s.refused && s.work?.verdict !== t.work?.verdict) || (s.refused && !!s.vacuous !== !!t.vacuous)) return { ...base, skipped: `does not replicate the stored result for ${a.name}` };
  }
  const sim = simulateRefusalDrop(records, ablations, { cycles, refusalDrop: true });
  let early;
  try { early = analyze(sim.records, ablations, { cycles, seed: stored.options.seed, stops: sim.stops }); } catch (e) { return { ...base, skipped: `early analysis failed: ${String((e as Error).message).slice(0, 80)}` }; }
  const rowReplays = ablations.map((a): RowReplay => {
    const t = today.ablations[a.name]; const e = early.ablations[a.name]; const st = sim.stops[a.name];
    const to = outcomeOf(t); const eo = outcomeOf(e);
    return { run: label, row: a.name, today: to, early: eo, droppedAfter: st ? st.cycles : null, reasonSame: st ? e.reason === t.reason : null, deltaToday: t.work?.deltaMs ?? null, deltaEarly: e.work?.deltaMs ?? null, changed: to !== eo || (!st && (t.work?.deltaMs !== e.work?.deltaMs || t.work?.floorMs !== e.work?.floorMs || JSON.stringify(t.work?.ci95) !== JSON.stringify(e.work?.ci95))) };
  });
  return { ...base, earlySlices: sim.records.length, rowReplays };
}

/** The frame-rate lines of one stored run, rebuilt from its records (works on an ablate.json written before the fields existed). */
export function frameRateReport(label: string, stored: Stored, records: SliceRecord[], refreshMs?: number): string[] {
  const ablations: Ablation[] = stored.options.ablate.map((n) => {
    try { return ablationByName(n); } catch { return { name: n, control: { expect: { kind: 'zero' }, quantity: 'stub', observe: '' } } as unknown as Ablation; }
  });
  let a;
  try { a = analyze(records, ablations, { cycles: stored.options.slices, seed: stored.options.seed, stops: stored.refusalDrop?.rows, ...(refreshMs !== undefined ? { refreshMs } : {}) }); } catch (e) { return [`${label}: analysis failed: ${String((e as Error).message).slice(0, 120)}`]; }
  const lines = [`${label}: ${frameRateHeader(a.baseFrameRate)}`];
  const rw = refreshWarning(a.baseFrameRate);
  if (rw) lines.push(rw);
  for (const [name, row] of Object.entries(a.ablations)) lines.push(`  ${name.padEnd(18)} ${row.refused ? `REFUSED: ${row.reason}` : frameRateRowLine(row.frameRate)}`);
  return lines;
}

export function main(argv: string[]): number {
  const get = (k: string): string | undefined => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
  const runsDir = resolve(get('runs-dir') ?? join(homedir(), 'perf-lab', 'runs'));
  const only = get('run') ? new RegExp(get('run') as string) : null;
  const labels = readdirSync(runsDir).sort().filter((d) => (!only || only.test(d)) && existsSync(join(runsDir, d, 'ablate.json')) && existsSync(join(runsDir, d, 'records.json')));
  if (argv.includes('--frame-rate')) {
    const rawRefresh = get('refresh-ms');
    const refresh = rawRefresh === undefined ? undefined : Number(rawRefresh);
    if (refresh !== undefined && !(Number.isFinite(refresh) && refresh > 0)) { console.log(`--refresh-ms must be a positive number, got '${rawRefresh}'`); return 64; }
    for (const d of labels) {
      const stored = JSON.parse(readFileSync(join(runsDir, d, 'ablate.json'), 'utf8')) as Stored;
      const records = JSON.parse(readFileSync(join(runsDir, d, 'records.json'), 'utf8')) as SliceRecord[];
      for (const l of frameRateReport(d, stored, records, refresh)) console.log(l);
    }
    return 0;
  }
  const rs: RunReplay[] = [];
  for (const d of labels) {
    const stored = JSON.parse(readFileSync(join(runsDir, d, 'ablate.json'), 'utf8')) as Stored;
    const records = JSON.parse(readFileSync(join(runsDir, d, 'records.json'), 'utf8')) as SliceRecord[];
    rs.push(replayRun(d, stored, records));
  }
  const ok = rs.filter((r) => !r.skipped);
  const rows = ok.flatMap((r) => r.rowReplays);
  const sum = (f: (r: RunReplay) => number): number => ok.reduce((n, r) => n + f(r), 0);
  const dropped = rows.filter((r) => r.droppedAfter !== null);
  const kept = rows.filter((r) => r.droppedAfter === null);
  const todayN = sum((r) => r.todaySlices); const earlyN = sum((r) => r.earlySlices);
  console.log(`runs read ${rs.length}, replayed ${ok.length}, skipped ${rs.length - ok.length}; rows ${rows.length} (dropped ${dropped.length}: refusal reason identical ${dropped.filter((r) => r.reasonSame).length}, outcome identical ${dropped.filter((r) => !r.changed).length}; measured ${kept.length}: verdict identical ${kept.filter((r) => !r.changed).length}, changed ${kept.filter((r) => r.changed).length})`);
  console.log(`slices ${todayN} -> ${earlyN} (${(100 * (todayN - earlyN) / Math.max(1, todayN)).toFixed(1)}% saved); runs with a dropped row ${ok.filter((r) => r.rowReplays.some((x) => x.droppedAfter !== null)).length}`);
  for (const r of rs.filter((x) => x.skipped)) if (argv.includes('--list-skipped')) console.log(`  SKIPPED ${r.run}: ${r.skipped}`);
  if (argv.includes('--list-changes')) {
    for (const c of rows.filter((x) => x.changed || x.reasonSame === false)) console.log(`  CHANGED ${c.run} ${c.row}: ${c.today} -> ${c.early} (dropped ${c.droppedAfter ?? 'never'}, reason same ${String(c.reasonSame)}, delta ${c.deltaToday} -> ${c.deltaEarly})`);
  }
  const out = get('json');
  if (out) writeFileSync(resolve(out), JSON.stringify(rs) + '\n');
  return 0;
}

if (process.argv[1] && /perf-ablate-replay\.ts$/.test(process.argv[1])) process.exit(main(process.argv.slice(2)));
