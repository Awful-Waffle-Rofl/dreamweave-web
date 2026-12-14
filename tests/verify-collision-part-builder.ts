/**
 * CollisionPartBuilder (acgl2 C8a): the building pass drops the triangles of untextured surfaces and keeps the index width of its source, so a
 * GfxObj with more than 65535 vertices keeps pointing at its high vertices (a Uint16Array copy would wrap them modulo 65536).
 */
import { describe, it, expect } from 'vitest';
import { CollisionPartBuilder, type CollisionSources } from '../packages/renderer/src/world/CollisionPartBuilder.js';

const GFX = 0x01000001;

function sources(indices: Uint16Array | Uint32Array, vertexCount: number): CollisionSources {
  return {
    geometry: (id) => (id === GFX ? { positions: new Float32Array(vertexCount * 3), indices, surfaceIndices: [0, 1] } : null),
    surfaces: (id) => (id === GFX ? [10, 11] : null),
    textured: (surfaceId) => surfaceId === 10,
    setup: () => null,
  };
}

const origin = { x: 0, y: 0, z: 0 }, identity = { w: 1, x: 0, y: 0, z: 0 };

describe('CollisionPartBuilder building pass', () => {
  it('drops the untextured triangle and keeps a Uint32Array source wide (>65535 vertices)', () => {
    const idx = new Uint32Array([66000, 66001, 66002, 3, 4, 5]); // triangle 0 textured (surface 10), triangle 1 not (surface 11)
    const parts = new CollisionPartBuilder(sources(idx, 70000)).buildingParts(GFX, 0, 0, origin, identity);
    expect(parts).toHaveLength(1);
    expect(parts[0].indices).toBeInstanceOf(Uint32Array);
    expect(Array.from(parts[0].indices!)).toEqual([66000, 66001, 66002]);
  });

  it('a Uint16Array source stays Uint16Array, and with nothing dropped the source array is shared', () => {
    const kept = new CollisionPartBuilder(sources(new Uint16Array([0, 1, 2, 3, 4, 5]), 10)).buildingParts(GFX, 0, 0, origin, identity)[0];
    expect(Array.from(kept.indices!)).toEqual([0, 1, 2, 3, 4, 5].slice(0, 3));
    expect(kept.indices).toBeInstanceOf(Uint16Array);
    const src = { ...sources(new Uint16Array([0, 1, 2, 3, 4, 5]), 10), textured: () => true };
    const all = new CollisionPartBuilder(src).buildingParts(GFX, 0, 0, origin, identity)[0];
    expect(Array.from(all.indices!)).toEqual([0, 1, 2, 3, 4, 5]);
  });
});
