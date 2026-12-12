/**
 * @ac/world-geom heldItem.ts does not touch three.js: `three` is mocked with a factory that throws, so importing it
 * (or acFrame.ts, which it builds on) fails loudly if any import path reaches three.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('three', () => { throw new Error('@ac/world-geom must not import three'); });

import { heldItemMatrix, heldItemMatrixInto, heldItemPartMatrixInto } from '@ac/world-geom/heldItem.js';
import { acFrameMatrixInto } from '@ac/world-geom/acFrame.js';

describe('world-geom heldItem: three-free', () => {
  it('imports without three, and runs', () => {
    expect(typeof heldItemMatrixInto).toBe('function');
    const part = acFrameMatrixInto(new Float64Array(16), { x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: 0, w: 1 });
    const hold = { origin: { x: 0.5, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };
    const held = heldItemMatrix(part, hold);
    // Y-up world: part origin (1, 3, 2) plus the hold's (0.5, 0, 0).
    expect(Array.from(held).slice(12, 15)).toEqual([1.5, 3, 2]);
    const partOfItem = heldItemPartMatrixInto(new Float64Array(16), held, { origin: { x: 0, y: 0.25, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } });
    expect(Array.from(partOfItem).slice(12, 15)).toEqual([1.5, 3, 2.25]);
  });
});
