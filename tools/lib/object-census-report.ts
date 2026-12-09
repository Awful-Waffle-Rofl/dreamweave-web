/**
 * object-census-report: the pure grouping and printing behind tools/perf-object-census.ts. Input is what `acDebug.objectCensus()` returns
 * (packages/renderer/src/dreamweave/perf/objectCensus.ts); nothing here touches a page.
 */
import type { CensusReasonCount, CensusRootRow, ObjectCensus } from '../../packages/renderer/src/dreamweave/perf/objectCensus.ts';

export type { CensusRootRow, ObjectCensus } from '../../packages/renderer/src/dreamweave/perf/objectCensus.ts';

export interface RootReport extends CensusRootRow {
  /** A member of the scenario's crowd ledger (true) or a natural object (false). */
  crowd: boolean;
  unbatchedMeshes: number;
  unbatchedDraws: number;
}

export interface Totals {
  roots: number;
  meshes: number;
  object: number;
  clip: number;
  plain: number;
  unbatchedMeshes: number;
  unbatchedDraws: number;
  byReason: Record<string, CensusReasonCount>;
}

export interface SetupGroup {
  setupId: number;
  /** The names seen for this setup (distinct, in first-seen order). */
  names: string[];
  roots: number;
  crowdRoots: number;
  meshes: number;
  object: number;
  clip: number;
  plain: number;
  unbatchedMeshes: number;
  unbatchedDraws: number;
  byReason: Record<string, CensusReasonCount>;
}

export interface ReasonGroup { reason: string; meshes: number; draws: number; roots: number; setups: number }

export const hex = (n: number): string => '0x' + (n >>> 0).toString(16);

export function rootReport(r: CensusRootRow, crowd: ReadonlySet<number>): RootReport {
  let unbatchedMeshes = 0, unbatchedDraws = 0;
  for (const c of Object.values(r.unbatched)) { unbatchedMeshes += c.meshes; unbatchedDraws += c.draws; }
  return { ...r, crowd: crowd.has(r.guid >>> 0), unbatchedMeshes, unbatchedDraws };
}

const addReasons = (into: Record<string, CensusReasonCount>, from: Record<string, CensusReasonCount>): void => {
  for (const [k, v] of Object.entries(from)) { const t = into[k] ?? (into[k] = { meshes: 0, draws: 0 }); t.meshes += v.meshes; t.draws += v.draws; }
};

/** Rows sorted by unbatched draws (most first), then by guid so equal rows keep a stable order. */
export function rootRows(sample: ObjectCensus, crowd: ReadonlySet<number>): RootReport[] {
  return sample.roots.map((r) => rootReport(r, crowd)).sort((a, b) => b.unbatchedDraws - a.unbatchedDraws || a.guid - b.guid);
}

export function totalsOf(rows: readonly RootReport[]): Totals {
  const t: Totals = { roots: rows.length, meshes: 0, object: 0, clip: 0, plain: 0, unbatchedMeshes: 0, unbatchedDraws: 0, byReason: {} };
  for (const r of rows) {
    t.meshes += r.meshes; t.object += r.object; t.clip += r.clip; t.plain += r.plain;
    t.unbatchedMeshes += r.unbatchedMeshes; t.unbatchedDraws += r.unbatchedDraws;
    addReasons(t.byReason, r.unbatched);
  }
  return t;
}

export function groupBySetup(rows: readonly RootReport[]): SetupGroup[] {
  const by = new Map<number, SetupGroup>();
  for (const r of rows) {
    let g = by.get(r.setupId);
    if (!g) { g = { setupId: r.setupId, names: [], roots: 0, crowdRoots: 0, meshes: 0, object: 0, clip: 0, plain: 0, unbatchedMeshes: 0, unbatchedDraws: 0, byReason: {} }; by.set(r.setupId, g); }
    if (!g.names.includes(r.name)) g.names.push(r.name);
    g.roots++; if (r.crowd) g.crowdRoots++;
    g.meshes += r.meshes; g.object += r.object; g.clip += r.clip; g.plain += r.plain;
    g.unbatchedMeshes += r.unbatchedMeshes; g.unbatchedDraws += r.unbatchedDraws;
    addReasons(g.byReason, r.unbatched);
  }
  return [...by.values()].sort((a, b) => b.unbatchedDraws - a.unbatchedDraws || a.setupId - b.setupId);
}

export function groupByReason(rows: readonly RootReport[]): ReasonGroup[] {
  const by = new Map<string, { meshes: number; draws: number; roots: Set<number>; setups: Set<number> }>();
  for (const r of rows) {
    for (const [k, v] of Object.entries(r.unbatched)) {
      let g = by.get(k);
      if (!g) { g = { meshes: 0, draws: 0, roots: new Set(), setups: new Set() }; by.set(k, g); }
      g.meshes += v.meshes; g.draws += v.draws; g.roots.add(r.guid); g.setups.add(r.setupId);
    }
  }
  return [...by.entries()].map(([reason, g]) => ({ reason, meshes: g.meshes, draws: g.draws, roots: g.roots.size, setups: g.setups.size }))
    .sort((a, b) => b.draws - a.draws || a.reason.localeCompare(b.reason));
}

export interface CensusFrameRead {
  /** GL draws of the frame the census follows (perf-drawcall-probe's true count), or null when the pairing failed. */
  gl: number | null;
  sample: ObjectCensus;
}

export interface ObjectCensusReport {
  scenario: string;
  frames: Array<{ gl: number | null; totals: Totals; suppressedRoots: number; hiddenRoots: number; outsideFrustumRoots: number; totalRoots: number }>;
  /** The last frame's detail (the scene stands still within a few frames; every frame's totals are above). */
  rows: RootReport[];
  bySetup: SetupGroup[];
  byReason: ReasonGroup[];
  totals: Totals;
  crowdMembersKnown: number;
}

export function buildReport(scenario: string, reads: readonly CensusFrameRead[], crowd: ReadonlySet<number>): ObjectCensusReport {
  if (reads.length === 0) throw new Error('buildReport: no frames');
  const all = reads.map((f) => ({ f, rows: rootRows(f.sample, crowd) }));
  const frames = all.map(({ f, rows }) => ({ gl: f.gl, totals: totalsOf(rows), suppressedRoots: f.sample.suppressedRoots, hiddenRoots: f.sample.hiddenRoots, outsideFrustumRoots: f.sample.outsideFrustumRoots, totalRoots: f.sample.totalRoots }));
  const last = all[all.length - 1].rows;
  return { scenario, frames, rows: last, bySetup: groupBySetup(last), byReason: groupByReason(last), totals: frames[frames.length - 1].totals, crowdMembersKnown: crowd.size };
}

const reasonText = (m: Record<string, CensusReasonCount>): string => Object.entries(m).sort((a, b) => b[1].draws - a[1].draws || a[0].localeCompare(b[0])).map(([k, v]) => `${k} ${v.meshes}m/${v.draws}d`).join(', ') || '-';
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + '~' : s);

export function formatReport(r: ObjectCensusReport, opts: { maxRows?: number } = {}): string[] {
  const out: string[] = [];
  out.push(`object census ${r.scenario}: ${r.frames.length} frame(s), ${r.crowdMembersKnown} crowd member(s) in the ledger`);
  r.frames.forEach((f, i) => {
    const t = f.totals;
    out.push(`frame ${i + 1}: GL draws ${f.gl ?? '?'} | on-screen roots ${t.roots} (suppressed off-screen ${f.suppressedRoots}, hidden ${f.hiddenRoots}, outside frustum ${f.outsideFrustumRoots}, total ${f.totalRoots}) | visible meshes ${t.meshes}: object batch ${t.object}, cut-out clip ${t.clip}, cut-out plain ${t.plain}, unbatched ${t.unbatchedMeshes} (~${t.unbatchedDraws} draws)`);
  });
  out.push('', 'unbatched draws by refusal reason (last frame; m = meshes, d = estimated GL draws):');
  for (const g of r.byReason) out.push(`  ${g.reason.padEnd(24)} ${String(g.meshes).padStart(5)}m ${String(g.draws).padStart(5)}d  roots ${g.roots}, setups ${g.setups}`);
  out.push('', 'by setup, most unbatched draws first:');
  out.push(`  ${'setup'.padEnd(12)} ${'name'.padEnd(26)} ${'roots'.padStart(5)} ${'crowd'.padStart(5)} ${'meshes'.padStart(6)} ${'obj'.padStart(4)} ${'clip'.padStart(4)} ${'plain'.padStart(5)} ${'unb.m'.padStart(5)} ${'unb.d'.padStart(5)}  reasons`);
  for (const g of r.bySetup) out.push(`  ${hex(g.setupId).padEnd(12)} ${clip(g.names.join('/'), 26).padEnd(26)} ${String(g.roots).padStart(5)} ${String(g.crowdRoots).padStart(5)} ${String(g.meshes).padStart(6)} ${String(g.object).padStart(4)} ${String(g.clip).padStart(4)} ${String(g.plain).padStart(5)} ${String(g.unbatchedMeshes).padStart(5)} ${String(g.unbatchedDraws).padStart(5)}  ${reasonText(g.byReason)}`);
  const max = opts.maxRows ?? 40;
  out.push('', `per object, most unbatched draws first (top ${Math.min(max, r.rows.length)} of ${r.rows.length}):`);
  out.push(`  ${'guid'.padEnd(10)} ${'wcid'.padStart(8)} ${'kind'.padEnd(7)} ${'name'.padEnd(24)} ${'setup'.padEnd(12)} ${'mesh'.padStart(4)} ${'obj'.padStart(4)} ${'clip'.padStart(4)} ${'plain'.padStart(5)} ${'unb'.padStart(4)}  reasons`);
  for (const w of r.rows.slice(0, max)) out.push(`  ${hex(w.guid).padEnd(10)} ${String(w.wcid).padStart(8)} ${(w.crowd ? 'crowd' : 'natural').padEnd(7)} ${clip(w.name, 24).padEnd(24)} ${hex(w.setupId).padEnd(12)} ${String(w.meshes).padStart(4)} ${String(w.object).padStart(4)} ${String(w.clip).padStart(4)} ${String(w.plain).padStart(5)} ${String(w.unbatchedMeshes).padStart(4)}  ${reasonText(w.unbatched)}`);
  return out;
}
