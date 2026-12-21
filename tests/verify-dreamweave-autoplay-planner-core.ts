/**
 * DreamWeave fork, auto-play planning worker (dreamweave/autoplay/planner): plannerCore.ts driven in-process on a fake scope.
 *
 * - HERMETIC (no dats, so they run everywhere): a scripted graph loader and a hand-built graph drive the miss loop, the round bound,
 *   cancel, the LRU, the absent-file case, a multi-slice answer and the de-duplication of concurrent cold requests.
 * - On the real dats (skipped without them): the miss-and-retry loop converges (more than one round, every landblock) and the worker's
 *   tour and legs equal GOLDEN values - tests/fixtures/autoplay-planner-golden.json, computed by tools/autoplay-planner-golden.ts from the
 *   MAIN-THREAD functions (loadCellGraph, dungeonPatrolPlan, dungeonLeg) at origin/main 617a8420, before the worker existed - on the
 *   landblocks of PR #329's leg test plus 0x00d1, with and without portals standing on tour points.
 * - A file the page does not have: the graph ends incomplete, as on the main thread (the tour is the "try again" line, the legs `null`).
 * - The round bound: past it the request answers `failed`.
 * - The graph LRU, `cancel`, a stale `bytes`.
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
import { cellOf, fakeBytes, scriptedLoader, smallGraph } from './_harness/plannerFakeGraph.ts';
import { cellGraphLegDeps, dungeonLeg } from '../packages/renderer/src/dreamweave/autoplay/legPlan.ts';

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

// ---------------------------------------------------------------------------------------------------- hermetic (no dats)

describe('plannerCore with a scripted graph loader (runs without dats)', () => {
  const LB = 0x01d20000;
  const START = { x: 10, y: 5, z: 0 };
  const T = (req: number, lb = LB) => ({ type: 'tour' as const, req, landblock: lb, cell: cellOf(lb, 0), start: START, portals: [] as Vec3[] });
  /** Three dependency levels, like info + cells, then environments and setups, then gfxobjs. */
  const threeStages = (lb: number) => [{ cell: [lb | 0xfffe, lb | 0x100] }, { portal: [0x0d000001, 0x0d000002], cell: [lb | 0x101] }, { portal: [0x01000009] }];
  const fakeDats = { cell: (id: number) => fakeBytes(id), portal: (id: number) => fakeBytes(id) };
  const mainTour = (lb = LB) => dungeonPatrolPlan(smallGraph(lb), cellOf(lb, 0), START, []);

  it('the miss loop converges one dependency level per round, and the tour is the main-thread function\'s over the same graph', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load });
    h.send({ type: 'init', landHeightTable: new Float32Array([1, 2, 3]) });
    h.send(T(1));
    const r = await h.reply(1);
    expect(r).toEqual({ type: 'tour', req: 1, plan: mainTour() });
    expect('route' in (r as { plan: object }).plan).toBe(true); // a real route, not a refusal
    expect(h.rounds.get(1)).toBe(3);
    expect(sl.calls.map((c) => c.stagesComplete)).toEqual([0, 1, 2, 3]); // each round got one level further
    expect(sl.calls.every((c) => c.table)).toBe(true); // the init's LandHeightTable reached the loader
    for (const [id, b] of sl.seen) expect([...new Uint8Array(b!)], `bytes of 0x${id.toString(16)}`).toEqual([...new Uint8Array(fakeBytes(id))]);
    expect(h.core.keptLandblocks()).toEqual([LB]);
    expect(h.core.buildingLandblocks()).toEqual([]);
  });

  it('without an init, no table reaches the loader', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load });
    h.send(T(1));
    await h.reply(1);
    expect(sl.calls.every((c) => !c.table)).toBe(true);
  });

  it('the legs are the main-thread dungeonLeg over the same graph, and a kept graph takes no round', async () => {
    const h = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load });
    h.send(T(1));
    await h.reply(1);
    const points = [{ x: 10, y: 0, z: 5 }, { x: 70, y: 0, z: 5 }, { x: 110, y: 0, z: 5 }];
    h.send({ type: 'legs', req: 2, landblock: LB, lbX: 0, lbY: 0, points });
    const r = await h.reply(2);
    const deps = cellGraphLegDeps(smallGraph(LB));
    const want = points.map((a, i) => dungeonLeg(a, points[(i + 1) % points.length], { lbX: 0, lbY: 0, deps }));
    expect(r.type).toBe('legs');
    expect((r as { polylines: Float64Array[] }).polylines).toEqual(want);
    expect(h.rounds.get(2) ?? 0).toBe(0);
    // Control: the legs are routed through doorways (more than the two endpoints for the far pair), so the comparison is not of two straight lines.
    expect(want.some((l) => l.length > 6)).toBe(true);
  });

  it('a multi-slice answer: the round ends only at `last`, and the result is the same', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load, slices: 3 });
    h.send(T(1));
    expect(await h.reply(1)).toEqual({ type: 'tour', req: 1, plan: mainTour() });
    expect(sl.calls.map((c) => c.stagesComplete)).toEqual([0, 1, 2, 3]); // not rebuilt between slices
  });

  it('a slice that is not `last` does not end the round', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load, answer: () => false });
    h.send(T(1));
    await Promise.resolve();
    h.send({ type: 'bytes', req: 1, cell: [[LB | 0xfffe, fakeBytes(1)]], portal: [], last: false });
    await new Promise((r) => setTimeout(r, 10));
    expect(sl.calls).toHaveLength(1);
    h.send({ type: 'bytes', req: 1, cell: [[LB | 0x100, fakeBytes(2)]], portal: [], last: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(sl.calls).toHaveLength(2);
  });

  it('a file the page does not have: the graph ends incomplete after the rounds, is not kept; the tour is the "try again" line and the legs null', async () => {
    const sl = scriptedLoader(threeStages);
    const absent = { cell: fakeDats.cell, portal: (id: number) => (id === 0x0d000002 ? null : fakeBytes(id)) };
    const h = harness(absent, { loadGraph: sl.load });
    h.send(T(1));
    expect(await h.reply(1)).toEqual({ type: 'tour', req: 1, plan: { refused: AUTO_COPY.patrolTourIncomplete } });
    expect(h.rounds.get(1)).toBe(2); // asked once, answered null, never asked again
    expect(h.core.keptLandblocks()).toEqual([]);
    h.send({ type: 'legs', req: 2, landblock: LB, lbX: 0, lbY: 0, points: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 1 }] });
    expect(await h.reply(2)).toEqual({ type: 'legs', req: 2, polylines: null });
    // Main's thread over the same missing file says the same.
    expect(dungeonPatrolPlan(smallGraph(LB, false), cellOf(LB, 0), START, [])).toEqual({ refused: AUTO_COPY.patrolTourIncomplete });
  });

  it('an id the page leaves out of its answer counts as absent (a short answer cannot loop)', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load, answer: () => false });
    h.send(T(1));
    await Promise.resolve();
    h.send({ type: 'bytes', req: 1, cell: [], portal: [], last: true }); // nothing in it at all
    expect(await h.reply(1)).toEqual({ type: 'tour', req: 1, plan: { refused: AUTO_COPY.patrolTourIncomplete } });
    expect(h.rounds.get(1)).toBe(1);
  });

  it('an id left out of a LATER round\'s answer (a portal-dat file) counts as absent too', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load, answer: () => false });
    h.send(T(1));
    await Promise.resolve();
    h.send({ type: 'bytes', req: 1, cell: [[LB | 0xfffe, fakeBytes(1)], [LB | 0x100, fakeBytes(2)]], portal: [], last: true });
    await new Promise((r) => setTimeout(r, 5));
    expect(h.out.filter((m) => m.type === 'need')).toHaveLength(2);
    h.send({ type: 'bytes', req: 1, cell: [], portal: [], last: true }); // portal and cell ids all left out
    expect(await h.reply(1)).toEqual({ type: 'tour', req: 1, plan: { refused: AUTO_COPY.patrolTourIncomplete } });
    expect(h.out.filter((m) => m.type === 'need')).toHaveLength(2); // not asked a third time
  });

  it('a cancel that lands between a round\'s answer and the next read stops the build before it reads again', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load, answer: () => false });
    h.send(T(1));
    await Promise.resolve();
    h.send({ type: 'bytes', req: 1, cell: [[LB | 0xfffe, fakeBytes(1)], [LB | 0x100, fakeBytes(2)]], portal: [], last: true });
    h.send({ type: 'cancel', req: 1 }); // the resolved round has not resumed yet
    await new Promise((r) => setTimeout(r, 10));
    expect(sl.calls).toHaveLength(1); // no second read of the graph
    expect(h.out.map((m) => m.type)).toEqual(['need']);
    expect(h.core.buildingLandblocks()).toEqual([]);
  });

  it('the round bound: a build that needs exactly maxRounds rounds succeeds; one more is `failed`, and nothing is kept', async () => {
    const ok = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load, maxRounds: 3 });
    ok.send(T(1));
    expect((await ok.reply(1)).type).toBe('tour');
    const bad = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load, maxRounds: 2 });
    bad.send(T(1));
    const r = await bad.reply(1);
    expect(r.type).toBe('failed');
    expect(bad.rounds.get(1)).toBe(2);
    expect(bad.core.keptLandblocks()).toEqual([]);
    expect(bad.core.buildingLandblocks()).toEqual([]);
  });

  it('a cancel while waiting for bytes: no reply, no more reading, the build is gone; a late slice is ignored; the next request works', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load, answer: () => false });
    h.send(T(1));
    await Promise.resolve();
    expect(h.out.map((m) => m.type)).toEqual(['need']);
    h.send({ type: 'cancel', req: 1 });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.core.buildingLandblocks()).toEqual([]);
    h.send({ type: 'bytes', req: 1, cell: [[LB | 0xfffe, fakeBytes(1)]], portal: [], last: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.out.map((m) => m.type)).toEqual(['need']); // no tour, no failed, no second need
    expect(sl.calls).toHaveLength(1);
    // Cancels for nothing in flight change nothing; a fresh request builds from scratch.
    h.send({ type: 'cancel', req: 99 });
    const h2 = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load });
    h2.send({ type: 'cancel', req: 99 });
    h2.send(T(2));
    expect((await h2.reply(2)).type).toBe('tour');
  });

  it('the LRU keeps GRAPH_LRU landblocks, oldest out; reading one moves it to the newest', async () => {
    const lbs = [0x01d20000, 0x02d20000, 0x03d20000, 0x04d20000, 0x05d20000];
    const sl = scriptedLoader((lb) => [{ cell: [lb | 0x100] }]);
    const h = harness(fakeDats, { loadGraph: sl.load });
    let req = 0;
    const ask = async (lb: number) => { req++; h.send(T(req, lb)); await h.reply(req); return req; };
    for (const lb of lbs.slice(0, GRAPH_LRU)) await ask(lb);
    expect(h.core.keptLandblocks()).toEqual(lbs.slice(0, GRAPH_LRU));
    await ask(lbs[0]); // touch the oldest: it is now the newest
    expect(h.core.keptLandblocks()).toEqual([lbs[1], lbs[2], lbs[0]]);
    expect(h.rounds.get(req) ?? 0).toBe(0);
    await ask(lbs[3]); // a fourth: the oldest (lbs[1]) goes
    expect(h.core.keptLandblocks()).toEqual([lbs[2], lbs[0], lbs[3]]);
    const again = await ask(lbs[1]);
    expect(h.rounds.get(again)).toBe(1); // evicted: read again
  });

  it('two concurrent cold requests for one landblock share ONE set of rounds, and both are answered', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load });
    h.send(T(1));
    h.send({ type: 'legs', req: 2, landblock: LB, lbX: 0, lbY: 0, points: [{ x: 10, y: 0, z: 5 }, { x: 70, y: 0, z: 5 }] });
    const [a, b] = await Promise.all([h.reply(1), h.reply(2)]);
    expect(a.type).toBe('tour');
    expect(b.type).toBe('legs');
    expect(h.out.filter((m) => m.type === 'need')).toHaveLength(3); // one need per level, not six
    expect(sl.calls).toHaveLength(4);
    expect([...h.rounds.values()].reduce((x, y) => x + y, 0)).toBe(3);
  });

  it('a tour marked handOff posts the COMPLETE graph BEFORE the tour reply; unmarked, nothing; legs never', async () => {
    const h = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load });
    h.send({ ...T(1), handOff: true });
    h.send(T(2)); // same landblock, unmarked
    await Promise.all([h.reply(1), h.reply(2)]);
    const order = h.out.filter((m) => m.type === 'graph' || m.type === 'tour').map((m) => `${m.type}${(m as { req: number }).req}`);
    expect(order).toEqual(['graph1', 'tour1', 'tour2']);
    const graph = h.out.find((m) => m.type === 'graph') as { landblock: number; graph: { complete?: boolean; landblock: number } };
    expect(graph.landblock).toBe(LB);
    expect(graph.graph.landblock).toBe(LB);
    expect(graph.graph.complete).not.toBe(false);
    // the graph is the one the main thread would build
    expect(graph.graph).toEqual(smallGraph(LB));
    h.send({ type: 'legs', req: 3, landblock: LB, lbX: 0, lbY: 0, points: [{ x: 10, y: 0, z: 5 }, { x: 70, y: 0, z: 5 }] });
    await h.reply(3);
    expect(h.out.filter((m) => m.type === 'graph')).toHaveLength(1);
  });

  it('an incomplete graph is never handed over (a file the page does not have)', async () => {
    const absent = { cell: fakeDats.cell, portal: (id: number) => (id === 0x0d000002 ? null : fakeBytes(id)) };
    const h = harness(absent, { loadGraph: scriptedLoader(threeStages).load });
    h.send({ ...T(1), handOff: true });
    expect(await h.reply(1)).toEqual({ type: 'tour', req: 1, plan: { refused: AUTO_COPY.patrolTourIncomplete } });
    expect(h.out.some((m) => m.type === 'graph')).toBe(false);
  });

  it('a cancelled request gets no graph and no tour', async () => {
    const h = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load, answer: () => false });
    h.send({ ...T(1), handOff: true });
    await Promise.resolve();
    h.send({ type: 'cancel', req: 1 });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.out.map((m) => m.type)).toEqual(['need']);
  });

  it('a kept graph is handed over again when the page asks again (no rebuild)', async () => {
    const h = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load });
    h.send({ ...T(1), handOff: true });
    await h.reply(1);
    h.send({ ...T(2), handOff: true });
    await h.reply(2);
    expect(h.out.filter((m) => m.type === 'graph').map((m) => (m as { req: number }).req)).toEqual([1, 2]);
    expect(h.rounds.get(2) ?? 0).toBe(0);
  });

  it('a stale `last` slice from a cancelled owner is not credited to the build that moved to another waiter', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load, answer: () => false });
    h.send(T(1)); h.send(T(2));
    await Promise.resolve();
    expect(h.out).toEqual([{ type: 'need', req: 1, cell: [LB | 0xfffe, LB | 0x100], portal: [] }]);
    h.send({ type: 'bytes', req: 1, cell: [[LB | 0xfffe, fakeBytes(1)]], portal: [], last: false }); // one id credited, the round goes on
    h.send({ type: 'cancel', req: 1 }); // the owner leaves: the build moves to request 2
    expect(h.out.at(-1)).toEqual({ type: 'need', req: 2, cell: [LB | 0x100], portal: [] }); // only what is still missing
    // The old owner's page (or the wire) delivers the rest of ITS answer, marked last: nobody waits for it.
    h.send({ type: 'bytes', req: 1, cell: [[LB | 0x100, fakeBytes(2)]], portal: [], last: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(sl.calls).toHaveLength(1); // the round did not end: the graph was not read again
    expect(h.out.filter((m) => m.type === 'need')).toHaveLength(2); // and no further need went out
    // Request 2's own answer ends the round and the build goes on to the end for it.
    let seen = 0;
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 5));
      const needs = h.out.filter((m): m is Extract<PlannerReply, { type: 'need' }> => m.type === 'need');
      if (needs.length > seen) { seen = needs.length; const n = needs[needs.length - 1]; h.send({ type: 'bytes', req: n.req, cell: n.cell.map((id): [number, ArrayBuffer] => [id, fakeBytes(id)]), portal: n.portal.map((id): [number, ArrayBuffer] => [id, fakeBytes(id)]), last: true }); }
    }
    expect(h.out.filter((m) => m.type === 'tour')).toEqual([{ type: 'tour', req: 2, plan: mainTour() }]);
    expect(sl.calls.map((c) => c.stagesComplete)).toEqual([0, 1, 2, 3]);
  });

  it('a stale slice from a build torn down (every waiter cancelled) does not touch the new build for the same landblock', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load, answer: () => false });
    h.send(T(1));
    await Promise.resolve();
    h.send({ type: 'cancel', req: 1 });
    await new Promise((r) => setTimeout(r, 5));
    expect(h.core.buildingLandblocks()).toEqual([]);
    h.send(T(3));
    await Promise.resolve();
    expect(h.out.map((m) => [m.type, (m as { req: number }).req])).toEqual([['need', 1], ['need', 3]]);
    expect(sl.calls).toHaveLength(2); // one read per build
    h.send({ type: 'bytes', req: 1, cell: [[LB | 0xfffe, fakeBytes(1)], [LB | 0x100, fakeBytes(2)]], portal: [], last: true }); // the dead build's answer
    await new Promise((r) => setTimeout(r, 10));
    expect(sl.calls).toHaveLength(2); // the new build's round was not ended by it
    expect(h.out.filter((m) => m.type === 'need')).toHaveLength(2);
    let seen = 1;
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 5));
      const needs = h.out.filter((m): m is Extract<PlannerReply, { type: 'need' }> => m.type === 'need');
      if (needs.length > seen) { seen = needs.length; const n = needs[needs.length - 1]; h.send({ type: 'bytes', req: n.req, cell: n.cell.map((id): [number, ArrayBuffer] => [id, fakeBytes(id)]), portal: n.portal.map((id): [number, ArrayBuffer] => [id, fakeBytes(id)]), last: true }); }
      else if (i === 0) h.send({ type: 'bytes', req: 3, cell: [[LB | 0xfffe, fakeBytes(1)], [LB | 0x100, fakeBytes(2)]], portal: [], last: true });
    }
    expect(h.out.filter((m) => m.type === 'tour')).toEqual([{ type: 'tour', req: 3, plan: mainTour() }]);
  });

  it('the owner map is empty whenever a build ends: completed, failed, every waiter cancelled; and holds only the new owner after an owner move', async () => {
    // Completed.
    const done = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load });
    done.send(T(1));
    await done.reply(1);
    expect(done.core.ownedRequests()).toEqual([]);
    // Failed (the round bound), with a waiter that joined.
    const failed = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load, maxRounds: 1 });
    failed.send(T(1)); failed.send(T(2));
    expect((await Promise.all([failed.reply(1), failed.reply(2)])).map((r) => r.type)).toEqual(['failed', 'failed']);
    expect(failed.core.ownedRequests()).toEqual([]);
    // Every waiter cancelled while the build waits for the page: the owner is forgotten at the cancel itself, not only when the build's loop unwinds.
    const cancelled = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load, answer: () => false });
    cancelled.send(T(1));
    await Promise.resolve();
    expect(cancelled.core.ownedRequests()).toEqual([1]);
    cancelled.send({ type: 'cancel', req: 1 });
    expect(cancelled.core.ownedRequests()).toEqual([]);
    await new Promise((r) => setTimeout(r, 5));
    expect(cancelled.core.ownedRequests()).toEqual([]);
    // The owner leaves, another waiter takes the build over: only the new owner is on the map, and it is gone when the build ends.
    const moved = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load, answer: () => false });
    moved.send(T(1)); moved.send(T(2));
    await Promise.resolve();
    expect(moved.core.ownedRequests()).toEqual([1]);
    moved.send({ type: 'cancel', req: 1 });
    expect(moved.core.ownedRequests()).toEqual([2]);
    moved.send({ type: 'cancel', req: 2 });
    await new Promise((r) => setTimeout(r, 5));
    expect(moved.core.ownedRequests()).toEqual([]);
  });

  it('different landblocks build independently; a failed shared build fails every waiter', async () => {
    const h = harness(fakeDats, { loadGraph: scriptedLoader(threeStages).load, maxRounds: 1 });
    h.send(T(1)); h.send(T(2)); h.send(T(3, 0x02d20000));
    const rs = await Promise.all([h.reply(1), h.reply(2), h.reply(3)]);
    expect(rs.map((r) => r.type)).toEqual(['failed', 'failed', 'failed']);
  });

  it('the shared build\'s owner is cancelled: the build asks again under another waiter and that waiter is still answered', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load, answer: () => false });
    h.send(T(1));
    h.send(T(2));
    await Promise.resolve();
    expect(h.out).toEqual([{ type: 'need', req: 1, cell: [LB | 0xfffe, LB | 0x100], portal: [] }]);
    h.send({ type: 'cancel', req: 1 }); // the owner
    expect(h.out.at(-1)).toEqual({ type: 'need', req: 2, cell: [LB | 0xfffe, LB | 0x100], portal: [] }); // asked again, under request 2
    // Request 2's page answers; the build goes on to the end for it. (Request 1 is silent: nothing for it comes out.)
    const h2 = h; // the harness answers automatically only when `answer` allows: answer by hand now
    const answerAll = (m: Extract<PlannerReply, { type: 'need' }>) => h2.send({ type: 'bytes', req: m.req, cell: m.cell.map((id): [number, ArrayBuffer] => [id, fakeBytes(id)]), portal: m.portal.map((id): [number, ArrayBuffer] => [id, fakeBytes(id)]), last: true });
    let seen = 0;
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 5));
      const needs = h2.out.filter((m): m is Extract<PlannerReply, { type: 'need' }> => m.type === 'need');
      if (needs.length > seen) { seen = needs.length; answerAll(needs[needs.length - 1]); }
    }
    expect(h.out.filter((m) => m.type === 'tour').map((m) => (m as { req: number }).req)).toEqual([2]);
    expect(h.out.some((m) => (m as { req?: number }).req === 1 && m.type !== 'need')).toBe(false);
  });

  it('every waiter cancelled: the build stops and is gone', async () => {
    const sl = scriptedLoader(threeStages);
    const h = harness(fakeDats, { loadGraph: sl.load, answer: () => false });
    h.send(T(1));
    h.send(T(2));
    await Promise.resolve();
    h.send({ type: 'cancel', req: 2 }); // a non-owner leaves: the build goes on for request 1
    expect(h.core.buildingLandblocks()).toEqual([LB]);
    h.send({ type: 'cancel', req: 1 });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.core.buildingLandblocks()).toEqual([]);
    expect(sl.calls).toHaveLength(1);
    expect(h.out.map((m) => m.type)).toEqual(['need']);
  });
});

/** A cold read of the dats can pass vitest's 60 s hook default on a loaded sim machine (it did here). */
const COLD_DAT_LOAD_MS = 300_000;

describe.skipIf(!HAVE_DATS)('plannerCore over the real dats', () => {
  let cellDb: ReturnType<typeof openDat>, portalDb: ReturnType<typeof openDat>, table: Float32Array;
  beforeAll(() => {
    cellDb = openDat(DAT_PATHS.cell); portalDb = openDat(DAT_PATHS.portal);
    table = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!)).landDefs.landHeightTable;
  }, COLD_DAT_LOAD_MS);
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

  it('the LRU keeps GRAPH_LRU landblocks, oldest out; the newest is kept (no round) and an evicted one is read again', async () => {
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
    const last = lbs[lbs.length - 1];
    req++;
    h.send({ type: 'tour', req, landblock: last.landblock, cell: last.startCell, start: last.start, portals: [] });
    await h.reply(req);
    expect(h.rounds.get(req) ?? 0).toBe(0);
    const evicted = lbs[0];
    req++;
    h.send({ type: 'tour', req, landblock: evicted.landblock, cell: evicted.startCell, start: evicted.start, portals: [] });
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
    await Promise.resolve(); // the build reads on the next microtask
    expect(h.out.map((m) => m.type)).toEqual(['need']);
    h.send({ type: 'cancel', req: 1 });
    await new Promise((r) => setTimeout(r, 20));
    h.send({ type: 'bytes', req: 1, cell: [], portal: [], last: true }); // stale: nobody waits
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
