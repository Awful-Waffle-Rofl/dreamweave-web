/**
 * The doorway of dungeon 0x018B between 0x0192 and 0x0193 (2026-12-22, run 20261222200433-06c8fa): a tall sloped opening
 * over two flat floors, read as a floor hole because four statics beside it have flat tops 1.02 m up, so the walk aimed at
 * its middle 1.7 m in the air and stood 36 s searching before a wide search for the goal walked straight through it
 * (cellPath CellDoor.slanted). The rule itself is pinned without DATs in verify-cell-path-slanted.ts.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findRoute, findRouteViaOutside, loadCellGraph, slantFoot, type CellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import { dungeonNav, type DungeonNav } from './_harness/dungeonNav.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
const LB = 0x018b0000;
const C = (n: number): number => (LB | n) >>> 0;
const START = { x: 50, y: -15, z: 0 }, ITEM = { x: 67.62, y: -109.17, z: -17.98 }, ITEM_CELL = C(0x109);
const load = (lb: number): CellGraph => loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), lb);
const door = (g: CellGraph, a: number, b: number) => g.doors.get(a)!.find((d) => d.b === b)!;

describe.skipIf(!haveDat)('sloped openings in the real dungeons', () => {
  let g: CellGraph;
  beforeAll(() => { g = load(LB); });

  it('0x018B0192 to 0x018B0193 is slanted and the route out of the start room aims at floor height', () => {
    expect(door(g, C(0x192), C(0x193)).slanted).toBe(true);
    const route = findRouteViaOutside(g, C(0x193), START, ITEM_CELL, ITEM)!;
    expect(route[0]!.feet ?? route[0]!.z).toBeCloseTo(0, 1);
    expect(route[0]!.floor).toBeUndefined();
  });

  it.each([
    [0x018b0000, 0x13e, 0x13f], [0x018b0000, 0x1a5, 0x1a6], [0x014a0000, 0x10d, 0x10e], [0x01620000, 0x12c, 0x12d],
    [0x00530000, 0x327, 0x328], [0x00530000, 0x426, 0x427],
  ])('the same fault elsewhere: landblock %i cells %i / %i is slanted', (lb, a, b) => {
    expect(door(load(lb), (lb | a) >>> 0, (lb | b) >>> 0).slanted).toBe(true);
  });

  it.each([
    [0x014d0000, 0x173, 0x174], [0x01460000, 0x29c, 0x29d], [0x02a90000, 0x17b, 0x17c], [0xa9b40000, 0x147, 0x148],
  ])('and in the dungeons and buildings beyond the first sample: landblock %i cells %i / %i is slanted', (lb, a, b) => {
    expect(door(load(lb), (lb | a) >>> 0, (lb | b) >>> 0).slanted).toBe(true);
  });

  // No floor of the lower cell lies under these feet: the highest floor alone marks them.
  it.each([
    [0x376a0000, 0x13b, 0x149], [0x9ee50000, 0x12f, 0x13d], [0xbc110000, 0x121, 0x12f], [0xd5990000, 0x101, 0x10f],
    [0xd6990000, 0x101, 0x10f], [0xdf610000, 0x101, 0x10f], [0xf92f0000, 0x129, 0x137],
  ])('a building doorway with no floor under its foot stays slanted: landblock %i cells %i / %i', (lb, a, b) => {
    expect(door(load(lb >>> 0), (lb | a) >>> 0, (lb | b) >>> 0).slanted).toBe(true);
  });

  it.each([
    [0x02a00000, 0x13e, 0x13f], [0x5b470000, 0x169, 0x16a], [0x5b470000, 0x108, 0x107],
  ])('an opening that was right before stays slanted: landblock %i cells %i / %i', (lb, a, b) => {
    const d = door(load(lb), (lb | a) >>> 0, (lb | b) >>> 0);
    expect(d.slanted).toBe(true);
    expect(slantFoot(d).z).toBeCloseTo(d.bottom!, 3);
  });

  // The closed-doorway exclusion measures from the route point, now the opening's foot.
  it('a door that would not open, standing on the floor at the foot, under the middle or under the top of the opening, leaves no way through for a body', () => {
    const d = door(g, C(0x192), C(0x193)), foot = slantFoot(d);
    for (const closed of [foot, { ...d.at, z: 0 }, { x: d.at.x, y: -25, z: 0 }]) {
      expect(findRoute(g, C(0x193), START, ITEM_CELL, ITEM, [], { closed: [closed], bodyOnly: true }), `closed at y ${closed.y.toFixed(2)}`).toBeNull();
    }
  });
});

describe.skipIf(!haveDat)('the walk through that doorway (DungeonHost)', () => {
  let nav: DungeonNav;
  beforeAll(async () => { nav = await dungeonNav(LB, { statics: true }); }, 180_000);
  // performance stays real: a search's per-tick time budget is measured on it.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('moves off within 2 s and is through the doorway with no search stopped', async () => {
    const host = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, LB, { rooms: true });
    const guid = 0x80000001;
    host.add({ guid, name: 'Item', itemType: 0x80, objectDescFlags: 0, cell: ITEM_CELL, ...ITEM });
    const t0 = host.t;
    let movedAt = Infinity, throughAt = Infinity;
    const physics = host.physics.bind(host);
    host.physics = (dt: number): void => {
      physics(dt);
      const s = (host.t - t0) / 1000;
      if (Math.hypot(host.me.x - START.x, host.me.y - START.y) > 1) movedAt = Math.min(movedAt, s);
      if (host.me.y < -27) throughAt = Math.min(throughAt, s);
    };
    // Only the first 8 s of the walk: the doorway is 8 m from the start.
    await host.walkTarget(C(0x193), START, guid, { maxMs: 8_000 });
    host.dispose();
    const log = host.traces.join('\n');
    expect(movedAt, log).toBeLessThan(2);
    expect(throughAt, log).toBeLessThan(8);
    expect(log).not.toMatch(/search stopped/);
    expect(log).not.toMatch(/no way into the doorway/);
  }, 60_000);
});
