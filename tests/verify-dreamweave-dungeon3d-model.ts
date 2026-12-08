/**
 * Dungeon 3D View, Task 1: the dungeon map keeps each polygon's per-point z (`zs`), and the radar tracker exposes the
 * layer it holds (`current`). The DAT-gated case counts every point of the biggest dungeon (0x00D1).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { EnvCell } from '../packages/dat-parser/src/file-types/EnvCell.ts';
import { Environment } from '../packages/dat-parser/src/file-types/Environment.ts';
import { buildDungeonCell, buildDungeonMap, type DungeonCellGeometry, type DungeonMapSource } from '../packages/renderer/src/ui/maps/dungeonMapModel.ts';
import { RadarDungeonTracker } from '../packages/renderer/src/ui/radar/radarDungeonTracker.ts';
import type { DungeonRadarLayer } from '../packages/renderer/src/ui/radar/DungeonRadarLayer.ts';

type V = { x: number; y: number; z: number };
/** A cell whose polygons are the given vertex lists (indices into one shared vertex array). */
function geometry(polys: V[][], origin: V, orientation = { w: 1, x: 0, y: 0, z: 0 }): DungeonCellGeometry {
  const vertices = new Map<number, { origin: V }>();
  const polygons = new Map<number, { vertexIndices: number[] }>();
  let k = 0;
  polys.forEach((vs, pi) => {
    const idx: number[] = [];
    for (const v of vs) { vertices.set(k, { origin: v }); idx.push(k++); }
    polygons.set(pi, { vertexIndices: idx });
  });
  return { cellStruct: { vertexArray: { vertices }, physicsPolygons: new Map(), polygons } as never, position: { origin, orientation } };
}

describe('dungeon map keeps 3D points', () => {
  const floor: V[] = [{ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }, { x: 10, y: 10, z: 0 }, { x: 0, y: 10, z: 0 }];
  // A wall of 3 m, standing at x = 0 (CCW seen from +x)
  const wall: V[] = [{ x: 0, y: 0, z: 0 }, { x: 0, y: 10, z: 0 }, { x: 0, y: 10, z: 3 }, { x: 0, y: 0, z: 3 }];

  it('zs has one z per point, in pts order, for every poly of a two-cell map', () => {
    const src: DungeonMapSource = {
      cellIds: () => [0x01000100, 0x01000101],
      cell: (id) => (id === 0x01000100 ? geometry([floor, wall], { x: 5, y: 6, z: 7 }) : geometry([floor], { x: 40, y: 0, z: -9 })),
    };
    const map = buildDungeonMap(0x01000000, src)!;
    let polys = 0;
    for (const c of map.cells.values()) for (const p of c.polys) {
      polys++;
      expect(p.zs.length).toBe(p.pts.length / 2);
      expect(p.z).toBeCloseTo(p.zs.reduce((s, z) => s + z, 0) / p.zs.length, 9);
    }
    expect(polys).toBeGreaterThanOrEqual(3);
    const c0 = map.cells.get(0x01000100)!;
    const f = c0.polys.find((p) => p.kind === 'floor')!;
    expect(f.zs).toEqual([7, 7, 7, 7]);
    const w = c0.polys.find((p) => p.kind === 'wall' || p.kind === 'inner')!;
    expect(w.zs).toEqual([7, 7, 10, 10]);
  });

  it('a 90 degree cell orientation places a known vertex at the expected x, y, z', () => {
    const h = Math.SQRT1_2;
    // rotate 90 deg about z: local (10, 0, 0) -> (0, 10, 0); then + origin (100, 200, 5)
    const c = buildDungeonCell(1, geometry([floor], { x: 100, y: 200, z: 5 }, { w: h, x: 0, y: 0, z: h }));
    const p = c.polys[0]!;
    expect(p.zs).toEqual([5, 5, 5, 5]);
    // vertex 1 (local 10,0) -> (100 + 0, 200 + 10)
    expect(p.pts[2]).toBeCloseTo(100, 6);
    expect(p.pts[3]).toBeCloseTo(210, 6);
    // vertex 2 (local 10,10) -> (100 - 10, 200 + 10)
    expect(p.pts[4]).toBeCloseTo(90, 6);
    expect(p.pts[5]).toBeCloseTo(210, 6);
    expect(p.z).toBeCloseTo(5, 9);
  });
});

describe('RadarDungeonTracker.current', () => {
  it('is null before a build, the layer after, and null after release', () => {
    const layer = { dispose() {} } as unknown as DungeonRadarLayer;
    let released = 0;
    const t = new RadarDungeonTracker(() => layer, () => { released++; });
    expect(t.current).toBeNull();
    expect(t.update(0x01000100, 0)).toBe(layer);
    expect(t.current).toBe(layer);
    expect(t.update(0x01000010, 0)).toBeNull(); // outdoors
    expect(t.current).toBeNull();
    expect(released).toBe(1);
    t.update(0x01000100, 0);
    expect(t.current).toBe(layer);
    t.reset();
    expect(t.current).toBeNull();
  });

  it('is null while the builder has nothing yet', () => {
    const t = new RadarDungeonTracker(() => null);
    expect(t.update(0x01000100, 0)).toBeNull();
    expect(t.current).toBeNull();
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('0x00D1 over the end-of-retail DATs', () => {
  let portal: DatDatabase;
  let cell: DatDatabase;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); cell = openDat(DAT_PATHS.cell); });
  it('has 73,923 points over 4,213 cells (4,057 drawn), each with a z', () => {
    const src: DungeonMapSource = {
      cellIds: (lb) => {
        const out: number[] = [];
        for (let i = 0x100; i < 0xfffe; i++) { const id = ((lb & 0xffff0000) | i) >>> 0; if (cell.hasFile(id)) out.push(id); }
        return out;
      },
      cell: (id) => {
        const d = cell.getFileData(id);
        if (!d) return null;
        const ec = new EnvCell(new DatReader(d));
        const env = portal.getFileData(ec.environmentId);
        if (!env) return null;
        const cs = new Environment(new DatReader(env)).cells.get(ec.cellStructure);
        return cs ? { cellStruct: cs, position: ec.position } : null;
      },
    };
    const map = buildDungeonMap(0x00d10000, src)!;
    let points = 0; let zPoints = 0;
    for (const c of map.cells.values()) for (const p of c.polys) { points += p.pts.length / 2; zPoints += p.zs.length; }
    expect(zPoints).toBe(points);
    expect(points).toBe(73923);
    expect(src.cellIds(0x00d10000).length).toBe(4213); // every EnvCell in the landblock
    expect(map.cells.size).toBe(4057); // cells with at least one drawn polygon (the map drops the rest)
  });
});
