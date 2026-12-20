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
import { DROP_STEP_OFF_S, MISS_COST_S, dropCost, walkCost } from '../packages/renderer/src/agent/navCost.ts';
import { dropDamage } from '../packages/renderer/src/agent/jumpPlan.ts';
import type { NavPoint } from '../packages/renderer/src/agent/navPlanner.ts';
import { cellPlanGraph, runMpsOf } from '../packages/renderer/src/agent/routePlannerCells.ts';
import { doorKey, loadCellGraph, sillClass, sillRise, cellStandPoint, WALK_STEP_UP_M, STAIR_SILL_RISE_M, LEAP_LAND_M, type CellDoor, type CellGraph, type FloorPoly } from '../packages/renderer/src/agent/cellPath.ts';
import type { JumpStats } from '../packages/renderer/src/agent/jumpCalc.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const RUN = 4;

/** A fake Level A graph: nodes by name at (x, y, z), edges by name. */
function graph(nodes: Record<string, [number, number, number?]>, edges: Array<[string, EdgeCandidate]>, start = 'S', goal = 'G'): PlanGraph {
  const by = new Map<string, EdgeCandidate[]>();
  for (const [from, e] of edges) by.set(from, [...(by.get(from) ?? []), e]);
  return {
    start, goal, runMps: RUN,
    point: (n): NavPoint => { const p = nodes[n]; return { x: p[0], y: p[1], z: p[2] ?? 0 }; },
    edgesFrom: (n) => by.get(n) ?? [],
  };
}
const walk = (to: string, costS: number): EdgeCandidate => ({ kind: 'walk', to, costS });
const door = (to: string, costS: number, doorKey: string): EdgeCandidate => ({ kind: 'door', to, costS, doorKey, doorGuid: 77 });
/** A hop: `base` seconds plus the optimistic miss term. */
const hop = (to: string, base: number, missRisk: number, takeoff: NavPoint, landing: NavPoint, kind: 'jump' | 'leap' = 'jump'): EdgeCandidate =>
  ({ kind, to, costS: base + missRisk * MISS_COST_S, missRisk, jump: { takeoff, landing, mode: 'F-run' } });

const opts = (o: Partial<RoutePlannerOptions> = {}): RoutePlannerOptions => ({ ...o });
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
    expect(to(9.5, 0, 0, 'F-run', { x: 10.6, y: 0, z: 1 })).not.toBe(base); // the same flight line to another landing (a different doorway)
    expect(to(9.5, 0, 0, 'F-run', { x: 9.95, y: 0.05, z: 1 })).toBe(base); // within the landing's grid cell
  });

  it('a walk from the start is keyed by the start POINT (on the 0.3 m grid), so a moved start is a different edge; elsewhere by its nodes', () => {
    const at = (x: number, y: number): NavPoint => ({ x, y, z: 0 });
    const k = (x: number, y: number, isStart: boolean): string => edgeKey('walk', isStart ? 'start' : 'N', { to: 'X' }, at(x, y), at(5, 5), isStart);
    expect(k(1, 1, true)).toBe(k(1.04, 1.04, true));
    expect(k(1, 1, true)).not.toBe(k(2, 1, true));
    expect(k(1, 1, false)).toBe(k(2, 1, false));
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

describe('a verdict belongs to one approach (F1)', () => {
  // S>M door 2.3 s, S>A walk, A>M door 2.05 s (the SAME doorway, so the same door key), M>G walk. The verifier re-costs only S>M, to 30 s.
  const g = graph(
    { S: [0, 0], A: [4, 3], M: [8, 0], G: [16, 0] },
    [['S', door('M', 2.3, '1:2')], ['S', walk('A', 2.5)], ['A', door('M', 2.05, '1:2')], ['M', walk('G', 2.5)]],
  );
  it('re-costing the far approach does not price or verify the near one: the answer is S>A>M>G at 7.05 s, and A>M was asked', () => {
    const asked: string[] = [];
    const p = okPlan(solve(g, { verify: (e) => { asked.push(`${e.from}>${e.to}`); return e.from === 'S' && e.to === 'M' ? { ok: true, costS: 30 } : { ok: true }; } }));
    expect(p.legs.map((l) => l.kind)).toEqual(['walk', 'door', 'walk']);
    expect(p.totalS).toBeCloseTo(7.05, 9);
    expect(asked).toContain('A>M');
    expect(p.legs.every((l) => l.verified)).toBe(true);
  });
  it('a door refusal is still shared by every approach (the memory key stays the doorway)', () => {
    const memory = new AttemptMemory();
    const r = solve(g, { memory, verify: (e) => ({ ok: e.kind !== 'door' }) });
    expect(r.status).toBe('none'); // both approaches go through the one refused doorway
    expect(memory.keys()).toEqual(['door:1:2']);
  });
});

describe('walk refusals are per edge, and wider only where the graph scopes them (decision 1, N1)', () => {
  const scoped = (to: string, costS: number, scope: string): EdgeCandidate => ({ ...walk(to, costS), refuseInto: scope });
  const g = graph(
    { S: [0, 0], A: [4, 3], M: [8, 0], B: [4, -3], G: [16, 0] },
    [['S', scoped('M', 2.1, 'M@low')], ['S', walk('A', 2.5)], ['A', scoped('M', 2.5, 'M@low')], ['S', walk('B', 2.5)], ['B', scoped('M', 2.5, 'M@low')], ['M', walk('G', 2.5)]],
  );
  it('a scoped refusal (a steep sill walk up from the low side) closes every approach carrying the scope: none after one verifier call', () => {
    const memory = new AttemptMemory();
    const planner = new RoutePlanner(g, opts({ memory, verify: (e) => ({ ok: e.to !== 'M' }) }));
    expect(planner.solve()).toEqual({ status: 'none' });
    expect(planner.verifierCalls).toBe(1);
    expect(planner.searches).toBe(2);
    expect(memory.keys()).toEqual(['into:M@low']);
  });
  it('an unscoped refusal is one edge: S>M refused (a creature on that line) still plans S>A>M>G, with memory [walk:@0,0>M]', () => {
    const plain = graph(
      { S: [0, 0], A: [4, 3], M: [8, 0], G: [16, 0] },
      [['S', walk('M', 2.1)], ['S', walk('A', 2.5)], ['A', walk('M', 2.5)], ['M', walk('G', 2.5)]],
    );
    const memory = new AttemptMemory();
    const p = okPlan(solve(plain, { memory, verify: (e) => ({ ok: !(e.from === 'S' && e.to === 'M') }) }));
    expect(p.legs.map((l) => `${l.from.x},${l.from.y}`)).toEqual(['0,0', '4,3', '8,0']);
    expect(memory.keys()).toEqual(['walk:@0,0>M']); // a walk from the start is keyed by the start point (F2)
  });
  it('a refusal recorded at start P1 does not refuse the walk from a start P2 in the same attempt (N2)', () => {
    const at = (sx: number): PlanGraph => graph({ S: [sx, 0], M: [9, 0], G: [16, 0] }, [['S', walk('M', 2.5)], ['M', walk('G', 2.5)]]);
    const memory = new AttemptMemory();
    expect(solve(at(0), { memory, verify: (e) => ({ ok: !(e.from === 'S' && e.to === 'M') }) })).toEqual({ status: 'none' });
    expect(memory.keys()).toEqual(['walk:@0,0>M']);
    const asked: string[] = [];
    const p = okPlan(solve(at(3), { memory, verify: (e) => { asked.push(`${e.from}>${e.to}`); return { ok: true }; } }));
    expect(asked).toContain('S>M');
    expect(p.legs.length).toBe(2);
  });
  it('a refused walk into the goal closes only that edge, and the other approach is still planned', () => {
    const toGoal = graph(
      { S: [0, 0], A: [6, 3], B: [6, -3], G: [12, 0] },
      [['S', walk('A', 2)], ['A', walk('G', 2)], ['S', walk('B', 3)], ['B', walk('G', 3)]],
    );
    const memory = new AttemptMemory();
    const p = okPlan(solve(toGoal, { memory, verify: (e) => ({ ok: !(e.from === 'A' && e.to === 'G') }) }));
    expect(p.legs.map((l) => `${l.from.y}>${l.to.y}`)).toEqual(['0>-3', '-3>0']); // went by B
    expect(memory.keys()).toEqual(['walk:A>G']);
    expect(memory.has('into:G')).toBe(false);
  });

  it('a hop into the same node is its own edge: refusing the walk leaves it', () => {
    const withHop = graph(
      { S: [0, 0], M: [8, 0], G: [16, 0] },
      [['S', walk('M', 2.1)], ['S', hop('M', 3, 0.05, { x: 7.5, y: 0, z: 0 }, { x: 8.5, y: 0, z: 1 })], ['M', walk('G', 2.5)]],
    );
    const p = okPlan(solve(withHop, { verify: (e) => ({ ok: e.kind !== 'walk' || e.to !== 'M' }) }));
    expect(p.legs.map((l) => l.kind)).toEqual(['jump', 'walk']);
  });
});

describe('the search is exact and a verifier cannot break its heuristic (F4)', () => {
  /** A seeded stream (mulberry32). */
  const rng = (seed: number) => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  function randomGraph(seed: number, n: number): { g: PlanGraph; costs: Map<string, number> } {
    const r = rng(seed);
    const nodes: Record<string, [number, number]> = { S: [0, 0], G: [60, 40] };
    for (let i = 0; i < n; i++) nodes[`n${i}`] = [r() * 60, r() * 40];
    const names = Object.keys(nodes);
    const edges: Array<[string, EdgeCandidate]> = []; const costs = new Map<string, number>();
    for (const a of names) for (const b of names) {
      if (a === b || r() > 0.12) continue;
      const d = Math.hypot(nodes[a][0] - nodes[b][0], nodes[a][1] - nodes[b][1]);
      const c = (d / RUN) * (1 + r() * 2) + (r() < 0.2 ? 1.3 : 0); // never under the distance at top speed
      edges.push([a, walk(b, c)]); costs.set(`${a}>${b}`, c);
    }
    return { g: graph(nodes, edges), costs };
  }
  function dijkstra(costs: Map<string, number>): number {
    const dist = new Map<string, number>([['S', 0]]); const done = new Set<string>();
    for (;;) {
      let u = '', best = Infinity;
      for (const [k, v] of dist) if (!done.has(k) && v < best) { best = v; u = k; }
      if (!u) return Infinity;
      if (u === 'G') return best;
      done.add(u);
      for (const [k, c] of costs) { const [a, b] = k.split('>'); if (a === u && best + c < (dist.get(b) ?? Infinity)) dist.set(b, best + c); }
    }
  }
  it('on 40 random graphs the A* total equals a Dijkstra oracle (ok and none agree)', () => {
    let reached = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const { g, costs } = randomGraph(seed, 45);
      const want = dijkstra(costs);
      const r = solve(g, { limits: { maxNodes: 100000 } });
      if (want === Infinity) { expect(r.status).toBe('none'); continue; }
      reached++;
      expect(okPlan(r).totalS).toBeCloseTo(want, 9);
    }
    expect(reached).toBeGreaterThan(20);
  });
  it('a re-cost under the distance bound is raised to it, so the heuristic stays admissible', () => {
    const g = graph({ S: [0, 0], G: [40, 0] }, [['S', walk('G', 10)]]);
    const p = okPlan(solve(g, { verify: () => ({ ok: true, costS: 0.001 }) }));
    expect(p.legs[0].costS).toBeCloseTo(40 / RUN, 9);
  });
  it('the speed comes from the graph that priced the edges (no second copy to disagree)', () => {
    const g = graph({ S: [0, 0], G: [40, 0] }, [['S', walk('G', 10)]]);
    expect(g.runMps).toBe(RUN);
    expect('runMps' in ({} as RoutePlannerOptions)).toBe(false);
  });
});

describe('sillClass thresholds (F6)', () => {
  it('walk to 0.60 and the 0.01 slack (0.61), steep from 0.62 to 1.01, jump above', () => {
    expect(WALK_STEP_UP_M).toBe(0.6);
    expect(STAIR_SILL_RISE_M).toBe(1.01);
    const c = (r: number) => sillClass(r);
    expect([c(-2), c(0), c(0.6), c(0.61)]).toEqual(['walk', 'walk', 'walk', 'walk']);
    expect([c(0.62), c(0.9), c(1.0), c(1.01)]).toEqual(['steep', 'steep', 'steep', 'steep']);
    expect([c(1.02), c(2.5)]).toEqual(['jump', 'jump']);
  });
});

// ---- a hand-built CellGraph: runs in CI with no dats ----
const LB = 0x01C60000;
const X = LB | 0x100, Y = LB | 0x101, Z = LB | 0x102;
const rect = (x0: number, y0: number, x1: number, y1: number, z: number): FloorPoly => ({
  pts: [{ x: x0, y: y0, z }, { x: x1, y: y0, z }, { x: x1, y: y1, z }, { x: x0, y: y1, z }], n: { x: 0, y: 0, z: 1 }, d: z });
const doorPair = (a: number, b: number, d: Omit<CellDoor, 'a' | 'b'>): [CellDoor, CellDoor] => [{ a, b, ...d }, { a: b, b: a, ...d }];
const cellGraph = (doors: Array<[CellDoor, CellDoor]>, extra: Partial<CellGraph> = {}): CellGraph => {
  const m = new Map<number, CellDoor[]>();
  for (const [p, q] of doors) { m.set(p.a, [...(m.get(p.a) ?? []), p]); m.set(q.a, [...(m.get(q.a) ?? []), q]); }
  return { landblock: LB, doors: m, ...extra };
};
const STRONG: JumpStats = { jumpSkill: 300, runRate: 1.8, burden: 0.5, chargeSeconds: 1 };
const WEAK: JumpStats = { jumpSkill: 10, runRate: 1.0, burden: 0.5, chargeSeconds: 1 };
const planOver = (cg: CellGraph, fc: number, from: NavPoint, tc: number, to: NavPoint, stats: JumpStats, o: Partial<Parameters<typeof cellPlanGraph>[5]> = {}, ro: Partial<RoutePlannerOptions> = {}) =>
  new RoutePlanner(cellPlanGraph(cg, fc, from, tc, to, { stats: { jump: stats, maxHealth: 100 }, ...o }), ro);
const contiguous = (legs: Array<{ from: NavPoint; to: NavPoint }>): void => { for (let i = 1; i < legs.length; i++) expect(legs[i].from).toEqual(legs[i - 1].to); };

describe('cellPlanGraph on a hand-built CellGraph (no dats)', () => {
  /** A wall doorway at x = 5 between X (floor 0, x 0..5) and Y (floor `rise`, x 5..10). */
  const sillGraph = (rise: number): CellGraph => cellGraph(
    [doorPair(X, Y, { at: { x: 5, y: 0, z: rise + 1.5 }, normal: { x: 1, y: 0, z: 0 }, bottom: rise, height: 3 })],
    { centers: new Map([[X, { x: 2.5, y: 0, z: 1 }], [Y, { x: 7.5, y: 0, z: rise + 1 }]]), floors: new Map([[X, [rect(0, -5, 5, 5, 0)]], [Y, [rect(5, -5, 10, 5, rise)]]]) });
  const from = { x: 2.5, y: 0, z: 0 };
  /** The probe's verdict: a body does not walk up the sill (the walk out of the start into the doorway). */
  const refuseWalkUp = (e: PlanEdge): EdgeVerdict => ({ ok: !(e.kind === 'walk' && e.from === 'start') });

  it('a 0.9 m sill is steep: priced as a walk, and once the walk is refused the hop lands a stride past the doorway', () => {
    const cg = sillGraph(0.9);
    expect(sillRise(cg, cg.doors.get(X)![0], X)!.rise).toBeCloseTo(0.9, 9);
    const p0 = okPlan(planOver(cg, X, from, Y, { x: 7.5, y: 0, z: 0.9 }, STRONG).solve());
    expect(p0.legs.map((l) => l.kind)).toEqual(['walk', 'walk']);
    const p = okPlan(planOver(cg, X, from, Y, { x: 7.5, y: 0, z: 0.9 }, STRONG, {}, { verify: refuseWalkUp }).solve());
    expect(p.legs.map((l) => l.kind)).toEqual(['jump', 'walk']);
    expect(p.legs[0].to).toEqual({ x: 5.5, y: 0, z: 0.9 }); // the landing (SILL_PROBE_M past the doorway), not the doorway centre
    contiguous(p.legs);
  });

  it('a refused walk up a steep sill is refused from the low side only: a replan from the high cell still walks down (N1)', () => {
    const cg = sillGraph(0.9);
    const memory = new AttemptMemory();
    okPlan(planOver(cg, X, from, Y, { x: 7.5, y: 0, z: 0.9 }, STRONG, {}, { verify: refuseWalkUp, memory }).solve());
    expect(memory.keys().length).toBe(1);
    expect(memory.keys()[0]).toMatch(new RegExp(`^into:${X}:${Y}@${X}$`));
    const asked: string[] = [];
    const down = okPlan(planOver(cg, Y, { x: 7.5, y: 0, z: 0.9 }, X, { x: 2.5, y: 0, z: 0 }, STRONG, {}, { memory, verify: (e) => { asked.push(e.kind); return { ok: true }; } }).solve());
    expect(down.legs.map((l) => l.kind)).toEqual(['walk', 'walk']);
    expect(asked).toContain('walk');
  });

  it('a 1.5 m sill is a jump: no walk edge at all; a character who cannot reach it has no edge (none)', () => {
    const cg = sillGraph(1.5);
    const to = { x: 7.5, y: 0, z: 1.5 };
    const strong = okPlan(planOver(cg, X, from, Y, to, STRONG).solve());
    expect(strong.legs.map((l) => l.kind)).toEqual(['jump', 'walk']);
    expect(planOver(cg, X, from, Y, to, WEAK).solve()).toEqual({ status: 'none' });
  });

  it('a door with a Use target on a steep sill is a door edge only (no hop), and a locked one (doorKey) is no way', () => {
    const cg = sillGraph(0.9);
    const to = { x: 7.5, y: 0, z: 0.9 };
    const seen: string[] = [];
    const doorGuidAt = (_p: unknown, key: string): number | undefined => { seen.push(key); return key === doorKey(X, Y) ? 4242 : undefined; };
    const p = okPlan(planOver(cg, X, from, Y, to, STRONG, { doorGuidAt }).solve());
    expect(seen).toContain(doorKey(X, Y));
    expect(p.legs[0]).toMatchObject({ kind: 'door', doorGuid: 4242 });
    expect(p.legs.some((l) => l.kind === 'jump')).toBe(false);
    const locked = new Set([doorKey(X, Y)]);
    expect(planOver(cg, X, from, Y, to, STRONG, { doorGuidAt }, { lockedDoors: locked }).solve()).toEqual({ status: 'none' });
    expect(doorKey(Y, X)).toBe(`${X}:${Y}`); // smaller id first, whichever way round
  });

  it('a fall through a floor opening is a drop leg priced as walk + step-off + fall, ending where the body lands; too high is no edge', () => {
    const hole = (z: number) => cellGraph([doorPair(X, Y, { at: { x: 0, y: 0, z }, normal: { x: 0, y: 0, z: 1 }, below: Y, climb: false, landing: 0, landingCell: Y })]);
    const stats = { jump: STRONG, maxHealth: 100 };
    const p = okPlan(planOver(hole(5), X, { x: -3, y: 0, z: 5 }, Y, { x: 0, y: 0, z: 0 }, STRONG).solve());
    expect(p.legs.map((l) => l.kind)).toEqual(['drop', 'walk']);
    const runMps = cellPlanGraph(hole(5), X, { x: 0, y: 0, z: 5 }, Y, { x: 0, y: 0, z: 0 }, { stats }).runMps;
    expect(p.legs[0].costS).toBeCloseTo(walkCost(3, runMps) + dropCost({ stepOffS: DROP_STEP_OFF_S, heightM: 5, pMiss: 0, damage: dropDamage(5), maxHealth: 100 }), 9);
    expect(p.legs[0].to).toEqual({ x: 0, y: 0, z: 0 });
    contiguous(p.legs);
    expect(dropDamage(40)).toBeGreaterThan(25);
    expect(planOver(hole(40), X, { x: -3, y: 0, z: 40 }, Y, { x: 0, y: 0, z: 0 }, STRONG).solve()).toEqual({ status: 'none' });
  });

  it('a leap across an air cell ends LEAP_LAND_M past the far lip (F3), the next leg starts there, and a weak jumper has no edge', () => {
    // A (X) | air cell (Y) | B (Z): wall doorways at x = 0 and x = 4, a 4 m gap.
    const cg = cellGraph(
      [doorPair(X, Y, { at: { x: 0, y: 0, z: 1.5 }, normal: { x: 1, y: 0, z: 0 }, bottom: 0, height: 3 }), doorPair(Y, Z, { at: { x: 4, y: 0, z: 1.5 }, normal: { x: 1, y: 0, z: 0 }, bottom: 0, height: 3 })],
      { airCells: new Set([Y]) });
    const o = { jumpAcross: 6 };
    const p = okPlan(planOver(cg, X, { x: -2, y: 0, z: 0 }, Z, { x: 7, y: 0, z: 0 }, STRONG, o).solve());
    expect(p.legs.map((l) => l.kind)).toEqual(['walk', 'leap', 'walk']);
    expect(p.legs[1].from).toEqual({ x: 0, y: 0, z: 0 });
    expect(p.legs[1].to.x).toBeCloseTo(4 + LEAP_LAND_M, 9);
    expect(p.legs[1].to.y).toBeCloseTo(0, 9);
    contiguous(p.legs);
    expect(planOver(cg, X, { x: -2, y: 0, z: 0 }, Z, { x: 7, y: 0, z: 0 }, WEAK, o).solve()).toEqual({ status: 'none' });
    expect(planOver(cg, X, { x: -2, y: 0, z: 0 }, Z, { x: 7, y: 0, z: 0 }, STRONG, {}).solve()).toEqual({ status: 'none' }); // no jumpAcross: no leaps
  });
});


const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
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
    const pl = new RoutePlanner(cellPlanGraph(g, fc, from, tc, to, { stats: { jump: stats, maxHealth: 100 } }), { verify, memory });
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
      expect(memory.keys().some((k) => k.startsWith('into:'))).toBe(true);
      // A refused walk refuses every approach to the doorway at once: one refusal, one re-run, however many ways lead in.
      expect(memory.keys().every((k) => k.startsWith('into:'))).toBe(true);
      expect(memory.size).toBe(1);
      expect(pl.searches).toBe(2);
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

  it('a locked doorway keyed by cellPath.doorKey is no way on the real graph either, and unlocked it is a door leg', () => {
    const [lo, hi] = LEDGES[0];
    const from = cellStandPoint(g, lo)!, to = cellStandPoint(g, hi)!;
    const doorGuidAt = (_p: unknown, key: string): number | undefined => (key === doorKey(lo, hi) ? 99 : undefined);
    const mk = (lockedDoors?: ReadonlySet<string>) => new RoutePlanner(cellPlanGraph(g, lo, from, hi, to, { stats: { jump: STRONG, maxHealth: 100 }, doorGuidAt }), { lockedDoors });
    expect(mk(new Set([doorKey(lo, hi)])).solve()).toEqual({ status: 'none' });
    expect(okPlan(mk().solve()).legs[0]).toMatchObject({ kind: 'door', doorGuid: 99 });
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
      const pl = new RoutePlanner(cellPlanGraph(g, fc, from, tc, to, { stats: { jump: STRONG, maxHealth: 100 } }), {});
      let t = 0, out: PlanOutcome | null = null;
      for (let i = 0; i < 5000 && !out; i++) out = pl.step(2, () => (t += 0.25));
      expect(out).toEqual(r);
    }
    expect(planned).toBeGreaterThan(3);
    expect(none).toBeGreaterThan(0); // the landblock's separate parts are proven apart, not timed out
  });
});
