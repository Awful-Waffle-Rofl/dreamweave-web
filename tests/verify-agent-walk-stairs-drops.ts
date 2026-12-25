/**
 * The walker on a stair it has had to rule out, and on a floor opening it is slow to find the edge of.
 *
 * A floor opening with a stair through it is aimed at the stair head, not at the opening's centre, so ruling that point out (a
 * doorway the walk could not get into, a shut door) used to leave the opening in the plan: the same route came back and the walk
 * went on for ever. The second is the search for the edge to drop from: on a slow browser it was cut at the rung's wall a few
 * points short of the edge.
 *
 * The first case is synthetic; the two walks run on the dats, with the world objects of each dungeon copied in below, on a
 * simulated clock only.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { climbAim, findRoute, loadCellGraph, type CellDoor, type CellGraph, type FloorPoly } from '../packages/renderer/src/agent/cellPath.ts';
import { partArrayCylinder } from '../packages/renderer/src/world/CreatureCollision.ts';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { FakeHost, run } from './_harness/agentFake.ts';
import { dungeonNav } from './_harness/dungeonNav.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const v = (x: number, y: number, z: number) => ({ x, y, z });

describe('a locked door on the head of the only stair ends the walk with the door named', () => {
  const LOW = 0xa9b40150, UP = 0xa9b40152, DOOR = 0x701d2021, FOE = 0x800042a2;
  const flat = (x0: number, x1: number, z: number): FloorPoly => ({ pts: [v(x0, 25, z), v(x1, 25, z), v(x1, 35, z), v(x0, 35, z)], n: v(0, 0, 1), d: z });
  // The opening is centred at (75, 30, 3); the floor under it is 3 m down and the stair climbs east to a landing at its height.
  const ramp: FloorPoly = { pts: [v(76, 25, 0), v(79, 25, 3), v(79, 35, 3), v(76, 35, 0)], n: v(-1, 0, 1), d: -76 };
  const base = { a: LOW, b: UP, at: v(75, 30, 3), height: 0, bottom: 3, below: LOW, climb: true, landing: 0, extent: { minX: 70, maxX: 80, minY: 25, maxY: 35 } };
  const lowCopy: CellDoor = { ...base, normal: v(0, 0, -1) };
  const g: CellGraph = {
    landblock: 0xa9b40000,
    doors: new Map<number, CellDoor[]>([[LOW, [lowCopy]], [UP, [{ ...base, a: UP, b: LOW, normal: v(0, 0, 1) }]]]),
    floors: new Map([[LOW, [flat(70, 76, 0), ramp, flat(79, 81, 3)]]]),
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  /** Learns the door at (x, 30, 3) is locked while standing by it, then asks for the foe up the stair from its foot. */
  function attackUpstairs(x: number): { ok: boolean; message: string } {
    const host = new FakeHost();
    host.me.level = 51;
    const api = new AgentApi(host);
    Object.assign(host.me, { cell: LOW, x, y: 28, z: 3 });
    host.cellSealed = () => true;
    host.add({ guid: DOOR, name: 'Door', itemType: 0x80, objectDescFlags: 0x1000, cell: LOW, x, y: 30, z: 3, physicsState: 0, facing: { x: 0, y: -1 } });
    host.add({ guid: FOE, name: 'Skeleton Warrior', itemType: 0x10, objectDescFlags: 0x10, cell: UP, x: 75, y: 40, z: 3, level: 60 });
    run(api, host, 500);
    host.objs.get(FOE)!.lost = true;
    host.route = ((fc: number, f: { x: number; y: number; z: number }, tc: number, to: { x: number; y: number; z: number }, opts = {}) =>
      findRoute(g, fc, f, tc, to, [], opts)) as typeof host.route;
    api.pushChat('The door is locked!');
    Object.assign(host.me, { x: 72, y: 30, z: 0 });
    return api.attack(FOE, { far: true }) as { ok: boolean; message: string };
  }

  it('the door stands on the stair head: the only way is through it, and the answer says so', () => {
    expect(climbAim(g, lowCopy)).toEqual(v(80, 30, 3));
    const r = attackUpstairs(80);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/only doorway route goes through Door #701d2021 \(.*locked\), found locked this session/);
  });

  it('a locked door 1.2 m from the stair head does not take the stair away', () => {
    expect(attackUpstairs(81.2).message).not.toMatch(/found locked this session/);
  });
});

// World objects of the two dungeons: [type, guid, name, cell, x, y, z, setup, scale, qw, qz, physics state, wcid].
type Row = [number, number, string, number, number, number, number, number, number, number, number, number, number];
const DROP_DUNGEON: Row[] = [
  [7, 1879584769, 'Surface', 0x00830106, 100, -100, -36.063, 33554867, 1, 0.707107, -0.707107, 3084, 33254],
  [20, 1879584774, "Diviner Pheraion's Chest", 0x0083012f, 147.5, -100, -36, 33554556, 1, 0.707107, -0.707107, 1048, 33191],
  [7, 1879584824, 'Surface', 0x0083026f, 20, -370, -0.063, 33554867, 1, 1, 0, 3084, 33254],
  [10, 1879584851, "Pheraion's Guard", 0x0083016f, 87.3165, -40.2201, -17.995, 33554433, 1, -0.69403, -0.719947, 1032, 33190],
  [10, 1879584852, "Pheraion's Guard", 0x0083011a, 130.23, -37.4554, -35.995, 33554433, 1, 1, 0, 1032, 33190],
  [10, 1879584853, "Pheraion's Guard", 0x00830100, 100, -40, -35.995, 33554433, 1, 0.731689, -0.681639, 1032, 33190],
  [10, 1879584854, "Pheraion's Guard", 0x00830130, 160, -40, -35.995, 33554433, 1, 1, 0, 1032, 33190],
  [10, 1879584855, 'Diviner Pheraion', 0x0083012b, 142.285, -100.643, -35.995, 33554433, 1, -0.99723, -0.074378, 1032, 33188],
  [10, 1879584856, "Pheraion's Guard", 0x0083012b, 140.582, -100.073, -35.995, 33554433, 1, -0.999146, -0.041325, 1032, 33190],
];
const STAIR_DUNGEON: Row[] = [
  [20, 1880338435, 'Large Chest', 0x013b010c, 127.215, -12.9852, -78, 33554556, 1.1, 0.938794, -0.344479, 1048, 5015],
  [19, 1880338437, 'Door', 0x013b0116, 155.25, -20, -78, 33555023, 1, -0.707107, -0.707107, 24, 5019],
  [7, 1880338438, 'Surface Portal', 0x013b0116, 163.171, -20.2565, -78, 33554867, 1, -0.707107, -0.707107, 3084, 5607],
  [19, 1880338439, 'Door', 0x013b0126, 65.25, -20, -66, 33555073, 1, -0.707107, -0.707107, 24, 2179],
  [19, 1880338441, 'Door', 0x013b013e, 20, -45.25, -60, 33555073, 1, 1, 0, 24, 568],
  [19, 1880338442, 'Door', 0x013b013f, 20, -55.25, -60, 33555023, 1, -1, 0, 24, 278],
  [19, 1880338447, 'Door', 0x013b0144, 30, -54.75, -60, 33555073, 1, 0, -1, 24, 2179],
  [20, 1880338471, 'Large Chest', 0x013b023d, 43.1539, -46.6798, -18, 33554556, 1.1, 0.916494, -0.400049, 1048, 5014],
  [19, 1880338472, 'Door', 0x013b0240, 40, -54.75, -17.918, 33555023, 1, 0, -1, 24, 2180],
  [7, 1880338475, 'Surface Portal', 0x013b025a, 49.82, -93.1304, -18, 33554867, 1, 1, 0, 3084, 5607],
  [19, 1880338476, 'Door', 0x013b025c, 50, -85.25, -18, 33555023, 1, 1, 0, 24, 278],
  [19, 1880338479, 'Door', 0x013b0265, 14.75, -80, -12, 33555023, 1, -0.707107, 0.707107, 24, 278],
  [19, 1880338480, 'Door', 0x013b0266, 10, -84.75, -12, 33555023, 1, 0, -1, 24, 278],
  [19, 1880338486, 'Door', 0x013b0289, 25.25, -80, -12, 33555023, 1, -0.707107, -0.707107, 24, 1293],
  [19, 1880338487, 'Door', 0x013b028a, 30, -84.75, -12, 33555023, 1, 0, -1, 24, 278],
  [19, 1880338489, 'Door', 0x013b02a6, 74.75, -70, -12, 33555073, 1, 0.707107, -0.707107, 24, 568],
  [20, 1880338496, 'Chest', 0x013b02ca, 18.5696, -58.7303, -6, 33554556, 1, -0.685501, -0.728072, 1048, 1915],
  [19, 1880338500, 'Door', 0x013b02d9, 30, -55.25, -6, 33555023, 1, -1, 0, 24, 278],
  [19, 1880338501, 'Door', 0x013b02dd, 30, -74.75, -6, 33555023, 1, 0, 1, 24, 278],
  [19, 1880338509, 'Door', 0x013b02ff, 64.75, -70, -6, 33555023, 1, 0.707107, -0.707107, 24, 278],
  [19, 1880338511, 'Door', 0x013b0302, 64.75, -80, -6, 33555023, 1, 0.707107, -0.707107, 24, 278],
  [7, 1880338512, 'Surface Portal', 0x013b0328, 47.5694, -80.0055, 0, 33554867, 1, 0.707107, -0.707107, 3084, 5607],
  [19, 1880338514, 'Cellar Door', 0x013b0331, 60, -64.75, 0, 33555023, 1, 0, -1, 24, 5018],
];

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDat)('the real walks on the dats', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  /** `walkTo` the goal object from `start`, on a clock where each `performance.now()` read costs `tick` ms. */
  async function walk(lb: number, rows: Row[], start: [number, number, number], goal: number, tick: number, maxMs: number, locked?: number) {
    const nav = await dungeonNav(lb, { statics: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += tick));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const portal = openDat(DAT_PATHS.portal), cellDat = openDat(DAT_PATHS.cell);
    const radius = new Map<number, number>();
    const fixtures = rows.map(([type, guid, name, cell, x, y, z, setupId, scale, qw, qz, physicsState, wcid]) => {
      const data = portal.getFileData(setupId);
      radius.set(guid, partArrayCylinder(data ? new SetupModel(new DatReader(data)) : null, scale).radius);
      return { guid, wcid, name, cell, x, y, z, quat: { w: qw, x: 0, y: 0, z: qz }, setupId, physicsState,
        itemType: type === 7 ? 0x10000 : type === 19 ? 0x80 : type === 10 ? 0x10 : 0x200, locked: guid === locked, door: type === 19 };
    });
    const host = new DungeonHost(nav, { portal, cell: cellDat }, lb, { rooms: true, fixtures, creatures: true });
    host.objectReach = (g) => radius.get(g >>> 0) ?? 0;
    const cell = nav.col.findCellContaining((lb >>> 24) * 192 + start[0], ((lb >>> 16) & 0xff) * 192 + start[1], start[2] + 0.5) >>> 0;
    const t0 = host.t;
    const r = await host.run(cell, v(...start), (api) => api.walkTo(goal, { within: 2 }), { maxMs });
    return { r, host, seconds: (host.t - t0) / 1000 };
  }

  // The time limit is for opening the dats (26 s measured on a slow dat folder); the planning itself takes milliseconds.
  it('a doorway ruled out beside a stair head does not take the stair with it', { timeout: 120_000 }, () => {
    const g = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), 0x7d630000);
    const stand = (c: number) => {
      const pts = g.floors!.get(c)![0]!.pts;
      const mean = (of: (p: { x: number; y: number; z: number }) => number) => pts.reduce((t, p) => t + of(p), 0) / pts.length;
      return v(mean((p) => p.x), mean((p) => p.y), mean((p) => p.z));
    };
    // The doorway's centre is 1.1 m under the stair's aim and 0.3 m to one side of it.
    // `avoid` takes out a doorway within 1 cm of its centre, so the centre is the data's own, not a rounded one.
    const doorway = [...g.doors.values()].flat().find((d) => !d.climb && Math.hypot(d.at.x - 41.5, d.at.y - 92.5, d.at.z - 10.9) < 0.1);
    expect(doorway).toBeDefined();
    expect(findRoute(g, 0x7d630112, stand(0x7d630112), 0x7d63010b, stand(0x7d63010b), [doorway!.at])).not.toBeNull();
  });

  it('a stair ruled out no longer loops: the walk goes on to the lever door and names it', { timeout: 120_000 }, async () => {
    const { r, seconds } = await walk(0x013b0000, STAIR_DUNGEON, [38.9, -15.2, -60], 1880338435, 2.5, 40_000, 1880338439);
    expect(r.message).toMatch(/only doorway route there goes through Door #7013b007/);
    expect(r.ok).toBe(false);
    expect(seconds).toBeLessThan(30);
  });

  // 25 ms a clock read is about 10 search points a second: from this spot the edge takes 66 points, past the rung's 6 s wall.
  it('at a live browser\'s search speed the walk still finds the edge and drops through the opening', { timeout: 120_000 }, async () => {
    const { r, host } = await walk(0x00830000, DROP_DUNGEON, [95.1, -45.2, -18], 1879584855, 25, 90_000);
    expect(r.message, host.traces.slice(-30).join('\n')).toMatch(/^arrived/);
    expect(r.ok).toBe(true);
    // The point of it: the drop-edge search needed more than the rung's wall, and was let run.
    const at = host.traces.findIndex((l) => /searching for the edge to drop from/.test(l));
    const found = host.traces.slice(at).find((l) => /walk search found after/.test(l)) ?? '';
    process.stdout.write(`${found}\n`);
    expect(Number(/ in ([\d.]+) s/.exec(found)?.[1])).toBeGreaterThan(6);
    expect(host.me.z).toBeCloseTo(-36, 0);
  });
});
