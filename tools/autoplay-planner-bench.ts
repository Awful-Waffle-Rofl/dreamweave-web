/**
 * Offline benchmark of the auto-play dungeon planner over the real dats, NO runtime change. Sizes what a worker
 * offload (docs: autoplay worker scope, section 4 item 5 and section 5) would have to move and compute.
 *
 *   npx tsx tools/autoplay-planner-bench.ts [--dats ~/ace-dats] [--only 0x0280] [--json <file>] [--no-db]
 *
 * Per dungeon landblock (patrol-nav-maps' set plus 0x00d1) one row:
 *  - graphMs:  `loadCellGraph(cellDb, portalDb, landblock, { landHeightTable })` (agent/cellPath.ts), the call main.ts
 *              makes in `agentCellGraph`. Cold = the first build for that landblock in this process.
 *  - tourMs:   `dungeonPatrolPlanAsync(g, cell, start, portals)` (dreamweave/autoplay/dungeonTour.ts), the call the
 *              `dungeonPlan` closure in main.ts makes at Patrol turn-on: wall time with its default 8 ms slices and
 *              setTimeout(0) yields, so it includes the yield latency. tourSyncMs is `dungeonPatrolPlan` (no slicing).
 *  - legMs:    one `findRouteViaOutside(g, cell0, p0, cell1, p1, { maxDrop: 0 })` between the first two tour points.
 *  - serializeBytes / cloneMs: `v8.serialize(g).length` and `structuredClone(g)`; a throw is recorded as text.
 *  - dat reads: distinct file ids `getFileData` returned bytes for during one graph build, per dat, with total bytes.
 * Each timing: the cold value, then the median of 5 further runs, by `performance.now()`.
 * Arrival: a portal destination from the ACE world DB (read-only `mysql` CLI), else the first floor cell.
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

export interface Args { dats: string; only: number[] | null; json: string | null; noDb: boolean }

/** Parses argv (without node and script). `--only 0x0280,0x00d1` (hex, with or without 0x) limits the set. */
export function parseArgs(argv: string[], home = ''): Args {
  const val = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const only = val('only');
  return {
    dats: (val('dats') ?? join(home, 'ace-dats')).replace(/^~/, home),
    only: only ? only.split(',').map((s) => parseInt(s.trim().replace(/^0x/i, ''), 16)) : null,
    json: val('json') ?? null,
    noDb: argv.includes('--no-db'),
  };
}

/** Median of a list (mean of the middle two when even); NaN for an empty list. */
export function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** A timing: the first (cold) run and the median of the runs after it. */
export interface Timing { cold: number; median: number }
/** Times `fn` once cold, then `runs` more times; returns both. `fn` may be async. */
export async function timeRuns(fn: () => unknown, runs = RUNS, now: () => number = () => performance.now()): Promise<Timing> {
  const one = async (): Promise<number> => { const t = now(); await fn(); return now() - t; };
  const cold = await one();
  const xs: number[] = [];
  for (let i = 0; i < runs; i++) xs.push(await one());
  return { cold, median: median(xs) };
}

export interface Row {
  lb: number; arrival: string; cells: number; doors: number;
  graph: Timing; tour: Timing | null; tourSync: Timing | null; leg: Timing | null; tourPoints: number | string;
  serializeBytes: number | string; clone: Timing | string;
  datIds: { portal: number; cell: number; total: number }; datBytes: number;
}

const ms = (n: number): string => (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
const tm = (t: Timing | null): string => (t ? `${ms(t.cold)} / ${ms(t.median)}` : 'n/a');

export const HEADER = ['landblock', 'arrival', 'cells', 'doors', 'graph ms (cold / med)', 'tour ms async (cold / med)', 'tour ms sync (cold / med)', 'leg ms (cold / med)', 'tour pts', 'v8.serialize bytes', 'structuredClone ms (cold / med)', 'dat ids (portal+cell)', 'dat bytes'];

/** One table row as markdown cells. */
export function formatRow(r: Row): string[] {
  return [
    `0x${r.lb.toString(16).padStart(4, '0')}`, r.arrival, String(r.cells), String(r.doors), tm(r.graph), tm(r.tour), tm(r.tourSync), tm(r.leg), String(r.tourPoints),
    String(r.serializeBytes), typeof r.clone === 'string' ? r.clone : tm(r.clone),
    `${r.datIds.total} (${r.datIds.portal}+${r.datIds.cell})`, String(r.datBytes),
  ];
}

/** The rows as a markdown table. */
export function formatTable(rows: Row[]): string {
  const line = (c: string[]): string => `| ${c.join(' | ')} |`;
  return [line(HEADER), line(HEADER.map(() => '---')), ...rows.map((r) => line(formatRow(r)))].join('\n');
}

// ------------------------------------------------------------------------------------------------ measurement

interface Recorder { portal: Map<number, number>; cell: Map<number, number> }
let rec: Recorder | null = null;
/** Wraps `getFileData` on one DatDatabase instance to record the distinct ids that returned bytes while `rec` is set. */
function record(db: DatDatabase, which: keyof Recorder): void {
  const orig = db.getFileData.bind(db);
  db.getFileData = (id: number): ArrayBuffer | null => {
    const d = orig(id);
    if (rec && d) rec[which].set(id >>> 0, d.byteLength);
    return d;
  };
}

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

async function benchOne(lbHex: number, cellDb: DatDatabase, portalDb: DatDatabase, lht: ArrayLike<number>, noDb: boolean): Promise<Row | null> {
  const lb = (lbHex << 16) >>> 0;
  const build = (): CellGraph => loadCellGraph(cellDb, portalDb, lb, { landHeightTable: lht });
  // Cold: the first build for this landblock in the process.
  const t0 = performance.now();
  const g = build();
  const cold = performance.now() - t0;
  if (!g.floors?.size) { console.error(`0x${lbHex.toString(16)}: no floors, skipped`); return null; }
  const graphMed = (await timeRuns(build)).median; // timeRuns' own first run is warm here; its median is what we keep
  const graph: Timing = { cold, median: graphMed };

  // Dat reads of one build.
  rec = { portal: new Map(), cell: new Map() };
  build();
  const datIds = { portal: rec.portal.size, cell: rec.cell.size, total: rec.portal.size + rec.cell.size };
  const datBytes = [...rec.portal.values(), ...rec.cell.values()].reduce((a, b) => a + b, 0);
  rec = null;

  const { dest, portals } = noDb ? { dest: null, portals: [] as Vec3[] } : worldDb(lbHex);
  let cell: number, start: Vec3, arrival: string;
  if (dest) { cell = dest.cell; start = { x: dest.x, y: dest.y, z: dest.z }; arrival = `portal dest 0x${cell.toString(16)}`; }
  else {
    cell = [...g.floors.keys()].sort((a, b) => a - b).find((c) => !g.airCells?.has(c))!;
    start = cellStandPoint(g, cell)!; arrival = `first floor cell 0x${cell.toString(16)}`;
  }
  let doors = 0;
  for (const l of g.doors.values()) doors += l.length;

  const tour = await timeRuns(() => dungeonPatrolPlanAsync(g, cell, start, portals));
  const tourSync = await timeRuns(() => dungeonPatrolPlan(g, cell, start, portals));
  const cells = dungeonTourCells(g, cell, start, portals);
  let leg: Timing | null = null, tourPoints: number | string = Array.isArray(cells) ? cells.length : `refused: ${cells.refused}`;
  if (Array.isArray(cells) && cells.length >= 2) {
    const a = cells[0]!, b = cells[1]!;
    leg = await timeRuns(() => findRouteViaOutside(g, a.cell, a.p, b.cell, b.p, { maxDrop: 0 }));
  } else if (Array.isArray(cells)) tourPoints = `${cells.length} (no leg)`;

  let serializeBytes: number | string;
  try { serializeBytes = serialize(g).length; } catch (e) { serializeBytes = `throws: ${String(e).split('\n')[0]}`; }
  let clone: Timing | string;
  try { clone = await timeRuns(() => structuredClone(g)); } catch (e) { clone = `throws: ${String(e).split('\n')[0]}`; }

  return { lb: lbHex, arrival, cells: g.floors.size, doors, graph, tour, tourSync, leg, tourPoints, serializeBytes, clone, datIds, datBytes };
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2), process.env.HOME ?? '');
  const cellDb = new DatDatabase(new FileDatBytes(join(resolve(a.dats), 'client_cell_1.dat')));
  const portalDb = new DatDatabase(new FileDatBytes(join(resolve(a.dats), 'client_portal.dat')));
  record(portalDb, 'portal'); record(cellDb, 'cell');
  const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
  const lht = region.landDefs.landHeightTable as ArrayLike<number>;
  const rows: Row[] = [];
  for (const lb of DUNGEON_LBS) {
    if (a.only && !a.only.includes(lb)) continue;
    const t = Date.now();
    const r = await benchOne(lb, cellDb, portalDb, lht, a.noDb);
    if (r) rows.push(r);
    console.error(`0x${lb.toString(16).padStart(4, '0')} done in ${Date.now() - t} ms`);
  }
  console.log(formatTable(rows));
  if (a.json) { mkdirSync(dirname(resolve(a.json)), { recursive: true }); writeFileSync(a.json, JSON.stringify(rows, null, 2) + '\n'); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
