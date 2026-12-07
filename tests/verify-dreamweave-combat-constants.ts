import { describe, expect, it } from 'vitest';
import {
  CT_COLOR, CT_HIT_PX, CT_CRIT_PX, CT_MISS_PX, CT_STAMP_MS, CT_STAMP_SCALE, CT_CRIT_STAMP_SCALE, CT_HOLD_FRACTION,
  CT_SMALL_FONT_PX, CT_FONT_PX, CT_RISE_PX, CT_LIFE_MS, CT_MAX_PER_TARGET,
  DEBUFF_ICON_PX, DEBUFF_GAP_PX, DEBUFF_MAX_ICONS, DEBUFF_BLINK_MS, DEBUFF_RANGE_M,
  NAME_RESOLVE_RANGE_M, FIRST_PERSON_ANCHOR_Y,
} from '../packages/renderer/src/dreamweave/combat/constants.js';

describe('combat overlay constants', () => {
  it('combat overlay constants match the design', () => {
    expect(CT_COLOR).toEqual({ damage: '#FF6B57', heal: '#63E08C', crit: '#FFD23F', muted: '#EEF0F2' });
    expect([CT_HIT_PX, CT_CRIT_PX, CT_MISS_PX, CT_SMALL_FONT_PX / CT_FONT_PX]).toEqual([44, 59, 22, 21 / 27]);
    expect([CT_STAMP_MS, CT_STAMP_SCALE, CT_CRIT_STAMP_SCALE, CT_HOLD_FRACTION, CT_RISE_PX, CT_LIFE_MS, CT_MAX_PER_TARGET])
      .toEqual([60, 1.8, 2.6, 0.72, 130, 1200, 8]);
    expect([DEBUFF_ICON_PX, DEBUFF_GAP_PX, DEBUFF_MAX_ICONS, DEBUFF_BLINK_MS, DEBUFF_RANGE_M, NAME_RESOLVE_RANGE_M, FIRST_PERSON_ANCHOR_Y])
      .toEqual([20, 2, 6, 5000, 35, 60, 0.4]);
  });
});
