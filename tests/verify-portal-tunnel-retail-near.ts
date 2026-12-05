/**
 * Portal tunnel camera near plane follows retail's Render::set_vdst rule during
 * the exit zoom, so the tube wall is not clipped to a shrinking disk.
 *
 * Drives the shipped PortalSpaceRenderer with THREE's WebGLRenderer swapped for a
 * recorder (node has no WebGL) that captures the camera it is asked to draw.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { nearForRetailVdst } from '../packages/renderer/src/effects/PortalSpaceModel.js';

interface Cam { fov: number; near: number; projectionMatrix: { elements: number[] } }
const drawn: Cam[] = [];

vi.mock('three', async (importOriginal) => {
  const THREE = await importOriginal<typeof import('three')>();
  class RecordingRenderer {
    domElement = { style: {}, dataset: {} as Record<string, string> } as unknown as HTMLCanvasElement;
    setSize(): void {}
    setPixelRatio(): void {}
    setClearColor(): void {}
    render(_scene: unknown, camera: Cam): void {
      drawn.push({ fov: camera.fov, near: camera.near, projectionMatrix: { elements: [...camera.projectionMatrix.elements] } });
    }
    dispose(): void {}
    forceContextLoss(): void {}
  }
  return { ...THREE, WebGLRenderer: RecordingRenderer };
});

const tanHalf = (deg: number): number => Math.tan((deg * Math.PI) / 360);

describe('nearForRetailVdst', () => {
  it('is the base near at the normal FOV (v >= 0.4)', () => {
    expect(nearForRetailVdst(60, 0.1)).toBe(0.1);
    expect(nearForRetailVdst(100, 0.1)).toBe(0.1);
  });
  it('is 0.25 * v when v < 0.4', () => {
    for (const fov of [150, 170, 179]) {
      expect(nearForRetailVdst(fov, 0.1)).toBeCloseTo(0.25 / tanHalf(fov), 12);
    }
  });
  it('returns the base near for a non-positive FOV', () => {
    expect(nearForRetailVdst(0, 0.1)).toBe(0.1);
    expect(nearForRetailVdst(-10, 0.1)).toBe(0.1);
  });
  it('is continuous at v = 0.4', () => {
    const fovAtV04 = (2 * Math.atan(1 / 0.4) * 180) / Math.PI;
    const above = nearForRetailVdst(fovAtV04 - 1e-6, 0.1);
    const below = nearForRetailVdst(fovAtV04 + 1e-6, 0.1);
    expect(above).toBe(0.1);
    expect(Math.abs(below - 0.1)).toBeLessThan(1e-6);
  });
});

describe('PortalSpaceRenderer near plane during the exit zoom', () => {
  beforeAll(() => {
    (globalThis as unknown as { window: unknown }).window ??= { devicePixelRatio: 1 };
  });

  it('draws with near = 0.25 / tan(fov/2) at a zoomed ratio, 0.1 at ratio 1, and recovers', async () => {
    const { PortalSpaceRenderer } = await import('../packages/renderer/src/effects/PortalSpaceRenderer.js');
    const r = new PortalSpaceRenderer(1568, 775);
    r.setView(0, 1);
    r.render();
    const normal = drawn[drawn.length - 1];
    expect(normal.near).toBe(0.1);

    r.setView(0, 1000);
    r.render();
    const zoomed = drawn[drawn.length - 1];
    expect(zoomed.fov).toBeGreaterThan(170);
    expect(zoomed.near).toBeCloseTo(0.25 / tanHalf(zoomed.fov), 12);
    expect(zoomed.near).toBeLessThan(0.01);
    // The matrix the GPU reads agrees (projection row 3/2: near = e14 / (e10 - 1)).
    const e = zoomed.projectionMatrix.elements;
    expect(Math.abs(e[14] / (e[10] - 1) - zoomed.near) / zoomed.near).toBeLessThan(1e-3);

    // A resize mid-zoom must not lose the near plane.
    r.resize(1000, 900);
    r.render();
    const resized = drawn[drawn.length - 1];
    expect(resized.fov).toBeGreaterThan(170);
    expect(resized.near).toBeCloseTo(0.25 / tanHalf(resized.fov), 12);

    r.setView(0, null);
    r.render();
    expect(drawn[drawn.length - 1].near).toBe(0.1);
    r.dispose();
  });
});
