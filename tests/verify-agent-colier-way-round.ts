/**
 * The long way round through the real Colier Mine (0x01AE) to the chest in 0x01AE0233, in ONE walk (FacilityHubColier, 2026-12-22). The walk starts
 * where the live walker stood in front of Door #701ae092 (320.5, 33359.3, z 12), on its way from the chest in 0x01AE0273. The way it takes ends at the
 * doorway (332.0, 33376.3), shut by Door #701ae037 (opened by no hand); the way round goes back over ground the walk stood on before it knew, and
 * passes two locked doors a carried key opens. The lever door #701ae06f stands open throughout.
 *
 * Real collision, drops and door leaves (DungeonHost); the doors' places are the world data's landblock_instance rows. Not in it: creatures. Only
 * Door #701ae037 is learned of when near, as a live client learns of objects; the other doors are known from the start.
 *
 * Slow real-dat file: in the milestone set (tools/gate-cache/sets.json).
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getClientRunRate } from '@ac/shared';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { createAgentTravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelHost.ts';
import { TravelController } from '../packages/renderer/src/dreamweave/autoplay/travelController.ts';
import { NavStepFlag, NavStepKind, type NavRouteMsg, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.ts';
import { USEABLE_NO } from '../packages/renderer/src/input/UseObject.ts';
import { NavStore } from './_harness/navMessageStore.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

/** guid, cell, x, y, z, quat w x y z, Setup, PhysicsState. */
type Row = [number, number, number, number, number, number, number, number, number, number, number];
const DOORS: Row[] = [
  [0x701ae008, 0x13d, 35.25, -80, -24, -0.7071, 0, 0, -0.7071, 0x200024f, 24],
  [0x701ae00e, 0x169, 80, -85.25, -24, -1, 0, 0, 0, 0x200024f, 8],
  [0x701ae010, 0x17a, 94.75, -70, -24, -0.7071, 0, 0, -0.7071, 0x200024f, 24],
  [0x701ae011, 0x17b, 90, -74.75, -24, 0, 0, 0, -1, 0x200024f, 8],
  [0x701ae014, 0x192, 105.25, -80, -24, -0.7071, 0, 0, -0.7071, 0x200024f, 8],
  [0x701ae01e, 0x1cd, 70, -54.75, -12, 0, 0, 0, -1, 0x200024f, 8],
  [0x701ae023, 0x1fc, 95.25, -20, -12, -0.7071, 0, 0, -0.7071, 0x200024f, 8],
  [0x701ae024, 0x1fd, 104.75, -20, -12, 0.7071, 0, 0, -0.7071, 0x200024f, 8],
  [0x701ae028, 0x200, 104.75, -30, -12, 0.7071, 0, 0, -0.7071, 0x200024f, 24],
  [0x701ae02c, 0x215, 110, -55.25, -12, 1, 0, 0, 0, 0x200024f, 24],
  [0x701ae02d, 0x218, 124.75, -20, -12, 0.7071, 0, 0, -0.7071, 0x200024f, 24],
  [0x701ae034, 0x235, 140, -4.75, -12, 0, 0, 0, -1, 0x200024f, 8],
  [0x701ae037, 0x23b, 139.998, -28.307, -12, -0.0015, 0, 0, -1, 0x200024f, 24],
  [0x701ae039, 0x24d, 140.011, -94.816, -12, 0, 0, 0, -1, 0x200024f, 24],
  [0x701ae03d, 0x272, 170, -55.25, -12, 1, 0, 0, 0, 0x200024f, 24],
  [0x701ae040, 0x275, 175.25, -30, -12, -0.7071, 0, 0, -0.7071, 0x200024f, 24],
  [0x701ae046, 0x297, 60, -105.25, -6, 1, 0, 0, 0, 0x200024f, 8],
  [0x701ae04e, 0x2b3, 80, -65.25, -6, -1, 0, 0, 0, 0x200024f, 24],
  [0x701ae04f, 0x2b4, 84.75, -70, -6, 0.7071, 0, 0, -0.7071, 0x200024f, 24],
  [0x701ae050, 0x2b7, 80, -84.75, -6, 0, 0, 0, 1, 0x200024f, 24],
  [0x701ae051, 0x2c5, 90, -55.25, -6, 1, 0, 0, 0, 0x200024f, 24],
  [0x701ae053, 0x2ce, 90, -94.75, -6, 0, 0, 0, -1, 0x200024f, 24],
  [0x701ae054, 0x2cf, 90, -85.25, -6, 1, 0, 0, 0, 0x200024f, 24],
  [0x701ae055, 0x2d9, 100, -85.25, -6, 1, 0, 0, 0, 0x200024f, 24],
  [0x701ae056, 0x2e3, 105.25, -70, -6, -0.7071, 0, 0, -0.7071, 0x200024f, 24],
  [0x701ae057, 0x2eb, 115.25, -50, -6, -0.7071, 0, 0, -0.7071, 0x200024f, 24],
  [0x701ae05c, 0x308, 64.75, -70, 0, 0.7071, 0, 0, -0.7071, 0x200024f, 24],
  [0x701ae05e, 0x311, 70, -55.25, 0, -0.0049, 0, 0, -1, 0x2000281, 24],
  [0x701ae05f, 0x312, 74.75, -60, 0, 0.7071, 0, 0, -0.7071, 0x200024f, 24],
  [0x701ae063, 0x329, 80.024, -84.581, 0.005, 0, 0, 0, -1, 0x20005f1, 24],
  [0x701ae067, 0x347, 114.75, -80, 0, 0.7071, 0, 0, -0.7071, 0x200024f, 24],
  [0x701ae06f, 0x369, 140.074, -91.858, 0, 1, 0, 0, 0, 0x200024f, 24],
  [0x701ae075, 0x377, 30, -74.75, 6, 0, 0, 0, -1, 0x200024f, 8],
  [0x701ae076, 0x383, 39.996, -94.093, 6, 1, 0, 0, 0, 0x2000281, 24],
  [0x701ae078, 0x386, 50.01, -54.85, 6, 0, 0, 0, -1, 0x2000281, 24],
  [0x701ae079, 0x387, 45.25, -60, 6, 0.7071, 0, 0, -0.7071, 0x2000281, 24],
  [0x701ae07a, 0x388, 49.996, -64.026, 6, 1, 0, 0, 0, 0x2000281, 24],
  [0x701ae07e, 0x38d, 45.25, -80, 6, -0.7071, 0, 0, -0.7071, 0x200024f, 8],
  [0x701ae07f, 0x38e, 54.75, -80, 6, 0.7071, 0, 0, -0.7071, 0x200024f, 8],
  [0x701ae081, 0x394, 59.95, -64.308, 6, 1, 0, 0, 0, 0x2000281, 24],
  [0x701ae084, 0x39c, 60, -85.25, 6, 1, 0, 0, 0, 0x200024f, 8],
  [0x701ae087, 0x39f, 74.755, -40, 6, 0.7071, 0, 0, -0.7071, 0x200024f, 8],
  [0x701ae088, 0x3a3, 69.983, -57.926, 6, 0, 0, 0, -1, 0x2000281, 24],
  [0x701ae08a, 0x3a4, 69.99, -65.15, 6, 1, 0, 0, 0, 0x2000281, 24],
  [0x701ae08c, 0x3b8, 90, -74.75, 6, -1, 0, 0, -0.0068, 0x200024f, 8],
  [0x701ae08d, 0x3b9, 85.25, -70, 6, -0.7071, 0, 0, -0.7071, 0x200024f, 8],
  [0x701ae08f, 0x3bd, 90, -85.25, 6, 1, 0, 0, 0, 0x200024f, 8],
  [0x701ae092, 0x3de, 130, -45.25, 12, -1, 0, 0, 0, 0x200024f, 8],
  [0x701ae093, 0x3df, 134.75, -50, 12, 0.7071, 0, 0, -0.7071, 0x200024f, 8],
];
const LB = 0x01ae0000;
const SHUT_BY_HAND_NEVER = 0x701ae037, LEVER_OPEN = 0x701ae06f, LOCKED = [0x701ae055, 0x701ae010];
const START = { cell: LB | 0x3dc, at: { x: 128.5, y: -48.7, z: 12 } };
const GOAL = { cell: LB | 0x233, x: 143.52, y: 3.31, z: -12 };
const ETHEREAL = 0x4;
const KNOWN_WITHIN_M = 8;
const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDat)('the real Colier Mine (0x01AE): the long way round is walked in one walk', () => {
  let nav: Awaited<ReturnType<typeof import('./_harness/dungeonNav.ts')['dungeonNav']>>;
  beforeAll(async () => {
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    nav = await dungeonNav(LB, { statics: true, jumpSkill: 200, runRate: getClientRunRate(0.5, 200) });
  }, 180_000);
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  async function mine(): Promise<import('./_harness/dungeonWalk.js').DungeonHost> {
    const { DungeonHost } = await import('./_harness/dungeonWalk.js');
    const dats = { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) };
    const fixtures = DOORS.map(([guid, cell, x, y, z, w, qx, qy, qz, setupId, phys]) => ({
      guid, wcid: 0, name: 'Door', cell: (LB | cell) >>> 0, x, y, z, quat: { w, x: qx, y: qy, z: qz }, setupId, itemType: 0x80,
      physicsState: guid === LEVER_OPEN ? phys | ETHEREAL : phys, locked: LOCKED.includes(guid), door: true,
    }));
    const host = new DungeonHost(nav, dats, LB, { rooms: true, fixtures, serverMoveTo: true });
    host.objs.get(SHUT_BY_HAND_NEVER)!.useability = USEABLE_NO;
    host.objs.get(LEVER_OPEN)!.useability = USEABLE_NO;
    host.inv.push({ guid: 0x90000001, name: 'The Baron\'s Key', where: 'pack', itemType: 0x4000 });
    const locked = (host as unknown as { locked: Set<number> }).locked;
    host.useWithTarget = (src: number, target: number) => {
      host.sent.push(`usewith ${src.toString(16)} ${target.toString(16)}`);
      if (locked.delete(target)) setTimeout(() => { (host as unknown as { api: AgentApi }).api.pushChat('The Door has been unlocked.'); }, 300);
      return true;
    };
    // As live, the client learns of the door that turns the route only when near it; its collision is there all along. Without this the first plan
    // already goes round it and the walk never meets the shut doorway.
    const seen = host.object(SHUT_BY_HAND_NEVER)!;
    let known = false;
    const near = (): boolean => (known ||= Math.hypot(host.me.x - seen.x, host.me.y - seen.y) <= KNOWN_WITHIN_M && Math.abs(host.me.z - seen.z) < 3);
    const object = host.object.bind(host), objects = host.objects.bind(host);
    host.object = (g) => (g === SHUT_BY_HAND_NEVER && !near() ? null : object(g));
    host.objects = () => new Map([...objects()].filter((o) => o.guid !== SHUT_BY_HAND_NEVER || near()).map((o) => [o.guid, o])).values();
    return host;
  }

  /** Metres the body covered, sampled each tick. */
  const meter = (host: { me: { x: number; y: number; z: number } }): { m: number; step: () => void } => {
    let last = { ...host.me };
    const out = { m: 0, step: () => { out.m += Math.hypot(host.me.x - last.x, host.me.y - last.y); last = { ...host.me }; } };
    return out;
  };
  const tail = (traces: string[]): string => traces.filter((l) => !/walk leg straight/.test(l)).slice(-60).join('\n');

  async function go(name: string, start: (api: AgentApi, host: import('./_harness/dungeonWalk.js').DungeonHost) => Promise<AgentResult>): Promise<void> {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const host = await mine();
    const run = meter(host);
    try {
      const t0 = host.t;
      const r = await host.run(START.cell, START.at, (api) => start(api, host), { maxMs: 900_000, each: () => run.step() });
      const d = Math.hypot(host.me.x - GOAL.x, host.me.y - GOAL.y);
      process.stdout.write(`COLIERWALK ${name}: ok=${r.ok} walked=${Math.round(run.m)}m time=${Math.round((host.t - t0) / 1000)}s goal=${d.toFixed(1)}m end=(${host.me.x.toFixed(1)}, ${host.me.y.toFixed(1)}, ${host.me.z.toFixed(1)}) ${r.message.split('\n')[0]!.slice(0, 260)}\n`);
      expect(r.ok, `${r.message}\n${tail(host.traces)}`).toBe(true);
      expect(d).toBeLessThan(5);
      expect(host.t - t0).toBeLessThan(600_000);
      expect(run.m).toBeGreaterThan(400);
      for (const door of LOCKED) expect(host.sent).toContain(`usewith 90000001 ${door.toString(16)}`);
      expect(host.sent).not.toContain(`use ${SHUT_BY_HAND_NEVER.toString(16)}`);
      expect(host.traces.some((l) => /no way into the doorway at \(33[0-9.]+, 3337[0-9.]+\)/.test(l)), tail(host.traces)).toBe(true);
    } finally {
      host.dispose();
    }
  }

  it('a plain walk_to', async () => {
    await go('walkTo', (api, host) => {
      host.add({ guid: 0x701ae032, name: 'Treasure Chest', itemType: 0x200, cell: GOAL.cell, x: GOAL.x, y: GOAL.y, z: GOAL.z });
      return api.walkTo(0x701ae032, { within: 2 });
    });
  }, 400_000);

});
