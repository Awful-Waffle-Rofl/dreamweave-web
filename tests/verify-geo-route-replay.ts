/**
 * GeoPlan M1 (W3): the real-map replay of the route planner, on the shipped collision world.
 *
 * Five cases from observed runs (and one existing real-dat walk): the Castle of Baron Nuvillus (0xDF60 / 0xDF61) runs 10 and 11,
 * the Haunted Mansion run 1 (0xB687, three closed doors), an Arwic corner-to-portal crossing (0xC6A9) and a Holtburg crossing
 * (0xA9B4). Each measures today's grid search (PathSearch, the baseline) and a pluggable candidate planner, and checks every
 * leg of the candidate's route with the real physics probe (tests/_harness/geoReplay.ts).
 *
 *  - The baseline assertions prove the cases are real: castle run 10 and mansion run 1 still flood (more than 3000 points, or none).
 *  - The candidate is the straight-line stub until the real planner is wired in (replace `candidate` below, and `CANDIDATE_IS_STUB`).
 *    With the stub, leg failures are reported in the table and the JSON, never failed; the leg verdict test is skipped.
 *  - Timing is logical: the search's point count at the live walker's 6 ms a point. The real milliseconds are printed for information only.
 *
 * The real dats are read; the file skips without them. Output: a console table per case, and verification/geo-replay/latest.json.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { DAT_PATHS } from './_harness/dat.js';
import {
  buildNavGeom, explainNull, geoCandidate, loadGraphsAround, buildReplayWorld, isFlood, reportTable, runCase, straightLineCandidate,
  type CandidatePlanner, type CaseDef, type CaseReport, type ReplayWorld, type V3,
} from './_harness/geoReplay.js';

const haveDats = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

/**
 * The planner under test: geoRoute over a NavGeom built from the case's 3 x 3 cell graphs (built in beforeAll). The straight-line stub
 * stays for the type's sake: with it, set `CANDIDATE_IS_STUB` back to true and the leg verdicts skip.
 */
const CANDIDATE_IS_STUB: boolean = false;
void straightLineCandidate;

/** NaN height: the terrain's height at the point (the case gives only the ground position). */
const GROUND = Number.NaN;
const at = (bx: number, by: number, x: number, y: number, z: number): V3 => ({ x: bx * 192 + x, y: by * 192 + y, z });

// The three closed server doors of mansion run 1 (landblock 0xB687, local (67.8, 103.8), (67.8, 115.2), (60.4, 115.6)):
// each a panel across the walk's way, as tests/verify-mansion-route.ts models them (p3-mansion-route). They are not in the cell graph,
// so they reach the probe only (the planner is not told of them): the report counts the route's legs that cross one.
const MANSION_CUTS = [[35011.8, 26023.8], [35011.8, 26035.2], [35004.4, 26035.6]].map(([x, y]) => ({ x, y, halfWidth: 1.2 }));

/** The refusal point's distance to a door panel: the segment across y = d.y from d.x - halfWidth to d.x + halfWidth (the probe's cut model). */
const distToPanel = (p: { x: number; y: number }, d: { x: number; y: number; halfWidth: number }): number =>
  Math.hypot(Math.max(Math.abs(p.x - d.x) - d.halfWidth, 0), p.y - d.y);
/** A refusal this close to a panel segment is the panel's (the cut stops the body 0.1 m short of it). */
const DOOR_PANEL_TOL_M = 0.3;

const CASES: CaseDef[] = [
  {
    id: 'castle10', geomBlock: 0xdf61, title: 'Castle run 10: the portal drop toward the single gate',
    source: 'watched-castle10 a1-r1: "walk search none after 4001 points", from (42887.2, 18584.8, z 16.7) to the doorway (42903.2, 18642.0)',
    world: { blocks: [{ bx: 0xdf, by: 0x60, interiors: true }, { bx: 0xdf, by: 0x61, interiors: true }] },
    start: { x: 42887.2, y: 18584.8, z: 16.7 }, goal: { x: 42903.2, y: 18642.0, z: 18.0 }, goalZ: 18.0,
    // With the landblock seam crossed (the probe reads the destination's world) the baseline finds it, slowly: about 2173 points, not a flood.
    expectFlood: false, minBaselinePoints: 1500, maxBaselinePoints: 3000, baselineFound: true,
  },
  {
    id: 'castle11', geomBlock: 0xdf61, title: 'Castle run 11: the ramp corner the walker cut',
    source: 'watched-castle11 a1-r1: from (42903.0, 18646.8, z 18.0) to the doorway (42904.7, 18642.0), 10 m up',
    world: { blocks: [{ bx: 0xdf, by: 0x60, interiors: true }, { bx: 0xdf, by: 0x61, interiors: true }] },
    start: { x: 42903.0, y: 18646.8, z: 18.0 }, goal: { x: 42904.7, y: 18642.0, z: 28.0 }, goalZ: 28.0,
    // A level change (z 18 under a ramp up to z 28): the M1 ruling lets geoRoute return null here, the walker falls back to the grid search.
    expectFlood: false, nullOk: true,
  },
  {
    id: 'mansion1', geomBlock: 0xb687, title: 'Haunted Mansion run 1: the north doorstep behind three closed doors',
    source: 'watched-mansion1 a1-r1: from (34992.1, 26004.1, z 77.0) to (35004.5, 26041.5); doors at 0xB687 (67.8, 103.8), (67.8, 115.2), (60.4, 115.6)',
    world: { blocks: [{ bx: 0xb6, by: 0x87, interiors: true }], cuts: MANSION_CUTS },
    start: { x: 34992.1, y: 26004.1, z: 77.0 }, goal: { x: 35004.5, y: 26041.5, z: 80.0 }, goalZ: 80.0,
    expectFlood: true,
  },
  {
    id: 'arwic', geomBlock: 0xc6a9, title: 'Arwic 0xC6A9: the wall corner to the Mines portal north of the town wall',
    source: 'verify-agent-walk-town-wall.ts: corner (94.4, 97.6) to the portal at local (90.56, 140.36); the gate is 80 m west',
    world: { blocks: [{ bx: 0xc6, by: 0xa9 }] },
    start: at(0xc6, 0xa9, 94.4, 97.6, GROUND), goal: at(0xc6, 0xa9, 90.56, 140.36, GROUND),
    expectFlood: false,
  },
  {
    id: 'arwic-durstan', geomBlock: 0xc6a9, title: 'Arwic 0xC6A9: the town-portal arrival to Jacob Durstan',
    source: 'watched-skelfort1 a1-r1 (2026-12-21): from the arrival at (38062.8, 32452.2, z 42.0) to Jacob Durstan at (38104.29, 32534.72, z 42.01), 92 m; today\'s search went none 5 times (968-2694 points)',
    world: { blocks: [{ bx: 0xc6, by: 0xa8 }, { bx: 0xc6, by: 0xa9 }] },
    start: { x: 38062.8, y: 32452.2, z: 42.0 }, goal: { x: 38104.29, y: 32534.72, z: 42.01 },
    expectFlood: false,
  },
  {
    id: 'holtburg', geomBlock: 0xa9b4, title: 'Holtburg 0xA9B4: one crossing through the town',
    source: 'the retail-movement lane start (85, 20.5) (a9b4-world.ts) to (130, 45), the town\'s east side',
    world: { blocks: [{ bx: 0xa9, by: 0xb4, interiors: true }] },
    start: at(0xa9, 0xb4, 85, 20.5, GROUND), goal: at(0xa9, 0xb4, 130, 45, GROUND),
    expectFlood: false,
  },
];

describe.skipIf(!haveDats)('GeoPlan M1: real-map replay (baseline grid search vs the candidate planner)', () => {
  const reports = new Map<string, CaseReport>();
  const worlds = new Map<string, ReplayWorld>();

  beforeAll(async () => {
    for (const c of CASES) {
      const rw = await buildReplayWorld(c.world);
      worlds.set(c.id, rw);
      const withZ = (v: V3): V3 => (Number.isNaN(v.z) ? { ...v, z: rw.terrainAt(v.x, v.y) ?? 0 } : v);
      const resolved: CaseDef = { ...c, start: withZ(c.start), goal: withZ(c.goal) };
      const geom = buildNavGeom(loadGraphsAround([c.geomBlock]));
      const notes: { nullReason?: string } = {};
      reports.set(c.id, runCase(resolved, rw, geoCandidate(geom, notes), CANDIDATE_IS_STUB));
      const cand = reports.get(c.id)!.candidate!;
      console.log(`[geo-replay] ${c.id}: geoRoute ${cand.found ? 'found' : `null (${notes.nullReason ?? '?'})`} in ${cand.ms.toFixed(1)} real ms, ${cand.expansions} expansions`);
      if (!cand.found) console.log(`[geo-replay] ${c.id}: ${explainNull(geom, resolved.start, resolved.goal)}`);
    }
    // One console table per case.
    for (const r of reports.values()) {
      console.log(`\n[geo-replay] ${r.id}: ${r.title}\n  ${r.source}\n  start (${r.start.x.toFixed(1)}, ${r.start.y.toFixed(1)}, z ${r.start.z.toFixed(1)}) goal (${r.goal.x.toFixed(1)}, ${r.goal.y.toFixed(1)}, z ${r.goal.z.toFixed(1)}), ${r.straightM.toFixed(1)} m straight`);
      console.table(reportTable(r));
      for (const l of r.candidate?.legDetail ?? []) {
        console.log(`  leg to (${l.to.x.toFixed(1)}, ${l.to.y.toFixed(1)}): ${l.ok ? 'pass' : 'FAIL'}, reached ${l.reachedM.toFixed(1)} of ${l.lengthM.toFixed(1)} m${l.stoppedAt ? `, stopped at (${l.stoppedAt.x.toFixed(1)}, ${l.stoppedAt.y.toFixed(1)}, z ${l.stoppedAt.z.toFixed(1)})` : ''}`);
      }
      console.log(`  legs crossing a closed door: ${r.candidate?.doorCrossings ?? 0}`);
    }
    const dir = resolve(__dirname, '..', 'verification', 'geo-replay');
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, 'latest.json'), JSON.stringify({ candidateIsStub: CANDIDATE_IS_STUB, floodPoints: 3000, cases: [...reports.values()] }, null, 2) + '\n');
  }, 1_200_000);

  for (const c of CASES) {
    it(`${c.id}: the baseline ran and recorded its points and result`, () => {
      const r = reports.get(c.id)!;
      expect(['found', 'none']).toContain(r.baseline.status);
      expect(r.baseline.expanded).toBeGreaterThan(0);
    });
  }

  for (const c of CASES.filter((x) => x.minBaselinePoints)) {
    it(`${c.id}: today's search needs ${c.minBaselinePoints} to ${c.maxBaselinePoints ?? 'any number of'} points`, () => {
      const b = reports.get(c.id)!.baseline;
      expect(b.expanded, `${c.id}: ${b.status} after ${b.expanded} points`).toBeGreaterThanOrEqual(c.minBaselinePoints!);
      // The measured truth also has a ceiling (3000, over the measured 2173; the search caps at 4000 so a re-flood ends at 4001 or none) and, where set, a found verdict.
      if (c.baselineFound) expect(b.status, `${c.id}: baseline ${b.status}`).toBe('found');
      if (c.maxBaselinePoints) expect(b.expanded, `${c.id}: ${b.status} after ${b.expanded} points`).toBeLessThanOrEqual(c.maxBaselinePoints);
    });
  }

  it('the probe crosses a landblock border to its goal (a step reads the destination landblock\'s world)', () => {
    // Arwic's arrival stands 4 m inside 0xC6A9; 0xC6A8 lies south of its y = 32448 edge.
    const rw = worlds.get('arwic-durstan')!;
    for (const [a, b] of [[{ x: 38062.8, y: 32452.2, z: 42.0 }, { x: 38062.8, y: 32444.0 }], [{ x: 38062.8, y: 32444.0, z: 42.0 }, { x: 38062.8, y: 32452.2 }]] as const) {
      const r = rw.probe(a, b)!;
      expect(Math.hypot(r.x - b.x, r.y - b.y), `probe from y ${a.y} to y ${b.y} stopped at (${r.x.toFixed(2)}, ${r.y.toFixed(2)})`).toBeLessThan(0.15);
    }
  });

  for (const c of CASES.filter((x) => x.expectFlood)) {
    it(`${c.id}: today's search still floods (more than 3000 points, or none)`, () => {
      const b = reports.get(c.id)!.baseline;
      expect(isFlood(b), `${c.id}: ${b.status} after ${b.expanded} points`).toBe(true);
    });
  }

  for (const c of CASES) {
    // Never worse than today's search: where the baseline found a way, the candidate does too.
    it.skipIf(CANDIDATE_IS_STUB)(`${c.id}: the candidate finds a route wherever the baseline did`, () => {
      const r = reports.get(c.id)!;
      if (r.baseline.status === 'found' && !c.nullOk) expect(r.candidate!.found, `${c.id}: baseline found, candidate none`).toBe(true);
    });
  }
  for (const id of ['castle10', 'mansion1']) {
    it.skipIf(CANDIDATE_IS_STUB)(`${id}: the candidate finds a route where today's search floods`, () => {
      expect(reports.get(id)!.candidate!.found).toBe(true);
    });
  }

  for (const c of CASES) {
    it(`${c.id}: the candidate returned a route (or null) and its legs were checked`, () => {
      const cand = reports.get(c.id)!.candidate!;
      expect(cand.legs).toBe(cand.legDetail.length);
    });
    // The verdict: every leg of the candidate's route passes the physics probe. Skipped (not failed) while the candidate is the stub.
    it.skipIf(CANDIDATE_IS_STUB)(`${c.id}: every leg of the candidate's route passes the physics probe`, () => {
      const cand = reports.get(c.id)!.candidate!;
      if (c.nullOk && !cand.found) return; // null: the walker falls back to the grid search (M1 ruling)
      expect(cand.found, `${c.id}: the candidate found no route`).toBe(true);
      // The probe reports only where it stopped, not what it hit, so the refusal is matched to the panel by the distance to the panel segment alone.
      // A leg the probe refuses at a modelled server door is the repair tier's (W5) to re-query; reported here, any other refusal fails.
      const doors = c.world.cuts ?? [];
      const doorRefused = cand.legDetail.filter((l) => !l.ok && l.stoppedAt && doors.some((d) => distToPanel(l.stoppedAt!, d) <= DOOR_PANEL_TOL_M));
      for (const l of doorRefused) console.log(`[geo-replay] ${c.id}: leg to (${l.to.x.toFixed(1)}, ${l.to.y.toFixed(1)}) refused at a server door, stopped at (${l.stoppedAt!.x.toFixed(1)}, ${l.stoppedAt!.y.toFixed(1)}): left to the repair tier`);
      const other = cand.legDetail.filter((l) => !l.ok && !doorRefused.includes(l));
      expect(other.map((l) => `to (${l.to.x.toFixed(1)}, ${l.to.y.toFixed(1)}) reached ${l.reachedM.toFixed(1)} of ${l.lengthM.toFixed(1)}`), `${c.id}: legs refused away from any server door`).toEqual([]);
    });
  }
});
