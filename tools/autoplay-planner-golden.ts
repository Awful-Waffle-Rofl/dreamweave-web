/**
 * Golden values for the auto-play planner worker's equality test (tests/verify-dreamweave-autoplay-planner-core.ts).
 *
 *   npx tsx tools/autoplay-planner-golden.ts [--dats ~/ace-dats] [--out tests/fixtures/autoplay-planner-golden.json]   (run from the repo root)
 *
 * Computed by the MAIN-THREAD functions only: `loadCellGraph` over the real dats (with the region's LandHeightTable, as
 * main.ts's agentCellGraph builds it), then `dungeonPatrolPlan` (the tour plan) and `dungeonLeg` over `cellGraphLegDeps`
 * (the ribbon's legs). Nothing under dreamweave/autoplay/planner/ is imported, so the file stays a record of what the
 * main thread answered; the worker's core is pinned to it. The committed file was generated at origin/main 617a8420,
 * before the worker existed; regenerate only if the main-thread planning code itself is changed on purpose.
 *
 * Fixture size: each landblock's plan and every leg is reduced to a SHA-256 (the plan as JSON, a leg as its Float64 bytes).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.ts';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { cellStandPoint, loadCellGraph, type Vec3 } from '../packages/renderer/src/agent/cellPath.ts';
import { dungeonPatrolPlan, dungeonTourCells } from '../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';
import { cellGraphLegDeps, dungeonLeg } from '../packages/renderer/src/dreamweave/autoplay/routePath.ts';

const arg = (n: string): string | undefined => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const HOME = process.env.HOME ?? '';
const DATS = resolve((arg('dats') ?? join(HOME, 'ace-dats')).replace(/^~/, HOME));
const OUT = resolve(arg('out') ?? join(process.cwd(), 'tests', 'fixtures', 'autoplay-planner-golden.json'));

/** The landblocks of PR #329's leg test (tests/verify-dreamweave-autoplay-tour.ts) and its big-dungeon test (0x00d1). */
const LBS = [0x00a4, 0x00ce, 0x200f, 0x01a0, 0x0291, 0x01d8, 0x01e0, 0x0280, 0x039d, 0x00d1];
/** Landblocks also planned with two portals standing on tour points (the avoid input). */
const WITH_PORTALS = [0x0280, 0x039d];

const sha = (b: Uint8Array | string, n = 64): string => createHash('sha256').update(b).digest('hex').slice(0, n);

const cellDb = new DatDatabase(new FileDatBytes(join(DATS, 'client_cell_1.dat')));
const portalDb = new DatDatabase(new FileDatBytes(join(DATS, 'client_portal.dat')));
const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
const table = region.landDefs.landHeightTable;

interface Case {
  landblock: number;
  withTable: boolean;
  portals: Vec3[];
  startCell: number;
  start: Vec3;
  /** sha256 (64 hex) of JSON.stringify of dungeonPatrolPlan's answer. */
  planSha: string;
  /** The route's point count (0 when refused). */
  points: number;
  legs: number;
  /** Per leg: 16 hex of the sha256 of its Float64Array bytes, then its length in doubles. */
  legSha: string[];
  legLengths: number[];
}

function planCase(lb16: number, withTable: boolean, portals: Vec3[] | null): Case {
  const lb = (lb16 << 16) >>> 0;
  const g = loadCellGraph(cellDb, portalDb, lb, withTable ? { landHeightTable: table } : {});
  if (g.complete === false) throw new Error(`landblock 0x${lb16.toString(16)}: graph incomplete over the real dats`);
  const first = [...g.floors!.keys()].sort((a, b) => a - b).find((c) => !g.airCells?.has(c))!;
  const start = cellStandPoint(g, first)!;
  const avoid = portals ?? [];
  const plan = dungeonPatrolPlan(g, first, start, avoid);
  const tour = dungeonTourCells(g, first, start, avoid);
  const pts = Array.isArray(tour) ? tour.map((t) => t.p) : [];
  const lbX = ((lb >>> 24) & 0xff) * 192, lbY = ((lb >>> 16) & 0xff) * 192;
  const global = pts.map((p) => ({ x: p.x + lbX, y: p.z, z: p.y + lbY }));
  const deps = cellGraphLegDeps(g);
  const legs = global.map((a, i) => dungeonLeg(a, global[(i + 1) % global.length], { lbX, lbY, deps }));
  return {
    landblock: lb, withTable, portals: avoid, startCell: first, start,
    planSha: sha(JSON.stringify(plan)), points: 'route' in plan ? plan.route.points.length : 0,
    legs: legs.length, legSha: legs.map((l) => sha(new Uint8Array(l.buffer, l.byteOffset, l.byteLength), 16)), legLengths: legs.map((l) => l.length),
  };
}

const cases: Case[] = [];
for (const lb16 of LBS) {
  const t0 = performance.now();
  const c = planCase(lb16, true, null);
  cases.push(c);
  console.log(`0x${lb16.toString(16)} table: ${c.points} points, ${c.legs} legs, ${(performance.now() - t0).toFixed(0)} ms`);
  if (WITH_PORTALS.includes(lb16)) {
    // Two portals standing on the plain tour's 2nd and 5th points (landblock frame): the tour must keep clear of them.
    const g = loadCellGraph(cellDb, portalDb, c.landblock, { landHeightTable: table });
    const t = dungeonTourCells(g, c.startCell, c.start, []);
    const spots = Array.isArray(t) ? [t[1], t[4]].filter(Boolean).map((x) => ({ ...x.p })) : [];
    const p = planCase(lb16, true, spots);
    cases.push(p);
    console.log(`0x${lb16.toString(16)} table + ${spots.length} portals: ${p.points} points, ${p.legs} legs`);
  }
}
// One case without a table: the init-less graph (no doorway grounding), as PR #329's own leg test builds it.
cases.push(planCase(0x039d, false, null));

const out = { generatedFrom: 'origin/main 617a8420, main-thread loadCellGraph + dungeonPatrolPlan + dungeonLeg over end-of-retail dats', cases };
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${cases.length} cases to ${OUT}`);
