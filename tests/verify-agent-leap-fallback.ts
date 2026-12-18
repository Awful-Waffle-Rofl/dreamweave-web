/**
 * The walker's leap fallback (AgentApi.walkTo), Phase 3 fix F17, from the strict guide UnbiddenDoorHoltburg of 2026-12-18
 * (both attempts failed their `door` step, "stuck 18.8 m short", travel stuck 51 s):
 *   in the dungeon landblock 0x01E0 the doorway route leaps a 10.0 m gap over an open pit (LEAP_PENALTY_M 20 m made it
 *   cheaper than the 77 m way by the stairs and the lower hall); the take-off search for it found none after 19-25 points
 *   (one rung of the ladder, TIER_SEARCH_WALL_MS, ~6 s), the walker laid it again from a step aside (LEAP_REGRID, six
 *   tries of ~6 s), and the travel's 20 s no-progress rule ended the walk in the middle of them: the leap never remembered
 *   (noteLeapFailed), so the retry planned the same leap again.
 * Now (a) when a leap leg's take-off search finds none, the planner is asked for a way round with that leap left out; one
 * found (and not far longer than the leap's own route) is walked at once, the leap remembered, (b) none found keeps the
 * regrid ladder and the jump, (c) a walk ended by its give-up in the middle of the ladder remembers the leap too, but not one
 * whose take-off was found, and the retry then routes round it.
 * The real AgentApi through the real collision and cell graph of the dungeon (tests/_harness/dungeonWalk.ts; the doorway
 * route is cellPath.findRouteViaOutside's), no mock of the planner. Skipped without the client DATs.
 *
 * The offline collision of a strong jumper finds a take-off, or the way on foot, where the live search did not, so the live
 * failure is made: the search's flights go straight up and down (`deadAir`), and on 0x01E0 its probe is boxed in (`boxed`:
 * nothing beyond a few metres of the start) and runs the search's clock on per call, so a search spans frames and its rung is cut at
 * TIER_SEARCH_WALL_MS as the live ones were, with the regrid spots (a step aside) still open. A none that cost no fake time
 * would let the ladder pass unseen at zero time, so test (a) pins the TIME the walk round begins, not a trace line alone.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClientRunRate } from '@ac/shared';
import { AgentApi, type AgentHost } from '../packages/renderer/src/agent/AgentApi.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
type Nav = Awaited<ReturnType<typeof import('./_harness/dungeonNav.ts')['dungeonNav']>>;
const dats = (): { portal: ReturnType<typeof openDat>; cell: ReturnType<typeof openDat> } => ({ portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) });

interface Priv {
  leapsFailed: Array<{ ttl?: number; at: number; lb: number }>;
  leapsMade: Array<{ lb: number; from: { x: number; y: number; z: number }; to: { x: number; y: number; z: number }; at: number }>;
  lastNoRoute: unknown;
  failedLeapsIn(lb: number): unknown[];
}
const priv = (api: AgentApi): Priv => api as unknown as Priv;

/**
 * A DungeonHost whose take-off search finds none while `deadAir` is set (the search's flights, navAirStep, go straight up and
 * down), and, with `boxed`, whose probe reaches only `r` metres round the point of its first call and advances the fake clock
 * `costMs` per call. The body's own jump (the host's flight) and walls are the client's.
 */
async function newHost(nav: Nav, landblock: number): Promise<InstanceType<(typeof import('./_harness/dungeonWalk.ts'))['DungeonHost']> & { deadAir: boolean; boxed: { r: number; costMs: number } | null }> {
  const { DungeonHost } = await import('./_harness/dungeonWalk.ts');
  class DeadAirHost extends DungeonHost {
    deadAir = true;
    boxed: { r: number; costMs: number } | null = null;
    private boxAt: { x: number; y: number } | null = null;
    private probeCalls = 0;
    override get navAirStep(): AgentHost['navAirStep'] { return (f, dx, dy) => (this.deadAir ? nav.kit.airStep(f, 0, 0) : nav.kit.airStep(f, dx, dy)); }
    override get navProbe(): AgentHost['navProbe'] {
      return (from, to) => {
        if (this.boxed) {
          this.boxAt ??= { x: from.x, y: from.y };
          // The search's own clock (performance.now, faked with the timers) runs on: its frame's budget ends after a few probes,
          // so the search spans frames, as a live one that expands 3 points a second does.
          vi.advanceTimersByTime(this.boxed.costMs);
          if (++this.probeCalls > 400_000) throw new Error('runaway probe loop in the test host');
          if (Math.hypot(to.x - this.boxAt.x, to.y - this.boxAt.y) > this.boxed.r) return { x: from.x, y: from.y, z: from.z };
        } else this.boxAt = null;
        return nav.probe(from, to);
      };
    }
  }
  const host = new DeadAirHost(nav, dats(), landblock, { rooms: true });
  host.me.health = { current: 175, max: 175 };
  return host;
}

/** travelHost's noProgress() as the walk sees it: no 3 D straight-line gain of 1.5 m toward the goal in 20 s. */
function noProgress(host: { t: number; me: { x: number; y: number; z: number } }, goal: { x: number; y: number; z: number }): () => string | null {
  let best = Infinity, bestAt = host.t;
  return () => {
    const d = Math.hypot(host.me.x - goal.x, host.me.y - goal.y, host.me.z - goal.z);
    if (d < best - 1.5) { best = d; bestAt = host.t; }
    return host.t - bestAt >= 20_000 ? 'no nearer the goal in 20 s (window 20 s; stuck)' : null;
  };
}

describe.skipIf(!haveDat)('the walker\'s leap fallback', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  describe('Holtburg\'s dungeon 0x01E0: a 10 m leap over a pit, a 77 m way on foot', () => {
    const LB = 0x01e00000;
    const C = (n: number): number => (LB | n) >>> 0;
    const START = { x: 13, y: -27, z: 6 };
    const GOAL = { x: 5.6, y: -9.8, z: 6.01 };
    let nav: Nav;
    beforeAll(async () => {
      const { dungeonNav } = await import('./_harness/dungeonNav.ts');
      nav = await dungeonNav(LB, { statics: true, jumpSkill: 191, runRate: getClientRunRate(0.5, 179) });
    }, 120_000);

    it('(a) a take-off search that finds none walks round within one rung\'s wall, before any search is laid again; the leap stays out for the short time', async () => {
      const host = await newHost(nav, LB);
      let api!: AgentApi;
      try {
        host.boxed = { r: 14, costMs: 1 };
        let roundAt = 0;
        const r = await host.run(C(0x121), START, (a: AgentApi) => { api = a; return a.walkTo('0x01E0011F', { timeoutMs: 180_000 }); }, {
          maxMs: 240_000,
          each: () => { if (!roundAt && host.traces.some((l) => /walking round/.test(l))) { roundAt = host.t; host.boxed = null; } },
        });
        const trace = host.traces.join('\n');
        expect(trace, `${r.message}\n${trace}`).toMatch(/walk leg jumps a 10\.0 m gap/);
        const round = /walk: no take-off found for the 10\.0 m leap; walking round \((\d+) m, (\d+) doorway\(s\)\)/.exec(trace);
        expect(round, trace).not.toBeNull();
        // The way on foot by the stairs and the lower hall: about 77 m (15 points) from the pit's far side, ~74 m from here.
        expect(Number(round![1]), trace).toBeGreaterThan(60);
        expect(Number(round![1]), trace).toBeLessThan(90);
        expect(Number(round![2]), trace).toBeLessThanOrEqual(16);
        // The search stood its rung (cut at the wall, as the live ones were), and the walk round begins at once after it: in
        // the live walk each laid-again search stood another 6 s and the host's 20 s rule ended the walk in the middle.
        expect(trace, trace).toMatch(/walk search stopped after \d+ s standing still \(the most one rung of the ladder stands\)/);
        expect(roundAt, trace).toBeGreaterThan(0);
        expect(roundAt, trace).toBeLessThanOrEqual(AgentApi.TIER_SEARCH_WALL_MS + 1000);
        expect(trace, trace).not.toMatch(/laying it again/);
        expect(trace.match(/remembering the 10\.0 m leap/g)?.length, trace).toBe(1);
        expect(r.ok, `${r.message}\n${trace}`).toBe(true);
        expect(host.me.cell).toBe(C(0x11f));
        // A none cut at its rung's wall is not a whole search's verdict: the leap stays out for LEAP_FAILED_CAPPED_MS, not 30 min.
        expect(priv(api).leapsFailed.map((l) => l.ttl)).toEqual([AgentApi.LEAP_FAILED_CAPPED_MS]);
        expect(trace).toMatch(/later routes leave it out for 5 min/);
        host.t += AgentApi.LEAP_FAILED_CAPPED_MS + 1000;
        expect(priv(api).failedLeapsIn(LB)).toEqual([]);
      } finally { host.dispose(); }
    }, 300_000);

    it('(a2) a way round far longer than the leap route keeps the ladder; a walk the host\'s no-progress rule ends in it remembers the leap, and the retry routes round it', async () => {
      const host = await newHost(nav, LB);
      const factor = AgentApi.LEAP_ROUND_FACTOR, extra = AgentApi.LEAP_ROUND_EXTRA_M;
      const statics = AgentApi as unknown as { LEAP_ROUND_FACTOR: number; LEAP_ROUND_EXTRA_M: number };
      let api!: AgentApi;
      try {
        // The way round (74 m) against the leap route (~20 m): over 1 x + 0 m, so taken only when the leap is given up.
        statics.LEAP_ROUND_FACTOR = 1; statics.LEAP_ROUND_EXTRA_M = 0;
        host.boxed = { r: 14, costMs: 1 };
        const r = await host.run(C(0x121), START, (a: AgentApi) => { api = a; return a.walkTo('0x01E0011F', { timeoutMs: 180_000, giveUp: noProgress(host, GOAL) }); }, { maxMs: 240_000 });
        const first = host.traces.join('\n');
        expect(first, first).toMatch(/walk: no take-off found for the 10\.0 m leap; the way round is \d+ m against \d+ m by the leap, so the take-off search is laid again first/);
        expect(first, first).toMatch(/laying it again/);
        expect(first, first).not.toMatch(/walking round/);
        expect(r.ok, first).toBe(false);
        expect(r.message, first).toMatch(/no nearer the goal in 20 s/);
        expect(first.match(/remembering the 10\.0 m leap/g)?.length, first).toBe(1);
        // The retry, from the same host and page agent: the leap is out of its route, so it never plans the jump.
        statics.LEAP_ROUND_FACTOR = factor; statics.LEAP_ROUND_EXTRA_M = extra;
        host.boxed = null;
        const mark = host.traces.length;
        const r2 = await host.run(host.me.cell, { x: host.me.x, y: host.me.y, z: host.me.z }, (a: AgentApi) => a.walkTo('0x01E0011F', { timeoutMs: 180_000 }), { maxMs: 240_000, sameApi: true });
        const second = host.traces.slice(mark).join('\n');
        expect(second, second).not.toMatch(/jumps a 10\.0 m gap/);
        expect(r2.ok, `${r2.message}\n${second}`).toBe(true);
        expect(host.me.cell).toBe(C(0x11f));
        expect(priv(api).leapsFailed.length).toBe(1);
      } finally { statics.LEAP_ROUND_FACTOR = factor; statics.LEAP_ROUND_EXTRA_M = extra; host.dispose(); }
    }, 300_000);

    it('(a3) a leap made before is not left out by a search that finds no take-off: the ladder runs, the walk does not go round', async () => {
      const host = await newHost(nav, LB);
      let api!: AgentApi;
      try {
        host.boxed = { r: 14, costMs: 1 };
        const r = await host.run(C(0x121), START, (a: AgentApi) => {
          api = a;
          // The jump made from the far side of the pit's take-off earlier this session (global metres: 0x01E0 is at 192, 43008).
          // (The landing's height is the leap step's feet, 6 m, or its floor point, 9 m: the match takes either.)
          for (const z of [6, 9]) priv(a).leapsMade.push({ lb: LB, from: { x: 205, y: 42982, z: 6 }, to: { x: 202, y: 42994.5, z }, at: host.t });
          return a.walkTo('0x01E0011F', { timeoutMs: 180_000, giveUp: noProgress(host, GOAL) });
        }, { maxMs: 240_000 });
        const trace = host.traces.join('\n');
        expect(trace, trace).toMatch(/walk: no take-off found for the 10\.0 m leap to .* this time, but you made it \d+ min ago from .*: not left out/);
        expect(trace, trace).toMatch(/laying it again/);
        expect(trace, trace).not.toMatch(/walking round|remembering the 10\.0 m leap/);
        expect(r.ok, trace).toBe(false);
        expect(priv(api).leapsFailed).toEqual([]);
      } finally { host.dispose(); }
    }, 300_000);
  });

  describe('Mountain Keep 0x01D2: the 7.1 m leap is the only way', () => {
    const LB = 0x01d20000;
    const C = (n: number): number => (LB | n) >>> 0;
    let nav: Nav;
    beforeAll(async () => {
      const { dungeonNav } = await import('./_harness/dungeonNav.ts');
      nav = await dungeonNav(LB, { statics: true, jumpSkill: 191, runRate: getClientRunRate(0.5, 179) });
    }, 120_000);
    const START = { x: 86, y: -46.1, z: 0 };

    it('(b) no way round: the take-off search is laid again as before, the leap jumped once a search finds the take-off; the speculative plan leaves lastNoRoute alone', async () => {
      const host = await newHost(nav, LB);
      try {
        let noRouteAtLaying: unknown = 'unread';
        // The first two searches find none (the grid's points miss the take-off); the third, laid from a step aside, finds it.
        const r = await host.run(C(0x2a2), START, (api: AgentApi) => api.walkTo('0x01D202B3', { timeoutMs: 120_000 }), {
          maxMs: 120_000,
          each: (api: AgentApi) => {
            const n = host.traces.filter((l) => /laying it again/.test(l)).length;
            if (n >= 1 && noRouteAtLaying === 'unread') noRouteAtLaying = priv(api).lastNoRoute;
            if (n >= 2) host.deadAir = false;
          },
        });
        const trace = host.traces.join('\n');
        expect(r.ok, `${r.message}\n${trace}`).toBe(true);
        expect(host.me.cell).toBe(C(0x2b3));
        expect(trace, trace).toMatch(/walk: no take-off on that search's grid; laying it again from/);
        expect(trace, trace).not.toMatch(/walking round|remembering the 7\.1 m leap/);
        expect(host.launches.length, trace).toBeGreaterThan(0);
        // The walk's own route had a way: the plan with the leap left out, which had none, is not what the walk's later answers read.
        expect(noRouteAtLaying).toBeNull();
      } finally { host.dispose(); }
    }, 240_000);

    it('(c) a walk ended by its give-up while the take-off search is being laid again remembers the leap (for the short time: a give-up is not a whole search verdict)', async () => {
      const host = await newHost(nav, LB);
      try {
        let api!: AgentApi;
        // The travel's no-progress rule: ends the walk the moment the first search has been laid again, before its jump.
        const r = await host.run(C(0x2a2), START, (a: AgentApi) => { api = a; return a.walkTo('0x01D202B3', {
          timeoutMs: 120_000,
          giveUp: () => (host.traces.some((l) => /laying it again/.test(l)) ? 'no nearer the goal in 20 s (test)' : null),
        }); }, { maxMs: 120_000 });
        const trace = host.traces.join('\n');
        expect(r.ok, trace).toBe(false);
        expect(r.message, trace).toMatch(/no nearer the goal in 20 s \(test\)/);
        expect(trace.match(/remembering the 7\.1 m leap/g)?.length, trace).toBe(1);
        expect(trace, trace).toMatch(/\(no take-off found\)/);
        expect(host.launches.length).toBe(0);
        expect(priv(api).leapsFailed.map((l) => l.ttl)).toEqual([AgentApi.LEAP_FAILED_CAPPED_MS]);
        expect(trace).toMatch(/later routes leave it out for 5 min/);
      } finally { host.dispose(); }
    }, 240_000);

    it('(c2) a walk ended by its give-up after a later search FOUND the take-off, before the jump, does not remember the leap', async () => {
      const host = await newHost(nav, LB);
      try {
        let api!: AgentApi;
        const r = await host.run(C(0x2a2), START, (a: AgentApi) => { api = a; return a.walkTo('0x01D202B3', {
          timeoutMs: 120_000,
          // A cancel or a stall at the moment the third search has found its take-off and the body is walking to it.
          giveUp: () => {
            const lay = host.traces.map((l, i) => (/laying it again/.test(l) ? i : -1)).filter((i) => i >= 0);
            if (lay.length < 2) return null;
            return host.traces.slice(lay[lay.length - 1]).some((l) => /walk search found/.test(l)) ? 'the route moved on (test)' : null;
          },
        }); }, {
          maxMs: 120_000,
          each: () => { if (host.traces.filter((l) => /laying it again/.test(l)).length >= 2) host.deadAir = false; },
        });
        const trace = host.traces.join('\n');
        expect(r.ok, trace).toBe(false);
        expect(r.message, trace).toMatch(/the route moved on \(test\)/);
        expect(host.launches.length, trace).toBe(0);
        expect(trace, trace).not.toMatch(/remembering the 7\.1 m leap/);
        expect(priv(api).leapsFailed).toEqual([]);
      } finally { host.dispose(); }
    }, 240_000);
  });
});
