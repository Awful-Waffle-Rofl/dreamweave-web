/**
 * Which tall sloped openings loadCellGraph marks `slanted` (walked through at their foot), on a synthetic two-cell layout
 * with no DATs: the DAT parsers are stood in for, so the real classification runs over hand-built cells. The dungeon case
 * it covers (0x018B, 2026-12-22) is in verify-agent-slanted-foot.ts.
 *
 * The layout, seen from the side (x along the slope, z up); the opening is 4 m wide in y:
 *
 *     z 3                              . (5, 3)    upper cell B above the plane, ceiling at z 6
 *                              .
 *     z 0   -1 ____ (0, 0) foot ___________ 5      lower cell A under the plane; its floor is given per case
 */
import { describe, expect, it, vi } from 'vitest';
import { CLOSED_DOOR_M, findRoute, loadCellGraph, slantFoot } from '../packages/renderer/src/agent/cellPath.ts';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';

type V = [number, number, number];
type Built = { cell: unknown; env: unknown };
const built = vi.hoisted(() => ({ cells: new Map<number, unknown>(), envs: new Map<number, unknown>(), gfx: new Map<number, unknown>() }));
// A dat "file" here is 4 bytes: its own id, which the stand-in parsers look the hand-built object up by.
vi.mock('@ac/dat-parser/file-types/EnvCell.js', () => ({ EnvCell: class { constructor(r: { readUInt32(): number }) { return built.cells.get(r.readUInt32()) as object; } } }));
vi.mock('@ac/dat-parser/file-types/Environment.js', () => ({ Environment: class { constructor(r: { readUInt32(): number }) { return built.envs.get(r.readUInt32()) as object; } } }));
vi.mock('@ac/dat-parser/file-types/GfxObj.js', () => ({ GfxObj: class { constructor(r: { readUInt32(): number }) { return built.gfx.get(r.readUInt32()) as object; } } }));

const A = 0x00010100, B = 0x00010101;
const FRAME = { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } };
/** The opening, from its foot at x 0 up to z 3 at x `run`. */
const portal = (run: number): V[] => [[0, -2, 0], [run, -2, 3], [run, 2, 3], [0, 2, 0]];
/** A flat quad facing up over x0..x1 at height z. */
const slab = (x0: number, x1: number, z: number, y0 = -2, y1 = 2): V[] => [[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]];

function mesh(polys: V[][]): { vertices: Map<number, { origin: { x: number; y: number; z: number } }>; polys: Map<number, { vertexIndices: number[] }> } {
  const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>(), out = new Map<number, { vertexIndices: number[] }>();
  polys.forEach((p, i) => out.set(i, { vertexIndices: p.map(([x, y, z]) => { vertices.set(vertices.size, { origin: { x, y, z } }); return vertices.size - 1; }) }));
  return { vertices, polys: out };
}

function cellOf(n: number, floors: V[][], other: number, statics: number[], extra: V[][], run: number): Built {
  const all = mesh([portal(run), ...floors, ...extra]);
  const floorIds = new Set(floors.map((_, i) => i + 1));
  return {
    cell: { environmentId: 0x0d000000 + n, cellStructure: 0, position: FRAME, cellPortals: [{ polygonId: 0, otherCellId: other & 0xffff }], staticObjects: statics.map((id) => ({ id, frame: FRAME })) },
    env: { cells: new Map([[0, { vertexArray: { vertices: all.vertices }, polygons: all.polys, physicsPolygons: new Map([...all.polys].filter(([i]) => floorIds.has(i))) }]]) },
  };
}

/** Cell A with `floors` of its own and, in `staticTop`, a flat-topped static (a GfxObj); cell B above the plane. */
function graph(floors: V[][], staticTop?: V[], run = 5): ReturnType<typeof loadCellGraph> {
  built.cells.clear(); built.envs.clear(); built.gfx.clear();
  const GFX = 0x01000001;
  if (staticTop) { const m = mesh([staticTop]); built.gfx.set(GFX, { vertexArray: { vertices: m.vertices }, physicsPolygons: m.polys }); }
  const cells = [cellOf(0, floors, B, staticTop ? [GFX] : [], [], run), cellOf(1, [], A, [], [slab(0, run, 6)], run)];
  cells.forEach((c, i) => { built.cells.set(A + i, c.cell); built.envs.set(0x0d000000 + i, c.env); });
  const file = (id: number): ArrayBuffer => new Uint32Array([id]).buffer as ArrayBuffer;
  const cellDat = { getFileData: (id: number) => (built.cells.has(id) ? file(id) : null) } as unknown as DatDatabase;
  const portalDat = { getFileData: (id: number) => (built.envs.has(id) || built.gfx.has(id) ? file(id) : null) } as unknown as DatDatabase;
  return loadCellGraph(cellDat, portalDat, 0x00010000);
}
const opening = (g: ReturnType<typeof loadCellGraph>) => g.doors.get(A)!.find((d) => d.b === B)!;

describe('a tall sloped opening is slanted by the floor under its foot, or by the lower cell\'s highest floor', () => {
  /** A flat-topped static 1.02 m up beside the opening: with it the highest floor in the cell is no floor at the bottom. */
  const PAD = slab(1, 1.6, 1.02, 1.4, 2);

  it('floor at its foot: slanted', () => {
    expect(opening(graph([slab(-1, 5, 0)])).slanted).toBe(true);
  });

  it('a flat-topped static 1.02 m up beside the opening does not change that (dungeon 0x018B)', () => {
    const g = graph([slab(-1, 5, 0)], PAD);
    expect(g.floors!.get(A)!.length, 'the static top is among the cell\'s floors').toBe(2);
    expect(opening(g).slanted).toBe(true);
    expect(opening(g).climb).toBe(true);
    const route = findRoute(g, A, { x: -0.5, y: 0, z: 0 }, B, { x: 4, y: 0, z: 3 })!;
    expect(route.some((p) => p.floor), 'no floor-hole point in mid-air').toBe(false);
  });

  it('a floor at the foot only, not under the middle, counts', () => {
    expect(opening(graph([slab(-1, 1, 0)], PAD)).slanted).toBe(true);
  });

  it('a floor that begins a little up the slope from the foot counts', () => {
    expect(opening(graph([slab(0.2, 5, 0)], PAD)).slanted).toBe(true);
  });

  it('floor under its foot 0.4 m over or under the bottom counts, 1 m over or under does not', () => {
    for (const z of [0.4, -0.4]) expect(opening(graph([slab(-1, 1, z)], PAD)).slanted, `floor at ${z}`).toBe(true);
    for (const z of [1, -1]) expect(opening(graph([slab(-1, 1, z)], PAD)).slanted, `floor at ${z}`).toBeUndefined();
  });

  it('none under its foot, the highest floor at the bottom: still slanted (the buildings\' 0x376A013B shape)', () => {
    expect(opening(graph([slab(2.5, 5, 0)])).slanted).toBe(true);
  });

  it('none under its foot and something flat higher up: not slanted', () => {
    expect(opening(graph([slab(2, 5, 0)], PAD)).slanted).toBeUndefined();
    // Nor with the highest floor well under the bottom.
    expect(opening(graph([slab(2, 5, -1)])).slanted).toBeUndefined();
  });
});

// Two cells and one opening, so what shuts that opening is all that decides the route: no doorway beside it can.
describe('a door that would not open, at a slanted opening', () => {
  /** A 7 m run: the opening's middle is 3.5 m from its foot, past CLOSED_DOOR_M. */
  const long = () => graph([slab(-1, 7, 0)], undefined, 7);
  const route = (g: ReturnType<typeof loadCellGraph>, closed: Array<{ x: number; y: number; z: number }>) =>
    findRoute(g, A, { x: -0.5, y: 0, z: 0 }, B, { x: 6, y: 0, z: 3 }, [], { closed, bodyOnly: true });

  it('standing at the foot shuts it', () => {
    const g = long();
    expect(opening(g).slanted).toBe(true);
    expect(route(g, []), 'the way is open with no door').not.toBeNull();
    expect(route(g, [slantFoot(opening(g))])).toBeNull();
  });

  // The exclusion measures from the foot, the point the route aims at, and nowhere else. No door placed in the world stands
  // under the middle of an opening this file's rule adds (counted 2026-12-22).
  it('standing on the floor under its middle, more than CLOSED_DOOR_M from the foot, does not shut it', () => {
    const g = long(), d = opening(g), foot = slantFoot(d);
    expect(Math.hypot(d.at.x - foot.x, d.at.y - foot.y)).toBeGreaterThan(CLOSED_DOOR_M);
    expect(route(g, [{ x: d.at.x, y: d.at.y, z: 0 }])).not.toBeNull();
  });
});
