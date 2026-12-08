/**
 * DreamWeave fork, auto-play planning worker (dreamweave/autoplay/planner): plannerCore.ts driven in-process on a fake scope.
 *
 * - On the real dats (skipped without them): the miss-and-retry loop converges (more than one round, every landblock) and the worker's
 *   tour and legs equal GOLDEN values - tests/fixtures/autoplay-planner-golden.json, computed by tools/autoplay-planner-golden.ts from the
 *   MAIN-THREAD functions (loadCellGraph, dungeonPatrolPlan, dungeonLeg) at origin/main 617a8420, before the worker existed - on the
 *   landblocks of PR #329's leg test plus 0x00d1, with and without portals standing on tour points.
 * - A file the page does not have: the graph ends incomplete, as on the main thread (the tour is the "try again" line, the legs `null`).
 * - The round bound: past it the request answers `failed`.
 * - The graph LRU, `drop`, `cancel`, a stale `bytes`.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { cellStandPoint, loadCellGraph, type CellGraph, type Vec3 } from '../packages/renderer/src/agent/cellPath.ts';
import { AUTO_COPY } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import { dungeonPatrolPlan, dungeonTourCells } from '../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';
import { GRAPH_LRU, MAX_FETCH_ROUNDS } from '../packages/renderer/src/dreamweave/autoplay/planner/plannerCore.ts';
import type { PlannerPoint, PlannerReply } from '../packages/renderer/src/dreamweave/autoplay/planner/protocol.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import { harness } from './_harness/plannerScope.ts';

interface GoldenCase {
  landblock: number; withTable: boolean; portals: Vec3[]; startCell: number; start: Vec3;
  planSha: string; points: number; legs: number; legSha: string[]; legLengths: number[];
}
const GOLDEN: { generatedFrom: string; cases: GoldenCase[] } = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/autoplay-planner-golden.json'), 'utf8'));
const sha = (b: Uint8Array | string, n = 64): string => createHash('sha256').update(b).digest('hex').slice(0, n);
const hex = (n: number): string => '0x' + n.toString(16).padStart(8, '0');

const HAVE_DATS = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

describe('the golden file', () => {
  it('records the landblocks of PR #329\'s leg test and 0x00d1, each with a plan and legs', () => {
    const lbs = new Set(GOLDEN.cases.map((c) => c.landblock >>> 16));
    for (const lb of [0x00a4, 0x00ce, 0x200f, 0x01a0, 0x0291, 0x01d8, 0x01e0, 0x0280, 0x039d, 0x00d1]) expect(lbs.has(lb), `0x${lb.toString(16)}`).toBe(true);
    expect(GOLDEN.cases.some((c) => c.portals.length > 0)).toBe(true);
    expect(GOLDEN.cases.some((c) => !c.withTable)).toBe(true);
    for (const c of GOLDEN.cases) { expect(c.points).toBeGreaterThan(1); expect(c.legs).toBe(c.points); expect(c.legSha).toHaveLength(c.legs); }
  });
});

describe.skipIf(!HAVE_DATS)('plannerCore over the real dats', () => {
  let cellDb: ReturnType<typeof openDat>, portalDb: ReturnType<typeof openDat>, table: Float32Array;
  beforeAll(() => {
    cellDb = openDat(DAT_PATHS.cell); portalDb = openDat(DAT_PATHS.portal);
    table = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!)).landDefs.landHeightTable;
  });
  const dats = () => ({ cell: (id: number) => cellDb.getFileData(id), portal: (id: number) => portalDb.getFileData(id) });
  const cases = GOLDEN.cases.map((c, i) => [`0x${(c.landblock >>> 16).toString(16)}${c.portals.length ? ` + ${c.portals.length} portals` : ''}${c.withTable ? '' : ' (no table)'}`, i] as const);

  it.each(cases)('tour and legs of landblock %s equal the main-thread golden values, over a miss loop of several rounds', async (_name, i) => {
    const c = GOLDEN.cases[i];
    const h = harness(dats());
    h.send({ type: 'init', landHeightTable: c.withTable ? table : null });
    h.send({ type: 'tour', req: 1, landblock: c.landblock, cell: c.startCell, start: c.start, portals: c.portals });
    const tour = await h.reply(1);
    if (tour.type !== 'tour') throw new Error(`not a tour reply: ${JSON.stringify(tour).slice(0, 200)}`);
    expect(h.rounds.get(1), 'the miss loop took more than one round (the info, then the cells, then the environments and setups, then the gfxobjs)').toBeGreaterThanOrEqual(3);
    expect(h.rounds.get(1)!).toBeLessThanOrEqual(MAX_FETCH_ROUNDS);
    expect('route' in tour.plan ? tour.plan.route.points.length : 0).toBe(c.points);
    expect(sha(JSON.stringify(tour.plan))).toBe(c.planSha);

    // The legs: asked over the same landblock (its graph is kept, so no new round) from the tour's exact points.
    const g = loadCellGraph(cellDb, portalDb, c.landblock, c.withTable ? { landHeightTable: table } : {});
    const stops = dungeonTourCells(g, c.startCell, c.start, c.portals);
    if (!Array.isArray(stops)) throw new Error('the main-thread tour refused');
    const lbX = ((c.landblock >>> 24) & 0xff) * 192, lbY = ((c.landblock >>> 16) & 0xff) * 192;
    const points: PlannerPoint[] = stops.map((t) => ({ x: t.p.x + lbX, y: t.p.z, z: t.p.y + lbY }));
    h.send({ type: 'legs', req: 2, landblock: c.landblock, lbX, lbY, points });
    const legs = await h.reply(2);
    if (legs.type !== 'legs' || !legs.polylines) throw new Error(`not legs: ${JSON.stringify(legs).slice(0, 200)}`);
    expect(h.rounds.get(2) ?? 0).toBe(0);
    expect(legs.polylines).toHaveLength(c.legs);
    expect(legs.polylines.map((l) => l.length)).toEqual(c.legLengths);
    expect(legs.polylines.map((l) => sha(new Uint8Array(l.buffer, l.byteOffset, l.byteLength), 16))).toEqual(c.legSha);
  }, 120_000);

  it('a request after a drop builds again; the LRU keeps GRAPH_LRU landblocks, oldest out', async () => {
    const h = harness(dats());
    h.send({ type: 'init', landHeightTable: table });
    const lbs = GOLDEN.cases.filter((c) => c.portals.length === 0 && c.withTable).slice(0, GRAPH_LRU + 1);
    let req = 0;
    for (const c of lbs) {
      req++;
      h.send({ type: 'tour', req, landblock: c.landblock, cell: c.startCell, start: c.start, portals: [] });
      await h.reply(req);
    }
    expect(h.core.keptLandblocks()).toEqual(lbs.slice(1).map((c) => c.landblock));
    // The newest is kept: asking again takes no round.
    const last = lbs[lbs.length - 1];
    req++;
    h.send({ type: 'tour', req, landblock: last.landblock, cell: last.startCell, start: last.start, portals: [] });
    await h.reply(req);
    expect(h.rounds.get(req) ?? 0).toBe(0);
    // A drop evicts it: the next ask reads the page again.
    h.send({ type: 'drop', landblock: last.landblock });
    expect(h.core.keptLandblocks()).not.toContain(last.landblock);
    req++;
    h.send({ type: 'tour', req, landblock: last.landblock, cell: last.startCell, start: last.start, portals: [] });
    await h.reply(req);
    expect(h.rounds.get(req)!).toBeGreaterThanOrEqual(3);
  }, 120_000);

  it('a file the page does not have: the graph is incomplete (not kept), as on the main thread: the tour is the "try again" line, the legs null', async () => {
    const HUMAN_SETUP = 0x02000001;
    const hidden = { cell: (id: number) => cellDb.getFileData(id), portal: (id: number) => (id === HUMAN_SETUP ? null : portalDb.getFileData(id)) };
    const c = GOLDEN.cases.find((x) => x.withTable && x.portals.length === 0)!;
    const h = harness(hidden);
    h.send({ type: 'init', landHeightTable: table });
    h.send({ type: 'tour', req: 1, landblock: c.landblock, cell: c.startCell, start: c.start, portals: [] });
    const t = await h.reply(1);
    expect(t).toEqual({ type: 'tour', req: 1, plan: { refused: AUTO_COPY.patrolTourIncomplete } });
    expect(h.core.keptLandblocks()).toEqual([]);
    // The main thread over the same missing file answers the same.
    const mainG: CellGraph = loadCellGraph(cellDb, { getFileData: (id: number) => (id === HUMAN_SETUP ? null : portalDb.getFileData(id)) } as never, c.landblock, { landHeightTable: table });
    expect(mainG.complete).toBe(false);
    expect(dungeonPatrolPlan(mainG, c.startCell, c.start, [])).toEqual((t as Extract<PlannerReply, { type: 'tour' }>).plan);
    h.send({ type: 'legs', req: 2, landblock: c.landblock, lbX: 0, lbY: 0, points: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 1 }] });
    expect(await h.reply(2)).toEqual({ type: 'legs', req: 2, polylines: null });
  }, 60_000);

  it('past the round bound the request fails (the page then plans it on the main thread)', async () => {
    const c = GOLDEN.cases.find((x) => x.withTable && x.portals.length === 0)!;
    const h = harness(dats(), { maxRounds: 2 });
    h.send({ type: 'init', landHeightTable: table });
    h.send({ type: 'tour', req: 1, landblock: c.landblock, cell: c.startCell, start: c.start, portals: [] });
    const r = await h.reply(1);
    expect(r.type).toBe('failed');
    expect(h.rounds.get(1)).toBe(2);
    expect(h.core.keptLandblocks()).toEqual([]);
  }, 60_000);

  it('a cancel while the worker waits for bytes ends the request with no reply; a late bytes for it is ignored', async () => {
    const c = GOLDEN.cases.find((x) => x.withTable && x.portals.length === 0)!;
    const h = harness(dats(), { answer: () => false }); // the page never answers
    h.send({ type: 'init', landHeightTable: table });
    h.send({ type: 'tour', req: 1, landblock: c.landblock, cell: c.startCell, start: c.start, portals: [] });
    expect(h.out.map((m) => m.type)).toEqual(['need']);
    h.send({ type: 'cancel', req: 1 });
    await new Promise((r) => setTimeout(r, 20));
    h.send({ type: 'bytes', req: 1, cell: [], portal: [] }); // stale: nobody waits
    await new Promise((r) => setTimeout(r, 20));
    expect(h.out.map((m) => m.type)).toEqual(['need']); // no tour, no failed
    // Another request still works afterwards.
    const h2 = harness(dats());
    h2.send({ type: 'init', landHeightTable: table });
    h2.send({ type: 'cancel', req: 99 }); // a cancel for nothing in flight changes nothing
    h2.send({ type: 'tour', req: 2, landblock: c.landblock, cell: c.startCell, start: c.start, portals: [] });
    expect((await h2.reply(2)).type).toBe('tour');
  }, 60_000);
});
