/** The pure parts of tools/acgl2-live-streaming-probe.ts: the page task and the verdict. */

/** What the page reports: acgl2's cell loader (filed / unfiled stabs per cell, by reason), its refusal count, and the dat store's miss state. */
export const PROBE_JS = `(() => {
  const ac = window.__ac, inst = ac && ac.acgl2 && ac.acgl2.debugInstance ? ac.acgl2.debugInstance() : null;
  const cl = inst && inst.cellLoader;
  const unresolved = typeof window.__missUnresolved === 'function' ? window.__missUnresolved().length : null;
  const ds = window.__datStream, st = ds && ds.store ? ds.store : null;
  const out = { haveInstance: !!inst, haveCellLoader: !!cl, unresolved, storeSeen: !!st, storeFailed: st ? !!st.failed : null,
    misses: st && st.stats ? st.stats.misses : null, arrivalNotices: st && st.counters ? st.counters.arrivalNotices : null,
    knobs: ac && ac.acgl2 && ac.acgl2.knobs ? { threeOff: !!ac.acgl2.knobs.threeOff } : null, cells: [], totals: null, loaderStats: null };
  if (!cl) return out;
  const unfiled = { animated: 0, scripted: 0, noModel: 0, noGeometry: 0 };
  let filed = 0, parts = 0;
  for (const [id, c] of cl.loaded.entries()) {
    const byReason = { animated: 0, scripted: 0, noModel: 0, noGeometry: 0 };
    for (const u of c.unfiled) byReason[u.reason]++;
    for (const k of Object.keys(byReason)) unfiled[k] += byReason[k];
    filed += c.filed.length; parts += inst.world ? inst.world.cellOwnedParts(id).length : 0;
    out.cells.push({ id, filed: c.filed.length, unfiled: byReason });
  }
  out.totals = { cells: cl.loaded.size, filed, unfiled, cellParts: parts };
  out.loaderStats = JSON.parse(JSON.stringify(cl.stats));
  return out;
})()`;

export interface ProbeReport {
  haveInstance: boolean; haveCellLoader: boolean; unresolved: number | null; storeSeen: boolean; storeFailed: boolean | null;
  /** The store's own counters: files that read as "not yet" (misses) and arrival signals sent. Null without a store. */
  misses: number | null; arrivalNotices: number | null;
  knobs: { threeOff: boolean } | null;
  cells: Array<{ id: number; filed: number; unfiled: Record<string, number> }>;
  totals: { cells: number; filed: number; unfiled: Record<string, number>; cellParts: number } | null;
  loaderStats: { noData: number; refused: number; stabs: number; cells: number } | null;
}

/** The verdict, pure: `streaming` = the run asked for the local store; `allowNoModel` = how many final noModel stabs the scene legitimately has. */
export function judgeProbe(r: ProbeReport, streaming: boolean, allowNoModel: number): { verdict: 'pass' | 'fail' | 'inconclusive'; why: string } {
  if (!r.haveInstance || !r.haveCellLoader) return { verdict: 'inconclusive', why: 'no acgl2 instance or cell loader on the page (a player build, or acgl2 not on)' };
  if (!r.totals || r.totals.cells === 0) return { verdict: 'inconclusive', why: 'no env cell is loaded in acgl2' };
  if (streaming && !r.storeSeen) return { verdict: 'inconclusive', why: 'streaming was asked for but the page has no local dat store' };
  if (streaming && !(r.misses !== null && r.misses > 0)) return { verdict: 'inconclusive', why: 'the store saw no miss, so no file arrived late and this run proves nothing about it' };
  if (streaming && r.storeFailed) return { verdict: 'fail', why: 'the dat store failed' };
  if (r.unresolved !== null && r.unresolved > 0) return { verdict: 'inconclusive', why: `${r.unresolved} dat misses are still unresolved` };
  if (r.totals.unfiled.noModel > allowNoModel) return { verdict: 'fail', why: `${r.totals.unfiled.noModel} stabs are unfiled for noModel (allowed ${allowNoModel})` };
  if (r.totals.filed === 0) return { verdict: 'inconclusive', why: 'no stab was filed at all (this scene has no filed stabs to check)' };
  return { verdict: 'pass', why: `${r.totals.filed} stabs filed in ${r.totals.cells} cells, noModel ${r.totals.unfiled.noModel}` };
}
