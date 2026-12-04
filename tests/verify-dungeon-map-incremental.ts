/**
 * The time-sliced dungeon map (createDungeonMapBuilder) and layer bake (DungeonRadarLayer.bakeStep): the result equals the
 * ORIGINAL buildDungeonMap's (tests/_harness/dungeonMapReference.ts, copied from the pre-change code), no step overruns its
 * budget by more than one cell, and the UB window's buildDungeonMap (now a forwarder) still gives the same map.
 */
import { describe, it, expect } from 'vitest';
import {
  buildDungeonMap, createDungeonMapBuilder, type DungeonCellGeometry, type DungeonMap, type DungeonMapSource,
} from '../packages/renderer/src/ui/maps/dungeonMapModel.js';
import { DungeonRadarLayer, type Path2DLike } from '../packages/renderer/src/ui/radar/DungeonRadarLayer.js';
import { referenceBuildDungeonMap } from './_harness/dungeonMapReference.js';

type V = { x: number; y: number; z: number };
const ID_Q = { w: 1, x: 0, y: 0, z: 0 };
function cellGeom(polys: V[][], origin: V, q = ID_Q): DungeonCellGeometry {
  const vertices = new Map<number, { origin: V; normal: V; uvs: [] }>();
  const physicsPolygons = new Map<number, { vertexIndices: number[] }>();
  let k = 0;
  polys.forEach((p, i) => {
    const idx: number[] = [];
    for (const v of p) { vertices.set(k, { origin: v, normal: { x: 0, y: 0, z: 1 }, uvs: [] }); idx.push(k++); }
    physicsPolygons.set(i, { vertexIndices: idx });
  });
  return { cellStruct: { vertexArray: { vertexType: 1, vertices }, physicsPolygons, polygons: new Map() } as never, position: { origin, orientation: q } };
}
/** A 10 x 10 m room: floor, ceiling, four 4 m walls facing in. */
function room(): V[][] {
  const f: V[] = [{ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }, { x: 10, y: 10, z: 0 }, { x: 0, y: 10, z: 0 }];
  const c: V[] = [...f].reverse().map((v) => ({ ...v, z: 4 }));
  const walls: V[][] = [];
  for (let i = 0; i < 4; i++) { const a = f[i]!; const b = f[(i + 1) % 4]!; walls.push([{ ...a }, { ...b }, { ...b, z: 4 }, { ...a, z: 4 }]); }
  return [f, c, ...walls];
}

const LB = 0x01f60000;
/** `n` interior cells over three floors; every 7th has no geometry, every 11th throws, every 13th is empty. */
function makeSource(n: number, onCell: () => void = () => {}): DungeonMapSource {
  const ids = Array.from({ length: n }, (_, i) => (LB | (0x100 + i)) >>> 0);
  return {
    cellIds: () => ids,
    cell: (id) => {
      onCell();
      const i = (id & 0xffff) - 0x100;
      if (i % 7 === 3) return null;
      if (i % 11 === 5) throw new Error('bad cell');
      if (i % 13 === 8) return cellGeom([], { x: 0, y: 0, z: 0 });
      return cellGeom(room(), { x: (i % 20) * 10, y: Math.floor(i / 20) * 10, z: ((i + 2) % 3) * 6 });
    },
  };
}

const keys = (m: Map<number, unknown>) => [...m.keys()];

describe('createDungeonMapBuilder vs the original buildDungeonMap', () => {
  for (const n of [1, 2, 40, 300]) {
    it(`${n} cells: the same map (cells, layers and their order, bounds), however it is sliced`, () => {
      const golden = referenceBuildDungeonMap(LB, makeSource(n))!;
      for (const per of [1, 3, 1000]) {
        const b = createDungeonMapBuilder(LB, makeSource(n));
        let left = 0;
        let r: DungeonMap | null | 'pending';
        let steps = 0;
        do { r = b.step(() => (left-- > 0 ? 100 : 0)); left = per - 1; steps++; } while (r === 'pending' && steps < 10_000);
        expect(r).not.toBe('pending');
        const m = r as DungeonMap;
        expect(m).toEqual(golden);
        expect(keys(m.cells)).toEqual(keys(golden.cells));
        expect(keys(m.layers)).toEqual(keys(golden.layers));
        for (const [l, list] of m.layers) expect(list.map((c) => c.id)).toEqual(golden.layers.get(l)!.map((c) => c.id));
      }
    });
  }

  it('buildDungeonMap (the UB window\'s entry, now a forwarder) still equals the original', () => {
    expect(buildDungeonMap(LB, makeSource(120))).toEqual(referenceBuildDungeonMap(LB, makeSource(120)));
  });

  it('no cells (or none with geometry) is null, as before', () => {
    const empty: DungeonMapSource = { cellIds: () => [], cell: () => null };
    expect(referenceBuildDungeonMap(LB, empty)).toBeNull();
    expect(createDungeonMapBuilder(LB, empty).step(() => 100)).toBeNull();
    expect(buildDungeonMap(LB, { cellIds: () => [LB + 0x100], cell: () => null })).toBeNull();
  });

  it('a finished builder keeps returning its result', () => {
    const b = createDungeonMapBuilder(LB, makeSource(5));
    const first = b.step(() => 100) as DungeonMap;
    expect(b.step(() => 0)).toBe(first);
  });
});

describe('slicing against a fake clock', () => {
  const COST = 0.7; // ms a cell costs
  it('no step overruns its budget by more than one cell, and every step makes progress', () => {
    let clock = 0;
    const src = makeSource(400, () => { clock += COST; });
    const b = createDungeonMapBuilder(LB, src);
    const BUDGET = 5;
    let steps = 0;
    let worst = 0;
    let r: DungeonMap | null | 'pending';
    do {
      const start = clock;
      const deadline = start + BUDGET;
      r = b.step(() => deadline - clock);
      const used = clock - start;
      worst = Math.max(worst, used);
      expect(used).toBeLessThanOrEqual(BUDGET + COST + 1e-9);
      if (r === 'pending') expect(used).toBeGreaterThan(0);
      steps++;
    } while (r === 'pending' && steps < 10_000);
    expect(r).not.toBe('pending');
    expect(steps).toBeGreaterThan(400 * COST / BUDGET); // it really was sliced
    expect(steps).toBeLessThan(400); // and not one cell a step
    expect(worst).toBeLessThanOrEqual(BUDGET + COST);
  });

  it('stops once SLICE_MIN_REMAINING_MS remain: with a budget of 3 ms and 0.7 ms cells a step does 2 cells', () => {
    let clock = 0;
    const b2 = createDungeonMapBuilder(LB, makeSource(50, () => { clock += COST; }));
    const deadline = 3;
    expect(b2.step(() => deadline - clock)).toBe('pending');
    // remaining 3 - 0.7 = 2.3 > 2 -> second cell; 3 - 1.4 = 1.6 <= 2 -> stop.
    expect(clock).toBeCloseTo(2 * COST, 9);
  });

  it('a step with no time left after listing the cells does no cell work, and the next step still progresses', () => {
    let cells = 0;
    const b = createDungeonMapBuilder(LB, makeSource(10, () => { cells++; }));
    expect(b.step(() => 0)).toBe('pending');
    expect(cells).toBe(0);
    expect(b.step(() => 0)).toBe('pending'); // zero budget: exactly one cell
    expect(cells).toBe(1);
  });

  it('the layer bake is sliced the same way: at most one cell over budget, and the bake equals the unsliced one', () => {
    const map = referenceBuildDungeonMap(LB, makeSource(300))!;
    let clock = 0;
    const made: Array<{ segs: string[] }> = [];
    const makePath = (): Path2DLike => {
      const p = { segs: [] as string[], moveTo(x: number, y: number) { p.segs.push(`M${x},${y}`); }, lineTo(x: number, y: number) { p.segs.push(`L${x},${y}`); }, closePath() { p.segs.push('Z'); } };
      made.push(p);
      clock += 0.01;
      return p;
    };
    const layer = new DungeonRadarLayer(map, makePath, true);
    expect(made).toHaveLength(0); // nothing baked until stepped
    const BUDGET = 1;
    let steps = 0;
    let worst = 0;
    for (;;) {
      const start = clock;
      const done = layer.bakeStep(() => start + BUDGET - clock);
      worst = Math.max(worst, clock - start);
      steps++;
      if (done) break;
      expect(steps).toBeLessThan(100_000);
    }
    expect(steps).toBeGreaterThan(1);
    expect(layer.bakeStep(() => 0)).toBe(true); // finished stays finished
    // One cell makes at most 4 paths (floor, stairs, walls, thin) at 0.01 ms.
    expect(worst).toBeLessThanOrEqual(BUDGET + 4 * 0.01 + 1e-9);
    // Same geometry as the unsliced constructor.
    const fullMade: Array<{ segs: string[] }> = [];
    new DungeonRadarLayer(map, () => { const p = { segs: [] as string[], moveTo(x: number, y: number) { p.segs.push(`M${x},${y}`); }, lineTo(x: number, y: number) { p.segs.push(`L${x},${y}`); }, closePath() { p.segs.push('Z'); } }; fullMade.push(p); return p; });
    expect(made.map((p) => p.segs)).toEqual(fullMade.map((p) => p.segs));
  });
});
