/**
 * Offline benchmark of the auto-play dungeon planner over the real dats, NO runtime change. Sizes what a worker
 * offload (docs: autoplay worker scope, section 4 item 5 and section 5) would have to move and compute.
 *
 *   npx tsx tools/autoplay-planner-bench.ts [--dats ~/ace-dats] [--only 0x0280,0x00d1] [--json <file>] [--fresh] [--no-db]
 *
 * Per dungeon landblock (patrol-nav-maps' set plus 0x00d1) one row:
 *  - graphMs:  `loadCellGraph(cellDb, portalDb, landblock, { landHeightTable })` (agent/cellPath.ts), the call main.ts
 *              makes in `agentCellGraph`.
 *  - tourMs:   `dungeonPatrolPlanAsync(g, cell, start, portals)` (dreamweave/autoplay/dungeonTour.ts), the call the
 *              `dungeonPlan` closure in main.ts makes at Patrol turn-on: wall time with its default 8 ms slices and
 *              setTimeout(0) yields, so it includes the yield latency. tourSyncMs is `dungeonPatrolPlan` (no slicing).
 *              A refused tour prints `refused: <reason>` in both columns and no timings.
 *  - legs:     `findRouteViaOutside(g, cell0, p0, cell1, p1, { maxDrop: 0 })` (maxDrop 0 only: no drop options, no
 *              closed/avoid/noLeapTo) for the FIRST pair of tour points, and for the LONGEST pair (largest straight-line
 *              distance between consecutive tour points, the closing pair included).
 *  - serializeBytes / cloneMs: `v8.serialize(g).length` and `structuredClone(g)`; a throw is recorded as text.
 *  - counts: floor cells and air cells (g.floors entries with and without floor polygons), unique door pairs (each doorway
 *            once, unordered cell pair), and doorways to outside (b = 0xffff) separately.
 *  - dat reads: distinct file ids `getFileData` returned bytes for during one graph build, per dat, with total bytes.
 * Timings: the first call, then the median (min-max) of 5 further runs, by `performance.now()`.
 *
 * What "first" / "cold" means. Default mode: all landblocks run in ONE process, so only the first row pays process-level
 * JIT; every later row's "cold" graph build is the first build of THAT landblock, with JIT already warm. Columns after the
 * graph (tour, sync tour, legs, clone) run after earlier columns warmed shared code, so their first value is warm-ish.
 * `--fresh`: one child process per landblock, so each graph "cold" is a true first build in a fresh process (JIT cold);
 * later columns of the row are still ordered after the graph. In both modes the dat files are in the OS page cache and
 * are read with one syscall per sector (FileDatBytes), which a browser's resident store does not pay.
 * Arrival: the lowest-cell-id portal destination in the world DB (read-only `mysql` CLI), else the first floor cell.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serialize } from 'node:v8';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.ts';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { cellStandPoint, findRouteViaOutside, loadCellGraph, type CellGraph, type Vec3 } from '../packages/renderer/src/agent/cellPath.ts';
import { dungeonPatrolPlan, dungeonPatrolPlanAsync, dungeonTourCells } from '../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';

/** patrol-nav-maps' DUNGEONS landblocks, then 0x00d1 (the other large tour named in PR #329). */
export const DUNGEON_LBS: number[] = [0x01d8, 0x01c7, 0x01e0, 0x01a7, 0x00a8, 0x0280, 0x01c9, 0x01d2, 0x00e5, 0x0023, 0x00d1];
export const RUNS = 5;

export class UsageError extends Error {}
export const USAGE = 'usage: autoplay-planner-bench.ts [--dats <dir>] [--only 0xXXXX[,0xXXXX]] [--json <file>] [--fresh] [--no-db]';

export interface Args { dats: string; only: number[] | null; json: string | null; noDb: boolean; fresh: boolean; raw: boolean }

/**
 * Parses argv (without node and script). `--only 0x0280,0x00d1` (hex, with or without 0x) limits the set to landblocks of
 * DUNGEON_LBS. Throws UsageError for a flag without a value, a bad hex id, or a landblock outside the set.
 */
export function parseArgs(argv: string[], home = ''): Args {
  const val = (n: string): string | undefined => {
    const i = argv.indexOf(`--${n}`);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`--${n} needs a value`);
    return v;
  };
  const onlyArg = val('only');
  let only: number[] | null = null;
  if (onlyArg !== undefined) {
    only = onlyArg.split(',').map((t) => {
      const h = t.trim().replace(/^0x/i, '');
      if (!/^[0-9a-f]{1,4}$/i.test(h)) throw new UsageError(`--only: "${t}" is not a landblock in hex (0xXXXX)`);
      const lb = parseInt(h, 16);
      if (!DUNGEON_LBS.includes(lb)) throw new UsageError(`--only: 0x${h} is not in the set (${DUNGEON_LBS.map((l) => '0x' + l.toString(16).padStart(4, '0')).join(', ')})`);
      return lb;
    });
  }
  return {
    dats: (val('dats') ?? join(home, 'ace-dats')).replace(/^~/, home),
    only,
    json: val('json') ?? null,
    noDb: argv.includes('--no-db'),
    fresh: argv.includes('--fresh'),
    raw: argv.includes('--raw'),
  };
}

/** Median of a list (mean of the middle two when even); NaN for an empty list. */
export function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** A timing: the first (cold) run, then the median, min and max of the runs after it. */
export interface Timing { cold: number; median: number; min: number; max: number }
/** Times `fn` once cold, then `runs` more times; returns both. `fn` may be async. */
export async function timeRuns(fn: () => unknown, runs = RUNS, now: () => number = () => performance.now()): Promise<Timing> {
  const one = async (): Promise<number> => { const t = now(); await fn(); return now() - t; };
  const cold = await one();
  const xs: number[] = [];
  for (let i = 0; i < runs; i++) xs.push(await one());
  return { cold, median: median(xs), min: Math.min(...xs), max: Math.max(...xs) };
}

export interface GraphCounts { floorCells: number; airCells: number; doorPairs: number; outsideDoors: number }
/**
 * Floor cells = g.floors entries minus the air cells (entries with no floor polygons); doorPairs = unordered cell pairs
 * with a doorway between them, each once (a doorway sits in both cells' lists); outsideDoors = cells with a doorway to outside (b = 0xffff).
 */
export function countGraph(g: Pick<CellGraph, 'floors' | 'airCells' | 'doors'>): GraphCounts {
  const air = g.airCells?.size ?? 0;
  const pairs = new Set<string>(), outside = new Set<string>();
  for (const list of g.doors.values()) for (const d of list) {
    const a = d.a >>> 0, b = d.b >>> 0;
    if (b === 0xffff || a === 0xffff) { outside.add(`${a === 0xffff ? b : a}`); continue; }
    pairs.add(a < b ? `${a}:${b}` : `${b}:${a}`);
  }
  return { floorCells: (g.floors?.size ?? 0) - air, airCells: air, doorPairs: pairs.size, outsideDoors: outside.size };
}

/** Distinct ids (with their byte length) that `getFileData` returned bytes for, per dat, while `active`. */
export interface Recorder { active: boolean; portal: Map<number, number>; cell: Map<number, number> }
export const newRecorder = (): Recorder => ({ active: false, portal: new Map(), cell: new Map() });
/** Wraps `getFileData` on one instance: the result is returned unchanged; with the recorder active, a non-null result is noted once per id. */
export function recordReads(db: { getFileData(id: number): ArrayBuffer | null }, which: 'portal' | 'cell', r: Recorder): void {
  const orig = db.getFileData.bind(db);
  db.getFileData = (id: number): ArrayBuffer | null => {
    const d = orig(id);
    if (r.active && d) r[which].set(id >>> 0, d.byteLength);
    return d;
  };
}

export type Tour = { timing: Timing; sync: Timing; points: number } | { refused: string };

export interface Row {
  lb: number; arrival: string; counts: GraphCounts;
  graph: Timing; tour: Tour; legFirst: Timing | null; legLongest: Timing | null; legLongestM: number | null;
  serializeBytes: number | string; clone: Timing | string;
  datIds: { portal: number; cell: number; total: number }; datBytes: number;
}

const ms = (n: number): string => (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
const tm = (t: Timing | null): string => (t ? `${ms(t.cold)} / ${ms(t.median)} (${ms(t.min)}-${ms(t.max)})` : 'n/a');

export const HEADER = [
  'landblock', 'arrival', 'floor cells', 'air cells', 'door pairs', 'outside doors',
  'graph ms cold / med (min-max)', 'tour ms async first / med (min-max)', 'tour ms sync first / med (min-max)', 'tour pts',
  'leg ms first-2-pts maxDrop 0', 'leg ms longest maxDrop 0', 'longest leg m',
  'v8.serialize bytes', 'structuredClone ms first / med (min-max)', 'dat ids (portal+cell)', 'dat bytes',
];

/** One table row as markdown cells. */
export function formatRow(r: Row): string[] {
  const refused = 'refused' in r.tour ? `refused: ${r.tour.refused}` : null;
  return [
    `0x${r.lb.toString(16).padStart(4, '0')}`, r.arrival,
    String(r.counts.floorCells), String(r.counts.airCells), String(r.counts.doorPairs), String(r.counts.outsideDoors),
    tm(r.graph),
    refused ?? tm((r.tour as { timing: Timing }).timing), refused ?? tm((r.tour as { sync: Timing }).sync), refused ?? String((r.tour as { points: number }).points),
    tm(r.legFirst), tm(r.legLongest), r.legLongestM === null ? 'n/a' : r.legLongestM.toFixed(1),
    String(r.serializeBytes), typeof r.clone === 'string' ? r.clone : tm(r.clone),
    `${r.datIds.total} (${r.datIds.portal}+${r.datIds.cell})`, String(r.datBytes),
  ];
}

/** The rows as a markdown table. */
export function formatTable(rows: Row[]): string {
  const line = (c: string[]): string => `| ${c.join(' | ')} |`;
  return [line(HEADER), line(HEADER.map(() => '---')), ...rows.map((r) => line(formatRow(r)))].join('\n');
}

/** What "cold" means in the run's mode, printed above the table. */
export function coldNote(fresh: boolean): string {
  return fresh
    ? 'Mode --fresh: one child process per landblock. graph "cold" = the first build in a fresh process (JIT cold, OS page cache warm). Tour, leg and clone "first" values come after the graph build, so they are warmer. Median (min-max) of 5 further runs.'
    : 'Mode default: one process for all landblocks. Only the first row pays process-level JIT; every other row\'s graph "cold" is the first build of that landblock with JIT already warm. Tour, leg and clone "first" values come after earlier columns, so they are warmer still. Median (min-max) of 5 further runs. Use --fresh for per-landblock process-cold numbers.';
}

// ------------------------------------------------------------------------------------------------ measurement

function sql(q: string): string[][] {
  const out = execFileSync('mysql', ['ace_world', '-N', '-B', '-e', q], { encoding: 'utf8', maxBuffer: 1 << 28 });
  return out.trim() ? out.trim().split('\n').map((l) => l.split('\t')) : [];
}
function worldDb(lb: number): { dest: { cell: number; x: number; y: number; z: number; name: string } | null; portals: Vec3[] } {
  try {
    const lo = (lb << 16) >>> 0, hi = (lo | 0xffff) >>> 0;
    const d = sql(`select p.obj_Cell_Id,p.origin_X,p.origin_Y,p.origin_Z,ifnull((select s.value from weenie_properties_string s where s.object_Id=p.object_Id and s.type=1),'') from weenie_properties_position p join weenie w on w.class_Id=p.object_Id where p.position_Type=2 and w.type=7 and p.obj_Cell_Id between ${lo} and ${hi} and (p.obj_Cell_Id & 65535)>=256 order by p.obj_Cell_Id`)[0];
    const portals = sql(`select i.origin_X,i.origin_Y,i.origin_Z from landblock_instance i join weenie w on w.class_Id=i.weenie_Class_Id where w.type=7 and i.obj_Cell_Id between ${lo} and ${hi} and (i.obj_Cell_Id & 65535)>=256`)
      .map((r) => ({ x: Number(r[0]), y: Number(r[1]), z: Number(r[2]) }));
    return { dest: d ? { cell: Number(d[0]) >>> 0, x: Number(d[1]), y: Number(d[2]), z: Number(d[3]), name: d[4] ?? '' } : null, portals };
  } catch (e) { console.error('world DB unavailable:', String(e).split('\n')[0]); return { dest: null, portals: [] }; }
}

async function benchOne(lbHex: number, cellDb: DatDatabase, portalDb: DatDatabase, lht: ArrayLike<number>, noDb: boolean, rec: Recorder): Promise<Row | null> {
  const lb = (lbHex << 16) >>> 0;
  const build = (): CellGraph => loadCellGraph(cellDb, portalDb, lb, { landHeightTable: lht });
  // Cold = the first build for this landblock in the process; then 5 more.
  let g!: CellGraph;
  const graph = await timeRuns(() => { g = build(); });
  if (!g.floors?.size) { console.error(`0x${lbHex.toString(16)}: no floors, skipped`); return null; }

  // Dat reads of one build.
  rec.portal.clear(); rec.cell.clear(); rec.active = true;
  build();
  rec.active = false;
  const datIds = { portal: rec.portal.size, cell: rec.cell.size, total: rec.portal.size + rec.cell.size };
  const datBytes = [...rec.portal.values(), ...rec.cell.values()].reduce((a, b) => a + b, 0);

  const { dest, portals } = noDb ? { dest: null, portals: [] as Vec3[] } : worldDb(lbHex);
  let cell: number, start: Vec3, arrival: string;
  if (dest) { cell = dest.cell; start = { x: dest.x, y: dest.y, z: dest.z }; arrival = `portal dest 0x${cell.toString(16)}`; }
  else {
    cell = [...g.floors.keys()].sort((a, b) => a - b).find((c) => !g.airCells?.has(c))!;
    start = cellStandPoint(g, cell)!; arrival = `first floor cell 0x${cell.toString(16)}`;
  }
  const counts = countGraph(g);

  const cells = dungeonTourCells(g, cell, start, portals);
  let tour: Tour, legFirst: Timing | null = null, legLongest: Timing | null = null, legLongestM: number | null = null;
  if (!Array.isArray(cells)) tour = { refused: cells.refused };
  else {
    const timing = await timeRuns(() => dungeonPatrolPlanAsync(g, cell, start, portals));
    const sync = await timeRuns(() => dungeonPatrolPlan(g, cell, start, portals));
    tour = { timing, sync, points: cells.length };
    const leg = (i: number, j: number): (() => unknown) => () => findRouteViaOutside(g, cells[i]!.cell, cells[i]!.p, cells[j]!.cell, cells[j]!.p, { maxDrop: 0 });
    if (cells.length >= 2) {
      legFirst = await timeRuns(leg(0, 1));
      let bi = 0, bd = -1;
      for (let i = 0; i < cells.length; i++) {
        const a = cells[i]!.p, b = cells[(i + 1) % cells.length]!.p, d = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
        if (d > bd) { bd = d; bi = i; }
      }
      legLongestM = bd;
      legLongest = await timeRuns(leg(bi, (bi + 1) % cells.length));
    }
  }

  let serializeBytes: number | string;
  try { serializeBytes = serialize(g).length; } catch (e) { serializeBytes = `throws: ${String(e).split('\n')[0]}`; }
  let clone: Timing | string;
  try { clone = await timeRuns(() => structuredClone(g)); } catch (e) { clone = `throws: ${String(e).split('\n')[0]}`; }

  return { lb: lbHex, arrival, counts, graph, tour, legFirst, legLongest, legLongestM, serializeBytes, clone, datIds, datBytes };
}

/** `--fresh`: one child process per landblock (same runtime flags as this process), each printing its rows as JSON on stdout (`--raw`). */
function runFresh(a: Args, lbs: number[]): Row[] {
  const rows: Row[] = [];
  for (const lb of lbs) {
    const argv = [...process.execArgv, process.argv[1]!, '--only', '0x' + lb.toString(16).padStart(4, '0'), '--raw', '--dats', a.dats, ...(a.noDb ? ['--no-db'] : [])];
    const out = execFileSync(process.execPath, argv, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] });
    rows.push(...(JSON.parse(out) as Row[]));
  }
  return rows;
}

async function main(): Promise<void> {
  let a: Args;
  try { a = parseArgs(process.argv.slice(2), process.env.HOME ?? ''); }
  catch (e) { if (e instanceof UsageError) { console.error(`${e.message}\n${USAGE}`); process.exit(2); } throw e; }
  const lbs = a.only ?? DUNGEON_LBS;
  let rows: Row[];
  if (a.fresh) rows = runFresh(a, lbs);
  else {
    const cellDb = new DatDatabase(new FileDatBytes(join(resolve(a.dats), 'client_cell_1.dat')));
    const portalDb = new DatDatabase(new FileDatBytes(join(resolve(a.dats), 'client_portal.dat')));
    const rec = newRecorder();
    recordReads(portalDb, 'portal', rec); recordReads(cellDb, 'cell', rec);
    const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    const lht = region.landDefs.landHeightTable as ArrayLike<number>;
    rows = [];
    for (const lb of lbs) {
      const t = Date.now();
      const r = await benchOne(lb, cellDb, portalDb, lht, a.noDb, rec);
      if (r) rows.push(r);
      console.error(`0x${lb.toString(16).padStart(4, '0')} done in ${Date.now() - t} ms`);
    }
  }
  if (!rows.length) { console.error('no rows produced'); process.exit(2); }
  if (a.raw) { console.log(JSON.stringify(rows)); return; }
  console.log(coldNote(a.fresh) + '\n');
  console.log(formatTable(rows));
  if (a.json) { mkdirSync(dirname(resolve(a.json)), { recursive: true }); writeFileSync(a.json, JSON.stringify(rows, null, 2) + '\n'); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
