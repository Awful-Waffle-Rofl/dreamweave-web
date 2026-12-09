/**
 * Cached retail dot sprites for the square radar. Each sprite is the retail
 * pixel pattern (blipPixels) painted at `scale` device px per retail pixel,
 * colour pre-scaled by blipBrightness. Sprites are built once per
 * color|shape|brightness key, so per-frame drawing is a single drawImage.
 */
import {
  blipBrightness, blipPixels, PIN_BLIP_OUTLINE_CSS, PIN_OUTLINE_RADIUS, PIN_SPRITE_RETAIL_PX, pinOutlinePixels, RADAR_BLIP_DIM_FACTOR, RadarBlipShape, scaleBlipColor, selectedPixels,
} from '../RadarBlips.js';

type Sprite = CanvasImageSource & { width: number; height: number };
type Canvas2 = HTMLCanvasElement | OffscreenCanvas;

/** Retail pixels per sprite side: the widest pattern (selected box) is 7x7. */
const SPRITE_RETAIL_PX = 7;
const CENTER = 3;

/** Inner-array slots: shape*2 + dim for shapes 0..7 (7 is the pin diamond), then the selected box. */
const SELECTED_SLOT = 16;
const SLOTS = 18;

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

  /** Sprite side length in device pixels (every shape but the pin, whose sprite is larger: pinSize). */
  get size(): number {
    return SPRITE_RETAIL_PX * this.scale;
  }

  /** Pin sprite side length in device pixels (the pin diamond and its outline, PIN_SPRITE_RETAIL_PX retail px). */
  get pinSize(): number {
    return PIN_SPRITE_RETAIL_PX * this.scale;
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
    const isPin = shape === RadarBlipShape.Pin;
    const c = isPin ? PIN_OUTLINE_RADIUS : CENTER;
    const pixels = shape < 0
      ? selectedPixels(CENTER, CENTER)
      : blipPixels(shape as RadarBlipShape, c, c);
    const outline = isPin ? pinOutlinePixels(c, c) : null;
    const sprite = this.paint(scaleBlipColor(color, dim ? RADAR_BLIP_DIM_FACTOR : 1), pixels, outline, isPin ? this.pinSize : this.size);
    row[slot] = sprite;
    return sprite;
  }

  private paint(color: string, pixels: readonly (readonly [number, number])[], outline: readonly (readonly [number, number])[] | null = null, size: number = this.size): Sprite {
    const canvas = this.makeCanvas(size, size);
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx) throw new Error('RadarSprites: getContext(2d) returned null');
    if (outline) {
      ctx.fillStyle = PIN_BLIP_OUTLINE_CSS;
      for (const [x, y] of outline) ctx.fillRect(x * this.scale, y * this.scale, this.scale, this.scale);
    }
    ctx.fillStyle = color;
    for (const [x, y] of pixels) ctx.fillRect(x * this.scale, y * this.scale, this.scale, this.scale);
    return canvas as Sprite;
  }
}
