/** Shared constants for the combat overlays (floating combat text and debuff icons). */

export const CT_COLOR = { damage: '#FF4A3D', heal: '#3DDC6A', crit: '#FFD23F', muted: '#BDBDBD' } as const;

export const CT_CRIT_SCALE = 1.4;
export const CT_POP_MS = 120;
export const CT_RISE_PX = 60;
export const CT_LIFE_MS = 900;
export const CT_HOLD_FRACTION = 0.5;

export const CT_MAX_PER_TARGET = 8;
export const CT_POOL_MAX = 96;
export const CT_FONT_PX = 27;
export const CT_SMALL_FONT_PX = 21;

export const DEBUFF_ICON_PX = 20;
export const DEBUFF_GAP_PX = 2;
export const DEBUFF_MAX_ICONS = 6;
export const DEBUFF_BLINK_MS = 5000;
export const DEBUFF_BLINK_PERIOD_MS = 250;

export const DEBUFF_RANGE_M = 35;
export const DEBUFF_MAX_ROWS = 24;
export const NAME_RESOLVE_RANGE_M = 60;
export const FIRST_PERSON_ANCHOR_Y = 0.40;
export const CHOOSE_INTERVAL_MS = 250;
