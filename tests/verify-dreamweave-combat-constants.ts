import { describe, expect, it } from 'vitest';
import {
  CT_COLOR, CT_CRIT_SCALE, CT_POP_MS, CT_RISE_PX, CT_LIFE_MS, CT_MAX_PER_TARGET,
  DEBUFF_ICON_PX, DEBUFF_GAP_PX, DEBUFF_MAX_ICONS, DEBUFF_BLINK_MS, DEBUFF_RANGE_M,
  NAME_RESOLVE_RANGE_M, FIRST_PERSON_ANCHOR_Y,
} from '../packages/renderer/src/dreamweave/combat/constants.js';

describe('combat overlay constants', () => {
  it('combat overlay constants match the design', () => {
    expect(CT_COLOR).toEqual({ damage: '#FF4A3D', heal: '#3DDC6A', crit: '#FFD23F', muted: '#BDBDBD' });
    expect([CT_CRIT_SCALE, CT_POP_MS, CT_RISE_PX, CT_LIFE_MS, CT_MAX_PER_TARGET]).toEqual([1.4, 120, 60, 900, 8]);
    expect([DEBUFF_ICON_PX, DEBUFF_GAP_PX, DEBUFF_MAX_ICONS, DEBUFF_BLINK_MS, DEBUFF_RANGE_M, NAME_RESOLVE_RANGE_M, FIRST_PERSON_ANCHOR_Y])
      .toEqual([20, 2, 6, 5000, 35, 60, 0.4]);
  });
});
