/**
 * @ac/world-geom buildingGates.ts (carved out of renderer world/buildingCells.ts) and acFrame.ts do not touch three.js:
 * `three` is mocked with a factory that throws, so importing them fails loudly if any import path reaches it.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('three', () => { throw new Error('@ac/world-geom must not import three'); });

import { buildBuildingGates, gateOpen, collectBuildingStabCells } from '@ac/world-geom/buildingGates.js';
import { acFrameMatrixInto, mul4Into } from '@ac/world-geom/acFrame.js';

describe('world-geom buildingGates and acFrame: three-free', () => {
  it('import without three, and run', () => {
    expect(typeof buildBuildingGates).toBe('function');
    expect(typeof gateOpen).toBe('function');
    expect(typeof collectBuildingStabCells).toBe('function');
    const a = acFrameMatrixInto(new Float64Array(16), { x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: 0, w: 1 });
    expect(Array.from(mul4Into(new Float64Array(16), a, a)).slice(12, 15)).toEqual([2, 6, 4]);
  });
});
