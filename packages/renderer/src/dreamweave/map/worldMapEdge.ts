/**
 * Repair for world map pictures baked before bake version EDGE_FIXED_BAKE (worldMapFormat.ts).
 *
 * Those pictures carry a one pixel strip of land colour down the west edge and along the south edge, drawn from
 * the world's outermost vertex ring (bake/worldMapBake.ts clampBoundaryTypes), which the DATs hold as non-sea
 * terrain. On screen it is a thin line inside the ocean. A re-baked set has no strip and skips this. The repair
 * copies the neighbouring pixel column / row over the strip: no geometry changes, so markers and the click math
 * stay where they were. Done on a canvas copy (two one-pixel drawImage calls, no pixel readback).
 */

/** The slice of a 2D canvas the repair uses (so a test can record the calls). */
export interface EdgeCanvas {
  canvas: CanvasImageSource;
  g: {
    imageSmoothingEnabled: boolean;
    drawImage(...args: unknown[]): void;
  };
  /** The canvas as an ImageBitmap source. */
  source: ImageBitmapSource;
}

export type EdgeCanvasFactory = (w: number, h: number) => EdgeCanvas | null;

const defaultFactory: EdgeCanvasFactory = (w, h) => {
  const c: OffscreenCanvas | HTMLCanvasElement | null =
    typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h)
    : typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: w, height: h })
    : null;
  const g = c?.getContext('2d') as unknown as EdgeCanvas['g'] | null | undefined;
  if (!c || !g) return null;
  return { canvas: c as CanvasImageSource, g, source: c as unknown as ImageBitmapSource };
};

/**
 * `bm` with its west column and south row replaced by their inward neighbours. Returns a NEW bitmap and closes `bm`
 * when it repaired; returns `bm` itself, untouched, when there is no canvas to do it on.
 */
export async function repairEdgeStrips(bm: ImageBitmap, make: EdgeCanvasFactory = defaultFactory, create: ((s: ImageBitmapSource) => Promise<ImageBitmap>) | null = typeof createImageBitmap === 'function' ? createImageBitmap : null): Promise<ImageBitmap> {
  const w = bm.width, h = bm.height;
  if (!(w >= 2) || !(h >= 2) || !create) return bm;
  const c = make(w, h);
  if (!c) return bm;
  c.g.imageSmoothingEnabled = false;
  c.g.drawImage(bm, 0, 0);
  c.g.drawImage(c.canvas, 1, 0, 1, h, 0, 0, 1, h);
  c.g.drawImage(c.canvas, 0, h - 2, w, 1, 0, h - 1, w, 1);
  const out = await create(c.source);
  bm.close();
  return out;
}
