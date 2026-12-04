/**
 * Cached retail dot sprites for the square radar. Each sprite is the retail
 * pixel pattern (blipPixels) painted at `scale` device px per retail pixel,
 * colour pre-scaled by blipBrightness. Sprites are built once per
 * color|shape|brightness key, so per-frame drawing is a single drawImage.
 */
import {
  blipBrightness, blipPixels, RADAR_BLIP_DIM_FACTOR, scaleBlipColor, selectedPixels, type RadarBlipShape,
} from '../RadarBlips.js';

type Sprite = CanvasImageSource & { width: number; height: number };
type Canvas2 = HTMLCanvasElement | OffscreenCanvas;

/** Retail pixels per sprite side: the widest pattern (selected box) is 7x7. */
const SPRITE_RETAIL_PX = 7;
const CENTER = 3;

/** Inner-array slots: shape*2 + dim for shapes 0..6, then the selected box. */
const SELECTED_SLOT = 14;
const SLOTS = 16;

export class RadarSprites {
  private scale = 1;
  // colour string -> slot array; hits do no allocation (no key string, no closure)
  private cache = new Map<string, (Sprite | undefined)[]>();

  constructor(private readonly makeCanvas: (w: number, h: number) => Canvas2) {}

  /**
   * Device pixels per retail pixel, rounded to a whole number >= 1 so the
   * retail pixels stay crisp at fractional DPR. NaN is ignored. A new value
   * drops every cached sprite.
   */
  setScale(devicePxPerRetailPx: number): void {
    if (Number.isNaN(devicePxPerRetailPx)) return;
    const v = Math.max(1, Math.round(devicePxPerRetailPx));
    if (v === this.scale) return;
    this.scale = v;
    this.cache.clear();
  }

  /** Sprite side length in device pixels. */
  get size(): number {
    return SPRITE_RETAIL_PX * this.scale;
  }

  blip(color: string, shape: RadarBlipShape, dy: number): Sprite {
    const dim = blipBrightness(dy) < 1 ? 1 : 0;
    const slot = shape * 2 + dim;
    const row = this.cache.get(color);
    const hit = row !== undefined ? row[slot] : undefined;
    if (hit !== undefined) return hit;
    return this.build(color, slot, dim, shape);
  }

  /** Retail DrawSelected paints the box in the blip's own (brightness-scaled) colour. */
  selectedBox(color: string, dy: number): Sprite {
    const dim = blipBrightness(dy) < 1 ? 1 : 0;
    const slot = SELECTED_SLOT + dim;
    const row = this.cache.get(color);
    const hit = row !== undefined ? row[slot] : undefined;
    if (hit !== undefined) return hit;
    return this.build(color, slot, dim, -1);
  }

  /** Miss path only: allocation is fine here. */
  private build(color: string, slot: number, dim: number, shape: number): Sprite {
    let row = this.cache.get(color);
    if (!row) {
      row = new Array<Sprite | undefined>(SLOTS).fill(undefined);
      this.cache.set(color, row);
    }
    const pixels = shape < 0
      ? selectedPixels(CENTER, CENTER)
      : blipPixels(shape as RadarBlipShape, CENTER, CENTER);
    const sprite = this.paint(scaleBlipColor(color, dim ? RADAR_BLIP_DIM_FACTOR : 1), pixels);
    row[slot] = sprite;
    return sprite;
  }

  private paint(color: string, pixels: readonly (readonly [number, number])[]): Sprite {
    const size = this.size;
    const canvas = this.makeCanvas(size, size);
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx) throw new Error('RadarSprites: getContext(2d) returned null');
    ctx.fillStyle = color;
    for (const [x, y] of pixels) ctx.fillRect(x * this.scale, y * this.scale, this.scale, this.scale);
    return canvas as Sprite;
  }
}
