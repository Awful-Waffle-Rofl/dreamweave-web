/**
 * Dungeon 3D View, Task 4: the sliced mesh builder. Triangle counts, scene-space positions, slice invariance,
 * cancel, and (DAT-gated) the whole of 0x00D1 under a fake clock.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { EnvCell } from '../packages/dat-parser/src/file-types/EnvCell.ts';
import { Environment } from '../packages/dat-parser/src/file-types/Environment.ts';
import { buildDungeonMap, polygonNormal, SLICE_MIN_REMAINING_MS, type DungeonMap, type DungeonMapCell, type DungeonMapPoly, type DungeonMapSource, type DungeonPolyKind } from '../packages/renderer/src/ui/maps/dungeonMapModel.ts';
import { createDungeonMeshBuilder, type DungeonMeshSet } from '../packages/renderer/src/dreamweave/dungeon3d/dungeonMesh.ts';

function poly(kind: DungeonPolyKind, points: Array<[number, number, number]>): DungeonMapPoly {
  return { kind, pts: points.flatMap((p) => [p[0], p[1]]), zs: points.map((p) => p[2]), z: points[0]![2], a: 0, b: 1 };
}
function cell(id: number, layer: number, polys: DungeonMapPoly[]): DungeonMapCell {
  return { id, x: 0, y: 0, z: layer, layer, polys, minX: 0, maxX: 0, minY: 0, maxY: 0 };
}
function mapOf(cells: DungeonMapCell[]): DungeonMap {
  const layers = new Map<number, DungeonMapCell[]>();
  for (const c of cells) { const l = layers.get(c.layer); if (l) l.push(c); else layers.set(c.layer, [c]); }
  return { landblock: 0x01000000, cells: new Map(cells.map((c) => [c.id, c])), layers: new Map([...layers].sort((a, b) => a[0] - b[0])), minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 };
}
const build = (map: DungeonMap): DungeonMeshSet => createDungeonMeshBuilder(map).step(() => Infinity) as DungeonMeshSet;
const bytes = (f: Float32Array): number[] => [...new Uint8Array(f.buffer, f.byteOffset, f.byteLength)];
function same(a: DungeonMeshSet, b: DungeonMeshSet): void {
  expect(b.layers).toEqual(a.layers);
  for (const l of a.layers) {
    for (const k of ['floor', 'stairs', 'walls'] as const) expect(bytes(b.byLayer.get(l)![k])).toEqual(bytes(a.byLayer.get(l)![k]));
  }
}

const tri = (n: number): number => (n - 2) * 3 * 3; // floats per fan of n points

function fixture(): DungeonMap {
  return mapOf([
    cell(1, 0, [
      poly('floor', [[0, 0, 0], [4, 0, 0], [4, 3, 0], [0, 3, 0]]),
      poly('stairs', [[0, 0, 0], [2, 0, 1], [2, 2, 1]]),
      poly('wall', [[0, 0, 0], [0, 5, 0], [0, 5, 3], [0, 0, 3], [0, -1, 2]]),
      poly('inner', [[1, 0, 0], [1, 2, 0], [1, 2, 1]]),
      poly('ramped', [[2, 0, 0], [2, 2, 1], [2, 2, 3], [2, 0, 3]]),
    ]),
    cell(2, 6, [poly('floor', [[10, 10, 6], [12, 10, 6], [12, 12, 6]]), poly('floor', [[20, 5, 6], [22, 5, 6], [22, 7, 6], [20, 7, 6]])]),
    cell(3, 0, [poly('floor', [[30, 0, 0], [31, 0, 0], [31, 1, 0]])]),
  ]);
}

describe('dungeon mesh builder', () => {
  it('layers come lowest-first with one entry per layer', () => {
    const m = build(fixture());
    expect(m.layers).toEqual([0, 6]);
    expect([...m.byLayer.keys()]).toEqual([0, 6]);
  });

  it('triangle counts per kind are the sum of (n - 2) over polys; wall/inner/ramped all go to walls', () => {
    const m = build(fixture());
    const l0 = m.byLayer.get(0)!;
    expect(l0.floor.length).toBe(tri(4) + tri(3));
    expect(l0.stairs.length).toBe(tri(3));
    expect(l0.walls.length).toBe(tri(5) + tri(3) + tri(4));
    const l6 = m.byLayer.get(6)!;
    expect(l6.floor.length).toBe(tri(3) + tri(4));
    expect(l6.stairs.length).toBe(0);
    expect(l6.walls.length).toBe(0);
  });

  it('positions are toScene of the source points, fan from point 0', () => {
    const m = build(fixture());
    const f = m.byLayer.get(0)!.floor;
    // quad (0,0,0) (4,0,0) (4,3,0) (0,3,0): scene (x, z, -y)
    expect([...f.slice(0, 18)].map((v) => v + 0)).toEqual([0, 0, 0, 4, 0, 0, 4, 0, -3, 0, 0, 0, 4, 0, -3, 0, 0, -3]); // + 0 folds -0 (from -y) to 0
    const s = m.byLayer.get(0)!.stairs;
    expect([...s].map((v) => v + 0)).toEqual([0, 0, 0, 2, 1, 0, 2, 1, -2]);
  });

  it('a slice that stops after every poly (0 ms budget) equals a one-shot build byte for byte', () => {
    const map = fixture();
    const one = build(map);
    const b = createDungeonMeshBuilder(map);
    let steps = 0; let r: DungeonMeshSet | 'pending' = 'pending';
    while (r === 'pending') { r = b.step(() => 0); steps++; expect(steps).toBeLessThan(100); }
    expect(steps).toBe(8); // 5 + 2 + 1 polys, one per step
    same(one, r);
    expect(b.step(() => 0)).toBe(r); // stepping a finished builder returns the result again
  });

  it('cancel makes step return pending forever', () => {
    const b = createDungeonMeshBuilder(fixture());
    expect(b.step(() => 0)).toBe('pending');
    b.cancel();
    expect(b.step(() => Infinity)).toBe('pending');
    expect(b.step(() => Infinity)).toBe('pending');
  });

  it('a map with no polys yields empty layers-free set', () => {
    const m = build(mapOf([]));
    expect(m.layers).toEqual([]);
    expect(m.byLayer.size).toBe(0);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('0x00D1 mesh over the end-of-retail DATs', () => {
  let map: DungeonMap;
  beforeAll(() => {
    const portal: DatDatabase = openDat(DAT_PATHS.portal);
    const cellDb: DatDatabase = openDat(DAT_PATHS.cell);
    const src: DungeonMapSource = {
      cellIds: (lb) => {
        const out: number[] = [];
        for (let i = 0x100; i < 0xfffe; i++) { const id = ((lb & 0xffff0000) | i) >>> 0; if (cellDb.hasFile(id)) out.push(id); }
        return out;
      },
      cell: (id) => {
        const d = cellDb.getFileData(id);
        if (!d) return null;
        const ec = new EnvCell(new DatReader(d));
        const env = portal.getFileData(ec.environmentId);
        if (!env) return null;
        const cs = new Environment(new DatReader(env)).cells.get(ec.cellStructure);
        return cs ? { cellStruct: cs, position: ec.position } : null;
      },
    };
    map = buildDungeonMap(0x00d10000, src)!;
  });

  it('completes under a fake clock and no step overruns by more than one poly', () => {
    let expected = 0; let polys = 0;
    for (const c of map.cells.values()) for (const p of c.polys) { expected += p.pts.length / 2 - 2; polys++; }
    expect(polys).toBe(19523);
    let now = 0;
    const b = createDungeonMeshBuilder(map);
    let steps = 0; let maxPerStep = 0; let res: DungeonMeshSet | 'pending' = 'pending';
    const BUDGET = 8; // ms per frame; each processed poly costs 0.05 ms on the fake clock
    while (res === 'pending') {
      const start = now; let polysThisStep = 0;
      res = b.step(() => {
        // timeRemaining is polled between polys: every poll after the first means one more poly was done
        polysThisStep++;
        now += 0.05;
        return BUDGET - (now - start);
      });
      maxPerStep = Math.max(maxPerStep, polysThisStep);
      steps++;
      expect(steps).toBeLessThan(5000);
    }
    const limit = Math.ceil((BUDGET - SLICE_MIN_REMAINING_MS) / 0.05) + 1;
    expect(maxPerStep).toBeLessThanOrEqual(limit);
    expect(steps).toBeGreaterThan(50); // it really was sliced
    let floats = 0;
    for (const m of res.byLayer.values()) floats += m.floor.length + m.stairs.length + m.walls.length;
    expect(floats).toBe(expected * 9);
    expect(res.layers).toEqual([...map.layers.keys()]);
    for (const v of [...res.byLayer.values()].flatMap((m) => [m.floor, m.stairs, m.walls])) for (let i = 0; i < v.length; i++) expect(Number.isFinite(v[i]!)).toBe(true);
  });

  it('reports polygons that are not convex (fan triangulation assumes convex)', () => {
    let nonConvex = 0; let total = 0;
    for (const c of map.cells.values()) for (const p of c.polys) {
      const n = p.pts.length / 2; total++;
      if (n < 4) continue;
      const vs = p.zs.map((z, i) => ({ x: p.pts[i * 2]!, y: p.pts[i * 2 + 1]!, z }));
      const nrm = polygonNormal(vs);
      let pos = 0; let neg = 0;
      for (let i = 0; i < n; i++) {
        const a = vs[i]!; const b = vs[(i + 1) % n]!; const d = vs[(i + 2) % n]!;
        const ux = b.x - a.x; const uy = b.y - a.y; const uz = b.z - a.z;
        const wx = d.x - b.x; const wy = d.y - b.y; const wz = d.z - b.z;
        const dot = (uy * wz - uz * wy) * nrm.x + (uz * wx - ux * wz) * nrm.y + (ux * wy - uy * wx) * nrm.z;
        if (dot > 1e-6) pos++; else if (dot < -1e-6) neg++;
      }
      if (pos && neg) nonConvex++;
    }
    console.log(`0x00D1 non-convex polys: ${nonConvex} of ${total}`);
    expect(total).toBe(19523);
  });
});
