import { describe, it, expect } from 'vitest';
import { blipScreenPosition } from '../packages/renderer/src/ui/RadarBlips.js';
import {
  projectBlip, projectBlipInto, projectBlipRotatedInto, feedRangeFor, zoomAfterWheel, zoomAfterNotches, compassEdgePoint,
  compassEdgeInto, resizeFromBottomLeft,
} from '../packages/renderer/src/ui/radar/RadarView.js';

describe('square radar view math', () => {
  it('projectBlip matches blipScreenPosition when truncated', () => {
    for (const [dx, dz, hDeg] of [[10, -20, 0], [-30, 5, 90], [12.7, 40.2, 217], [0, -74, 359]]) {
      const old = blipScreenPosition(dx, dz, hDeg, 75, 60, 60, 60);
      const nu = projectBlip(dx, dz, hDeg * Math.PI / 180, 75, 60);
      expect(nu && { x: Math.trunc(nu.x), y: Math.trunc(nu.y) }).toEqual(old);
    }
  });
  it('object at the corner distance is inside the square', () => {
    const r = 75; const p = projectBlip(r * 0.99, r * 0.99, 0, r, 90);
    expect(p).not.toBeNull();
    expect(Math.hypot(r * 0.99, r * 0.99)).toBeLessThan(feedRangeFor(r));
  });
  it('zoom clamps and steps by 1.15', () => {
    expect(zoomAfterWheel(75, 100)).toBeCloseTo(86.25);
    expect(zoomAfterWheel(75, -100)).toBeCloseTo(75 / 1.15);
    expect(zoomAfterWheel(199, 100)).toBe(200);
    expect(zoomAfterWheel(10.5, -100)).toBe(10);
    expect(zoomAfterWheel(75, 0)).toBe(75);
  });
  it('compass N sits at top centre when facing north, at the right edge when facing west', () => {
    expect(compassEdgePoint(0, -1, 0, 90, 11)).toEqual({ x: 90, y: 11 });
    // Heading is compass radians, clockwise: west = -PI/2. North is then to the player's right.
    const p = compassEdgePoint(0, -1, -Math.PI / 2, 90, 11);
    expect(p.x).toBeCloseTo(169); expect(p.y).toBeCloseTo(90);
    // Facing east: north is to the left edge.
    const q = compassEdgePoint(0, -1, Math.PI / 2, 90, 11);
    expect(q.x).toBeCloseTo(11); expect(q.y).toBeCloseTo(90);
  });
  it('resize from bottom-left keeps the top-right corner and clamps', () => {
    const s = { left: 1000, top: 0, size: 180 };
    expect(resizeFromBottomLeft(s, -60, 10, 1920, 1080)).toEqual({ left: 940, top: 0, size: 240 });
    expect(resizeFromBottomLeft(s, 500, 0, 1920, 1080).size).toBe(120);
    expect(resizeFromBottomLeft(s, 0, -40, 1920, 1080).size).toBe(140);
    expect(resizeFromBottomLeft(s, 30, 0, 1920, 1080).size).toBe(150);
    expect(resizeFromBottomLeft(s, -900, 0, 1920, 1080).size).toBe(480);
    expect(resizeFromBottomLeft(s, -30, 30, 1920, 1080).size).toBe(210);
    const b = resizeFromBottomLeft({ left: 1000, top: 1000, size: 180 }, -60, 0, 1920, 1080);
    expect(b.size).toBeGreaterThanOrEqual(120);
    expect(b.size).toBe(120); // growth capped by screen height; min size wins
    expect(b.left).toBeGreaterThanOrEqual(0);
    expect(b.left + b.size).toBeLessThanOrEqual(1920);
    const off = resizeFromBottomLeft({ left: 2000, top: 0, size: 180 }, 0, 0, 1920, 1080);
    expect(off.left + off.size).toBeLessThanOrEqual(1920);
    expect(resizeFromBottomLeft({ left: 100, top: 0, size: 180 }, -300, 0, 1920, 1080).left).toBeGreaterThanOrEqual(0);
  });

  it('zoomAfterNotches: whole notches multiply by 1.15^n, fractions interpolate, clamps, 0 and NaN are no-ops', () => {
    expect(zoomAfterNotches(75, 1)).toBeCloseTo(86.25, 9);
    expect(zoomAfterNotches(75, -2)).toBeCloseTo(75 / 1.15 ** 2, 9);
    expect(zoomAfterNotches(75, 0.1) ** 10 / 75 ** 10).toBeCloseTo(1.15, 6);
    expect(zoomAfterNotches(199, 3)).toBe(200);
    expect(zoomAfterNotches(10.5, -3)).toBe(10);
    expect(zoomAfterNotches(75, 0)).toBe(75);
    expect(zoomAfterNotches(75, NaN)).toBe(75);
    expect(zoomAfterWheel(75, 500)).toBeCloseTo(86.25, 9); // one step whatever the magnitude
  });

  it('the Into variants agree with the retail blipScreenPosition golden (truncated), and null is false', () => {
    const out = { x: -1, y: -1 };
    for (const [dx, dz, hDeg] of [[10, -20, 0], [-30, 5, 90], [12.7, 40.2, 217], [0, -74, 359], [200, 200, 17], [-74.5, 3, 120]]) {
      const golden = blipScreenPosition(dx!, dz!, hDeg!, 75, 60, 60, 60); // retail's own projection (null outside the disc)
      const h = hDeg! * Math.PI / 180;
      const ok = projectBlipInto(out, dx!, dz!, h, 75, 60);
      expect(ok, `into ${dx},${dz},${hDeg}`).toBe(golden !== null);
      if (golden) expect({ x: Math.trunc(out.x), y: Math.trunc(out.y) }).toEqual(golden);
      const ok2 = projectBlipRotatedInto(out, dx!, dz!, Math.cos(-h), Math.sin(-h), 60 / 75, 60);
      expect(ok2, `rotated ${dx},${dz},${hDeg}`).toBe(golden !== null);
      if (golden) expect({ x: Math.trunc(out.x), y: Math.trunc(out.y) }).toEqual(golden);
    }
    const keep = { x: 7, y: 8 };
    expect(projectBlipInto(keep, 500, 0, 0, 75, 60)).toBe(false);
    expect(keep).toEqual({ x: 7, y: 8 });
    // compassEdgeInto against the same goldens the compassEdgePoint test pins: N at top centre facing north, at the right edge facing west.
    compassEdgeInto(out, 0, -1, 0, 90, 11);
    expect(out).toEqual({ x: 90, y: 11 });
    compassEdgeInto(out, 0, -1, -Math.PI / 2, 90, 11);
    expect(out.x).toBeCloseTo(169); expect(out.y).toBeCloseTo(90);
  });
});
