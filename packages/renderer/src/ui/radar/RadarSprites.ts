/**
 * Cached retail dot sprites for the square radar. Each sprite is the retail
 * pixel pattern (blipPixels) painted at `scale` device px per retail pixel,
 * colour pre-scaled by blipBrightness. Sprites are built once per
 * color|shape|brightness key, so per-frame drawing is a single drawImage.
 */
import {
  blipBrightness, blipPixels, scaleBlipColor, selectedPixels, type RadarBlipShape,
} from '../RadarBlips.js';

type Sprite = CanvasImageSource & { width: number; height: number };
type Canvas2 = HTMLCanvasElement | OffscreenCanvas;

/** Retail pixels per sprite side: the widest pattern (selected box) is 7x7. */
const SPRITE_RETAIL_PX = 7;
const CENTER = 3;

export class RadarSprites {
  private scale = 1;
  private cache = new Map<string, Sprite>();

  constructor(private readonly makeCanvas: (w: number, h: number) => Canvas2) {}

  /** Device pixels per retail pixel; a new value drops every cached sprite. */
  setScale(devicePxPerRetailPx: number): void {
    if (devicePxPerRetailPx === this.scale) return;
    this.scale = devicePxPerRetailPx;
    this.cache.clear();
  }

  /** Sprite side length in device pixels. */
  get size(): number {
    return Math.ceil(SPRITE_RETAIL_PX * this.scale);
  }

  blip(color: string, shape: RadarBlipShape, dy: number): Sprite {
    const brightness = blipBrightness(dy);
    const key = `${color}|${shape}|${brightness}`;
    let s = this.cache.get(key);
    if (!s) {
      s = this.paint(scaleBlipColor(color, brightness), blipPixels(shape, CENTER, CENTER));
      this.cache.set(key, s);
    }
    return s;
  }

  /** Retail DrawSelected paints the box in the blip's own (brightness-scaled) colour. */
  selectedBox(color: string, dy: number): Sprite {
    const brightness = blipBrightness(dy);
    const key = `selected|${color}|${brightness}`;
    let s = this.cache.get(key);
    if (!s) {
      s = this.paint(scaleBlipColor(color, brightness), selectedPixels(CENTER, CENTER));
      this.cache.set(key, s);
    }
    return s;
  }

  private paint(color: string, pixels: readonly (readonly [number, number])[]): Sprite {
    const size = this.size;
    const canvas = this.makeCanvas(size, size);
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
    ctx.fillStyle = color;
    for (const [x, y] of pixels) ctx.fillRect(x * this.scale, y * this.scale, this.scale, this.scale);
    return canvas as Sprite;
  }
}
