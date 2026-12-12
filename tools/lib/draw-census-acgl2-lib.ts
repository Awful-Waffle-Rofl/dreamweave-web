/**
 * tools/lib/draw-census-acgl2-lib.ts - the pure parts of the draw census's `--acgl2` mode (result schema, per-kind tally of a
 * draw list, ratchet comparison, formatting). No GL, no dats, no three.js: the runner that drives @ac/acgl2 under the fake context
 * is tools/lib/draw-census/acgl2.ts.
 *
 * The acgl2 census is a SEPARATE result from the three.js one (own file, own baseline `baseline-<spot>-acgl2.json`): the two
 * renderers count different things (three: scene-graph draws by bucket and pass; acgl2: draw-list records, GL calls, triangles and
 * culled parts), so a shared schema would only blur both. `--acgl2` prints them side by side; `--check --acgl2` ratchets this one.
 */
import { REC_INTS, REC_PIPELINE } from '../../packages/acgl2/src/draw/Executor.js';
import type { DatIdentity } from './draw-census-lib.js';

export const ACGL2_CENSUS_SCHEMA = 1;

/** Names for the standard pipeline table (packages/acgl2/src/draw/Pipelines.ts PIPE_* indices). */
export const ACGL2_KIND_NAMES: readonly string[] = [
  'mesh_opaque', 'mesh_clip', 'mesh_alpha', 'punch', 'land', 'mesh_opaque_lequal',
  'mesh_alpha_add', 'mesh_add_one', 'mesh_invalpha', 'mesh_invalpha_add',
];

/** Records of a draw list per pipeline kind (a record is one draw). Kinds with no records are absent. */
export function tallyKinds(list: Int32Array, count: number, into: Record<string, number> = {}): Record<string, number> {
  for (let i = 0; i < count; i++) {
    const p = list[i * REC_INTS + REC_PIPELINE];
    const name = ACGL2_KIND_NAMES[p] ?? `pipeline_${p}`;
    into[name] = (into[name] ?? 0) + 1;
  }
  return into;
}

/** The counts of one measured acgl2 frame (FrameStats minus the timings, which are not deterministic) plus the per-kind tally. */
export interface Acgl2FrameCensus {
  draws: number;
  glCalls: number;
  programSwitches: number;
  textureBinds: number;
  triangles: number;
  partsTested: number;
  partsDrawn: number;
  kinds: Record<string, number>;
}

export interface Acgl2HeadingResult extends Acgl2FrameCensus { heading: number; yaw: number }

export interface Acgl2RowResult {
  id: string;
  preset: string;
  ldd: number;
  /**
   * Landblocks of the row: `requested` terrain blocks (nearest-first), `loaded` = FrameStats.blocksLoaded, `dropped` = requested - loaded,
   * `refused` / `evicted` = FrameStats.blocksRefused / blocksEvicted, `capacity` = FrameStats.blocksCapacity, `objects` = how many carry objects. A row with `dropped > 0` is a truncated world and is
   * not measurable: `--check` and `--update-baseline` refuse it (acgl2DroppedRows).
   */
  blocks: { requested: number; loaded: number; dropped: number; refused: number; evicted: number; capacity: number; objects: number };
  /** Passes per heading of the three.js row this one was measured beside: the three.js draws sum every pass, acgl2's are one scene pass. */
  threeMeanPasses: number;
  headings: Acgl2HeadingResult[];
  totals: { meanDraws: number; maxDraws: number; minDraws: number };
}

export interface Acgl2CensusResult {
  schema: number;
  tool: 'draw-census-acgl2';
  /** Excluded from comparison. */
  label: string;
  /** Excluded from comparison. */
  generatedAt: string;
  commit: string;
  dats: { portal: DatIdentity; cell: DatIdentity };
  spot: { landblock: string; x: number; z: number; feetY: number };
  degMul: number;
  headingCount: number;
  notModeled: string[];
  rows: Acgl2RowResult[];
}

export const ACGL2_NOT_MODELED: readonly string[] = [
  'NOT LIKE-FOR-LIKE with the three.js draws: the two columns count different things, and neither is "above" the other by a fixed rule (acgl2 is above three in most rows)',
  'passes: the three.js draws sum EVERY pass (shadow cascades, water, effects: see meanPasses in each row header); acgl2 draws one scene pass',
  'batching: three instances scenery and statics (one draw per family); acgl2 emits one draw-list record per batch of a part, so single-pass rows read above three',
  'server objects: the three.js census replays the CreateObject fixture; acgl2 draws the dat landblock content only (statics, buildings, scenery) and places no server objects',
  'animated parts: acgl2 draws animated setups at their Resting placement',
  'doorway flood and portal-view culling: the three.js census runs the doorway flood; acgl2 files parts by cell only',
  'no highRes dat is attached to acgl2 (texture sizes, bucket and bind counts may differ from the live client)',
  'fixed lighting and no fog (counts are unaffected, colour is not), one 1568x775 target, one frame per heading after one warm-up',
  'sky, creatures, particles and the player figure: the host draws those between the two acgl2 passes',
  'the block capacity: acgl2 holds MAX_BLOCKS terrain blocks (FrameStats.blocksCapacity); a row that loses any block (blocksRefused or blocksEvicted) is a partial world and is refused by --check and --update-baseline',
  'the host bridge (M1-6): the world is fed whole blocks around the spot, not through a streaming ring',
  'GPU cost, and the cull and submit timings (cullMs, submitMs are wall times: never compared)',
];

/** Rows that dropped blocks (a truncated world): `<row id>: dropped N of M terrain blocks`. */
export function acgl2DroppedRows(rows: readonly Pick<Acgl2RowResult, 'id' | 'blocks'>[]): string[] {
  return rows.filter((r) => r.blocks.dropped > 0).map((r) => `${r.id}: dropped ${r.blocks.dropped} of ${r.blocks.requested} terrain blocks (refused ${r.blocks.refused}, evicted ${r.blocks.evicted}, capacity ${r.blocks.capacity})`);
}

const mean1 = (xs: number[]): number => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : 0);

export function acgl2RowTotals(h: readonly Acgl2HeadingResult[]): Acgl2RowResult['totals'] {
  const d = h.map((x) => x.draws);
  return { meanDraws: mean1(d), maxDraws: d.length ? Math.max(...d) : 0, minDraws: d.length ? Math.min(...d) : 0 };
}

// ---- ratchet ----

export interface Acgl2Diff { path: string; baseline: number; current: number }
export interface Acgl2RatchetResult { verdict: 'same' | 'rise' | 'fall' | 'mixed'; rises: Acgl2Diff[]; falls: Acgl2Diff[]; mismatch: string[] }

/** Every compared number, by path. Lower is better for all of them: a rise fails the check. */
export function acgl2Leaves(r: Pick<Acgl2CensusResult, 'rows'>): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of r.rows) {
    for (const h of row.headings) {
      const p = `${row.id}/h${h.heading}`;
      out.set(`${p}/draws`, h.draws);
      out.set(`${p}/glCalls`, h.glCalls);
      out.set(`${p}/programSwitches`, h.programSwitches);
      out.set(`${p}/textureBinds`, h.textureBinds);
      out.set(`${p}/triangles`, h.triangles);
      out.set(`${p}/partsTested`, h.partsTested);
      out.set(`${p}/partsDrawn`, h.partsDrawn);
      for (const [k, v] of Object.entries(h.kinds)) out.set(`${p}/kind/${k}`, v);
    }
  }
  return out;
}

/** What must be equal for two results to be comparable leaf by leaf. */
function setupFields(r: Acgl2CensusResult): Record<string, unknown> {
  return {
    schema: r.schema, dats: r.dats, spot: r.spot, degMul: r.degMul, headingCount: r.headingCount,
    rows: r.rows.map((x) => ({ id: x.id, ldd: x.ldd, blocks: x.blocks, yaws: x.headings.map((h) => h.yaw) })),
  };
}

export function compareAcgl2Census(baseline: Acgl2CensusResult, current: Acgl2CensusResult): Acgl2RatchetResult {
  const mismatch: string[] = [];
  const fa = setupFields(baseline), fb = setupFields(current);
  const bad = Object.keys(fa).filter((k) => JSON.stringify(fa[k]) !== JSON.stringify(fb[k]));
  for (const d of acgl2DroppedRows(current.rows)) mismatch.push(`TRUNCATED ${d}`);
  if (bad.length) mismatch.push(`setup differs: ${bad.map((k) => `${k}: ${JSON.stringify(fa[k])} -> ${JSON.stringify(fb[k])}`).join('; ')}`);
  const a = acgl2Leaves(baseline), b = acgl2Leaves(current);
  const rises: Acgl2Diff[] = [], falls: Acgl2Diff[] = [];
  for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(path) ?? 0, y = b.get(path) ?? 0;
    if (y > x) rises.push({ path, baseline: x, current: y });
    else if (y < x) falls.push({ path, baseline: x, current: y });
  }
  const verdict = rises.length && falls.length ? 'mixed' : rises.length ? 'rise' : falls.length ? 'fall' : 'same';
  return { verdict, rises, falls, mismatch };
}

/** --check exit code: 3 on any rise or setup mismatch, else 0 (a fall is reported, not failed). */
export function acgl2CheckExitCode(r: Acgl2RatchetResult): number {
  return r.rises.length || r.mismatch.length ? 3 : 0;
}

export function formatAcgl2Ratchet(r: Acgl2RatchetResult, limit = 40): string {
  const lines: string[] = [];
  for (const m of r.mismatch) lines.push(`MISMATCH ${m}`);
  for (const d of r.rises.slice(0, limit)) lines.push(`RISE  ${d.path}: ${d.baseline} -> ${d.current}`);
  if (r.rises.length > limit) lines.push(`... ${r.rises.length - limit} more rises`);
  for (const d of r.falls.slice(0, limit)) lines.push(`FALL  ${d.path}: ${d.baseline} -> ${d.current}`);
  if (r.falls.length > limit) lines.push(`... ${r.falls.length - limit} more falls`);
  return lines.join('\n');
}

// ---- side-by-side table ----

/** The three.js and acgl2 counts of one row, one line per metric, one column per heading. */
export function acgl2Table(row: Acgl2RowResult, threeDraws: readonly number[], threeMean: number): string {
  const b = row.blocks;
  const hs = row.headings;
  const col = (xs: readonly (number | string)[]): string => xs.map((x) => String(x).padStart(8)).join('');
  const kinds = [...new Set(hs.flatMap((h) => Object.keys(h.kinds)))].sort();
  const lines = [
    `${row.id}  blocks ${b.loaded}/${b.requested} loaded${b.dropped ? ` - DROPPED ${b.dropped} (truncated world, not measurable)` : ''}, ${b.objects} with objects  acgl2 draws mean ${row.totals.meanDraws} min ${row.totals.minDraws} max ${row.totals.maxDraws}  (three mean ${threeMean} over ${row.threeMeanPasses} passes)`,
    'heading'.padEnd(24) + col(hs.map((h) => `h${h.heading}`)),
    'three draws'.padEnd(24) + col(threeDraws),
    'acgl2 draws'.padEnd(24) + col(hs.map((h) => h.draws)),
    'acgl2 glCalls'.padEnd(24) + col(hs.map((h) => h.glCalls)),
    'acgl2 programSwitches'.padEnd(24) + col(hs.map((h) => h.programSwitches)),
    'acgl2 textureBinds'.padEnd(24) + col(hs.map((h) => h.textureBinds)),
    'acgl2 triangles'.padEnd(24) + col(hs.map((h) => h.triangles)),
    'acgl2 partsTested'.padEnd(24) + col(hs.map((h) => h.partsTested)),
    'acgl2 partsDrawn'.padEnd(24) + col(hs.map((h) => h.partsDrawn)),
  ];
  for (const k of kinds) lines.push(`  kind ${k}`.slice(0, 23).padEnd(24) + col(hs.map((h) => h.kinds[k] ?? 0)));
  return lines.join('\n');
}
