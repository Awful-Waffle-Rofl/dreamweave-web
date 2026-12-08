/**
 * The dungeon radar layer's cached map bitmap (Ruling Q): in steady state a frame is ONE drawImage and no fill or stroke;
 * the bitmap is re-rendered (by vector, north-up, into an offscreen canvas) only when the zoom, size, dpr, shown layers or
 * 0.5 m tint step change, or the view square could reach its edge; a released layer frees it.
 */
import { describe, it, expect } from 'vitest';
import {
  DungeonRadarLayer, BITMAP_MARGIN, BITMAP_MAX_SIDE, BITMAP_WALL_WIDTH_PX, type Path2DLike, type BitmapLike,
} from '../packages/renderer/src/ui/radar/DungeonRadarLayer.js';
import { layerOf, type DungeonMap, type DungeonMapCell, type DungeonMapPoly } from '../packages/renderer/src/ui/maps/dungeonMapModel.js';

const noPath = (): Path2DLike => ({ moveTo() {}, lineTo() {}, closePath() {} });

/** A recording 2D context (the main canvas and the fake bitmap's both). */
class RecCtx {
  ops: Array<[string, ...unknown[]]> = [];
  fillStyle = ''; strokeStyle = ''; lineWidth = 1;
  save() { this.ops.push(['save']); }
  restore() { this.ops.push(['restore']); }
  setTransform(...a: unknown[]) { this.ops.push(['setTransform', ...a]); }
  clearRect(...a: unknown[]) { this.ops.push(['clearRect', ...a]); }
  fill() { this.ops.push(['fill']); }
  stroke() { this.ops.push(['stroke', this.lineWidth]); }
  drawImage(...a: unknown[]) { this.ops.push(['drawImage', ...a]); }
  n(op: string): number { return this.ops.filter((o) => o[0] === op).length; }
  last(op: string): unknown[] { const l = [...this.ops].reverse().find((o) => o[0] === op); return l ? l.slice(1) : []; }
}
const asCtx = (c: RecCtx) => c as unknown as CanvasRenderingContext2D;

class FakeBitmap implements BitmapLike {
  ctx = new RecCtx();
  constructor(public width: number, public height: number) {}
  getContext(): CanvasRenderingContext2D { return asCtx(this.ctx); }
}
function rig(map: DungeonMap, deferBake = false) {
  const made: FakeBitmap[] = [];
  const layer = new DungeonRadarLayer(map, noPath, deferBake, (w, h) => { const b = new FakeBitmap(w, h); made.push(b); return b; });
  return { layer, made };
}

const floorPoly = (x0: number, y0: number, x1: number, y1: number): DungeonMapPoly =>
  ({ kind: 'floor', pts: [x0, y0, x1, y0, x1, y1, x0, y1], zs: new Array<number>(4).fill(0), z: 0, a: 0, b: 0 });
function cellOf(id: number, z: number, polys: DungeonMapPoly[]): DungeonMapCell {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of polys) for (let i = 0; i < p.pts.length; i += 2) {
    minX = Math.min(minX, p.pts[i]!); maxX = Math.max(maxX, p.pts[i]!);
    minY = Math.min(minY, p.pts[i + 1]!); maxY = Math.max(maxY, p.pts[i + 1]!);
  }
  return { id, x: minX, y: minY, z, layer: layerOf(z), polys, minX, maxX, minY, maxY };
}
function mapOf(cells: DungeonMapCell[]): DungeonMap {
  const byId = new Map<number, DungeonMapCell>();
  const layers = new Map<number, DungeonMapCell[]>();
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const c of cells) {
    byId.set(c.id, c);
    const l = layers.get(c.layer); if (l) l.push(c); else layers.set(c.layer, [c]);
    minX = Math.min(minX, c.minX); maxX = Math.max(maxX, c.maxX); minY = Math.min(minY, c.minY); maxY = Math.max(maxY, c.maxY);
    minZ = Math.min(minZ, c.z); maxZ = Math.max(maxZ, c.z);
  }
  return { landblock: 0x01f60000, cells: byId, layers: new Map([...layers].sort((a, b) => a[0] - b[0])), minX, maxX, minY, maxY, minZ, maxZ };
}
function gridMap(cols: number, rows: number, size: number, z = 0): DungeonMap {
  const cells: DungeonMapCell[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) cells.push(cellOf(r * cols + c + 1, z, [floorPoly(c * size, r * size, (c + 1) * size, (r + 1) * size)]));
  return mapOf(cells);
}
const view = (o: Partial<{ px: number; py: number; pz: number; headingRad: number; ppm: number; half: number; dpr: number }> = {}) =>
  ({ px: 320, py: 315, pz: 0, headingRad: 0, ppm: 90 / 75, half: 90, dpr: 1, ...o });
/** The view circle's radius in metres for a view (what the margin is a multiple of). */
const rvOf = (v: { ppm: number; half: number }) => (v.half / v.ppm) * Math.SQRT2;

describe('DungeonRadarLayer map bitmap', () => {
  it('steady state is one drawImage and no fill or stroke per frame, whatever the heading, and the player moving within the margin', () => {
    const { layer, made } = rig(gridMap(64, 63, 10));
    const v0 = view();
    layer.draw(asCtx(new RecCtx()), v0);
    expect(layer.bitmapRenders).toBe(1);
    expect(made).toHaveLength(1);
    const slack = (BITMAP_MARGIN - 1) * rvOf(v0);
    for (let i = 0; i < 60; i++) {
      const ctx = new RecCtx();
      const t = (i / 59) * 0.9 * slack;
      expect(layer.draw(asCtx(ctx), view({ px: 320 + t, py: 315 - t / 2, headingRad: i * 0.37 }))).toBe(1);
      expect(ctx.n('drawImage')).toBe(1);
      expect(ctx.n('fill')).toBe(0);
      expect(ctx.n('stroke')).toBe(0);
      expect(ctx.n('setTransform')).toBe(1);
      expect(ctx.n('save')).toBe(1);
      expect(ctx.n('restore')).toBe(1);
    }
    expect(layer.bitmapRenders).toBe(1); // moving and turning within the margin re-rendered nothing
    expect(made).toHaveLength(1);
  });

  it('re-renders when the player moves far enough that the view square could reach the bitmap edge, and only then', () => {
    const v0 = view();
    const slack = (BITMAP_MARGIN - 1) * rvOf(v0);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const { layer } = rig(gridMap(64, 63, 10));
      layer.draw(asCtx(new RecCtx()), v0);
      layer.draw(asCtx(new RecCtx()), view({ px: 320 + dx * slack * 0.98, py: 315 + dy * slack * 0.98 }));
      expect(layer.bitmapRenders, `within ${dx},${dy}`).toBe(1);
      layer.draw(asCtx(new RecCtx()), view({ px: 320 + dx * slack * 1.05, py: 315 + dy * slack * 1.05 }));
      expect(layer.bitmapRenders, `beyond ${dx},${dy}`).toBe(2);
      // The new anchor is the player's place: the same spot again re-renders nothing.
      layer.draw(asCtx(new RecCtx()), view({ px: 320 + dx * slack * 1.05, py: 315 + dy * slack * 1.05, headingRad: 2 }));
      expect(layer.bitmapRenders).toBe(2);
    }
  });

  it('each of zoom, size and dpr (either direction: a smaller view still sits inside the old cover) causes exactly one re-render', () => {
    const cases: Array<[string, Parameters<typeof view>[0]]> = [
      ['zoom out', { ppm: 90 / 100 }], ['zoom in', { ppm: 90 / 50 }], ['size up', { half: 120 }], ['size down', { half: 60 }], ['dpr', { dpr: 2 }],
    ];
    for (const [name, change] of cases) {
      const { layer } = rig(gridMap(64, 63, 10));
      layer.draw(asCtx(new RecCtx()), view());
      layer.draw(asCtx(new RecCtx()), view());
      expect(layer.bitmapRenders, `${name} before`).toBe(1);
      layer.draw(asCtx(new RecCtx()), view(change));
      expect(layer.bitmapRenders, `${name} change`).toBe(2);
      layer.draw(asCtx(new RecCtx()), view(change));
      layer.draw(asCtx(new RecCtx()), view({ ...change, headingRad: 1 }));
      expect(layer.bitmapRenders, `${name} again`).toBe(2);
    }
  });

  it('the tint key re-renders once per 0.5 m step of z, not per frame: climbing a stair at 0.02 m per frame', () => {
    const { layer } = rig(gridMap(8, 8, 10));
    let frames = 0;
    for (let z = 0; z <= 6.0001; z += 0.02) { layer.draw(asCtx(new RecCtx()), view({ px: 40, py: 40, pz: z })); frames++; }
    expect(frames).toBe(301);
    // 6 m / 0.5 m = 12 steps (plus the first render): at most 13, against 301 frames.
    expect(layer.bitmapRenders).toBeGreaterThanOrEqual(12);
    expect(layer.bitmapRenders).toBeLessThanOrEqual(13);
    // Standing still (or a 0.2 m bob inside one step) re-renders nothing.
    const before = layer.bitmapRenders;
    for (const z of [6, 6.1, 5.95, 6.2, 6.0]) layer.draw(asCtx(new RecCtx()), view({ px: 40, py: 40, pz: z }));
    expect(layer.bitmapRenders).toBe(before);
  });

  it('a change of the shown-layer set re-renders even inside one tint step', () => {
    // A layer L is hidden while z - L < -10: with L = 12 it appears at z = 2. 1.8 and 2.2 m round to the same 0.5 m step.
    expect(layerOf(12)).toBe(12);
    const cells = [cellOf(1, 0, [floorPoly(0, 0, 20, 20)]), cellOf(2, 12, [floorPoly(0, 0, 20, 20)])];
    const { layer } = rig(mapOf(cells));
    layer.draw(asCtx(new RecCtx()), view({ px: 10, py: 10, pz: 1.8 }));
    expect(layer.bitmapRenders).toBe(1);
    expect(Math.round(1.8 / 0.5) === Math.round(2.2 / 0.5)).toBe(true); // the same tint step
    layer.draw(asCtx(new RecCtx()), view({ px: 10, py: 10, pz: 2.2 }));
    expect(layer.bitmapRenders).toBe(2);
    layer.draw(asCtx(new RecCtx()), view({ px: 10, py: 10, pz: 2.15 }));
    expect(layer.bitmapRenders).toBe(2);
  });

  it('a released layer drops its bitmap; the next draw makes it again', () => {
    const { layer, made } = rig(gridMap(8, 8, 10));
    layer.draw(asCtx(new RecCtx()), view({ px: 40, py: 40 }));
    expect(layer.hasBitmap).toBe(true);
    const bmp = made[0]!;
    expect(bmp.width).toBeGreaterThan(0);
    layer.dispose();
    expect(layer.hasBitmap).toBe(false);
    expect(bmp.width).toBe(0); expect(bmp.height).toBe(0); // the backing store is freed, not just forgotten
    layer.dispose(); // idempotent
    const ctx = new RecCtx();
    layer.draw(asCtx(ctx), view({ px: 40, py: 40 }));
    expect(layer.hasBitmap).toBe(true);
    expect(layer.bitmapRenders).toBe(2);
    expect(ctx.n('drawImage')).toBe(1);
  });

  it('the bitmap is sized to cover the view circle with the margin, capped at the largest side', () => {
    const v = view({ half: 240, ppm: 240 / 75, dpr: 1 }); // 480 px at 75 m
    const { layer, made } = rig(gridMap(64, 63, 10));
    layer.draw(asCtx(new RecCtx()), v);
    expect(made[0]!.width).toBe(Math.ceil(2 * rvOf(v) * BITMAP_MARGIN * v.ppm));
    expect(made[0]!.width).toBe(made[0]!.height);
    // 480 px at dpr 2 and 200 m would need more than the cap: lower resolution, not a bigger canvas.
    const big = view({ half: 240, ppm: 240 / 200, dpr: 2 });
    const r2 = rig(gridMap(64, 63, 10));
    r2.layer.draw(asCtx(new RecCtx()), big);
    expect(r2.made[0]!.width).toBeLessThanOrEqual(BITMAP_MAX_SIDE);
    const huge = view({ half: 240, ppm: 240 / 20, dpr: 3 }); // 20 m at 480 px, dpr 3: still covers 1.25 x
    const r3 = rig(gridMap(64, 63, 10));
    r3.layer.draw(asCtx(new RecCtx()), huge);
    expect(r3.made[0]!.width).toBeLessThanOrEqual(BITMAP_MAX_SIDE);
    // Over the cap the view circle is still covered (the pixels per metre drop to fit, the transform scales it back up).
    const capped = rig(gridMap(64, 63, 10));
    const vc = view({ half: 240, ppm: 240 / 200, dpr: 4 });
    capped.layer.draw(asCtx(new RecCtx()), vc);
    expect(capped.made[0]!.width).toBe(BITMAP_MAX_SIDE);
    const ctx = new RecCtx();
    capped.layer.draw(asCtx(ctx), vc);
    const t = ctx.last('setTransform') as number[];
    // The blit scale a/pB: bitmap px per metre is below the view's, so the drawn scale is above 1 device px per bitmap px.
    expect(Math.hypot(t[0]!, t[1]!)).toBeGreaterThan(1);
  });

  describe('wall width in the bitmap render (Ruling U)', () => {
    const wallCell = () => cellOf(1, 0, [floorPoly(0, 0, 20, 20),
      { kind: 'wall', pts: [0, 0, 20, 0], zs: new Array<number>(2).fill(1), z: 1, a: 0, b: 2 }, { kind: 'inner', pts: [0, 10, 20, 10], zs: new Array<number>(2).fill(1), z: 1, a: 0, b: 2 }]);
    const strokeWidths = (g: RecCtx) => g.ops.filter((o) => o[0] === 'stroke').map((o) => o[1] as number);

    it('is BITMAP_WALL_WIDTH_PX bitmap px (1.5), full and thin walls alike, where the metre widths are thinner', () => {
      expect(BITMAP_WALL_WIDTH_PX).toBe(1.5);
      const { layer, made } = rig(mapOf([wallCell()]));
      const v = view({ px: 10, py: 10, ppm: 1.2, half: 240, dpr: 1 }); // 200-metre-ish zoom: 0.5 m is 0.6 px, 0.3 m is 0.36 px
      layer.draw(asCtx(new RecCtx()), v);
      const widths = strokeWidths(made[0]!.ctx);
      expect(widths).toHaveLength(2); // thin, then full
      const pB = v.ppm * v.dpr; // not capped: bitmap px per metre = the view's device px per metre
      for (const w of widths) expect(w * pB).toBeCloseTo(BITMAP_WALL_WIDTH_PX, 9);
    });

    it('is 1.5 device px of the radar, not of the bitmap, when the size cap lowers the bitmap resolution', () => {
      const { layer, made } = rig(mapOf([wallCell()]));
      const v = view({ px: 10, py: 10, ppm: 0.9, half: 480, dpr: 3 }); // needs about 5100 px: capped at 2048; 1.5 px is 0.56 m, over the 0.5 m wall
      layer.draw(asCtx(new RecCtx()), v);
      const bmp = made[0]!;
      expect(bmp.width).toBe(BITMAP_MAX_SIDE);
      const pB = bmp.width / (2 * rvOf(v) * BITMAP_MARGIN); // the bitmap's own px per metre, below ppm * dpr
      expect(pB).toBeLessThan(v.ppm * v.dpr);
      for (const w of strokeWidths(bmp.ctx)) {
        expect(w * pB).toBeCloseTo((BITMAP_WALL_WIDTH_PX * pB) / (v.ppm * v.dpr), 9); // bitmap px
        expect(w * v.ppm * v.dpr).toBeCloseTo(BITMAP_WALL_WIDTH_PX, 9); // device px on screen
      }
    });

    it('is a floor: a wall wider than that in metres keeps its width zoomed in, and drawVector keeps its 1 px floor', () => {
      const { layer, made } = rig(mapOf([wallCell()]));
      layer.draw(asCtx(new RecCtx()), view({ px: 10, py: 10, ppm: 20, half: 240, dpr: 1 })); // 0.5 m = 10 px, 0.3 m = 6 px
      expect(strokeWidths(made[0]!.ctx)).toEqual([0.3, 0.5]);
      const vec = new RecCtx();
      rig(mapOf([wallCell()])).layer.drawVector(asCtx(vec), view({ px: 10, py: 10, ppm: 1.2, half: 240, dpr: 1 }));
      for (const w of strokeWidths(vec)) expect(w * 1.2).toBeCloseTo(1, 9); // the vector draw is unchanged: one device px
    });
  });

  it('the blit lands every map point where the vector draw puts it (rotation, offset, dpr, a player off the anchor)', () => {
    const map = gridMap(8, 8, 10);
    const cases = [
      { px: 40, py: 40, headingRad: 0, dpr: 1 }, { px: 41.5, py: 38, headingRad: 1.1, dpr: 1 },
      { px: 43, py: 42, headingRad: 4.2, dpr: 2 }, { px: 39, py: 44, headingRad: Math.PI, dpr: 1.5 },
    ];
    for (const c of cases) {
      const base = { ppm: 2, half: 100 };
      const { layer, made } = rig(map);
      const anchor = view({ ...base, px: 40, py: 40, dpr: c.dpr }); // the first draw anchors the bitmap at (40, 40)
      layer.draw(asCtx(new RecCtx()), anchor);
      const v = view({ ...base, ...c });
      const ctx = new RecCtx();
      layer.draw(asCtx(ctx), v);
      expect(layer.bitmapRenders, 'the second view stays within the margin').toBe(1);
      // The bitmap's own map -> pixel transform (what the vector render set on the bitmap's context)...
      const [ba, bb, bc, bd, be, bf] = made[0]!.ctx.last('setTransform').length ? (made[0]!.ctx.ops.filter((o) => o[0] === 'setTransform')[1]!.slice(1) as number[]) : [];
      // ...composed with the blit transform must equal the direct map -> device transform of the vector draw.
      const [A, B, C, D, E, F] = ctx.last('setTransform') as number[];
      const s = v.ppm * v.dpr; const cs = Math.cos(v.headingRad); const sn = Math.sin(v.headingRad);
      const va = s * cs, vb = -s * sn, vc2 = -s * sn, vd = -s * cs;
      const ve = v.half * v.dpr - (va * v.px + vc2 * v.py), vf = v.half * v.dpr - (vb * v.px + vd * v.py);
      for (const [x, y] of [[40, 40], [45, 33], [30, 47], [50, 50]] as const) {
        const i = ba! * x + bc! * y + be!; const j = bb! * x + bd! * y + bf!; // bitmap pixel of the map point
        const gotX = A! * i + C! * j + E!; const gotY = B! * i + D! * j + F!;
        expect(gotX, `x ${x},${y} h${c.headingRad}`).toBeCloseTo(va * x + vc2 * y + ve, 6);
        expect(gotY, `y ${x},${y} h${c.headingRad}`).toBeCloseTo(vb * x + vd * y + vf, 6);
      }
    }
  });

  it('the render is the vector draw: north-up into the bitmap, which is cleared first, and its calls stay bounded', () => {
    const { layer, made } = rig(gridMap(64, 63, 10));
    layer.draw(asCtx(new RecCtx()), view({ headingRad: 2.3 }));
    const g = made[0]!.ctx;
    expect(g.n('clearRect')).toBe(1);
    expect(g.ops.findIndex((o) => o[0] === 'clearRect')).toBeLessThan(g.ops.findIndex((o) => o[0] === 'fill'));
    const t = g.ops.filter((o) => o[0] === 'setTransform')[1]!.slice(1) as number[];
    // Heading 0 in bitmap space: x east maps to +x, y north to -y (off-diagonals 0).
    expect(t[0]!).toBeGreaterThan(0); expect(t[3]!).toBeLessThan(0);
    expect(Math.abs(t[1]!)).toBeLessThan(1e-9); expect(Math.abs(t[2]!)).toBeLessThan(1e-9);
    expect(g.n('fill') + g.n('stroke')).toBeGreaterThan(0);
    expect(g.n('fill') + g.n('stroke')).toBeLessThan(80);
  });

  it('draws nothing at all (no drawImage) when no tile of a shown layer reaches the view', () => {
    const { layer } = rig(gridMap(4, 4, 10));
    const ctx = new RecCtx();
    expect(layer.draw(asCtx(ctx), view({ px: 5000, py: 5000 }))).toBe(0);
    expect(ctx.ops).toHaveLength(0);
    const up = rig(gridMap(4, 4, 10, 30)); // 30 m above the player: hidden
    const c2 = new RecCtx();
    expect(up.layer.draw(asCtx(c2), view({ px: 20, py: 20, pz: 0 }))).toBe(0);
    expect(c2.ops).toHaveLength(0);
  });

  it('an unbaked layer (bake still running) draws by vector and makes no bitmap', () => {
    const { layer, made } = rig(gridMap(8, 8, 10), true);
    const ctx = new RecCtx();
    layer.draw(asCtx(ctx), view({ px: 40, py: 40 }));
    expect(made).toHaveLength(0);
    expect(layer.hasBitmap).toBe(false);
    expect(ctx.n('drawImage')).toBe(0);
    layer.bakeStep(() => Infinity);
    layer.draw(asCtx(new RecCtx()), view({ px: 40, py: 40 }));
    expect(made).toHaveLength(1);
  });

  it('gives the caller its transform and styles back around the blit', () => {
    const { layer } = rig(gridMap(8, 8, 10));
    const ctx = new RecCtx();
    layer.draw(asCtx(ctx), view({ px: 40, py: 40 }));
    const ops = ctx.ops.map((o) => o[0]);
    expect(ops).toEqual(['save', 'setTransform', 'drawImage', 'restore']);
  });
});
