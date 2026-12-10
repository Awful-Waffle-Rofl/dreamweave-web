/**
 * DreamWeave pin visuals: the beam's lift and fade-in ramp, the pool geometry, the beam geometry's vertex colours, and the radar pin marker's size and shape
 * against an NPC/creature blip.
 */
import { describe, expect, it } from 'vitest';
import {
  PIN_BEAM_FADE_M, PIN_BEAM_HEIGHT, PIN_BEAM_LIFT_M, pinBeamBaseAlpha, pinBeamGeometry, pinPoolGeometry, pinPoolFalloff, POOL_RINGS,
} from '../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { appendPinRadarDots, appendQuestPinRadarDot } from '../packages/renderer/src/dreamweave/pins/pinRadar.js';
import { RadarBlipShape, blipPixels, pinOutlinePixels, type RadarDot } from '../packages/renderer/src/ui/RadarBlips.js';
import { RadarSprites } from '../packages/renderer/src/ui/radar/RadarSprites.js';

const extent = (px: readonly (readonly [number, number])[]) => {
  const xs = px.map((p) => p[0]), ys = px.map((p) => p[1]);
  return { w: Math.max(...xs) - Math.min(...xs) + 1, h: Math.max(...ys) - Math.min(...ys) + 1 };
};

describe('pin beam base alpha', () => {
  it('is 0 at 2 m, linear to full at 3.2 m, constant above, 0 below', () => {
    expect(PIN_BEAM_LIFT_M).toBe(2);
    expect(PIN_BEAM_FADE_M).toBe(1.2);
    expect(pinBeamBaseAlpha(0)).toBe(0);
    expect(pinBeamBaseAlpha(2)).toBe(0);
    expect(pinBeamBaseAlpha(2.6)).toBeCloseTo(0.5, 6);
    expect(pinBeamBaseAlpha(3.2)).toBe(1);
    expect(pinBeamBaseAlpha(50)).toBe(1);
    expect(pinBeamBaseAlpha(-3)).toBe(0);
  });

  it('the lifted beam has no vertex below 2 m, and its colours are 0 at 2 m and full (times the top fade) at 3.2 m', () => {
    const g = pinBeamGeometry();
    const pos = g.getAttribute('position'), col = g.getAttribute('color');
    let minY = Infinity;
    for (let i = 0; i < pos.count; i++) minY = Math.min(minY, pos.getY(i));
    expect(minY).toBe(2);
    const at = (y: number) => { for (let i = 0; i < pos.count; i++) if (Math.abs(pos.getY(i) - y) < 1e-6) return col.getX(i); return NaN; };
    // The outer tube comes first (bottom colour 0.55): 2 m vertex = 0, 3.2 m vertex = 0.55 * (1 - 3.2/400), top 0.
    expect(at(2)).toBe(0);
    expect(at(3.2)).toBeCloseTo(0.55 * (1 - 3.2 / PIN_BEAM_HEIGHT), 6);
    expect(at(PIN_BEAM_HEIGHT)).toBe(0);
  });

  it('ramp=false (the Nav waypoint beam) is exactly the old geometry: from y 0 at the flat 0.55 base, two rings', () => {
    // Expected values come from origin/main's addTube: ys [0, height], colour bottom * (1 - y / height), no ramp factor.
    const flat = pinBeamGeometry(PIN_BEAM_HEIGHT, false);
    const fp = flat.getAttribute('position'), fc = flat.getAttribute('color');
    const ys = new Set<number>(); let minY = Infinity;
    for (let i = 0; i < fp.count; i++) { ys.add(fp.getY(i)); minY = Math.min(minY, fp.getY(i)); }
    expect(minY).toBe(0);
    expect([...ys].sort((a, b) => a - b)).toEqual([0, PIN_BEAM_HEIGHT]);
    expect(fc.getX(0)).toBeCloseTo(0.55, 6);
    expect(fp.getY(0)).toBe(0);
    expect(fc.getX(1)).toBe(0);
  });
});

describe('pin ground pool geometry', () => {
  it('vertex colours follow pinPoolFalloff on POOL_RINGS even rings: 1 at the centre, 0 at the edge, never rising outward', () => {
    const g = pinPoolGeometry();
    const pos = g.getAttribute('position'), col = g.getAttribute('color');
    const byRadius = new Map<number, Set<number>>();
    for (let i = 0; i < pos.count; i++) {
      expect(pos.getY(i)).toBe(0);
      const r = Math.round(Math.hypot(pos.getX(i), pos.getZ(i)) * 1e4) / 1e4;
      const set = byRadius.get(r) ?? new Set<number>();
      set.add(Math.round(col.getX(i) * 1e4) / 1e4);
      byRadius.set(r, set);
    }
    const radii = [...byRadius.keys()].sort((a, b) => a - b);
    expect(radii).toEqual(Array.from({ length: POOL_RINGS + 1 }, (_, i) => Math.round((i / POOL_RINGS) * 1e4) / 1e4));
    let prev = Infinity;
    for (const r of radii) {
      const ks = [...byRadius.get(r)!];
      expect(ks).toHaveLength(1);
      expect(ks[0]).toBeCloseTo(pinPoolFalloff(r), 3);
      expect(ks[0]).toBeLessThan(prev);
      prev = ks[0];
    }
    expect([...byRadius.get(0)!]).toEqual([1]);
    expect([...byRadius.get(1)!]).toEqual([0]);
  });

  it('the falloff fades out with a near-flat tail (no hard rim): under 1% of the centre past 0.9 of the radius', () => {
    expect(pinPoolFalloff(0)).toBe(1);
    expect(pinPoolFalloff(1)).toBe(0);
    expect(pinPoolFalloff(0.9)).toBeLessThan(0.01);
    // The old linear ramp was still at 0.1 here (0.45 at r 0.55 down to 0 at the edge); now the last step is tiny.
    expect(pinPoolFalloff(0.9) - pinPoolFalloff(1)).toBeLessThan(0.01);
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
    expect(fill.size).toBe(41); // radius-4 diamond: 2*4*(4+1)+1
    expect(pin).toEqual({ w: 11, h: 11 });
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
    const s = new RadarSprites(() => ({ width: 11, height: 11, getContext: () => ctx }) as unknown as HTMLCanvasElement);
    s.blip('#ffff00', RadarBlipShape.Pin, 0);
    expect(rects.filter((r) => r.fill === '#000000').length).toBe(20); // ring at |dx|+|dy| = 5
    expect(rects.filter((r) => r.fill !== '#000000').length).toBe(41);
    expect(rects[0]!.fill).toBe('#000000');
  });
});
