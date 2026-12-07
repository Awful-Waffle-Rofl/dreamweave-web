import { describe, expect, it } from 'vitest';
import { floorOf, floorRelation, toScene, type V3 } from '../packages/renderer/src/dreamweave/dungeon3d/dungeonFrame';
import {
  ORBIT_DEFAULT_DIST, ORBIT_DEFAULT_PITCH, cameraPosition, followTo, orbitBy, panBy, resetOrbit, zoomAt,
  type OrbitState,
} from '../packages/renderer/src/dreamweave/dungeon3d/orbitCamera';
import { layerOf } from '../packages/renderer/src/ui/maps/dungeonMapModel';

const fresh = (): OrbitState => ({ tx: 0, ty: 0, tz: 0, yaw: 0, pitch: 0, dist: 0, follow: false });
const o = (): V3 => ({ x: 0, y: 0, z: 0 });

describe('dungeonFrame', () => {
  it('toScene maps (x,y,z) to (x,z,-y)', () => {
    expect(toScene(1, 2, 3, o())).toEqual({ x: 1, y: 3, z: -2 });
  });
  it('floorOf: top floor is index 1', () => {
    expect(floorOf([-12, -6, 0], -6)).toEqual({ index: 2, count: 3 });
    expect(floorOf([-12, -6, 0], 0)).toEqual({ index: 1, count: 3 });
    expect(floorOf([-12, -6, 0], -12.5)).toEqual({ index: 3, count: 3 });
  });
  it('floorRelation flips exactly where layerOf does', () => {
    expect(layerOf(2.9)).not.toBe(layerOf(3.1));
    expect(floorRelation(3.1, 2.9)).toBe('above');
    expect(floorRelation(2.9, 3.1)).toBe('below');
    expect(floorRelation(0.5, -2.9)).toBe('same');
  });
});

describe('orbitCamera', () => {
  it('heading 0 puts the camera at +Z, 45 deg, 48 m', () => {
    const s = fresh();
    resetOrbit(s, { x: 5, y: 1, z: 7 }, 0);
    expect(s.follow).toBe(true);
    const c = cameraPosition(s, o());
    expect(c.x).toBeCloseTo(5);
    expect(c.z).toBeCloseTo(7 + 48 * Math.cos(ORBIT_DEFAULT_PITCH));
    expect(c.y).toBeCloseTo(1 + 48 * Math.sin(ORBIT_DEFAULT_PITCH));
    expect(s.dist).toBe(ORBIT_DEFAULT_DIST);
  });
  it('heading pi/2 (east) puts the camera at -X', () => {
    const s = fresh();
    resetOrbit(s, { x: 0, y: 0, z: 0 }, Math.PI / 2);
    const c = cameraPosition(s, o());
    expect(c.x).toBeLessThan(-30);
    expect(c.z).toBeCloseTo(0);
  });
  it('resetOrbit keeps clamped pitch/dist', () => {
    const s = fresh();
    resetOrbit(s, o(), 0, { pitch: 1, dist: 999 });
    expect(s.pitch).toBe(1);
    expect(s.dist).toBe(180);
  });
  it('pitch and dist clamps hold under huge inputs', () => {
    const s = fresh();
    resetOrbit(s, o(), 0);
    orbitBy(s, 0, 1e9);
    expect(s.pitch).toBeCloseTo(89 * Math.PI / 180);
    orbitBy(s, 0, -1e9);
    expect(s.pitch).toBeCloseTo(10 * Math.PI / 180);
    zoomAt(s, 1e6, null);
    expect(s.dist).toBe(180);
    zoomAt(s, -1e6, null);
    expect(s.dist).toBe(10);
  });
  it('orbitBy: yaw -= dx*0.008', () => {
    const s = fresh();
    resetOrbit(s, o(), 0);
    orbitBy(s, 100, 0);
    expect(s.yaw).toBeCloseTo(-0.8);
  });
  it('zoomAt with follow=false scales target-hit by new/old dist', () => {
    const s = fresh();
    resetOrbit(s, { x: 4, y: 0, z: 4 }, 0);
    s.follow = false;
    const hit = { x: 10, y: 0, z: -2 };
    zoomAt(s, -2, hit);
    const r = s.dist / 48;
    expect(r).toBeCloseTo(1 / 1.12 ** 2);
    expect(s.tx).toBeCloseTo(10 + (4 - 10) * r);
    expect(s.tz).toBeCloseTo(-2 + (4 + 2) * r);
  });
  it('zoomAt with follow ignores hit', () => {
    const s = fresh();
    resetOrbit(s, { x: 4, y: 0, z: 4 }, 0);
    zoomAt(s, 1, { x: 100, y: 0, z: 100 });
    expect([s.tx, s.tz]).toEqual([4, 4]);
    expect(s.dist).toBeCloseTo(48 * 1.12);
  });
  it('panBy clears follow and moves on the ground plane', () => {
    const s = fresh();
    resetOrbit(s, o(), 0);
    panBy(s, 0, 100, 400);
    expect(s.follow).toBe(false);
    expect(s.ty).toBe(0);
    expect(s.tz).toBeLessThan(0); // drag down moves target forward (north, -Z) at yaw 0
    expect(s.tx).toBeCloseTo(0);
  });
  it('panBy discriminates left/right and yaw rotation', () => {
    const s = fresh();
    resetOrbit(s, o(), 0);
    panBy(s, 100, 0, 400);
    expect(s.tx).toBeLessThan(0);
    expect(s.tz).toBeCloseTo(0);
    resetOrbit(s, o(), 0);
    panBy(s, -100, 0, 400);
    expect(s.tx).toBeGreaterThan(0);
    const t = fresh();
    resetOrbit(t, o(), -Math.PI / 2); // yaw = pi/2
    panBy(t, 0, 100, 400);
    expect(t.tx).toBeLessThan(0);
    expect(t.tz).toBeCloseTo(0);
  });
  it('followTo only moves the target while following', () => {
    const s = fresh();
    resetOrbit(s, o(), 0);
    followTo(s, { x: 1, y: 2, z: 3 });
    expect([s.tx, s.ty, s.tz]).toEqual([1, 2, 3]);
    s.follow = false;
    followTo(s, { x: 9, y: 9, z: 9 });
    expect([s.tx, s.ty, s.tz]).toEqual([1, 2, 3]);
  });
});
