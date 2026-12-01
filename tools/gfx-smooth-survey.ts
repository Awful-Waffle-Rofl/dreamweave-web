/**
 * gfx-smooth-survey.ts - Enhanced Graphics Phase 5 diagnostic (gfx-wave-c-plan.md, Track G1): run the crease-angle
 * smoothing (tools/lib/smooth-normals.ts; the client ships none, per the owner's gate verdict) over every GfxObj
 * (0x01) in portal.dat and report what it would do, plus how many models carry an AUTHORED hard edge (two normals
 * at one position: the only thing a crease could ever soften): vertex counts, the share of vertices whose normal moves more than 2 degrees at each crease,
 * boundary vertices, models that would be skipped (nothing moves), authored-flat models that smoothing
 * changes (opt-out candidates), and the smoothing time per model.
 *
 *   npx tsx tools/gfx-smooth-survey.ts [--dat <client_portal.dat>] [--out <json>] [--creases 45,55,65] [--limit N]
 *
 * Defaults: dat/client_portal.dat, verification/smooth-survey.json, creases 45,55,65. The time measured is
 * smoothNormals alone at the middle crease (not the dat parse or the geometry build), after one warm-up
 * pass over the first 200 models so the JIT has settled.
 */
import * as fs from 'fs';
import * as path from 'path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { buildGfxObjGeometry, type GfxObjGeometry } from '../packages/renderer/src/models/GfxObjMesh.js';
import { positionGroups, smoothNormals, MOVE_THRESHOLD_DEG } from './lib/smooth-normals.ts';

export interface SurveyRow {
  id: number;
  vertices: number;
  triangles: number;
  /** Per crease: vertices that moved more than MOVE_THRESHOLD_DEG. */
  moved: number[];
  boundary: number;
  pinned: number;
  /** Share of referenced vertices whose DAT normal is within 1 degree of every incident face normal. */
  flatShare: number;
  /**
   * Vertices that move more than MOVE_THRESHOLD_DEG with no crease at all (every face around the position):
   * low means the DAT normals are already smooth-averaged, high means they are faceted or creased.
   */
  movedFull: number;
  /** Positions carrying two or more distinct DAT normals (an authored hard edge), and the smallest angle between two of them (degrees; 0 with none). */
  splits: number;
  minSplitDeg: number;
  /** smoothNormals time at the middle crease (ms). */
  ms: number;
}

/** Share of referenced vertices whose DAT normal lies within 1 degree of every incident triangle's normal. */
export function flatAuthoredShare(g: Pick<GfxObjGeometry, 'positions' | 'normals' | 'indices'>): number {
  const n = g.positions.length / 3;
  const flat = new Uint8Array(n).fill(1);
  const used = new Uint8Array(n);
  const cos1 = Math.cos(Math.PI / 180);
  const p = g.positions, d = g.normals, idx = g.indices;
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    const e1x = p[b * 3] - p[a * 3], e1y = p[b * 3 + 1] - p[a * 3 + 1], e1z = p[b * 3 + 2] - p[a * 3 + 2];
    const e2x = p[c * 3] - p[a * 3], e2y = p[c * 3 + 1] - p[a * 3 + 1], e2z = p[c * 3 + 2] - p[a * 3 + 2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-20) continue;
    for (const v of [a, b, c]) {
      used[v] = 1;
      const dl = Math.hypot(d[v * 3], d[v * 3 + 1], d[v * 3 + 2]);
      if (dl < 1e-12) { flat[v] = 0; continue; }
      const cos = Math.abs(nx * d[v * 3] + ny * d[v * 3 + 1] + nz * d[v * 3 + 2]) / (nl * dl);
      if (cos < cos1) flat[v] = 0;
    }
  }
  let u = 0, f = 0;
  for (let i = 0; i < n; i++) if (used[i]) { u++; if (flat[i]) f++; }
  return u ? f / u : 0;
}

/**
 * Authored hard edges: positions (1e-4 m) whose buffer vertices carry two or more distinct DAT normals (more than
 * about 0.26 degrees apart, the same test the smoothing uses for distinct faces), and the smallest such angle.
 * SidesType 2 back copies (an exactly negated normal) are not hard edges and are skipped.
 */
export function authoredSplits(g: Pick<GfxObjGeometry, 'positions' | 'normals'>): { positions: number; minDeg: number } {
  const { group, count } = positionGroups(g.positions);
  const d = g.normals;
  const seen: number[][] = Array.from({ length: count }, () => []);
  let positions = 0, minCos = 1;
  const split = new Uint8Array(count);
  for (let i = 0; i < group.length; i++) {
    const l = Math.hypot(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]);
    if (l < 1e-12) continue;
    const x = d[i * 3] / l, y = d[i * 3 + 1] / l, z = d[i * 3 + 2] / l;
    const list = seen[group[i]];
    let dup = false;
    for (let k = 0; k < list.length; k += 3) {
      const c = list[k] * x + list[k + 1] * y + list[k + 2] * z;
      if (c > 0.99999 || c < -0.99999) { dup = true; break; }
      if (c < minCos) minCos = c;
      if (!split[group[i]]) { split[group[i]] = 1; positions++; }
    }
    if (!dup) list.push(x, y, z);
  }
  return { positions, minDeg: positions ? Math.acos(Math.max(-1, Math.min(1, minCos))) * 180 / Math.PI : 0 };
}

export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i];
}

export interface SurveySummary {
  models: number;
  modelsWithGeometry: number;
  unreadable: number;
  vertices: { total: number; median: number; p99: number; max: number };
  creases: number[];
  /** Per crease: moved vertices over all vertices. */
  movedShare: number[];
  /** Per crease: models where nothing moves (skipped, store nothing). */
  skipped: number[];
  /** Per crease: models where at least half of the vertices move. */
  mostlyMoved: number[];
  boundaryVertices: number;
  pinnedVertices: number;
  /** Authored flat (flatShare >= 0.9) and at least 25% of vertices move at the middle crease. */
  flatButSmoothed: number;
  /** Models whose DAT normals are already smooth: at most 10% of vertices move even with no crease. */
  alreadySmooth: number;
  /** Models with at least one authored hard edge, and how many of those edges are under each crease. */
  modelsWithSplits: number;
  splitsUnderCrease: number[];
  /** Vertices that move with no crease at all, over all vertices. */
  movedFullShare: number;
  smoothMs: { median: number; p99: number; max: number; total: number };
  totalMs: number;
}

export function summarize(rows: readonly SurveyRow[], creases: number[], models: number, unreadable: number, totalMs: number): SurveySummary {
  const geo = rows.filter((r) => r.triangles > 0);
  const verts = geo.map((r) => r.vertices).sort((a, b) => a - b);
  const totalV = verts.reduce((s, v) => s + v, 0);
  const ms = geo.map((r) => r.ms).sort((a, b) => a - b);
  const mid = Math.floor(creases.length / 2);
  return {
    models,
    modelsWithGeometry: geo.length,
    unreadable,
    vertices: { total: totalV, median: quantile(verts, 0.5), p99: quantile(verts, 0.99), max: verts[verts.length - 1] ?? 0 },
    creases,
    movedShare: creases.map((_, k) => (totalV ? geo.reduce((s, r) => s + r.moved[k], 0) / totalV : 0)),
    skipped: creases.map((_, k) => geo.filter((r) => r.moved[k] === 0).length),
    mostlyMoved: creases.map((_, k) => geo.filter((r) => r.moved[k] * 2 >= r.vertices).length),
    boundaryVertices: geo.reduce((s, r) => s + r.boundary, 0),
    pinnedVertices: geo.reduce((s, r) => s + r.pinned, 0),
    flatButSmoothed: geo.filter((r) => r.flatShare >= 0.9 && r.moved[mid] * 4 >= r.vertices).length,
    alreadySmooth: geo.filter((r) => r.movedFull * 10 <= r.vertices).length,
    modelsWithSplits: geo.filter((r) => r.splits > 0).length,
    splitsUnderCrease: creases.map((c) => geo.filter((r) => r.splits > 0 && r.minSplitDeg < c).length),
    movedFullShare: totalV ? geo.reduce((s, r) => s + r.movedFull, 0) / totalV : 0,
    smoothMs: { median: quantile(ms, 0.5), p99: quantile(ms, 0.99), max: ms[ms.length - 1] ?? 0, total: ms.reduce((s, v) => s + v, 0) },
    totalMs,
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const arg = (name: string, def: string): string => {
    const i = args.indexOf(name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
  };
  const datPath = arg('--dat', 'dat/client_portal.dat');
  const outPath = arg('--out', 'verification/smooth-survey.json');
  const creases = arg('--creases', '45,55,65').split(',').map(Number);
  const limit = Number(arg('--limit', '0'));
  if (creases.some((c) => !(c > 0 && c < 180))) throw new Error(`bad --creases ${creases.join(',')}`);
  const mid = Math.floor(creases.length / 2);

  const t0 = performance.now();
  const portal = new DatDatabase(new Uint8Array(fs.readFileSync(datPath)).buffer);
  let ids = portal.listFileIds(0x01);
  if (limit > 0) ids = ids.slice(0, limit);
  const geomOf = (id: number): GfxObjGeometry | null => {
    const d = portal.getFileData(id);
    if (!d) return null;
    return buildGfxObjGeometry(new GfxObj(new DatReader(d)));
  };

  // Warm-up so the timed pass measures steady-state code.
  for (const id of ids.slice(0, 200)) {
    try { const g = geomOf(id); if (g && g.indices.length) smoothNormals(g, creases[mid]); } catch { /* counted below */ }
  }

  const rows: SurveyRow[] = [];
  let unreadable = 0;
  for (const id of ids) {
    let g: GfxObjGeometry | null;
    try { g = geomOf(id); } catch { unreadable++; continue; }
    if (!g) { unreadable++; continue; }
    const vertices = g.positions.length / 3, triangles = g.indices.length / 3;
    if (triangles === 0) { rows.push({ id, vertices, triangles, moved: creases.map(() => 0), boundary: 0, pinned: 0, flatShare: 0, movedFull: 0, splits: 0, minSplitDeg: 0, ms: 0 }); continue; }
    const moved: number[] = [];
    let boundary = 0, pinned = 0, ms = 0;
    creases.forEach((c, k) => {
      const s = performance.now();
      const r = smoothNormals(g!, c);
      const e = performance.now() - s;
      moved.push(r.moved);
      if (k === mid) { ms = e; boundary = r.boundary; pinned = r.pinned; }
    });
    const movedFull = smoothNormals(g, 180).moved;
    const split = authoredSplits(g);
    rows.push({ id, vertices, triangles, moved, boundary, pinned, flatShare: flatAuthoredShare(g), movedFull, splits: split.positions, minSplitDeg: split.minDeg, ms });
  }
  const totalMs = performance.now() - t0;
  const summary = summarize(rows, creases, ids.length, unreadable, totalMs);

  const hex = (n: number): string => '0x' + (n >>> 0).toString(16).toUpperCase().padStart(8, '0');
  const flatCandidates = rows
    .filter((r) => r.triangles > 0 && r.flatShare >= 0.9 && r.moved[mid] * 4 >= r.vertices)
    .sort((a, b) => b.moved[mid] - a.moved[mid])
    .slice(0, 200)
    .map((r) => ({ id: hex(r.id), vertices: r.vertices, moved: r.moved, flatShare: Math.round(r.flatShare * 1000) / 1000 }));
  const slowest = [...rows].sort((a, b) => b.ms - a.ms).slice(0, 20).map((r) => ({ id: hex(r.id), vertices: r.vertices, ms: Math.round(r.ms * 1000) / 1000 }));

  const out = {
    tool: 'tools/gfx-smooth-survey.ts',
    dat: path.resolve(datPath),
    moveThresholdDeg: MOVE_THRESHOLD_DEG,
    summary,
    flatCandidates,
    slowest,
    rowColumns: ['id', 'vertices', 'triangles', ...creases.map((c) => `moved${c}`), 'boundary', 'pinned', 'flatShare', 'movedFull', 'splits', 'minSplitDeg', 'ms'],
    rows: rows.map((r) => [hex(r.id), r.vertices, r.triangles, ...r.moved, r.boundary, r.pinned, Math.round(r.flatShare * 1000) / 1000, r.movedFull, r.splits, Math.round(r.minSplitDeg * 10) / 10, Math.round(r.ms * 1000) / 1000]),
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(out) + '\n');

  const pct = (x: number): string => (x * 100).toFixed(1) + '%';
  console.log(`GfxObjs: ${summary.models} (${summary.modelsWithGeometry} with triangles, ${summary.unreadable} unreadable)`);
  console.log(`vertices: total ${summary.vertices.total}, median ${summary.vertices.median}, p99 ${summary.vertices.p99}, max ${summary.vertices.max}`);
  creases.forEach((c, k) => console.log(`crease ${c}: moved > ${MOVE_THRESHOLD_DEG} deg ${pct(summary.movedShare[k])} of vertices; skipped models ${summary.skipped[k]}; models with half or more moved ${summary.mostlyMoved[k]}`));
  console.log(`boundary vertices ${summary.boundaryVertices} (${pct(summary.boundaryVertices / summary.vertices.total)}), pinned ${summary.pinnedVertices}`);
  console.log(`authored flat and smoothed at ${creases[mid]}: ${summary.flatButSmoothed} models`);
  console.log(`authored hard edges: ${summary.modelsWithSplits} models; models with one under each crease: ${creases.map((c, k) => `${c}: ${summary.splitsUnderCrease[k]}`).join(', ')}`);
  console.log(`no crease at all: ${pct(summary.movedFullShare)} of vertices move; ${summary.alreadySmooth} models already smooth (<= 10% move)`);
  console.log(`smoothNormals at ${creases[mid]}: median ${summary.smoothMs.median.toFixed(3)} ms, p99 ${summary.smoothMs.p99.toFixed(3)} ms, max ${summary.smoothMs.max.toFixed(1)} ms, sum ${summary.smoothMs.total.toFixed(0)} ms`);
  console.log(`total ${(totalMs / 1000).toFixed(1)} s; wrote ${outPath}`);
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (invoked) main();
