/**
 * The walker's leap fallback (AgentApi.walkTo), Phase 3 fix F17, from the strict guide UnbiddenDoorHoltburg of 2026-12-18
 * (both attempts failed their `door` step, "stuck 18.8 m short", travel stuck 51 s):
 *   in the dungeon landblock 0x01E0 the doorway route leaps a 10.0 m gap over an open pit (LEAP_PENALTY_M 20 m made it
 *   cheaper than the 77 m way by the stairs and the lower hall); the take-off search for it found none after 19-25 points
 *   (one rung of the ladder, TIER_SEARCH_WALL_MS, ~6 s), the walker laid it again from a step aside (LEAP_REGRID, six
 *   tries of ~6 s), and the travel's 20 s no-progress rule ended the walk in the middle of them: the leap never remembered
 *   (noteLeapFailed), so the retry planned the same leap again.
 * Now (a) when a leap leg's take-off search finds none, the planner is asked for a way round with that leap left out; one
 * found is walked at once (the leap remembered), (b) none found keeps the regrid ladder and the jump, and (c) a walk ended
 * by its give-up in the middle of the ladder remembers the leap too.
 * The real AgentApi through the real collision and cell graph of the dungeon (tests/_harness/dungeonWalk.ts; the doorway
 * route is cellPath.findRouteViaOutside's), no mock of the planner. Skipped without the client DATs.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClientRunRate } from '@ac/shared';
import { AgentApi, type AgentHost } from '../packages/renderer/src/agent/AgentApi.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
type Nav = Awaited<ReturnType<typeof import('./_harness/dungeonNav.ts')['dungeonNav']>>;
const dats = (): { portal: ReturnType<typeof openDat>; cell: ReturnType<typeof openDat> } => ({ portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) });

/**
 * A DungeonHost whose take-off search finds none while `deadAir` is set: the search's flights (navAirStep) go straight up and
 * down, so no jump lands anywhere (the live search over the pit found none in 19-25 points; the offline collision of a
 * strong jumper finds one, so the failure is made, not hoped for). The body's own jump (the host's flight) is the client's.
 */
async function newHost(nav: Nav, landblock: number): Promise<InstanceType<(typeof import('./_harness/dungeonWalk.ts'))['DungeonHost']> & { deadAir: boolean; walled: boolean }> {
  const { DungeonHost } = await import('./_harness/dungeonWalk.ts');
  class DeadAirHost extends DungeonHost {
    deadAir = true;
    /** The search's probe meets walls all round: no search expands past its first point (the live ones stopped at 19-25). */
    walled = false;
    override get navProbe(): AgentHost['navProbe'] { return (from, to) => (this.walled ? { x: from.x, y: from.y, z: from.z } : nav.probe(from, to)); }
    override get navAirStep(): AgentHost['navAirStep'] { return (f, dx, dy) => (this.deadAir ? nav.kit.airStep(f, 0, 0) : nav.kit.airStep(f, dx, dy)); }
  }
  const host = new DeadAirHost(nav, dats(), landblock, { rooms: true });
  host.me.health = { current: 175, max: 175 };
  return host;
}

describe.skipIf(!haveDat)('the walker\'s leap fallback', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  describe('(a) Holtburg\'s dungeon 0x01E0: a 10 m leap over a pit, a 77 m way on foot', () => {
    const LB = 0x01e00000;
    const C = (n: number): number => (LB | n) >>> 0;
    let nav: Nav;
    beforeAll(async () => {
      const { dungeonNav } = await import('./_harness/dungeonNav.ts');
      nav = await dungeonNav(LB, { statics: true, jumpSkill: 191, runRate: getClientRunRate(0.5, 179) });
    }, 120_000);

    it('a take-off search that finds none walks round at once (the leap remembered once), and no search is laid again', async () => {
      const host = await newHost(nav, LB);
      try {
        // The take-off search is boxed in (walled) until the walk has set off round; then the body's own walls are the client's.
        host.walled = true;
        let roundAt = 0;
        const r = await host.run(C(0x121), { x: 13, y: -27, z: 6 }, (api: AgentApi) => api.walkTo('0x01E0011F', { timeoutMs: 180_000 }), {
          maxMs: 240_000,
          each: () => { if (!roundAt && host.traces.some((l) => /walking round/.test(l))) { roundAt = host.t; host.walled = false; } },
        });
        const trace = host.traces.join('\n');
        expect(trace, `${r.message}\n${trace}`).toMatch(/walk leg jumps a 10\.0 m gap/);
        const round = /walk: no take-off found for the 10\.0 m leap; walking round \((\d+) m, (\d+) doorway\(s\)\)/.exec(trace);
        expect(round, trace).not.toBeNull();
        // The way on foot by the stairs and the lower hall: about 77 m (15 points) from the pit's far side, ~74 m from here.
        expect(Number(round![1]), trace).toBeGreaterThan(60);
        expect(Number(round![1]), trace).toBeLessThan(90);
        expect(Number(round![2]), trace).toBeLessThanOrEqual(16);
        expect(trace.match(/remembering the 10\.0 m leap/g)?.length, trace).toBe(1);
        expect(trace, trace).not.toMatch(/laying it again/);
        // The walk round was begun at once, well inside the 20 s the travel's no-progress rule allows.
        expect(roundAt, trace).toBeGreaterThan(0);
        expect(roundAt, trace).toBeLessThan(10_000);
        expect(r.ok, `${r.message}\n${trace}`).toBe(true);
        expect(host.me.cell).toBe(C(0x11f));
      } finally { host.dispose(); }
    }, 300_000);
  });

  describe('(b, c) Mountain Keep 0x01D2: the 7.1 m leap is the only way', () => {
    const LB = 0x01d20000;
    const C = (n: number): number => (LB | n) >>> 0;
    let nav: Nav;
    beforeAll(async () => {
      const { dungeonNav } = await import('./_harness/dungeonNav.ts');
      nav = await dungeonNav(LB, { statics: true, jumpSkill: 191, runRate: getClientRunRate(0.5, 179) });
    }, 120_000);

    it('(b) no way round: the take-off search is laid again as before, and the leap is jumped once a search finds the take-off', async () => {
      const host = await newHost(nav, LB);
      try {
        // The first two searches find none (the grid's points miss the take-off); the third, laid from a step aside, finds it.
        const r = await host.run(C(0x2a2), { x: 86, y: -46.1, z: 0 }, (api: AgentApi) => api.walkTo('0x01D202B3', { timeoutMs: 120_000 }), {
          maxMs: 120_000,
          each: () => { if (host.traces.filter((l) => /laying it again/.test(l)).length >= 2) host.deadAir = false; },
        });
        const trace = host.traces.join('\n');
        expect(r.ok, `${r.message}\n${trace}`).toBe(true);
        expect(host.me.cell).toBe(C(0x2b3));
        expect(trace, trace).toMatch(/walk: no take-off on that search's grid; laying it again from/);
        expect(trace, trace).not.toMatch(/walking round|remembering the 7\.1 m leap/);
        expect(host.launches.length, trace).toBeGreaterThan(0);
      } finally { host.dispose(); }
    }, 240_000);

    it('(c) a walk ended by its give-up while the take-off search is being laid again remembers the leap', async () => {
      const host = await newHost(nav, LB);
      try {
        // The travel's no-progress rule: ends the walk the moment the first search has been laid again, before its jump.
        const r = await host.run(C(0x2a2), { x: 86, y: -46.1, z: 0 }, (api: AgentApi) => api.walkTo('0x01D202B3', {
          timeoutMs: 120_000,
          giveUp: () => (host.traces.some((l) => /laying it again/.test(l)) ? 'no nearer the goal in 20 s (test)' : null),
        }), { maxMs: 120_000 });
        const trace = host.traces.join('\n');
        expect(r.ok, trace).toBe(false);
        expect(r.message, trace).toMatch(/no nearer the goal in 20 s \(test\)/);
        expect(trace.match(/remembering the 7\.1 m leap/g)?.length, trace).toBe(1);
        expect(trace, trace).toMatch(/\(no take-off found\)/);
        expect(host.launches.length).toBe(0);
      } finally { host.dispose(); }
    }, 240_000);
  });
});
