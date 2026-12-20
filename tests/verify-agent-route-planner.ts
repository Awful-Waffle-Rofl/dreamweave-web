/**
 * Auto Play P3 NS4: the whole-route planner core (agent/routePlanner.ts). Fake graphs on a simulated clock, plus the real
 * dungeon landblock 0x01C6 through cellPlanGraph where the dats are present (skipped without them).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import {
  AttemptMemory, DEFAULT_LIMITS, MAX_LAZY_RERUNS, MAX_LEVEL_A_NODES, MAX_VERIFIER_CALLS, PLAN_WALL_MS, RoutePlanner, VERIFY_AHEAD_M, edgeKey,
  type EdgeCandidate, type EdgeVerdict, type PlanEdge, type PlanGraph, type PlanOutcome, type RoutePlannerOptions,
} from '../packages/renderer/src/agent/routePlanner.ts';
import { MISS_COST_S } from '../packages/renderer/src/agent/navCost.ts';
import type { NavPoint } from '../packages/renderer/src/agent/navPlanner.ts';
import { cellPlanGraph, runMpsOf } from '../packages/renderer/src/agent/routePlannerCells.ts';
import { loadCellGraph, sillClass, sillRise, cellStandPoint, WALK_STEP_UP_M, type CellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import type { JumpStats } from '../packages/renderer/src/agent/jumpCalc.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const RUN = 4;

/** A fake Level A graph: nodes by name at (x, y, z), edges by name. */
function graph(nodes: Record<string, [number, number, number?]>, edges: Array<[string, EdgeCandidate]>, start = 'S', goal = 'G'): PlanGraph {
  const by = new Map<string, EdgeCandidate[]>();
  for (const [from, e] of edges) by.set(from, [...(by.get(from) ?? []), e]);
  return {
    start, goal,
    point: (n): NavPoint => { const p = nodes[n]; return { x: p[0], y: p[1], z: p[2] ?? 0 }; },
    edgesFrom: (n) => by.get(n) ?? [],
  };
}
const walk = (to: string, costS: number): EdgeCandidate => ({ kind: 'walk', to, costS });
const door = (to: string, costS: number, doorKey: string): EdgeCandidate => ({ kind: 'door', to, costS, doorKey, doorGuid: 77 });
/** A hop: `base` seconds plus the optimistic miss term. */
const hop = (to: string, base: number, missRisk: number, takeoff: NavPoint, landing: NavPoint, kind: 'jump' | 'leap' = 'jump'): EdgeCandidate =>
  ({ kind, to, costS: base + missRisk * MISS_COST_S, missRisk, jump: { takeoff, landing, mode: 'F-run' } });

const opts = (o: Partial<RoutePlannerOptions> = {}): RoutePlannerOptions => ({ runMps: RUN, ...o });
const solve = (g: PlanGraph, o: Partial<RoutePlannerOptions> = {}): PlanOutcome => new RoutePlanner(g, opts(o)).solve();
const okPlan = (r: PlanOutcome) => { if (r.status !== 'ok') throw new Error(`expected ok, got ${JSON.stringify(r)}`); return r.plan; };

/** A ledge to the portal: the 10 m hop S -> G, or the stairs S -> A -> G (20 s). */
const LEDGE = graph(
  { S: [0, 0, 0], A: [0, 40, 0], G: [10, 0, 1] },
  [
    ['S', hop('G', 2.6, 0.05, { x: 9.5, y: 0, z: 0 }, { x: 10.5, y: 0, z: 1 })],
    ['S', walk('A', 10)], ['A', walk('G', 10)],
  ],
);

describe('a hop against the stairs', () => {
  it('the hop wins at its optimistic price', () => {
    const p = okPlan(solve(LEDGE));
    expect(p.legs.map((l) => l.kind)).toEqual(['jump']);
  });

  it('the hop wins when the verifier says it lands (pHit 0.9: 2.6 + 2.5 s against 20 s of stairs)', () => {
    const p = okPlan(solve(LEDGE, { verify: () => ({ ok: true, pHit: 0.9 }) }));
    expect(p.legs.map((l) => l.kind)).toEqual(['jump']);
    expect(p.legs[0].costS).toBeCloseTo(2.6 + 0.1 * MISS_COST_S, 9);
    expect(p.legs[0].missRisk).toBeCloseTo(0.1, 9);
    expect(p.legs[0].verified).toBe(true);
  });

  it('the stairs win when the verifier says the hop mostly misses (pHit 0.2: 2.6 + 20 s)', () => {
    const calls: string[] = [];
    const p = okPlan(solve(LEDGE, { verify: (e) => { calls.push(e.kind); return e.kind === 'jump' ? { ok: true, pHit: 0.2 } : { ok: true }; } }));
    expect(p.legs.map((l) => l.kind)).toEqual(['walk', 'walk']);
    expect(calls[0]).toBe('jump'); // priced optimistically first, so it was the first to be checked
    expect(p.totalS).toBeCloseTo(20, 9);
  });

  it('a re-costed edge takes the verifier\'s own cost', () => {
    const p = okPlan(solve(LEDGE, { verify: (e) => (e.kind === 'jump' ? { ok: true, costS: 4.25 } : { ok: true }) }));
    expect(p.legs[0].costS).toBe(4.25);
    expect(p.totalS).toBe(4.25);
  });
});

describe('a gap against the walk round', () => {
  const gap = (roundS: number): PlanGraph => graph(
    { S: [0, 0, 0], B: [4, 2, 0], G: [8, 0, 0] },
    [['S', hop('G', 3.2, 0.05, { x: 3, y: 0, z: 0 }, { x: 9, y: 0, z: 0 }, 'leap')], ['S', walk('B', roundS / 2)], ['B', walk('G', roundS / 2)]],
  );
  it('leaps when the way round is longer', () => {
    expect(okPlan(solve(gap(14))).legs.map((l) => l.kind)).toEqual(['leap']);
  });
  it('walks round when that is quicker than the leap', () => {
    expect(okPlan(solve(gap(3))).legs.map((l) => l.kind)).toEqual(['walk', 'walk']);
  });
});

describe('refusals', () => {
  const refuseJumps = (e: PlanEdge): EdgeVerdict => ({ ok: e.kind !== 'jump' });

  it('a refused edge re-routes round it, and the attempt remembers it', () => {
    const memory = new AttemptMemory();
    const planner = new RoutePlanner(LEDGE, opts({ memory, verify: refuseJumps }));
    const p = okPlan(planner.solve());
    expect(p.legs.map((l) => l.kind)).toEqual(['walk', 'walk']);
    expect(memory.size).toBe(1);
    expect(memory.keys()[0]).toMatch(/^jump:/);
    expect(planner.searches).toBe(2);
  });

  it('the refusal holds across re-plans within the attempt: a second plan to the same target never tries the edge again', () => {
    const memory = new AttemptMemory();
    okPlan(solve(LEDGE, { memory, verify: refuseJumps }));
    const calls: PlanEdge[] = [];
    const again = new RoutePlanner(LEDGE, opts({ memory, verify: (e) => { calls.push(e); return { ok: true }; } }));
    const p = okPlan(again.solve());
    expect(p.legs.map((l) => l.kind)).toEqual(['walk', 'walk']);
    expect(calls.some((e) => e.kind === 'jump')).toBe(false);
    expect(again.searches).toBe(1); // went the stairs straight away
  });

  it('a new AttemptMemory starts empty, so the same hop is tried afresh', () => {
    const first = new AttemptMemory();
    okPlan(solve(LEDGE, { memory: first, verify: refuseJumps }));
    expect(first.size).toBe(1);
    const second = new AttemptMemory();
    expect(second.size).toBe(0);
    const tried: string[] = [];
    const p = okPlan(solve(LEDGE, { memory: second, verify: (e) => { tried.push(e.kind); return { ok: true }; } }));
    expect(tried).toContain('jump');
    expect(p.legs.map((l) => l.kind)).toEqual(['jump']);
  });

  it('a refused door is refused both ways (key a<b), a walk by its nodes', () => {
    const c = { to: 'B', doorKey: '5<9' };
    const p: NavPoint = { x: 0, y: 0, z: 0 };
    expect(edgeKey('door', 'A', c, p, p)).toBe('door:5<9');
    expect(edgeKey('door', 'B', { to: 'A', doorKey: '5<9' }, p, p)).toBe('door:5<9');
    expect(edgeKey('walk', 'A', { to: 'B' }, p, p)).toBe('walk:A>B');
    expect(edgeKey('walk', 'B', { to: 'A' }, p, p)).toBe('walk:B>A');
  });

  it('a jump is keyed by take-off (0.3 m grid), 8-sector direction, landing floor band and mode', () => {
    const to = (x: number, y: number, z: number, mode = 'F-run', land = { x: 10, y: 0, z: 1 }) =>
      edgeKey('jump', 'S', { to: 'G', jump: { takeoff: { x, y, z }, landing: land, mode } }, { x: 0, y: 0, z: 0 }, land);
    const base = to(9.5, 0, 0);
    expect(to(9.55, 0.05, 0)).toBe(base); // within the grid cell
    expect(to(9.9, 0, 0)).not.toBe(base); // 0.4 m along: another take-off
    expect(to(9.5, 0, 0, 'FL-run')).not.toBe(base); // another mode
    expect(to(9.5, 0, 0, 'F-run', { x: 10, y: 0, z: 4 })).not.toBe(base); // another floor band
    expect(to(9.5, 0, 0, 'F-run', { x: 9.5, y: 1, z: 1 })).not.toBe(base); // another direction (north, not east)
  });

  it('a locked door is world state: the search never goes through it and the verifier never sees it', () => {
    const g = graph({ S: [0, 0], M: [5, 0], G: [10, 0] }, [['S', door('M', 4, '1<2')], ['M', walk('G', 2)]]);
    const seen: string[] = [];
    const r = solve(g, { lockedDoors: new Set(['1<2']), verify: (e) => { seen.push(e.key); return { ok: true }; } });
    expect(r.status).toBe('none');
    expect(seen).toEqual([]);
    expect(solve(g).status).toBe('ok');
  });
});

describe('none and cutoff', () => {
  const twoWays = graph(
    { S: [0, 0], A: [5, 5], B: [5, -5], G: [10, 0] },
    [['S', walk('A', 3)], ['A', walk('G', 3)], ['S', walk('B', 4)], ['B', walk('G', 4)]],
  );
  it('none when every route is refused', () => {
    const memory = new AttemptMemory();
    const r = solve(twoWays, { memory, verify: () => ({ ok: false }) });
    expect(r.status).toBe('none');
    expect(memory.size).toBe(2); // one refusal on each way, then nothing is left
  });
  it('none when the goal is simply not joined', () => {
    expect(solve(graph({ S: [0, 0], G: [3, 0] }, [])).status).toBe('none');
  });

  it('cutoff at the node cap', () => {
    const line: Record<string, [number, number]> = {}; const edges: Array<[string, EdgeCandidate]> = [];
    for (let i = 0; i <= 30; i++) { line[i === 0 ? 'S' : i === 30 ? 'G' : `n${i}`] = [i, 0]; }
    const name = (i: number) => (i === 0 ? 'S' : i === 30 ? 'G' : `n${i}`);
    for (let i = 0; i < 30; i++) edges.push([name(i), walk(name(i + 1), 0.25)]);
    expect(solve(graph(line, edges), { limits: { maxNodes: 10 } })).toEqual({ status: 'cutoff', why: 'nodes' });
    expect(solve(graph(line, edges)).status).toBe('ok');
  });

  it('cutoff at the re-run cap', () => {
    const nodes: Record<string, [number, number]> = { S: [0, 0], G: [10, 0] }; const edges: Array<[string, EdgeCandidate]> = [];
    for (let i = 0; i < 6; i++) { nodes[`m${i}`] = [5, i]; edges.push(['S', walk(`m${i}`, 3 + i * 0.1)], [`m${i}`, walk('G', 3)]); }
    expect(solve(graph(nodes, edges), { limits: { maxReruns: 2 }, verify: () => ({ ok: false }) })).toEqual({ status: 'cutoff', why: 'reruns' });
    // The same refusals with room to spare end in `none`, not a cutoff.
    expect(solve(graph(nodes, edges), { verify: () => ({ ok: false }) }).status).toBe('none');
  });

  it('cutoff at the verifier-call cap', () => {
    const r = solve(twoWays, { limits: { maxVerifierCalls: 1 }, verify: () => ({ ok: false }) });
    expect(r).toEqual({ status: 'cutoff', why: 'verifier' });
  });

  it('cutoff at the plan wall, on the injected clock', () => {
    let t = 0;
    const planner = new RoutePlanner(twoWays, opts({ limits: { wallMs: 8000 } }));
    const clock = (): number => (t += 3000);
    let r: PlanOutcome | null = null;
    for (let i = 0; i < 20 && !r; i++) r = planner.step(1, clock);
    expect(r).toEqual({ status: 'cutoff', why: 'wall' });
  });

  it('the caps are the documented ones', () => {
    expect(DEFAULT_LIMITS).toEqual({ maxNodes: 5000, maxReruns: 16, maxVerifierCalls: 4000, wallMs: 8000, verifyAheadM: 30 });
    expect([MAX_LEVEL_A_NODES, MAX_LAZY_RERUNS, MAX_VERIFIER_CALLS, PLAN_WALL_MS, VERIFY_AHEAD_M]).toEqual([5000, 16, 4000, 8000, 30]);
  });
});

/** An N x N grid of nodes, unit edges between neighbours (a walk costs 0.25 s a metre), S at one corner and G at the other. */
function grid(n: number): PlanGraph {
  const name = (i: number, j: number): string => (i === 0 && j === 0 ? 'S' : i === n - 1 && j === n - 1 ? 'G' : `g${i}_${j}`);
  const nodes: Record<string, [number, number]> = {}; const edges: Array<[string, EdgeCandidate]> = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    nodes[name(i, j)] = [i, j];
    if (i + 1 < n) edges.push([name(i, j), walk(name(i + 1, j), 0.25)], [name(i + 1, j), walk(name(i, j), 0.25)]);
    if (j + 1 < n) edges.push([name(i, j), walk(name(i, j + 1), 0.25)], [name(i, j + 1), walk(name(i, j), 0.25)]);
  }
  return graph(nodes, edges);
}

describe('slicing', () => {
  it('finishes within N step(8, fakeNow) calls, returning null until it is done, and gives the unsliced answer', () => {
    const g = grid(24);
    let t = 0;
    const now = (): number => (t += 0.5); // every unit of work reads the clock: 16 units to a slice
    const planner = new RoutePlanner(g, opts());
    let steps = 0; let r: PlanOutcome | null = null;
    while (!r && steps < 200) { r = planner.step(8, now); steps++; if (!r) expect(planner.result).toBeNull(); }
    expect(r?.status).toBe('ok');
    expect(steps).toBeGreaterThan(3);
    expect(steps).toBeLessThanOrEqual(60);
    expect(planner.step(8, now)).toBe(r); // done is final
    expect(okPlan(r!)).toEqual(okPlan(solve(g)));
  });

  it('a zero budget still makes progress on every call', () => {
    const planner = new RoutePlanner(grid(6), opts());
    let r: PlanOutcome | null = null; let steps = 0;
    while (!r && steps < 1000) { r = planner.step(0, () => 0); steps++; }
    expect(r?.status).toBe('ok');
  });
});

describe('the plan', () => {
  it('legs are contiguous from the start to the goal, and the total is their sum', () => {
    const p = okPlan(solve(grid(8)));
    expect(p.legs.length).toBeGreaterThan(5);
    expect(p.legs[0].from).toEqual({ x: 0, y: 0, z: 0 });
    for (let i = 1; i < p.legs.length; i++) expect(p.legs[i].from).toEqual(p.legs[i - 1].to);
    expect(p.legs[p.legs.length - 1].to).toEqual({ x: 7, y: 7, z: 0 });
    expect(p.totalS).toBeCloseTo(p.legs.reduce((t, l) => t + l.costS, 0), 9);
    expect(p.doneIdx).toBe(0);
  });

  it('carries the door guid, the miss risk, the verifier\'s jump spec and the epoch', () => {
    const spec = { from: { x: 9.5, y: 0, z: 0 }, to: { x: 10.5, y: 0, z: 1 }, dir: { x: 1, y: 0 }, power: 0.4, holdMs: 400, walk: false, flight: 0.6, damage: 0 };
    const p = okPlan(solve(LEDGE, { epoch: 7, target: { guid: 5, x: 10, y: 0, z: 1 }, verify: () => ({ ok: true, spec }) }));
    expect(p.epoch).toBe(7);
    expect(p.target).toEqual({ guid: 5, x: 10, y: 0, z: 1 });
    expect(p.legs[0].jump).toBe(spec);
    expect(p.legs[0].missRisk).toBeCloseTo(0.05, 9);
    const d = okPlan(solve(graph({ S: [0, 0], G: [5, 0] }, [['S', door('G', 3, '1<2')]])));
    expect(d.legs[0]).toMatchObject({ kind: 'door', doorGuid: 77, verified: true });
  });

  it('the start is the goal: an empty plan', () => {
    const p = okPlan(solve(graph({ S: [1, 1] }, [], 'S', 'S')));
    expect(p.legs).toEqual([]);
    expect(p.totalS).toBe(0);
  });
});

describe('verification depth', () => {
  /** A line of 5 m legs, `n` of them, S to G; `doorAt` makes that leg a door. */
  function line(n: number, doorAt = -1): PlanGraph {
    const name = (i: number) => (i === 0 ? 'S' : i === n ? 'G' : `n${i}`);
    const nodes: Record<string, [number, number]> = {}; const edges: Array<[string, EdgeCandidate]> = [];
    for (let i = 0; i <= n; i++) nodes[name(i)] = [i * 5, 0];
    for (let i = 0; i < n; i++) edges.push([name(i), i === doorAt ? door(name(i + 1), 1.25 + 1.3, `d${i}`) : walk(name(i + 1), 1.25)]);
    return graph(nodes, edges);
  }
  it('a route of walks is verified for its first 30 m: the rest is chosen, priced and left unverified', () => {
    const seen: number[] = [];
    const p = okPlan(solve(line(100), { verify: (e) => { seen.push(e.fromPt.x); return { ok: true }; } }));
    expect(seen).toEqual([0, 5, 10, 15, 20, 25]); // edges that START inside 30 m
    expect(p.legs.length).toBe(100);
    expect(p.legs.filter((l) => l.verified).length).toBe(6);
    expect(p.legs.slice(0, 6).every((l) => l.verified)).toBe(true);
    expect(p.legs.slice(6).every((l) => !l.verified)).toBe(true);
    expect(p.legs.slice(6).every((l) => l.costS > 0)).toBe(true);
  });
  it('a door in the way moves the window: up to the door\'s end plus 30 m', () => {
    const seen: number[] = [];
    const p = okPlan(solve(line(100, 3), { verify: (e) => { seen.push(e.fromPt.x); return { ok: true }; } }));
    // The door leg ends at 20 m, so the window runs to 50 m: edges starting at 0..45.
    expect(seen).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45]);
    expect(p.legs.filter((l) => l.verified).length).toBe(10);
    expect(p.legs[3].kind).toBe('door');
  });
  it('a route shorter than the window is verified whole', () => {
    expect(okPlan(solve(line(4))).legs.every((l) => l.verified)).toBe(true);
  });
  it('is lazy: only the best path is ever checked, not the graph', () => {
    const seen = new Set<string>();
    const p = okPlan(solve(grid(12), { verify: (e) => { seen.add(e.key); return { ok: true }; } }));
    expect(p.legs.length).toBe(22);
    expect(seen.size).toBe(22); // a 22 m path sits inside the 30 m window; the grid has 264 edges
  });
});

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
const STRONG: JumpStats = { jumpSkill: 300, runRate: 1.8, burden: 0.5, chargeSeconds: 1 };
const WEAK: JumpStats = { jumpSkill: 10, runRate: 1.0, burden: 0.5, chargeSeconds: 1 };
/** The two ledge pairs of 0x01C6: a 0.9 m sill between two cells, up from the first to the second (found by reading its doorways, 2026-12-20). */
const LEDGES: Array<[number, number]> = [[0x01C6017B, 0x01C601DA], [0x01C6019C, 0x01C601F0]];

describe.skipIf(!haveDat)('the real dungeon 0x01C6 (cellPlanGraph over its cell graph)', () => {
  let g: CellGraph;
  let steep: Set<string>;
  beforeAll(() => {
    g = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), 0x01C60000);
    steep = new Set();
    for (const [c, list] of g.doors) for (const d of list) {
      if (d.b === 0xFFFF || Math.abs(d.normal.z) > 0.7) continue;
      const s = sillRise(g, d, c);
      if (s && sillClass(s.rise) === 'steep') steep.add(d.a < d.b ? `${d.a}:${d.b}` : `${d.b}:${d.a}`);
    }
  }, 240_000);

  const plan = (fc: number, tc: number, stats: JumpStats, verify?: RoutePlannerOptions['verify'], memory?: AttemptMemory) => {
    const from = cellStandPoint(g, fc)!, to = cellStandPoint(g, tc)!;
    const pl = new RoutePlanner(cellPlanGraph(g, fc, from, tc, to, { stats: { jump: stats, maxHealth: 100 } }), { runMps: runMpsOf(stats), verify, memory });
    return { pl, r: pl.solve() };
  };
  /** The collision probe's verdict on a ledge: a body does not walk up 0.9 m. */
  const noWalkUpTheLedge = (e: PlanEdge): EdgeVerdict => ({ ok: !(e.kind === 'walk' && steep.has(e.to) && e.toPt.z - e.fromPt.z > WALK_STEP_UP_M) });

  it('reads each ledge as a sill of 0.9 m up (steep) one way and a plain walk the other', () => {
    const key = (a: number, b: number): string => (a < b ? `${a}:${b}` : `${b}:${a}`);
    expect(steep.size).toBe(2);
    for (const [lo, hi] of LEDGES) expect(steep.has(key(lo, hi))).toBe(true);
    for (const [lo, hi] of LEDGES) {
      const up = [...(g.doors.get(lo) ?? [])].filter((d) => (d.a === hi || d.b === hi)).map((d) => sillRise(g, d, lo)).find((s) => s);
      const down = [...(g.doors.get(hi) ?? [])].filter((d) => (d.a === lo || d.b === lo)).map((d) => sillRise(g, d, hi)).find((s) => s);
      expect(up!.rise).toBeCloseTo(0.9, 1);
      expect(sillClass(up!.rise)).toBe('steep');
      expect(down!.rise).toBeCloseTo(-0.9, 1);
      expect(sillClass(down!.rise)).toBe('walk');
    }
  });

  it('priced optimistically the way up is a walk; refused as a walk, a strong jumper takes the hop and the way down is still a walk', () => {
    for (const [lo, hi] of LEDGES) {
      const free = plan(lo, hi, STRONG);
      expect(okPlan(free.r).legs.map((l) => l.kind)).toEqual(['walk', 'walk']);
      const memory = new AttemptMemory();
      const { pl, r } = plan(lo, hi, STRONG, noWalkUpTheLedge, memory);
      const p = okPlan(r);
      expect(p.legs.map((l) => l.kind)).toEqual(['jump', 'walk']);
      expect(p.legs[0].costS).toBeGreaterThan(1);
      expect(p.legs[0].costS).toBeLessThan(6);
      expect(p.legs[0].missRisk).toBeLessThan(0.1);
      expect(p.legs[0].damage).toBe(0);
      expect(p.legs.every((l) => l.verified)).toBe(true);
      for (let i = 1; i < p.legs.length; i++) expect(p.legs[i].from).toEqual(p.legs[i - 1].to);
      expect(memory.keys().some((k) => k.startsWith('walk:'))).toBe(true);
      // Every other way into the ledge's doorway is a separate edge, refused one by one (an edge's key is its two nodes).
      expect(memory.keys().every((k) => k.startsWith('walk:'))).toBe(true);
      expect(pl.searches).toBeGreaterThanOrEqual(2);
      expect(pl.searches).toBeLessThan(DEFAULT_LIMITS.maxReruns);
      // And back down: no jump, the step down is walked.
      expect(okPlan(plan(hi, lo, STRONG, noWalkUpTheLedge).r).legs.map((l) => l.kind)).toEqual(['walk', 'walk']);
    }
  });

  it('a character who cannot jump that high has no way up once the walk is refused (none, not a cutoff)', () => {
    for (const [lo, hi] of LEDGES) expect(plan(lo, hi, WEAK, noWalkUpTheLedge).r).toEqual({ status: 'none' });
  });

  it('a hop refused as well leaves no way up', () => {
    const [lo, hi] = LEDGES[0];
    const memory = new AttemptMemory();
    const r = plan(lo, hi, STRONG, (e) => ({ ok: e.kind === 'door' }), memory).r;
    expect(r).toEqual({ status: 'none' });
    expect(memory.keys().some((k) => k.startsWith('jump:'))).toBe(true);
  });

  it('planning between many cells of the landblock ends in a plan or a proven none, never a cutoff, and slicing gives the same answer', () => {
    const cells = [...g.doors.keys()].filter((c) => cellStandPoint(g, c)).sort((a, b) => a - b).filter((_, i) => i % 19 === 0);
    let planned = 0, none = 0, sliced = 0;
    for (const fc of cells) for (const tc of cells) {
      if (fc === tc) continue;
      const { r } = plan(fc, tc, STRONG);
      expect(['ok', 'none']).toContain(r.status);
      if (r.status === 'none') { none++; continue; }
      if (r.status !== 'ok') continue;
      planned++;
      const legs = r.plan.legs;
      for (let i = 1; i < legs.length; i++) expect(legs[i].from).toEqual(legs[i - 1].to);
      if (sliced >= 6) continue;
      sliced++;
      const from = cellStandPoint(g, fc)!, to = cellStandPoint(g, tc)!;
      const pl = new RoutePlanner(cellPlanGraph(g, fc, from, tc, to, { stats: { jump: STRONG, maxHealth: 100 } }), { runMps: runMpsOf(STRONG) });
      let t = 0, out: PlanOutcome | null = null;
      for (let i = 0; i < 5000 && !out; i++) out = pl.step(2, () => (t += 0.25));
      expect(out).toEqual(r);
    }
    expect(planned).toBeGreaterThan(3);
    expect(none).toBeGreaterThan(0); // the landblock's separate parts are proven apart, not timed out
  });
});
