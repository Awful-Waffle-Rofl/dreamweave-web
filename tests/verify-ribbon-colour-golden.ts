/**
 * The route ribbon's linear RGB constants (autoplay/routePath.ts) after the port off THREE.Color. The expected triples were
 * computed by running THREE.Color(hex) (r186) before the port, so a drift in the sRGB -> linear constants fails here.
 */
import { describe, expect, it } from 'vitest';
import { RIBBON_BRIGHT_HEX, RIBBON_BRIGHT_RGB, RIBBON_DIM_HEX, RIBBON_DIM_RGB } from '../packages/renderer/src/dreamweave/autoplay/routePath.js';

describe('route ribbon colours match the pre-port THREE.Color values bit for bit', () => {
  it('bright (0x7fe9ff)', () => {
    expect(RIBBON_BRIGHT_HEX).toBe(0x7fe9ff);
    expect([...RIBBON_BRIGHT_RGB]).toEqual([0.21223075740342195, 0.8148465722120952, 1]);
  });
  it('dim (0x2a7a96)', () => {
    expect(RIBBON_DIM_HEX).toBe(0x2a7a96);
    expect([...RIBBON_DIM_RGB]).toEqual([0.023153366173251366, 0.19461783043107173, 0.3049873140591091]);
  });
});
