/**
 * AGENT.leap-advances-route on the two dungeons whose 7.1 m leap the walker could not take live (2026-12-22): Facility
 * Hub's Hunter's Leap (0x01C6) and Trothyr's Rest (0x01FD), with that character's jump (Jump 15230, run rate 3.71). The
 * real walkTo over the real collision and cell graph (tests/_harness/dungeonWalk.ts). Skipped without the client DATs.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentApi, AgentHost } from '../packages/renderer/src/agent/AgentApi.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
type Nav = Awaited<ReturnType<typeof import('./_harness/dungeonNav.ts')['dungeonNav']>>;
const dats = (): { portal: ReturnType<typeof openDat>; cell: ReturnType<typeof openDat> } => ({ portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) });

async function navFor(landblock: number): Promise<Nav> {
  const { dungeonNav } = await import('./_harness/dungeonNav.ts');
  return dungeonNav(landblock, { statics: true, jumpSkill: 15230, runRate: 3.71, bodySpeed: 4 * 3.71 });
}

/** A DungeonHost whose jump can be made feeble once a take-off has been planned. */
async function newHost(nav: Nav, landblock: number) {
  const { DungeonHost } = await import('./_harness/dungeonWalk.ts');
  class FeebleHost extends DungeonHost {
    feeble = false;
    override get jumpLaunch(): AgentHost['jumpLaunch'] { return this.feeble ? () => ({ forward: 0.1, up: 0.5, chargeSeconds: 1 }) : super.jumpLaunch; }
  }
  const host = new FeebleHost(nav, dats(), landblock, { rooms: true });
  host.me.health = { current: 36_000, max: 36_000 };
  return host;
}

describe.skipIf(!haveDat)('a route leap that flies past its aim', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  let hunter: Nav, rest: Nav;
  beforeAll(async () => { hunter = await navFor(0x01c60000); rest = await navFor(0x01fd0000); }, 180_000);

  it('Hunter\'s Leap: jumps, goes on from where it landed, and does not walk back to the far lip', async () => {
    const host = await newHost(hunter, 0x01c60000);
    try {
      // From where the live searches stood, to a doorway of the route a little past the far side.
      host.add({ guid: 0x7f000001, cell: 0x01c601d3, x: 90, y: -25, z: 0, name: 'Goal', itemType: 0 });
      const r = await host.run(0x01c601c3, { x: 82.2, y: -13.3, z: 0 }, (a: AgentApi) => a.walkTo(0x7f000001, { within: 2, timeoutMs: 120_000 }), { maxMs: 150_000 });
      const trace = host.traces.join('\n');
      expect(trace, `${r.message}\n${trace}`).toMatch(/walk leg jumps a 7\.1 m gap/);
      expect(trace).toMatch(/walk: the leap took the route on; [1-9]\d* point\(s\) of it flown past/);
      expect(trace).not.toMatch(/landed off the plan|no take-off found/);
      expect(r.ok, `${r.message}\n${trace}`).toBe(true);
    } finally { host.dispose(); }
  }, 240_000);

  it('Trothyr\'s Rest: both leaps on the way to the item', async () => {
    const host = await newHost(rest, 0x01fd0000);
    try {
      host.add({ guid: 0x7f000001, cell: 0x01fd0107, x: 60, y: -110, z: -18, name: 'Goal', itemType: 0 });
      const r = await host.run(0x01fd017f, { x: 68.6, y: -80.2, z: -6 }, (a: AgentApi) => a.walkTo(0x7f000001, { within: 2, timeoutMs: 180_000 }), { maxMs: 210_000 });
      const trace = host.traces.join('\n');
      expect(r.ok, `${r.message}\n${trace}`).toBe(true);
      expect(trace.match(/walk: the leap took the route on/g), trace).toHaveLength(2);
      expect(host.me.z).toBeLessThan(-17);
      expect(trace).not.toMatch(/landed off the plan/);
    } finally { host.dispose(); }
  }, 300_000);

  it('a leap that no longer holds from where the body stands is not jumped', async () => {
    const host = await newHost(rest, 0x01fd0000);
    try {
      host.add({ guid: 0x7f000001, cell: 0x01fd0107, x: 60, y: -110, z: -18, name: 'Goal', itemType: 0 });
      await host.run(0x01fd017f, { x: 68.6, y: -80.2, z: -6 }, (a: AgentApi) => a.walkTo(0x7f000001, { within: 2, timeoutMs: 40_000 }), {
        maxMs: 60_000,
        each: () => { if (host.traces.some((l) => /walk search found .*jump to/.test(l))) host.feeble = true; },
      });
      const trace = host.traces.join('\n');
      expect(trace).toMatch(/does not hold from where you stand; not jumping, searching again/);
      expect(host.launches, trace).toHaveLength(0);
    } finally { host.dispose(); }
  }, 240_000);
});
