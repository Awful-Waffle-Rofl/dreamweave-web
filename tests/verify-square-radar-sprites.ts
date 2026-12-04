import { describe, it, expect } from 'vitest';
import { blipPixels, scaleBlipColor, RadarBlipShape } from '../packages/renderer/src/ui/RadarBlips.js';
import { RadarSprites } from '../packages/renderer/src/ui/radar/RadarSprites.js';

type Rect = { fill: unknown; x: number; y: number; w: number; h: number };
function stubFactory() {
  const made: { w: number; h: number; rects: Rect[] }[] = [];
  const make = (w: number, h: number) => {
    const rec = { w, h, rects: [] as Rect[] };
    made.push(rec);
    const ctx = {
      fillStyle: '' as unknown,
      fillRect(x: number, y: number, rw: number, rh: number) { rec.rects.push({ fill: this.fillStyle, x, y, w: rw, h: rh }); },
    };
    return { width: w, height: h, getContext: () => ctx } as unknown as HTMLCanvasElement;
  };
  return { made, make };
}

describe('RadarSprites', () => {
  it('caches by color|shape|brightness', () => {
    const { made, make } = stubFactory();
    const s = new RadarSprites(make);
    const a = s.blip('#ff0000', RadarBlipShape.Default, 0);
    const b = s.blip('#ff0000', RadarBlipShape.Default, 2);
    expect(b).toBe(a);
    expect(made.length).toBe(1);
  });
  it('crossing the 5 m threshold gives a different sprite', () => {
    const { make } = stubFactory();
    const s = new RadarSprites(make);
    expect(s.blip('#ff0000', RadarBlipShape.Default, 0)).not.toBe(s.blip('#ff0000', RadarBlipShape.Default, 6));
  });
  it('paints exactly the retail pixels scaled', () => {
    const { made, make } = stubFactory();
    const s = new RadarSprites(make);
    s.setScale(3);
    const c = 3;
    s.blip('#00ff00', RadarBlipShape.ThreatAllegiance, 0);
    const got = made[0].rects.map(r => `${r.x},${r.y},${r.w},${r.h}`).sort();
    const want = blipPixels(RadarBlipShape.ThreatAllegiance, c, c).map(([x, y]) => `${x * 3},${y * 3},3,3`).sort();
    expect(got).toEqual(want);
    expect(made[0].rects.every(r => r.fill === '#00ff00')).toBe(true);
  });
  it('dim sprite uses the brightness-scaled colour', () => {
    const { made, make } = stubFactory();
    const s = new RadarSprites(make);
    s.blip('#ffffff', RadarBlipShape.Default, 9);
    expect(made[0].rects[0].fill).toBe('#a6a6a6');
  });
  it('setScale with a new value rebuilds at the new size; same value keeps cache', () => {
    const { made, make } = stubFactory();
    const s = new RadarSprites(make);
    const a = s.blip('#ff0000', RadarBlipShape.Default, 0);
    const size1 = s.size;
    s.setScale(1);
    expect(s.blip('#ff0000', RadarBlipShape.Default, 0)).toBe(a);
    s.setScale(2);
    expect(s.size).toBe(size1 * 2);
    const b = s.blip('#ff0000', RadarBlipShape.Default, 0);
    expect(b).not.toBe(a);
    expect(made[made.length - 1].w).toBe(size1 * 2);
    expect(b.width).toBe(size1 * 2);
  });
  it('selectedBox is cached per colour+brightness, 20 retail pixels, in the scaled blip colour', () => {
    const { made, make } = stubFactory();
    const s = new RadarSprites(make);
    const a = s.selectedBox('#ff0000', 0);
    expect(s.selectedBox('#ff0000', 1)).toBe(a);
    expect(made[0].rects.length).toBe(20);
    expect(made[0].rects.every(r => r.fill === '#ff0000')).toBe(true);
    expect(s.selectedBox('#00ff00', 0)).not.toBe(a);
    s.selectedBox('#ffffff', 9);
    expect(made[made.length - 1].rects[0].fill).toBe(scaleBlipColor('#ffffff', 0.65));
    expect(s.selectedBox('#ff0000', 9)).not.toBe(a);
    expect(s.selectedBox('#ff0000', 9)).toBe(s.selectedBox('#ff0000', -6));
  });
  it('repeated hits return the same object and build once', () => {
    const { made, make } = stubFactory();
    const s = new RadarSprites(make);
    const a = s.blip('#123456', RadarBlipShape.Fellowship, 1);
    const sel = s.selectedBox('#123456', 1);
    for (let i = 0; i < 100; i++) {
      expect(s.blip('#123456', RadarBlipShape.Fellowship, 2)).toBe(a);
      expect(s.selectedBox('#123456', 2)).toBe(sel);
    }
    expect(made.length).toBe(2);
  });
  it('dim boundary matches blipBrightness: 4.99 bright, 5.0 and -6 dim', () => {
    const { make } = stubFactory();
    const s = new RadarSprites(make);
    const bright = s.blip('#ff0000', RadarBlipShape.Default, 0);
    expect(s.blip('#ff0000', RadarBlipShape.Default, 4.99)).toBe(bright);
    expect(s.blip('#ff0000', RadarBlipShape.Default, -4.99)).toBe(bright);
    const dim = s.blip('#ff0000', RadarBlipShape.Default, 5.0);
    expect(dim).not.toBe(bright);
    expect(s.blip('#ff0000', RadarBlipShape.Default, -6)).toBe(dim);
  });
  it('setScale rounds to whole pixels (min 1) and ignores NaN', () => {
    const { make } = stubFactory();
    const s = new RadarSprites(make);
    s.setScale(1.5);
    expect(s.size).toBe(14);
    s.setScale(0.2);
    expect(s.size).toBe(7);
    s.setScale(3);
    s.setScale(NaN);
    expect(s.size).toBe(21);
  });
  it('throws a clear error when the 2D context is unavailable', () => {
    const s = new RadarSprites(() => ({ width: 7, height: 7, getContext: () => null }) as unknown as HTMLCanvasElement);
    expect(() => s.blip('#ff0000', RadarBlipShape.Default, 0)).toThrow(/getContext/);
  });
});
