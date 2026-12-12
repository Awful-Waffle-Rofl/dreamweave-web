/**
 * @ac/world-geom surfaceState.ts (surfaceTextureSource) and setupParts.ts (resolveSetupParts) do not touch three.js: `three` is mocked
 * with a factory that throws, so importing them, and running both on plain objects, fails loudly if any import path reaches it.
 * (Not a source-text scan: tests/verify-test-suite-hygiene.ts forbids those for new tests, and a scan would miss a re-export chain.)
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('three', () => { throw new Error('@ac/world-geom must not import three'); });

import { surfaceTextureSource } from '@ac/world-geom/surfaceState.js';
import { resolveSetupParts, anchoredPartIndices } from '@ac/world-geom/setupParts.js';
import { billboardRotationInto, isBillboardMode } from '@ac/world-geom/billboard.js';
import { StaticDefaultAnimation, staticStepAllowed } from '@ac/world-geom/staticAnimation.js';

const ID = { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } };

describe('world-geom surfaceTextureSource and resolveSetupParts: three-free', () => {
  it('surfaceTextureSource runs on a plain object', () => {
    const s = { type: 0x6, origTextureId: 0x06000001, origPaletteId: 0x04000002 };
    expect(surfaceTextureSource(s, undefined, new Map([[0x06000001, 0x06000009]]), undefined)).toEqual({ textureId: 0x06000009, paletteId: 0x04000002, paletteColors: undefined, isClip: true });
    expect(surfaceTextureSource({ ...s, type: 0x1 }, undefined, undefined, undefined)).toBeNull();
  });

  it('resolveSetupParts runs on a plain setup and a plain degrade system', () => {
    const setup = {
      parts: [0x01000001, 0x01000011, 0x01000012],
      parentIndex: [], defaultScale: [{ x: 1, y: 2, z: 3 }],
      placementFrames: new Map([[0x65, { frames: [ID, ID, ID], hooks: [] }]]),
      holdingLocations: new Map([[1, { partId: 2, frame: ID }]]),
      connectionPoints: new Map(),
    };
    const never = new Set([0x01000011, 0x01000012]);
    const parts = resolveSetupParts(setup as never, 0x65, { perPartTextureOverrides: new Map([[0, new Map([[1, 2]])]]) }, { neverDrawn: (g) => never.has(g), chainFor: () => null }, true);
    expect(parts.map((p) => p.elided)).toEqual([false, true, false]);
    expect(parts[0].texOverrides).toEqual(new Map([[1, 2]]));
    expect(parts[0].scale).toEqual({ x: 1, y: 2, z: 3 });
    expect(parts[1].scale).toBeUndefined();
    expect(anchoredPartIndices(setup as never)).toEqual(new Set([2]));
  });
});

describe('world-geom billboardRotationInto and StaticDefaultAnimation: three-free', () => {
  it('billboardRotationInto runs on plain objects', () => {
    const out = billboardRotationInto(2, { x: 0, y: 0, z: 0, w: 1 }, { x: 0, y: 0, z: 5 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 });
    expect(out).toEqual({ x: 0, y: 0, z: 0, w: 1 });
    expect(isBillboardMode(2)).toBe(true);
  });

  it('StaticDefaultAnimation steps a plain animation', () => {
    const f = (z: number) => ({ origin: { x: 0, y: 0, z }, orientation: { w: 1, x: 0, y: 0, z: 0 } });
    const anim = { id: 1, flags: 0, numParts: 1, numFrames: 2, posFrames: [], partFrames: [{ frames: [f(0)], hooks: [] }, { frames: [f(1)], hooks: [] }] };
    const sda = new StaticDefaultAnimation(anim as never);
    expect(sda.pose()).toHaveLength(1);
    expect(sda.step(1 / 30)).toHaveLength(1);
    expect(staticStepAllowed(1 / 30)).toBe(true);
  });
});
