/**
 * DreamWeave pin visuals: the beam's base alpha ramp, the beam geometry's vertex colours, and the radar pin marker's size and shape
 * against an NPC/creature blip.
 */
import { describe, expect, it } from 'vitest';
import {
  PIN_BEAM_BASE_ALPHA, PIN_BEAM_HEIGHT, PIN_BEAM_RAMP_M, pinBeamBaseAlpha, pinBeamGeometry,
} from '../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { appendPinRadarDots, appendQuestPinRadarDot } from '../packages/renderer/src/dreamweave/pins/pinRadar.js';
import { RadarBlipShape, blipPixels, pinOutlinePixels, type RadarDot } from '../packages/renderer/src/ui/RadarBlips.js';
import { RadarSprites } from '../packages/renderer/src/ui/radar/RadarSprites.js';

const extent = (px: readonly (readonly [number, number])[]) => {
  const xs = px.map((p) => p[0]), ys = px.map((p) => p[1]);
  return { w: Math.max(...xs) - Math.min(...xs) + 1, h: Math.max(...ys) - Math.min(...ys) + 1 };
};

describe('pin beam base alpha', () => {
  it('is the floor at 0 m, linear to full at 2 m, constant above', () => {
    expect(PIN_BEAM_RAMP_M).toBe(2);
    expect(PIN_BEAM_BASE_ALPHA).toBe(0.15);
    expect(pinBeamBaseAlpha(0)).toBeCloseTo(0.15, 6);
    expect(pinBeamBaseAlpha(1)).toBeCloseTo(0.575, 6);
    expect(pinBeamBaseAlpha(2)).toBe(1);
    expect(pinBeamBaseAlpha(5)).toBe(1);
    expect(pinBeamBaseAlpha(-3)).toBeCloseTo(0.15, 6);
  });

  it('is baked into the geometry: a ring at 2 m, vertex colours floor-scaled at the base', () => {
    const g = pinBeamGeometry();
    const pos = g.getAttribute('position'), col = g.getAttribute('color');
    const at = (y: number) => { for (let i = 0; i < pos.count; i++) if (Math.abs(pos.getY(i) - y) < 1e-6) return col.getX(i); return NaN; };
    // The outer tube comes first (bottom colour 0.55): ground vertex = 0.55 * 0.15, 2 m vertex = 0.55 * (1 - 2/400), top 0.
    expect(at(0)).toBeCloseTo(0.55 * 0.15, 6);
    expect(at(2)).toBeCloseTo(0.55 * (1 - 2 / PIN_BEAM_HEIGHT), 6);
    expect(at(PIN_BEAM_HEIGHT)).toBe(0);
  });

  it('the indoor column reaches its old full brightness at 2 m (fade only over the last metre)', () => {
    const g = pinBeamGeometry(3, true, PIN_BEAM_RAMP_M);
    const pos = g.getAttribute('position'), col = g.getAttribute('color');
    const at = (y: number) => { for (let i = 0; i < pos.count; i++) if (Math.abs(pos.getY(i) - y) < 1e-6) return col.getX(i); return NaN; };
    const oldBase = 0.55;
    expect(at(2)).toBeGreaterThanOrEqual(0.5 * oldBase);
    expect(at(2)).toBeCloseTo(oldBase, 6);
    expect(at(0)).toBeCloseTo(oldBase * PIN_BEAM_BASE_ALPHA, 6);
    expect(at(3)).toBe(0);
  });

  it('the short indoor column keeps a 2 m ramp, and ramp=false keeps the old flat base', () => {
    const g = pinBeamGeometry(3);
    const pos = g.getAttribute('position');
    const ys = new Set<number>(); for (let i = 0; i < pos.count; i++) ys.add(pos.getY(i));
    expect([...ys].sort((a, b) => a - b)).toEqual([0, 2, 3]);
    const flat = pinBeamGeometry(PIN_BEAM_HEIGHT, false);
    const fp = flat.getAttribute('position'), fc = flat.getAttribute('color');
    expect(fc.getX(0)).toBeCloseTo(0.55, 6);
    expect(fp.getY(0)).toBe(0);
  });
});

describe('radar pin marker', () => {
  it('is more than twice as wide as an NPC/creature blip, with a diamond fill and a ring outline', () => {
    const npc = extent(blipPixels(RadarBlipShape.Default, 3, 3));
    const pin = extent([...pinOutlinePixels(3, 3), ...blipPixels(RadarBlipShape.Pin, 3, 3)]);
    expect(npc).toEqual({ w: 3, h: 3 });
    expect(pin.w).toBeGreaterThanOrEqual(2 * npc.w);
    expect(pin.h).toBeGreaterThanOrEqual(2 * npc.h);
    const fill = new Set(blipPixels(RadarBlipShape.Pin, 3, 3).map((p) => p.join(',')));
    expect(fill.size).toBe(13);
    for (const p of pinOutlinePixels(3, 3)) expect(fill.has(p.join(','))).toBe(false);
  });

  it('player pin and quest pin dots use the Pin shape and keep their own colours', () => {
    const out: RadarDot[] = [];
    appendPinRadarDots(out, [{ slot: 2, flags: 0, cellId: 0xa9b40001, x: 10, y: 10, z: 0, label: 'p' } as never], { x: 0, y: 0, z: 0 }, 0xa9b40001);
    const q = appendQuestPinRadarDot(out, { cellId: 0xa9b40001, x: 20, y: 20, z: 0, label: 'q' } as never, { x: 0, y: 0, z: 0 }, 0xa9b40001);
    expect(out.length).toBe(q ? 2 : 1);
    for (const d of out) expect(d.shape).toBe(RadarBlipShape.Pin);
    expect(new Set(out.map((d) => d.color)).size).toBe(out.length);
  });

  it('the sprite paints the outline in black under the colour fill', () => {
    const rects: { fill: string; x: number; y: number }[] = [];
    let cur = '';
    const ctx = { set fillStyle(v: string) { cur = v; }, fillRect: (x: number, y: number) => rects.push({ fill: cur, x, y }) };
    const s = new RadarSprites(() => ({ width: 7, height: 7, getContext: () => ctx }) as unknown as HTMLCanvasElement);
    s.blip('#ffff00', RadarBlipShape.Pin, 0);
    expect(rects.filter((r) => r.fill === '#000000').length).toBe(12);
    expect(rects.filter((r) => r.fill !== '#000000').length).toBe(13);
    expect(rects[0]!.fill).toBe('#000000');
  });
});
