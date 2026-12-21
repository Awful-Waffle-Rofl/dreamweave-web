/**
 * Geometry route planner, milestone 1 (W3): the real-map replay harness.
 *
 * For a real start and goal taken from an observed run, it measures today's grid search (PathSearch / planPath,
 * the baseline) on the shipped collision world (buildLandblockWorld) with main.ts's navProbe shape, and checks every
 * leg of a pluggable candidate planner's route with the same physics probe (straightWalk, one probe leg at a time).
 *
 * The candidate type is defined here, not imported: the real planner is built elsewhere and wired in later by
 * replacing `candidate` in tests/verify-geo-route-replay.ts. DAT-dependent: build the world inside beforeAll.
 */
import { stepPlayerMovement, type MovementServices } from '../../packages/renderer/src/player/OutdoorMovement.js';
import { planPath, straightWalk, type NavGoal, type NavPoint, type NavProbe } from '../../packages/renderer/src/agent/navPlanner.js';
import { floorSearchFromY, outdoorGroundY, traceGroundAlongPath, type OutdoorGroundSources } from '../../packages/renderer/src/world/outdoorGround.js';
import type { DungeonCollision } from '../../packages/renderer/src/world/DungeonCollision.js';
import { buildLandblockWorld, type A9b4Blocker } from './a9b4-world.js';
import { loadCellGraph, type CellGraph } from '../../packages/renderer/src/agent/cellPath.js';
import { buildNavGeom, geoRoute, type NavGeom } from '../../packages/renderer/src/agent/navGeom.js';
import { RegionDesc } from '../../packages/dat-parser/src/file-types/RegionDesc.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { DAT_PATHS, openDat } from './dat.js';

/** GLOBAL metres: landblock X * 192 + local x, Y * 192 + local y. */
export type V3 = { x: number; y: number; z: number };
export type DoorState = 'open' | 'closed' | 'locked';
export type CandidatePlanner = (q: { start: V3; goal: V3; doors?: ReadonlyMap<number, DoorState> }) => { points: V3[]; expansions: number; ms: number } | null;

/** The trivial candidate: one leg straight to the goal. A stub: its leg verdict is reported, never asserted. */
export const straightLineCandidate: CandidatePlanner = ({ goal }) => ({ points: [goal], expansions: 0, ms: 0 });

/** What the live walker's search spent per grid point (ms; 5.7-6.9 measured live), to put a search's point count on a logical clock. */
export const LIVE_MS_PER_POINT = 6;

/** The search options AgentApi's first leg search runs with (margin 12 m, 4000 points, within 0.6 m). */
export const BASELINE_OPTS = { margin: 12, maxNodes: 4000, within: 0.6 } as const;

/** A closed door the probe cannot pass: a panel across y at (x, y), `halfWidth` either side of x (the mansion test's model). */
export interface DoorCut { x: number; y: number; halfWidth: number }

/** The cell graphs of a landblock (16-bit 0xBXBY) and its 3 x 3 neighbours, as tests/verify-nav-geom-dats.ts loads them. */
export function loadGraphsAround(lb16s: readonly number[]): CellGraph[] {
  const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
  const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) as unknown as { landDefs?: { landHeightTable?: ArrayLike<number> }; landHeightTable?: ArrayLike<number> };
  const table = (region.landDefs?.landHeightTable ?? region.landHeightTable)!;
  const seen = new Map<number, CellGraph>();
  for (const lb16 of lb16s) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    const bx = (lb16 >>> 8) + dx, by = (lb16 & 0xff) + dy;
    if (bx < 0 || by < 0 || bx > 254 || by > 254) continue;
    const lb = (((bx << 8) | by) << 16) >>> 0;
    if (!seen.has(lb)) seen.set(lb, loadCellGraph(cell, portal, lb, { landHeightTable: table }));
  }
  return [...seen.values()];
}

/** The real planner as a CandidatePlanner: geoRoute over a NavGeom (global coordinates both ways). */
export function geoCandidate(geom: NavGeom, notes?: { nullReason?: string }): CandidatePlanner {
  return ({ start, goal, doors }) => {
    // 2 s of work: the replay tests whether a route EXISTS; the live cost (the 150 ms default cap) is measured elsewhere.
    const r = geoRoute(geom, { start, goal, doors, maxMs: 2000, onNull: (why) => { if (notes) notes.nullReason = why; } });
    return r ? { points: r.points, expansions: r.expansions, ms: r.ms } : null;
  };
}

/**
 * Why a case returned null: geoRoute says only "null" for both its budget and "no way". Retried here with a budget 12 times the default
 * (null still: no way in this geometry), and with the goal moved 3 m toward the start (null: the goal sits inside an obstacle's inflation).
 */
export function explainNull(geom: NavGeom, start: V3, goal: V3): string {
  const big = geoRoute(geom, { start, goal, maxExpansions: 50000, maxMs: 20000 });
  const d = Math.hypot(goal.x - start.x, goal.y - start.y) || 1;
  const near = { x: goal.x + ((start.x - goal.x) * 3) / d, y: goal.y + ((start.y - goal.y) * 3) / d, z: goal.z };
  const nearR = geoRoute(geom, { start, goal: near, maxExpansions: 50000, maxMs: 20000 });
  const back = geoRoute(geom, { start: goal, goal: start, maxExpansions: 50000, maxMs: 20000 });
  return `budget x12: ${big ? `found (${big.points.length} points, ${big.expansions} expansions)` : 'null'}; goal 3 m nearer: ${nearR ? 'found' : 'null'}; reversed: ${back ? 'found' : 'null'}`;
}
export { buildNavGeom };

export interface WorldSpec {
  blocks: Array<{ bx: number; by: number; interiors?: boolean; blockers?: A9b4Blocker[] }>;
  cuts?: DoorCut[];
}

export interface ReplayWorld {
  probe: NavProbe;
  /** The terrain's height at a global point (null off every built block). */
  terrainAt(x: number, y: number): number | null;
}

/**
 * The probe over the built landblocks, shaped as main.ts's navProbe (and dungeonNav's surface probe): one 60 Hz frame of
 * the run per sub-step through stepPlayerMovement, the frame's own ground after each. A sub-step uses the world of the
 * landblock the body stands in (a walk that crosses a landblock border changes world there).
 */
export async function buildReplayWorld(spec: WorldSpec, bodySpeed = 4): Promise<ReplayWorld> {
  const built = new Map<number, { factory: Awaited<ReturnType<typeof buildLandblockWorld>> }>();
  for (const b of spec.blocks) {
    built.set((b.bx << 8) | b.by, { factory: await buildLandblockWorld(b.bx, b.by, { interiors: b.interiors, blockers: b.blockers }) });
  }
  const first = built.values().next().value!;
  const blockOf = (x: number, z: number): { factory: typeof first.factory } => built.get((Math.floor(x / 192) << 8) | Math.floor(z / 192)) ?? first;
  const STEP = Math.min(0.15, Math.max(0.04, bodySpeed / 60));

  const probeRaw: NavProbe = (from, to) => {
    const slide = { slidingNormal: null as unknown };
    const svs = new Map<object, { sv: MovementServices; col: DungeonCollision; ground: OutdoorGroundSources; body: OutdoorGroundSources; stepDown: number }>();
    const of = (x: number, z: number) => {
      const f = blockOf(x, z).factory;
      let e = svs.get(f);
      if (!e) {
        const base = f(slide as never);
        const col = base.outdoorCollision as unknown as DungeonCollision;
        const ground: OutdoorGroundSources = {
          terrainHeight: (a, b) => base.terrain.getHeightAt(a, b),
          floorHeight: (a, b, fromY, maxDrop, feet) => col.getFloorHeight(a, b, fromY, maxDrop, feet),
          cellAt: (a, b, footY) => col.findCellContaining(a, b, footY + col.lowerSphereHeight),
          landReachable: (a, b, footY) => col.reachesLandCells(a, b, footY),
        };
        const stepDown = base.stepDownHeight ?? 0.6;
        const body: OutdoorGroundSources = { ...ground, floorHeight: (a, b, fromY, maxDrop, feet) => col.getBodyFloorHeight(a, b, fromY, stepDown, maxDrop, feet) };
        const sv = { ...base, groundAt: (a: number, b: number, y: number) => outdoorGroundY(ground, a, b, y), landReachable: ground.landReachable } as MovementServices;
        e = { sv, col, ground, body, stepDown };
        svs.set(f, e);
      }
      return e;
    };
    const n = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / STEP));
    let x = from.x, z = from.y, floorY = from.z;
    for (let i = 1; i <= n; i++) {
      const tx = from.x + ((to.x - from.x) * i) / n, tz = from.y + ((to.y - from.y) * i) / n;
      // The world of the landblock the step ENDS in: a step across a border reads the destination's collision (the source's has nothing past its edge).
      const w = blockOf(tx, tz) !== blockOf(x, z) ? of(tx, tz) : of(x, z);
      const step = stepPlayerMovement({ x, z, floorY, inDungeon: false, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0, slideVelocity: null }, tx - x, tz - z, 1 / 60, w.sv);
      const fromY = floorSearchFromY(null, floorY, w.col.lastStepUp ?? 0);
      const ground = traceGroundAlongPath((qx, qz, q) => outdoorGroundY(w.body, qx, qz, q, { fallbackY: floorY }), x, z, step.x, step.z, fromY, w.col.transitionSphereRadius);
      if (ground === null || floorY - ground > w.stepDown + 0.05) break;
      const moved = Math.hypot(step.x - x, step.z - z);
      x = step.x; z = step.z; floorY = ground;
      if (moved < STEP * 0.07) break; // blocked (main.ts: 0.01 of a 0.15 m step)
    }
    return { x, y: z, z: floorY };
  };

  const cuts = spec.cuts ?? [];
  const probe: NavProbe = cuts.length === 0 ? probeRaw : (a, b) => {
    const r = probeRaw(a, b);
    if (!r) return r;
    let cut = r;
    for (const c of cuts) {
      const y0 = a.y, y1 = cut.y;
      if ((y0 - c.y) * (y1 - c.y) < 0) {
        const t = (c.y - y0) / (y1 - y0), x = a.x + (cut.x - a.x) * t;
        if (Math.abs(x - c.x) < c.halfWidth) cut = { x: a.x + (cut.x - a.x) * (t - 0.02), y: c.y - Math.sign(y1 - y0) * 0.1, z: a.z };
      }
    }
    return cut;
  };
  return { probe, terrainAt: (x, y) => { const f = blockOf(x, y).factory({ slidingNormal: null } as never); return f.terrain.getHeightAt(x, y); } };
}

export interface BaselineResult { status: 'found' | 'none'; expanded: number; ms: number; liveMs: number; legs: number }

/** Today's grid search for one pair: PathSearch run to its end with the walker's first-leg options. */
export function runBaseline(probe: NavProbe, start: V3, goal: NavGoal): BaselineResult {
  const t0 = performance.now();
  const r = planPath(probe, start, goal, { ...BASELINE_OPTS });
  const ms = performance.now() - t0;
  return { status: r.status, expanded: r.expanded, ms, liveMs: r.expanded * LIVE_MS_PER_POINT, legs: r.status === 'found' ? r.path.length : 0 };
}

export interface LegResult { from: V3; to: V3; ok: boolean; lengthM: number; reachedM: number; stopped: NavPoint | null }

/**
 * Every leg of a route walked straight by the physics probe (navPlanner.straightWalk: 0.6 m probe legs, 0.15 m tolerance;
 * the last leg must also end on the goal's floor). Each leg starts where the route says it does (a failed leg does not
 * stop the check). `reachedM` is how far along the leg the body got before the probe stopped it.
 */
export function checkLegs(probe: NavProbe, start: V3, points: ReadonlyArray<V3>, goal: NavGoal): LegResult[] {
  const out: LegResult[] = [];
  let from: V3 = start;
  points.forEach((to, i) => {
    const lengthM = Math.hypot(to.x - from.x, to.y - from.y);
    const target: NavGoal = i === points.length - 1 ? { ...goal, x: to.x, y: to.y } as NavGoal : { x: to.x, y: to.y };
    const ok = straightWalk(probe, from, target);
    let reachedM = lengthM, stopped: NavPoint | null = null;
    if (!ok) {
      const n = Math.max(1, Math.ceil(lengthM / 0.6));
      let p: NavPoint = from;
      reachedM = 0;
      for (let s = 1; s <= n; s++) {
        const t = { x: from.x + ((to.x - from.x) * s) / n, y: from.y + ((to.y - from.y) * s) / n };
        const got = probe(p, t);
        if (!got) break;
        if (Math.hypot(got.x - t.x, got.y - t.y) > 0.15) { stopped = got; break; }
        p = got; reachedM = Math.hypot(p.x - from.x, p.y - from.y);
      }
      if (!stopped) stopped = p;
      reachedM = Math.hypot(stopped.x - from.x, stopped.y - from.y);
    }
    out.push({ from, to, ok, lengthM, reachedM, stopped });
    from = to;
  });
  return out;
}

export interface CaseDef {
  id: string;
  title: string;
  /** Where the case comes from (the artifact or the existing test). */
  source: string;
  world: WorldSpec;
  start: V3;
  goal: V3;
  /** The goal's floor (feet height) when known; omitted, any height counts. */
  goalZ?: number;
  doors?: ReadonlyMap<number, DoorState>;
  /** The landblock (16-bit) whose 3 x 3 the NavGeom is built from (the castle's two are covered by 0xDF61's). */
  geomBlock: number;
  /** Today's search should flood here (more than 3000 points, or none). */
  expectFlood: boolean;
  /** Today's search needs at least this many points (measured: a case that is slow, not flooded). */
  minBaselinePoints?: number;
  /** ...and at most this many (the measured truth pinned from above too). */
  maxBaselinePoints?: number;
  /** Today's search finds a route here (not 'none'). */
  baselineFound?: boolean;
  /** The M1 ruling: the candidate may return null here (the walker falls back to the grid search); a route it does return must pass every leg. */
  nullOk?: boolean;
}

export const FLOOD_POINTS = 3000;
export const isFlood = (b: BaselineResult): boolean => b.status === 'none' || b.expanded > FLOOD_POINTS;

export interface CaseReport {
  id: string; title: string; source: string; start: V3; goal: V3; straightM: number;
  baseline: BaselineResult;
  candidate: { stub: boolean; found: boolean; expansions: number; ms: number; legs: number; legsPassed: number; legDetail: Array<{ to: V3; ok: boolean; lengthM: number; reachedM: number; stoppedAt: V3 | null }>; doorCrossings: number } | null;
}

export function runCase(c: CaseDef, rw: ReplayWorld, candidate: CandidatePlanner, candidateIsStub: boolean): CaseReport {
  const goalNav: NavGoal = c.goalZ === undefined ? { x: c.goal.x, y: c.goal.y } : { x: c.goal.x, y: c.goal.y, z: c.goalZ };
  const baseline = runBaseline(rw.probe, c.start, goalNav);
  const got = candidate({ start: c.start, goal: c.goal, doors: c.doors });
  let cand: CaseReport['candidate'] = null;
  if (got) {
    const legs = checkLegs(rw.probe, c.start, got.points, goalNav);
    cand = {
      stub: candidateIsStub, found: true, expansions: got.expansions, ms: got.ms, legs: legs.length, legsPassed: legs.filter((l) => l.ok).length,
      legDetail: legs.map((l) => ({ to: l.to, ok: l.ok, lengthM: l.lengthM, reachedM: l.reachedM, stoppedAt: l.stopped ? { x: l.stopped.x, y: l.stopped.y, z: l.stopped.z } : null })),
      doorCrossings: legs.reduce((n, l) => n + (c.world.cuts ?? []).filter((d) => (l.from.y - d.y) * (l.to.y - d.y) < 0 && Math.abs(l.from.x + ((l.to.x - l.from.x) * (d.y - l.from.y)) / (l.to.y - l.from.y) - d.x) < d.halfWidth).length, 0),
    };
  } else cand = { stub: candidateIsStub, found: false, expansions: 0, ms: 0, legs: 0, legsPassed: 0, legDetail: [], doorCrossings: 0 };
  return { id: c.id, title: c.title, source: c.source, start: c.start, goal: c.goal, straightM: Math.hypot(c.goal.x - c.start.x, c.goal.y - c.start.y), baseline, candidate: cand };
}

/** The one console table of a case: the baseline row and the candidate row. */
export function reportTable(r: CaseReport): Array<Record<string, string | number>> {
  const b = r.baseline, c = r.candidate!;
  return [
    { planner: 'baseline (grid)', result: b.status, points: b.expanded, 'ms (real)': Math.round(b.ms), 'ms (live est)': b.liveMs, legs: b.legs, 'legs passed': '-' },
    { planner: c.stub ? 'candidate (stub)' : 'candidate', result: c.found ? 'route' : 'null', points: c.expansions, 'ms (real)': Math.round(c.ms), 'ms (live est)': '-', legs: c.legs, 'legs passed': `${c.legsPassed}/${c.legs}` },
  ];
}
