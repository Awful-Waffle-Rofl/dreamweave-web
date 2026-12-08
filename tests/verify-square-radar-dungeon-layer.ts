import { describe, it, expect } from 'vitest';
import {
  DungeonRadarLayer, type Path2DLike, DUNGEON_WALL_COLOR, DUNGEON_FLOOR_COLOR, DUNGEON_FLOOR_ALPHA,
  DUNGEON_STAIRS_COLOR, DUNGEON_STAIRS_ALPHA,
} from '../packages/renderer/src/ui/radar/DungeonRadarLayer.js';
import type { DungeonMap, DungeonMapCell, DungeonMapPoly } from '../packages/renderer/src/ui/maps/dungeonMapModel.js';
import { layerOf } from '../packages/renderer/src/ui/maps/dungeonMapModel.js';
import { projectBlip } from '../packages/renderer/src/ui/radar/RadarView.js';

// -- stubs --

interface StubPath extends Path2DLike { segs: Array<['M' | 'L' | 'Z', number?, number?]> }
function pathFactory(): { make: () => Path2DLike; made: StubPath[] } {
  const made: StubPath[] = [];
  return {
    made,
    make: () => {
      const p: StubPath = {
        segs: [],
        moveTo(x, y) { p.segs.push(['M', x, y]); },
        lineTo(x, y) { p.segs.push(['L', x, y]); },
        closePath() { p.segs.push(['Z']); },
      };
      made.push(p);
      return p;
    },
  };
}

type Call = { op: string; args: unknown[] };
class StubCtx {
  calls: Call[] = [];
  private fs = ''; private ss = ''; lineWidth = 1;
  private stack: Array<[string, string, number]> = [];
  save() { this.calls.push({ op: 'save', args: [] }); this.stack.push([this.fs, this.ss, this.lineWidth]); }
  restore() { this.calls.push({ op: 'restore', args: [] }); const t = this.stack.pop(); if (t) [this.fs, this.ss, this.lineWidth] = t; }
  get fillStyle() { return this.fs; } set fillStyle(v: string) { this.fs = v; this.calls.push({ op: '=fillStyle', args: [v] }); }
  get strokeStyle() { return this.ss; } set strokeStyle(v: string) { this.ss = v; this.calls.push({ op: '=strokeStyle', args: [v] }); }
  styles(op: '=fillStyle' | '=strokeStyle') { return this.calls.filter((c) => c.op === op).map((c) => c.args[0] as string); }
  setTransform(...a: unknown[]) { this.calls.push({ op: 'setTransform', args: a }); }
  fill(p: unknown) { this.calls.push({ op: 'fill', args: [p] }); }
  stroke(p: unknown) { this.calls.push({ op: 'stroke', args: [p] }); }
  ops(op: string) { return this.calls.filter((c) => c.op === op); }
}
const ctxOf = (s: StubCtx) => s as unknown as CanvasRenderingContext2D;

// -- fixtures --

function cellOf(id: number, z: number, polys: DungeonMapPoly[]): DungeonMapCell {
  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
  for (const p of polys) for (let i = 0; i < p.pts.length; i += 2) {
    minX = Math.min(minX, p.pts[i]!); maxX = Math.max(maxX, p.pts[i]!);
    minY = Math.min(minY, p.pts[i + 1]!); maxY = Math.max(maxY, p.pts[i + 1]!);
  }
  return { id, x: minX, y: minY, z, layer: layerOf(z), polys, minX, maxX, minY, maxY };
}
function mapOf(cells: DungeonMapCell[]): DungeonMap {
  const byId = new Map<number, DungeonMapCell>();
  const layers = new Map<number, DungeonMapCell[]>();
  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
  for (const c of cells) {
    byId.set(c.id, c);
    const l = layers.get(c.layer); if (l) l.push(c); else layers.set(c.layer, [c]);
    minX = Math.min(minX, c.minX); maxX = Math.max(maxX, c.maxX); minY = Math.min(minY, c.minY); maxY = Math.max(maxY, c.maxY);
    minZ = Math.min(minZ, c.z); maxZ = Math.max(maxZ, c.z);
  }
  return { landblock: 0x01f60000, cells: byId, layers: new Map([...layers].sort((a, b) => a[0] - b[0])), minX, maxX, minY, maxY, minZ, maxZ };
}
const floorPoly = (x0: number, y0: number, x1: number, y1: number): DungeonMapPoly =>
  ({ kind: 'floor', pts: [x0, y0, x1, y0, x1, y1, x0, y1], zs: new Array<number>(4).fill(0), z: 0, a: 0, b: 0 });

function gridMap(cols: number, rows: number, size: number, z = 0): DungeonMap {
  const cells: DungeonMapCell[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    cells.push(cellOf(r * cols + c + 1, z, [floorPoly(c * size, r * size, (c + 1) * size, (r + 1) * size)]));
  }
  return mapOf(cells);
}
const view = (o: Partial<{ px: number; py: number; pz: number; headingRad: number; ppm: number; half: number; dpr: number }> = {}) =>
  ({ px: 0, py: 0, pz: 0, headingRad: 0, ppm: 90 / 75, half: 90, dpr: 1, ...o });

/** Apply a recorded setTransform(a, b, c, d, e, f) to a landblock-metre point (canvas convention). */
function applyTransform(args: unknown[], x: number, y: number): { x: number; y: number } {
  const [a, b, c, d, e, f] = args as number[];
  return { x: a! * x + c! * y + e!, y: b! * x + d! * y + f! };
}

describe('DungeonRadarLayer', () => {
  it('wall segments keep their true angle', () => {
    // A 45-degree standing polygon: its two farthest points are (2,2) and (8,8).
    const wall: DungeonMapPoly = { kind: 'wall', pts: [2, 2, 8, 8, 8.1, 8, 2.1, 2], zs: new Array<number>(4).fill(1), z: 1, a: 0, b: 2 };
    const f = pathFactory();
    const layer = new DungeonRadarLayer(mapOf([cellOf(1, 0, [floorPoly(0, 0, 10, 10), wall])]), f.make);
    const ctx = new StubCtx();
    layer.drawVector(ctxOf(ctx), view({ px: 5, py: 5 }));
    const wallPaths = f.made.filter((p) => p.segs.length === 2 && p.segs[0]![0] === 'M' && p.segs[1]![0] === 'L');
    expect(wallPaths).toHaveLength(1);
    expect(wallPaths[0]!.segs).toEqual([['M', 2, 2], ['L', 8, 8]]);
    expect(ctx.ops('stroke')).toHaveLength(1);
  });

  it('draws only tiles in view: calls follow the tiles the view reaches, not the cells', () => {
    // 64 x 63 grid of 10 m cells = 4,032 cells in 14 x 14 tiles of 48 m; the player stands at its centre.
    const layer = new DungeonRadarLayer(gridMap(64, 63, 10), pathFactory().make);
    const ctx = new StubCtx();
    const drawn = layer.drawVector(ctxOf(ctx), view({ px: 320, py: 315 }));
    expect(drawn).toBeGreaterThan(0);
    expect(drawn).toBeLessThan(40); // not the dungeon's ~200 tiles
    // One floor path per tile and nothing else in this fixture: one fill per tile drawn.
    expect(ctx.ops('fill')).toHaveLength(drawn);
    expect(ctx.ops('stroke')).toHaveLength(0);
    // The tile walk alone is bounded by the tile count, and every drawn tile is within reach of the view circle.
    expect(layer.lastExamined).toBeGreaterThanOrEqual(drawn);
    expect(layer.lastExamined).toBeLessThan(250);
  });

  it('calls per frame do not grow with the cell count', () => {
    // The same 640 x 630 m footprint as 4,032 cells of 10 m and as 16,128 cells of 5 m: one frame costs about the same.
    const calls = (map: DungeonMap) => {
      const ctx = new StubCtx();
      new DungeonRadarLayer(map, pathFactory().make).drawVector(ctxOf(ctx), view({ px: 320, py: 315 }));
      return ctx.ops('fill').length + ctx.ops('stroke').length;
    };
    const coarse = calls(gridMap(64, 63, 10));
    const fine = calls(gridMap(128, 126, 5));
    expect(coarse).toBeGreaterThan(0);
    // (Tile bounds differ by a cell's overhang, so a call or two; 4x the cells is not 4x the calls.)
    expect(Math.abs(fine - coarse)).toBeLessThanOrEqual(3);
    expect(coarse).toBeLessThan(40);
    expect(fine).toBeLessThan(40);
    // Walls and stairs on every cell: still at most 4 calls per tile in view.
    const rich: DungeonMapCell[] = [];
    for (let r = 0; r < 63; r++) for (let c = 0; c < 64; c++) {
      const x = c * 10; const y = r * 10;
      rich.push(cellOf(r * 64 + c + 1, 0, [floorPoly(x, y, x + 10, y + 10), { kind: 'stairs', pts: [x, y, x + 5, y, x + 5, y + 5], zs: new Array<number>(3).fill(1), z: 1, a: 0, b: 0 },
        { kind: 'wall', pts: [x, y, x + 10, y], zs: new Array<number>(2).fill(1), z: 1, a: 0, b: 2 }, { kind: 'inner', pts: [x, y + 5, x + 10, y + 5], zs: new Array<number>(2).fill(1), z: 1, a: 0, b: 2 }]));
    }
    const richCtx = new StubCtx();
    const drawn = new DungeonRadarLayer(mapOf(rich), pathFactory().make).drawVector(ctxOf(richCtx), view({ px: 320, py: 315 }));
    expect(richCtx.ops('fill').length + richCtx.ops('stroke').length).toBe(4 * drawn);
  });

  it('a cell belongs to one tile (its bounds centre) and the tile reaches the union of its cells\' bounds', () => {
    // Cell A (x 30..40, y 10..20) makes the tile; cell B (x 5..80, y 2..30, centre (42.5, 16): the same tile) overhangs A on all four sides.
    const f = pathFactory();
    const layer = new DungeonRadarLayer(mapOf([cellOf(1, 0, [floorPoly(30, 10, 40, 20)]), cellOf(2, 0, [floorPoly(5, 2, 80, 30)])]), f.make);
    expect(f.made).toHaveLength(1); // both cells merged into the tile's one floor path
    expect(f.made[0]!.segs.filter((sg) => sg[0] === 'Z')).toHaveLength(2);
    // A tiny view (reach 2.5 m, circle 3.5 m) standing inside B but 20+ m outside A, on each side: only the union reaches it.
    for (const [px, py] of [[6, 15], [79, 15], [40, 3], [40, 29]] as const) {
      expect(layer.drawVector(ctxOf(new StubCtx()), view({ px, py, ppm: 4, half: 10 })), `at ${px},${py}`).toBe(1);
    }
    // Beyond the union by more than the circle: nothing.
    for (const [px, py] of [[0, 15], [85, 15], [40, -2], [40, 35]] as const) {
      expect(layer.drawVector(ctxOf(new StubCtx()), view({ px, py, ppm: 4, half: 10 })), `at ${px},${py}`).toBe(0);
    }
  });

  it('draws the same tiles whatever the heading (the view square rotates, its bounding circle does not)', () => {
    const layer = new DungeonRadarLayer(gridMap(64, 63, 10), pathFactory().make);
    const counts = [0, 0.3, Math.PI / 4, 1.2, Math.PI].map((h) => layer.drawVector(ctxOf(new StubCtx()), view({ px: 320, py: 315, headingRad: h })));
    expect(counts[0]).toBeGreaterThan(5);
    expect(new Set(counts).size).toBe(1);
  });

  it('hidden layers are skipped', () => {
    const above = gridMap(3, 3, 10, 30); // 30 m above the player: d = -30, hidden
    const layer = new DungeonRadarLayer(above, pathFactory().make);
    const ctx = new StubCtx();
    expect(layer.drawVector(ctxOf(ctx), view({ px: 15, py: 15, pz: 0 }))).toBe(0);
    expect(ctx.ops('fill')).toHaveLength(0);
    expect(ctx.ops('stroke')).toHaveLength(0);
    // Control: the same cells at the player's own height draw.
    expect(layer.drawVector(ctxOf(new StubCtx()), view({ px: 15, py: 15, pz: 30 }))).toBe(1); // the 9 cells share one tile
  });

  it('transform set once per draw, inside save / restore', () => {
    const layer = new DungeonRadarLayer(gridMap(4, 4, 10), pathFactory().make);
    const ctx = new StubCtx();
    layer.drawVector(ctxOf(ctx), view({ px: 20, py: 20 }));
    const first = ctx.calls.findIndex((c) => c.op === 'fill' || c.op === 'stroke');
    const st = ctx.calls.map((c, i) => (c.op === 'setTransform' ? i : -1)).filter((i) => i >= 0);
    expect(st).toHaveLength(1);
    expect(st[0]!).toBeLessThan(first);
    expect(ctx.calls.findIndex((c) => c.op === 'save')).toBeLessThan(st[0]!);
    expect(ctx.ops('save')).toHaveLength(1);
    expect(ctx.ops('restore')).toHaveLength(1);
    expect(ctx.calls[ctx.calls.length - 1]!.op).toBe('restore');
  });

  it('gives the caller its styles and line width back; touches nothing when no cell is in view', () => {
    const layer = new DungeonRadarLayer(gridMap(4, 4, 10), pathFactory().make);
    const ctx = new StubCtx();
    ctx.fillStyle = 'red'; ctx.strokeStyle = 'blue'; ctx.lineWidth = 7;
    layer.drawVector(ctxOf(ctx), view({ px: 20, py: 20 }));
    expect([ctx.fillStyle, ctx.strokeStyle, ctx.lineWidth]).toEqual(['red', 'blue', 7]);
    const far = new StubCtx();
    expect(layer.drawVector(ctxOf(far), view({ px: 5000, py: 5000 }))).toBe(0);
    expect(far.calls).toHaveLength(0);
  });

  it('recomputes tint colours only when pz changes', () => {
    const layer = new DungeonRadarLayer(gridMap(4, 4, 10), pathFactory().make);
    expect(layer.tintRecomputes).toBe(0);
    layer.drawVector(ctxOf(new StubCtx()), view({ px: 20, py: 20, pz: 0 }));
    expect(layer.tintRecomputes).toBe(1);
    // Same pz, even with a different position and heading: no recompute.
    layer.drawVector(ctxOf(new StubCtx()), view({ px: 21, py: 19, pz: 0, headingRad: 1 }));
    layer.drawVector(ctxOf(new StubCtx()), view({ px: 22, py: 20, pz: 0 }));
    expect(layer.tintRecomputes).toBe(1);
    layer.drawVector(ctxOf(new StubCtx()), view({ px: 20, py: 20, pz: 6 }));
    expect(layer.tintRecomputes).toBe(2);
    // The recomputed colours are the ones for the new pz (a floor one layer below: darkened).
    const ctx = new StubCtx();
    layer.drawVector(ctxOf(ctx), view({ px: 20, py: 20, pz: 6 }));
    expect(ctx.styles('=fillStyle')[0]).toBe('rgba(72, 86, 101, 0.24)');
    expect(layer.tintRecomputes).toBe(2);
  });

  it('a sub-0.1 m change of pz does not recompute the tint; 0.1 m or more does', () => {
    const layer = new DungeonRadarLayer(gridMap(4, 4, 10), pathFactory().make);
    layer.drawVector(ctxOf(new StubCtx()), view({ px: 20, py: 20, pz: 0 }));
    expect(layer.tintRecomputes).toBe(1);
    for (const pz of [0.04, -0.04, 0.02, 0]) layer.drawVector(ctxOf(new StubCtx()), view({ px: 20, py: 20, pz })); // walking a flat floor
    expect(layer.tintRecomputes).toBe(1);
    layer.drawVector(ctxOf(new StubCtx()), view({ px: 20, py: 20, pz: 0.2 }));
    expect(layer.tintRecomputes).toBe(2);
  });

  it('no allocation per draw', () => {
    const f = pathFactory();
    const layer = new DungeonRadarLayer(gridMap(8, 8, 10), f.make);
    const n = f.made.length;
    expect(n).toBeGreaterThan(0);
    layer.drawVector(ctxOf(new StubCtx()), view({ px: 40, py: 40 }));
    layer.drawVector(ctxOf(new StubCtx()), view({ px: 41, py: 40, headingRad: 1 }));
    expect(f.made.length).toBe(n);
  });

  it('transform agrees with projectBlip (north is up at heading 0, ahead is up when facing east)', () => {
    const layer = new DungeonRadarLayer(gridMap(4, 4, 10), pathFactory().make);
    const px = 20; const py = 20;
    const v = (headingRad: number) => view({ px, py, headingRad, ppm: 2, half: 100, dpr: 1 });
    const cases: Array<[number, number, number]> = [
      [0, 0, 10], // heading north, point 10 m north (landblock y grows north)
      [Math.PI / 2, 10, 0], // facing east, point 10 m east
      [0, 7, -3], [1.1, -6, 9], [Math.PI, 4, 4], [4.2, 12, -8],
    ];
    for (const [h, dEast, dNorth] of cases) {
      const ctx = new StubCtx();
      layer.drawVector(ctxOf(ctx), v(h));
      const t = ctx.ops('setTransform')[0]!;
      const got = applyTransform(t.args, px + dEast, py + dNorth);
      // projectBlip: dx east, dz SOUTH, viewRadius = half / ppm = 50 m, half = 100 px.
      const want = projectBlip(dEast, -dNorth, h, 50, 100)!;
      expect(want).not.toBeNull();
      expect(got.x).toBeCloseTo(want.x, 6);
      expect(got.y).toBeCloseTo(want.y, 6);
    }
    // dpr 2: the same projectBlip point, scaled by 2 (pins the half * dpr translation).
    for (const [h, dEast, dNorth] of cases) {
      const ctx = new StubCtx();
      layer.drawVector(ctxOf(ctx), { ...v(h), dpr: 2 });
      const got = applyTransform(ctx.ops('setTransform')[0]!.args, px + dEast, py + dNorth);
      const want = projectBlip(dEast, -dNorth, h, 50, 100)!;
      expect(got.x).toBeCloseTo(want.x * 2, 6);
      expect(got.y).toBeCloseTo(want.y * 2, 6);
    }
    // Pinned directly: above centre means smaller canvas y.
    for (const [h, dEast, dNorth] of [[0, 0, 10], [Math.PI / 2, 10, 0]] as const) {
      const ctx = new StubCtx();
      layer.drawVector(ctxOf(ctx), v(h));
      const p = applyTransform(ctx.ops('setTransform')[0]!.args, px + dEast, py + dNorth);
      expect(p.y).toBeLessThan(100);
      expect(p.x).toBeCloseTo(100, 6);
    }
  });

  it('scales the transform by dpr and sizes lines at one device pixel', () => {
    const layer = new DungeonRadarLayer(mapOf([cellOf(1, 0, [floorPoly(0, 0, 10, 10),
      { kind: 'wall', pts: [0, 0, 10, 0], zs: new Array<number>(2).fill(1), z: 1, a: 0, b: 2 }, { kind: 'inner', pts: [0, 5, 10, 5], zs: new Array<number>(2).fill(1), z: 1, a: 0, b: 2 }])]), pathFactory().make);
    const ctx = new StubCtx();
    const widths: number[] = [];
    const orig = ctx.stroke.bind(ctx);
    ctx.stroke = (p: unknown) => { widths.push(ctx.lineWidth); orig(p); };
    layer.drawVector(ctxOf(ctx), view({ px: 5, py: 5, ppm: 1, half: 90, dpr: 2 }));
    const [a, , , d] = ctx.ops('setTransform')[0]!.args as number[];
    expect(a).toBeCloseTo(2, 9);
    expect(d).toBeCloseTo(-2, 9);
    // 0.5 m and 0.3 m, floored at one device pixel (0.5 world units at ppm*dpr = 2).
    expect(widths).toEqual([0.5, 0.5]);
    // Zoomed in (ppm >= 4, dpr 1): one device pixel is under the metre widths, so those apply: thin 0.3, wall 0.5.
    const ctx4 = new StubCtx();
    const w4: number[] = [];
    const orig4 = ctx4.stroke.bind(ctx4);
    ctx4.stroke = (p: unknown) => { w4.push(ctx4.lineWidth); orig4(p); };
    layer.drawVector(ctxOf(ctx4), view({ px: 5, py: 5, ppm: 4, half: 90, dpr: 1 }));
    expect(w4).toEqual([0.3, 0.5]);
  });

  it('map colours are the pinned ones, tinted by layerTint on top', () => {
    expect(DUNGEON_WALL_COLOR).toBe('#a9bccf');
    expect(DUNGEON_FLOOR_COLOR).toBe('#7890a8');
    expect(DUNGEON_FLOOR_ALPHA).toBe(0.24);
    expect(DUNGEON_STAIRS_COLOR).toBe('#9bb06e');
    expect(DUNGEON_STAIRS_ALPHA).toBe(0.38);
    const cell = cellOf(1, 0, [floorPoly(0, 0, 10, 10),
      { kind: 'stairs', pts: [0, 0, 5, 0, 5, 5], zs: new Array<number>(3).fill(1), z: 1, a: 0, b: 0 },
      { kind: 'wall', pts: [0, 0, 10, 0], zs: new Array<number>(2).fill(1), z: 1, a: 0, b: 2 }, { kind: 'ramped', pts: [0, 5, 10, 5], zs: new Array<number>(2).fill(1), z: 1, a: 0, b: 2 }]);
    // Same layer as the player: no tint. What reaches the canvas is the pinned colours (floor, stairs; walls for both wall paths).
    const ctx = new StubCtx();
    new DungeonRadarLayer(mapOf([cell]), pathFactory().make).drawVector(ctxOf(ctx), view({ px: 5, py: 5, pz: 0 }));
    expect(ctx.styles('=fillStyle')).toEqual(['rgba(120, 144, 168, 0.24)', 'rgba(155, 176, 110, 0.38)']);
    // Full and thin walls share a colour, assigned once per layer.
    expect(ctx.styles('=strokeStyle')).toEqual(['rgba(169, 188, 207, 1)']);
    // A floor one layer below the player (d = 6): darkened by 40%, mul 0.6.
    const below = new StubCtx();
    new DungeonRadarLayer(mapOf([cell]), pathFactory().make).drawVector(ctxOf(below), view({ px: 5, py: 5, pz: 6 }));
    expect(below.styles('=strokeStyle')[0]).toBe('rgba(101, 113, 124, 1)');
    expect(below.styles('=fillStyle')[0]).toBe('rgba(72, 86, 101, 0.24)');
    // A layer above the player is a grey wash (151/255 colour, 121/255 alpha).
    const higher = new StubCtx();
    new DungeonRadarLayer(mapOf([cellOf(1, 6, cell.polys)]), pathFactory().make).drawVector(ctxOf(higher), view({ px: 5, py: 5, pz: 0 }));
    expect(higher.styles('=fillStyle')[0]).toBe('rgba(71, 85, 99, 0.114)');
  });
});
