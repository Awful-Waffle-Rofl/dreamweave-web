/**
 * AgentApi.walkTo writes its own working into WalkOpts.progress for a caller's giveUp (the auto-travel host's progress watch,
 * travelHost.ts noProgress): the search tiers it has started and the doorway route still ahead. The same world as
 * verify-agent-walk-ladder.ts: a wall with a gap far to the east, the pedestal's plinth standing in the doorway the cell route offers, so the
 * walk climbs its ladder (the box, wider, jumps and drops, wide) while the route ahead is the doorway.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type WalkProgress } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const PEDESTAL = 0x7a9b4044;
const STATUE = 0x8000a001;

async function walkToStatue(withProgress: boolean, reruns?: number): Promise<{ ok: boolean; progress: WalkProgress; routeSeen: number[]; tierSeen: number[]; lines: string[] }> {
  const host = new FakeHost();
  const api = new AgentApi(host);
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
  const progress: WalkProgress = { tierStarts: 0, routeLeftM: null, routeEpoch: 0 };
  const routeSeen: number[] = [];
  const tierSeen: number[] = [];
  const before = AgentApi.LEG_LADDER_RERUNS;
  if (reruns !== undefined) AgentApi.LEG_LADDER_RERUNS = reruns;
  try {
    host.floors = () => [94];
    host.me.x = 80; host.me.y = 20; host.me.z = 94;
    host.wall = (x, y) => (Math.abs(y - 40) < 0.4 && x > 40 && x < 120 && !(x > 110 && x < 113)) || Math.hypot(x - 80, y - 41) < 1.2;
    const door = host.add({ guid: PEDESTAL, name: 'Pedestal Weak Spot', objectDescFlags: 0x1000, physicsState: 0, x: 80, y: 39.3 });
    host.add({ guid: STATUE, name: 'Bronze Statue of a Drudge', itemType: 0x10, cell: 0xa9b40176, x: 80, y: 60 });
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, o?: { closed?: unknown[] }) =>
      (o?.closed?.length ? null : [{ x: 80, y: 40.5, z: 94 }, to])) as typeof host.route;
    const use = host.use;
    host.use = (g: number) => { if (g === PEDESTAL) door.physicsState = 0x4; return use(g); };
    let done: { ok: boolean } | null = null;
    const giveUp = (): string | null => { if (progress.routeLeftM !== null) routeSeen.push(progress.routeLeftM); tierSeen.push(progress.tierStarts); return null; };
    const p = api.walkTo('Bronze Statue of a Drudge', { within: 1.5, timeoutMs: 600_000, giveUp, ...(withProgress ? { progress } : {}) }).then((r) => { done = r; return r; });
    for (let i = 0; i < 6000 && !done; i++) { run(api, host, 100); await Promise.resolve(); }
    const r = await Promise.race([p, Promise.resolve(null)]);
    return { ok: !!r?.ok, progress, routeSeen, tierSeen, lines };
  } finally {
    AgentApi.LEG_LADDER_RERUNS = before;
    vi.restoreAllMocks();
  }
}

describe('walkTo fills WalkOpts.progress for the caller\'s giveUp', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('counts the search tiers it starts beyond the first, and reports the doorway route still ahead', async () => {
    const r = await walkToStatue(true);
    expect(r.ok).toBe(true);
    // The trace says the tiers were climbed; the counter says the same (searching wider = tier 1 started).
    const climbed = r.lines.filter((l) => /searching wider|searching wide straight/.test(l)).length;
    expect(climbed).toBeGreaterThanOrEqual(1);
    expect(r.progress.tierStarts).toBeGreaterThanOrEqual(climbed);
    expect(r.tierSeen.at(-1)).toBe(r.progress.tierStarts);
    // Never goes down, and is seen growing while the walk ran.
    expect(r.tierSeen.every((v, i) => i === 0 || v >= r.tierSeen[i - 1]!)).toBe(true);
    // The route ahead was the doorway (20.5 m to it, 19.5 m on to the statue) while the walk was still before it.
    expect(r.routeSeen.length).toBeGreaterThan(0);
    expect(Math.max(...r.routeSeen)).toBeGreaterThan(30);
    expect(Math.max(...r.routeSeen)).toBeLessThan(60);
  });

  it('counts DISTINCT (aim, tier) starts: a ladder run again for the same aim is not counted twice; a replaced route bumps routeEpoch', async () => {
    // Old order: the doorway's whole ladder (the box, wider, jumps and drops) runs twice. Four tier starts beyond the first, two distinct.
    const old = await walkToStatue(true, Infinity);
    expect(old.ok).toBe(true);
    expect(old.lines.filter((l) => /walk search none/.test(l)).length).toBeGreaterThanOrEqual(6);
    expect(old.progress.tierStarts).toBe(2);
    // The door detour put another route in place of the first at least once.
    expect(old.progress.routeEpoch).toBeGreaterThanOrEqual(1);
  });

  it('without an object passed, nothing is written (the walk is as it was)', async () => {
    const r = await walkToStatue(false);
    expect(r.ok).toBe(true);
    expect(r.progress).toEqual({ tierStarts: 0, routeLeftM: null, routeEpoch: 0 });
  });
});
