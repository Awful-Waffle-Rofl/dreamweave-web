/**
 * The world map's edge strip: the bake no longer draws the world's outermost vertex ring as land
 * (bake/worldMapBake.ts clampBoundaryTypes), and the client approximately repairs the strip and the JPEG ringing
 * around it in pictures baked before that (worldMapEdge.ts, called by worldMapImage.ts for pointers older than
 * EDGE_FIXED_BAKE). No DATs, no DOM.
 */
import { describe, expect, it, vi } from 'vitest';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { EDGE_FIXED_BAKE, FULL_SIZE, SEA_RGB, imageUrl, pointerUrl, serializeWorldMapPointer, type WorldMapPointer } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import {
  WORLD_MAP_BAKE_VERSION, bakeWorldMap, clampBoundaryTypes, GRAIN_TILE,
  type WorldMapLandblock, type WorldMapSource,
} from '../packages/renderer/src/dreamweave/map/bake/worldMapBake.ts';
import { BLOCK, SNAP_L1, bandHeight, repairEdgeStrips, repairSouthBand, repairWestBand, type EdgeCanvas } from '../packages/renderer/src/dreamweave/map/worldMapEdge.ts';
import { WorldMapImageStore } from '../packages/renderer/src/dreamweave/map/worldMapImage.ts';

const S = FULL_SIZE;
const LAND_TYPE = 1, SEA_TYPE = 19, ODD_TYPE = 11; // 11 is what the DATs hold on the world's west and south ring
const SEA_PX = [46, 78, 92, 255];
const T = (type: number): number => type << 2;

function lb(type: (x: number, y: number) => number): WorldMapLandblock {
  const t: number[] = [], h: number[] = [];
  for (let x = 0; x < 9; x++) for (let y = 0; y < 9; y++) { t[x * 9 + y] = T(type(x, y)); h[x * 9 + y] = 0; }
  return { terrain: t, heights: h };
}
const COLOR_OF: Record<number, readonly [number, number, number]> = { 2: [200, 40, 40], 3: [40, 40, 200] };
function source(blocks: Map<string, WorldMapLandblock>): WorldMapSource {
  return {
    readLandblock: (x, y) => blocks.get(`${x},${y}`) ?? null,
    readBuildings: () => [],
    heightTable: Array.from({ length: 256 }, (_, i) => i),
    terrainColors: Array.from({ length: 32 }, (_, t) => COLOR_OF[t] ?? ([100, 200, 100] as const)),
    grain: Array.from({ length: 32 }, () => new Float32Array(GRAIN_TILE * GRAIN_TILE)),
    roadColor: [128, 100, 70],
  };
}
const px = (img: Uint8ClampedArray, x: number, y: number): number[] => { const o = (y * S + x) * 4; return [img[o], img[o + 1], img[o + 2], img[o + 3]]; };
const isSea = (p: number[]): boolean => p[0] === SEA_PX[0] && p[1] === SEA_PX[1] && p[2] === SEA_PX[2];

describe('the bake keeps the world boundary ring out of the picture', () => {
  // the real DATs: the outermost ring is non-sea, the ring inside it is sea
  const west = (x: number): number => (x === 0 ? ODD_TYPE : SEA_TYPE);
  const south = (_x: number, y: number): number => (y === 0 ? ODD_TYPE : SEA_TYPE);
  const east = (x: number): number => (x === 8 ? ODD_TYPE : SEA_TYPE);
  const north = (_x: number, y: number): number => (y === 8 ? ODD_TYPE : SEA_TYPE);

  it('west edge: the first picture column is sea, not the ring type', () => {
    const img = bakeWorldMap(source(new Map([['0,100', lb(west)]])));
    const y = S - 1 - (100 * 16 + 8);
    expect(px(img, 0, y)).toEqual(SEA_PX);
    expect(px(img, 1, y)).toEqual(SEA_PX);
  });

  it('south edge: the last picture row is sea', () => {
    const img = bakeWorldMap(source(new Map([['100,0', lb(south)]])));
    expect(px(img, 100 * 16 + 8, S - 1)).toEqual(SEA_PX);
    expect(px(img, 100 * 16 + 8, S - 2)).toEqual(SEA_PX);
  });

  it('east and north edges likewise', () => {
    expect(px(bakeWorldMap(source(new Map([['254,100', lb(east)]]))), S - 1, S - 1 - (100 * 16 + 8))).toEqual(SEA_PX);
    expect(px(bakeWorldMap(source(new Map([['100,254', lb(north)]]))), 100 * 16 + 8, 0)).toEqual(SEA_PX);
  });

  it('only the world boundary is clamped: the same ring inside the map stays drawn', () => {
    const img = bakeWorldMap(source(new Map([['5,100', lb(west)]])));
    const y = S - 1 - (100 * 16 + 8);
    expect(isSea(px(img, 5 * 16, y))).toBe(false); // land-coloured: type 11 is not water
    expect(isSea(px(img, 5 * 16 + 1, y))).toBe(true);
  });

  it('land on the boundary takes its inward neighbour\'s colour, and stays land', () => {
    // boundary vertices are land type 2 (red), everything inside is land type 3 (blue): a clamp removed leaves red
    const y = S - 1 - (100 * 16 + 8);
    const clamped = bakeWorldMap(source(new Map([['0,100', lb((x) => (x === 0 ? 2 : 3))]])));
    const allInner = bakeWorldMap(source(new Map([['0,100', lb(() => 3)]])));
    const allBoundary = bakeWorldMap(source(new Map([['0,100', lb(() => 2)]])));
    expect(px(clamped, 0, y)).toEqual(px(allInner, 0, y));
    expect(px(clamped, 0, y)).not.toEqual(px(allBoundary, 0, y));
    expect(isSea(px(clamped, 0, y))).toBe(false);
  });

  it('clampBoundaryTypes copies the inward neighbour on exactly the boundary sides', () => {
    const mk = (): Uint8Array => { const v = new Uint8Array(81); for (let x = 0; x < 9; x++) for (let y = 0; y < 9; y++) v[x * 9 + y] = x * 9 + y; return v; };
    const a = mk();
    clampBoundaryTypes(a, 0, 7); // west only
    expect(a[0 * 9 + 4]).toBe(1 * 9 + 4);
    expect(a[8 * 9 + 4]).toBe(8 * 9 + 4);
    expect(a[4 * 9 + 0]).toBe(4 * 9 + 0);
    const b = mk();
    clampBoundaryTypes(b, 7, 0); // south only
    expect(b[4 * 9 + 0]).toBe(4 * 9 + 1);
    expect(b[0 * 9 + 4]).toBe(0 * 9 + 4);
    const c = mk();
    clampBoundaryTypes(c, 7, 7);
    expect(Array.from(c)).toEqual(Array.from(mk()));
  });

  it('the bake version names the change, and the client repairs older pictures only', () => {
    expect(WORLD_MAP_BAKE_VERSION).toBeGreaterThanOrEqual(EDGE_FIXED_BAKE);
  });
});

const SEA = [...SEA_RGB, 255];
const COAST = [180, 160, 110, 255];
const STRIP = [181, 166, 113, 255];

/** A w x h RGBA image of `fill`, with `set` overrides keyed "x,y". */
function image(w: number, h: number, fill: number[], set: Record<string, number[]> = {}): Uint8ClampedArray {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set(set[`${x},${y}`] ?? fill, (y * w + x) * 4);
  return d;
}
const at = (d: Uint8ClampedArray, w: number, x: number, y: number): number[] => Array.from(d.subarray((y * w + x) * 4, (y * w + x) * 4 + 4));

describe('the edge repair, pixel logic (pure)', () => {
  it('band height is the last JPEG block: h % 8, or 8 when h is a multiple of 8', () => {
    expect(bandHeight(4080)).toBe(8);
    expect(bandHeight(1020)).toBe(4);
    expect(bandHeight(30)).toBe(6);
    expect(BLOCK).toBe(8);
  });

  it('west band: sea-ish ringing snaps to exactly sea, a bright strip pixel takes its inward neighbour', () => {
    const w = 8, h = 4;
    const d = image(w, h, SEA, {
      '0,0': STRIP, '1,0': [52, 70, 100, 255], '3,0': [40, 85, 88, 255], // ringing: L1 from sea 21 and 15
      '0,1': STRIP, '1,1': [46, 78, 92, 255],
    });
    repairWestBand(d, w, h);
    expect(at(d, w, 1, 0)).toEqual(SEA);
    expect(at(d, w, 3, 0)).toEqual(SEA);
    expect(at(d, w, 0, 0)).toEqual(SEA); // strip took the snapped inward pixel
    expect(at(d, w, 0, 1)).toEqual(SEA);
  });

  it('coast pixels in the band are untouched, including a strip pixel that is itself coast', () => {
    const w = 8, h = 3;
    const d = image(w, h, SEA, { '0,1': COAST, '1,1': COAST, '2,1': [46 + SNAP_L1 + 1, 78, 92, 255] });
    repairWestBand(d, w, h);
    expect(at(d, w, 1, 1)).toEqual(COAST);
    expect(at(d, w, 2, 1)).toEqual([46 + SNAP_L1 + 1, 78, 92, 255]); // one past the threshold: not snapped
    expect(at(d, w, 0, 1)).toEqual(COAST); // not near sea: takes the inward neighbour, which is coast
  });

  it('the snap threshold is L1 <= SNAP_L1 (inclusive)', () => {
    const w = 8, h = 1;
    const d = image(w, h, SEA, { '4,0': [46 + SNAP_L1, 78, 92, 255], '5,0': [46, 78, 92 - SNAP_L1 - 1, 255] });
    repairWestBand(d, w, h);
    expect(at(d, w, 4, 0)).toEqual(SEA);
    expect(at(d, w, 5, 0)).toEqual([46, 78, 92 - SNAP_L1 - 1, 255]);
  });

  it('south band: last row strip takes the row above, ringing snaps, coast stays', () => {
    const w = 6, bh = 4;
    const d = image(w, bh, SEA, {
      '0,3': STRIP, '1,3': STRIP, '1,2': COAST, // strip over coast: not near sea, takes the coast above it
      '2,1': [50, 74, 96, 255], '2,3': STRIP, // ringing in the band, strip over sea
      '4,0': COAST,
    });
    repairSouthBand(d, w, bh);
    expect(at(d, w, 0, 3)).toEqual(SEA);
    expect(at(d, w, 1, 3)).toEqual(COAST);
    expect(at(d, w, 2, 1)).toEqual(SEA);
    expect(at(d, w, 2, 3)).toEqual(SEA);
    expect(at(d, w, 4, 0)).toEqual(COAST);
  });
});

describe('repairEdgeStrips', () => {
  /** A canvas backed by an RGBA array; records the reads and writes. */
  function rig(w: number, h: number, pixels: Uint8ClampedArray) {
    const store = new Uint8ClampedArray(pixels.length);
    const reads: number[][] = [];
    const writes: number[][] = [];
    const release = vi.fn();
    const g = {
      imageSmoothingEnabled: true,
      drawImage: (_bm: ImageBitmap, x: number, y: number) => { expect([x, y]).toEqual([0, 0]); store.set(pixels); },
      getImageData: (x: number, y: number, bw: number, bh: number) => {
        reads.push([x, y, bw, bh]);
        const data = new Uint8ClampedArray(bw * bh * 4);
        for (let r = 0; r < bh; r++) data.set(store.subarray(((y + r) * w + x) * 4, ((y + r) * w + x + bw) * 4), r * bw * 4);
        return { data };
      },
      putImageData: (img: { data: Uint8ClampedArray }, x: number, y: number) => {
        const bw = img.data.length / 4 / (reads[reads.length - 1][3]);
        const bh = img.data.length / 4 / bw;
        writes.push([x, y, bw, bh]);
        for (let r = 0; r < bh; r++) store.set(img.data.subarray(r * bw * 4, (r + 1) * bw * 4), ((y + r) * w + x) * 4);
      },
    };
    const make = vi.fn((): EdgeCanvas => ({ g, source: { tag: 'source' } as unknown as ImageBitmapSource, release }));
    const bm = { width: w, height: h, close: vi.fn() } as unknown as ImageBitmap;
    const out = { width: w, height: h, close: vi.fn() } as unknown as ImageBitmap;
    const create = vi.fn(async () => out);
    return { store, reads, writes, release, g, make, bm, out, create };
  }

  it('reads back only the west band and the south band, repairs them, closes the original and frees the canvas', async () => {
    const w = 20, h = 22; // south band = 22 % 8 = 6 rows
    const px0 = image(w, h, SEA, { '0,5': STRIP, '1,5': [52, 70, 100, 255], '3,21': STRIP, '9,18': [44, 80, 95, 255], '15,10': COAST });
    const r = rig(w, h, px0);
    const got = await repairEdgeStrips(r.bm, r.make, r.create);
    expect(got).toBe(r.out);
    expect(r.make).toHaveBeenCalledWith(w, h);
    expect(r.g.imageSmoothingEnabled).toBe(false);
    expect(r.reads).toEqual([[0, 0, 8, 22], [0, 16, 20, 6]]);
    expect(r.writes).toEqual([[0, 0, 8, 22], [0, 16, 20, 6]]);
    expect(at(r.store, w, 0, 5)).toEqual(SEA);
    expect(at(r.store, w, 1, 5)).toEqual(SEA);
    expect(at(r.store, w, 3, 21)).toEqual(SEA);
    expect(at(r.store, w, 9, 18)).toEqual(SEA);
    expect(at(r.store, w, 15, 10)).toEqual(COAST); // outside both bands: never touched
    expect((r.bm.close as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((r.out.close as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('a failing createImageBitmap keeps the original open, rethrows, and still frees the canvas', async () => {
    const r = rig(16, 16, image(16, 16, SEA));
    await expect(repairEdgeStrips(r.bm, r.make, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(r.bm.close).not.toHaveBeenCalled();
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('returns the bitmap itself, untouched, when there is no canvas or no createImageBitmap', async () => {
    const r = rig(16, 16, image(16, 16, SEA));
    expect(await repairEdgeStrips(r.bm, () => null, r.create)).toBe(r.bm);
    expect(await repairEdgeStrips(r.bm, r.make, null)).toBe(r.bm);
    expect(r.bm.close).not.toHaveBeenCalled();
    expect(r.reads).toEqual([]);
  });
});

describe('WorldMapImageStore repairs old pictures only', () => {
  const H = (c: string): string => c.repeat(64);
  const PINS = { cell: DAT_PINS.cell!.sha256, portal: DAT_PINS.portal!.sha256 };
  const pointer = (bake: number): WorldMapPointer => ({
    v: 1, cell: PINS.cell, portal: PINS.portal, bake,
    full: { hash: H('c'), bytes: 3_654_990, size: 4080 },
    overview: { hash: H('d'), bytes: 300_000, size: 1020 },
  });
  const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

  function make(bake: number, repairEdges: (bm: ImageBitmap) => Promise<ImageBitmap>, log: (m: string) => void = () => undefined) {
    const body = serializeWorldMapPointer(pointer(bake));
    const store = new WorldMapImageStore({
      baseUrl: '', pins: PINS, log,
      fetchFn: async (url) => {
        const text = url === pointerUrl('') ? body : 'x'.repeat(url === imageUrl(H('d'), '') ? 1020 : 4080);
        return { ok: true, status: 200, text: async () => text, blob: async () => new Blob([text]) };
      },
      decode: async (blob) => ({ width: blob.size, close: () => undefined, decoded: true }) as unknown as ImageBitmap,
      repairEdges,
    });
    return store;
  }
  const repaired = (bm: ImageBitmap): ImageBitmap => ({ width: bm.width, close: () => undefined, repaired: true }) as unknown as ImageBitmap;

  it('a bake-1 pointer: both the overview and the full picture pass through the repair', async () => {
    const seen: number[] = [];
    const store = make(1, async (bm) => { seen.push(bm.width); return repaired(bm); });
    store.acquire();
    await settle();
    expect((store.bitmapFor('overview') as unknown as { repaired?: boolean }).repaired).toBe(true);
    store.setNeedsFull({}, true);
    await settle();
    expect((store.bitmapFor('full') as unknown as { repaired?: boolean }).repaired).toBe(true);
    expect(seen).toEqual([1020, 4080]);
  });

  it('a pointer at EDGE_FIXED_BAKE skips the repair', async () => {
    const repair = vi.fn(async (bm: ImageBitmap) => repaired(bm));
    const store = make(EDGE_FIXED_BAKE, repair);
    store.acquire();
    store.setNeedsFull({}, true);
    await settle();
    expect(store.state).toBe('ready');
    expect(store.hasFull()).toBe(true);
    expect(repair).not.toHaveBeenCalled();
  });

  it('a repair that throws keeps the picture as baked and does not fail the store', async () => {
    const log = vi.fn();
    const store = make(1, async () => { throw new Error('no canvas'); }, log);
    store.acquire();
    await settle();
    expect(store.state).toBe('ready');
    expect((store.bitmapFor('overview') as unknown as { decoded?: boolean }).decoded).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('no canvas'));
  });
});
