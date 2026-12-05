/**
 * Approximate repair for world map pictures baked before bake version EDGE_FIXED_BAKE (worldMapFormat.ts).
 * Only a re-bake is exact.
 *
 * Those pictures carry a one pixel strip of land colour down the west edge and along the south edge, drawn from
 * the world's outermost vertex ring (bake/worldMapBake.ts clampBoundaryTypes), which the DATs hold as non-sea
 * terrain. The JPEG encoder then spread the strip's ringing over the whole 8 x 8 block it sits in: the west
 * columns 0-7 and the last 8 rows (h % 8 rows when that is not 0; 4 for the 1020 px overview). The repair works
 * on those two bands only: every pixel within SNAP_L1 of the sea colour becomes exactly the sea colour (this
 * removes the ringing over open ocean and leaves real coast alone), and a strip pixel that is NOT near sea takes its
 * inward neighbour. Measured on the hosted bake-1 set the sea pixels in the bands end within about 1 of the
 * re-bake's colour; coast pixels in the bands are unchanged, so a strip pixel on a real coast stays approximate.
 * No geometry changes, so markers and the click math stay where they were.
 */
import { SEA_RGB } from './worldMapFormat.ts';

/** A pixel within this L1 distance of the sea colour is snapped to it. */
export const SNAP_L1 = 40;
/** The JPEG block size the strip's ringing is confined to. */
export const BLOCK = 8;

/** Rows of the south band: the last JPEG block, which is h % 8 rows tall when the image is not a multiple of 8. */
export const bandHeight = (h: number): number => h % BLOCK || BLOCK;

const near = (d: Uint8ClampedArray, o: number): boolean =>
  Math.abs(d[o] - SEA_RGB[0]) + Math.abs(d[o + 1] - SEA_RGB[1]) + Math.abs(d[o + 2] - SEA_RGB[2]) <= SNAP_L1;
const snap = (d: Uint8ClampedArray, o: number): void => { d[o] = SEA_RGB[0]; d[o + 1] = SEA_RGB[1]; d[o + 2] = SEA_RGB[2]; };
const copy = (d: Uint8ClampedArray, to: number, from: number): void => { d[to] = d[from]; d[to + 1] = d[from + 1]; d[to + 2] = d[from + 2]; };

/** The west band, `w` columns (column 0 is the strip) by `h` rows of RGBA, edited in place. */
export function repairWestBand(d: Uint8ClampedArray, w: number, h: number): void {
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    const stripIsSea = near(d, row);
    for (let x = 0; x < w; x++) if (near(d, row + x * 4)) snap(d, row + x * 4);
    if (!stripIsSea && w > 1) copy(d, row, row + 4);
  }
}

/** The south band, `w` columns by `bh` rows of RGBA (the last row is the strip), edited in place. */
export function repairSouthBand(d: Uint8ClampedArray, w: number, bh: number): void {
  const last = (bh - 1) * w * 4;
  const stripIsSea = new Uint8Array(w);
  for (let x = 0; x < w; x++) stripIsSea[x] = near(d, last + x * 4) ? 1 : 0;
  for (let i = 0; i < w * bh; i++) if (near(d, i * 4)) snap(d, i * 4);
  if (bh > 1) for (let x = 0; x < w; x++) if (!stripIsSea[x]) copy(d, last + x * 4, last - w * 4 + x * 4);
}

/** The slice of a 2D canvas the repair uses (so a test can back it with an array). */
export interface EdgeCanvas {
  g: {
    imageSmoothingEnabled: boolean;
    drawImage(bm: ImageBitmap, x: number, y: number): void;
    getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
    putImageData(img: { data: Uint8ClampedArray }, x: number, y: number): void;
  };
  /** The canvas as an ImageBitmap source. */
  source: ImageBitmapSource;
  /** Frees the backing store. */
  release(): void;
}

export type EdgeCanvasFactory = (w: number, h: number) => EdgeCanvas | null;

const defaultFactory: EdgeCanvasFactory = (w, h) => {
  const c: OffscreenCanvas | HTMLCanvasElement | null =
    typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h)
    : typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: w, height: h })
    : null;
  const g = c?.getContext('2d', { willReadFrequently: true }) as unknown as EdgeCanvas['g'] | null | undefined;
  if (!c || !g) return null;
  return { g, source: c as unknown as ImageBitmapSource, release: () => { c.width = 0; c.height = 0; } };
};

/**
 * `bm` with the edge bands repaired. Returns a NEW bitmap and closes `bm` when it repaired; returns `bm` itself,
 * untouched, when there is no canvas to do it on. Only the two thin bands are read back, never the whole picture.
 */
export async function repairEdgeStrips(
  bm: ImageBitmap,
  make: EdgeCanvasFactory = defaultFactory,
  create: ((s: ImageBitmapSource) => Promise<ImageBitmap>) | null = typeof createImageBitmap === 'function' ? createImageBitmap : null,
): Promise<ImageBitmap> {
  const w = bm.width, h = bm.height;
  if (!(w >= 2) || !(h >= 2) || !create) return bm;
  const c = make(w, h);
  if (!c) return bm;
  try {
    c.g.imageSmoothingEnabled = false;
    c.g.drawImage(bm, 0, 0);
    const bw = Math.min(BLOCK, w);
    const west = c.g.getImageData(0, 0, bw, h);
    repairWestBand(west.data, bw, h);
    c.g.putImageData(west, 0, 0);
    const bh = Math.min(bandHeight(h), h);
    const south = c.g.getImageData(0, h - bh, w, bh); // read after the west put, so the corner is repaired once
    repairSouthBand(south.data, w, bh);
    c.g.putImageData(south, 0, h - bh);
    const out = await create(c.source);
    bm.close();
    return out;
  } finally {
    c.release();
  }
}
