/**
 * The world map's edge strip: the bake no longer draws the world's outermost vertex ring as land
 * (bake/worldMapBake.ts clampBoundaryTypes), and the client repairs the strip in pictures baked before that
 * (worldMapEdge.ts, called by worldMapImage.ts for pointers older than EDGE_FIXED_BAKE). No DATs, no DOM.
 */
import { describe, expect, it, vi } from 'vitest';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { EDGE_FIXED_BAKE, FULL_SIZE, imageUrl, pointerUrl, serializeWorldMapPointer, type WorldMapPointer } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import {
  WORLD_MAP_BAKE_VERSION, bakeWorldMap, clampBoundaryTypes, GRAIN_TILE,
  type WorldMapLandblock, type WorldMapSource,
} from '../packages/renderer/src/dreamweave/map/bake/worldMapBake.ts';
import { repairEdgeStrips, type EdgeCanvas } from '../packages/renderer/src/dreamweave/map/worldMapEdge.ts';
import { WorldMapImageStore } from '../packages/renderer/src/dreamweave/map/worldMapImage.ts';

const S = FULL_SIZE;
const LAND_TYPE = 1, SEA_TYPE = 19, ODD_TYPE = 11; // 11 is what the DATs hold on the world's west and south ring
const SEA_RGB = [46, 78, 92, 255];
const T = (type: number): number => type << 2;

function lb(type: (x: number, y: number) => number): WorldMapLandblock {
  const t: number[] = [], h: number[] = [];
  for (let x = 0; x < 9; x++) for (let y = 0; y < 9; y++) { t[x * 9 + y] = T(type(x, y)); h[x * 9 + y] = 0; }
  return { terrain: t, heights: h };
}
function source(blocks: Map<string, WorldMapLandblock>): WorldMapSource {
  return {
    readLandblock: (x, y) => blocks.get(`${x},${y}`) ?? null,
    readBuildings: () => [],
    heightTable: Array.from({ length: 256 }, (_, i) => i),
    terrainColors: Array.from({ length: 32 }, () => [100, 200, 100] as const),
    grain: Array.from({ length: 32 }, () => new Float32Array(GRAIN_TILE * GRAIN_TILE)),
    roadColor: [128, 100, 70],
  };
}
const px = (img: Uint8ClampedArray, x: number, y: number): number[] => { const o = (y * S + x) * 4; return [img[o], img[o + 1], img[o + 2], img[o + 3]]; };
const isSea = (p: number[]): boolean => p[0] === SEA_RGB[0] && p[1] === SEA_RGB[1] && p[2] === SEA_RGB[2];

describe('the bake keeps the world boundary ring out of the picture', () => {
  // the real DATs: the outermost ring is non-sea, the ring inside it is sea
  const west = (x: number): number => (x === 0 ? ODD_TYPE : SEA_TYPE);
  const south = (_x: number, y: number): number => (y === 0 ? ODD_TYPE : SEA_TYPE);
  const east = (x: number): number => (x === 8 ? ODD_TYPE : SEA_TYPE);
  const north = (_x: number, y: number): number => (y === 8 ? ODD_TYPE : SEA_TYPE);

  it('west edge: the first picture column is sea, not the ring type', () => {
    const img = bakeWorldMap(source(new Map([['0,100', lb(west)]])));
    const y = S - 1 - (100 * 16 + 8);
    expect(px(img, 0, y)).toEqual(SEA_RGB);
    expect(px(img, 1, y)).toEqual(SEA_RGB);
  });

  it('south edge: the last picture row is sea', () => {
    const img = bakeWorldMap(source(new Map([['100,0', lb(south)]])));
    expect(px(img, 100 * 16 + 8, S - 1)).toEqual(SEA_RGB);
    expect(px(img, 100 * 16 + 8, S - 2)).toEqual(SEA_RGB);
  });

  it('east and north edges likewise', () => {
    expect(px(bakeWorldMap(source(new Map([['254,100', lb(east)]]))), S - 1, S - 1 - (100 * 16 + 8))).toEqual(SEA_RGB);
    expect(px(bakeWorldMap(source(new Map([['100,254', lb(north)]]))), 100 * 16 + 8, 0)).toEqual(SEA_RGB);
  });

  it('only the world boundary is clamped: the same ring inside the map stays drawn', () => {
    const img = bakeWorldMap(source(new Map([['5,100', lb(west)]])));
    const y = S - 1 - (100 * 16 + 8);
    expect(isSea(px(img, 5 * 16, y))).toBe(false); // land-coloured: type 11 is not water
    expect(isSea(px(img, 5 * 16 + 1, y))).toBe(true);
  });

  it('land that really touches the boundary stays land', () => {
    const img = bakeWorldMap(source(new Map([['0,100', lb(() => LAND_TYPE)]])));
    expect(isSea(px(img, 0, S - 1 - (100 * 16 + 8)))).toBe(false);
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

describe('repairEdgeStrips', () => {
  function rig() {
    const calls: Array<{ what: string; args: unknown[] }> = [];
    const canvas = { tag: 'canvas' } as unknown as CanvasImageSource;
    const g = { imageSmoothingEnabled: true, drawImage: (...args: unknown[]) => { calls.push({ what: 'draw', args }); } };
    const make = vi.fn((): EdgeCanvas => ({ canvas, g, source: { tag: 'source' } as unknown as ImageBitmapSource }));
    const bm = { width: 40, height: 30, close: vi.fn() } as unknown as ImageBitmap;
    const out = { width: 40, height: 30, close: vi.fn() } as unknown as ImageBitmap;
    const create = vi.fn(async () => out);
    return { calls, canvas, g, make, bm, out, create };
  }

  it('copies the second column over the first and the second-last row over the last, then closes the original', async () => {
    const r = rig();
    const got = await repairEdgeStrips(r.bm, r.make, r.create);
    expect(got).toBe(r.out);
    expect(r.make).toHaveBeenCalledWith(40, 30);
    expect(r.g.imageSmoothingEnabled).toBe(false);
    expect(r.calls.map((c) => c.args)).toEqual([
      [r.bm, 0, 0],
      [r.canvas, 1, 0, 1, 30, 0, 0, 1, 30],
      [r.canvas, 0, 28, 40, 1, 0, 29, 40, 1],
    ]);
    expect((r.bm.close as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((r.out.close as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('returns the bitmap itself, untouched, when there is no canvas or no createImageBitmap', async () => {
    const r = rig();
    expect(await repairEdgeStrips(r.bm, () => null, r.create)).toBe(r.bm);
    expect(await repairEdgeStrips(r.bm, r.make, null)).toBe(r.bm);
    expect(r.bm.close).not.toHaveBeenCalled();
    expect(r.calls).toEqual([]);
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
