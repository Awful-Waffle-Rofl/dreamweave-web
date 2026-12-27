/** Shared constants for the combat overlays (floating combat text and debuff icons). */

export const CT_COLOR = { damage: '#FF6B57', heal: '#63E08C', crit: '#FFD23F', muted: '#EEF0F2' } as const;

/** "Stamp, constant-speed rise" (owner pick 2026-12-06). Sizes in px; `small` scales all three by CT_SMALL_FONT_PX / CT_FONT_PX. */
export const CT_HIT_PX = 44;
export const CT_CRIT_PX = 59;
export const CT_MISS_PX = 22;
/** Every pixel value below is a 1080p value; the overlay multiplies them by viewportHeight / 1080 clamped to [0.75, 2]. */
export const CT_DESIGN_HEIGHT_PX = 1080;
export const CT_SCALE_MIN = 0.75;
export const CT_SCALE_MAX = 2;
export const CT_LIFE_MS = 1200;
/** The stamp: every number lands in this long (scale from CT_STAMP_SCALE to 1, opacity 0 to 1); the rise starts with it ending. */
export const CT_STAMP_MS = 60;
export const CT_STAMP_SCALE = 1.8;
export const CT_CRIT_STAMP_SCALE = 2.6;
/** Crit settle keyframes (ms from birth): scale 0.95 at 60, 1.05 at 96, 1.0 at 132; shake x 0, -3, +3, 0 at 60/96/132/168. */
export const CT_CRIT_KEYS_MS = [60, 96, 132, 168] as const;
export const CT_CRIT_SHAKE_PX = 3;
/** Linear rise from CT_STAMP_MS to CT_LIFE_MS, no easing. */
export const CT_RISE_PX = 130;
/** Opacity holds 1 until this fraction of the life, then falls linearly to 0. */
export const CT_HOLD_FRACTION = 0.72;

export const CT_MAX_PER_TARGET = 8;
export const CT_POOL_MAX = 96;
/** The legacy hit size the small variant's ratio is measured against (21 / 27). */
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

/** Hovering health bars (docs/superpowers/specs/2026-12-26-health-bars-design.md). Sizes are 1080p values, scaled like the numbers. */
export const HP_BAR_WIDTH_PX = 72;
export const HP_BAR_HEIGHT_PX = 8;
/** The outline is inside the width and height: the inner width the fill and dividers use is width minus twice this. */
export const HP_BAR_OUTLINE_PX = 1;
export const HP_BAR_RADIUS_PX = 2;
/** Between the bar and the debuff row (or the numbers) standing on it. */
export const HP_BAR_GAP_PX = 3;
/** In screen pixels at every scale: a wider or half-pixel line smears into a pale band. */
export const HP_BAR_DIVIDER_PX = 1;
/** Fractions of the inner width. */
export const HP_BAR_DIVIDERS = [0.25, 0.5, 0.75] as const;
export const HP_BAR_BACKING = 'rgba(0,0,0,0.62)';
/** Light: a dark outline leaves the empty part invisible on dark ground. */
export const HP_BAR_OUTLINE_COLOR = 'rgba(255,255,255,0.38)';
export const HP_BAR_DIVIDER_COLOR = 'rgba(255,255,255,0.85)';
/** The fill below 25 percent, then from each divider up: red, orange, yellow, green (HP_BAR_DIVIDERS are the steps). */
export const HP_BAR_FILLS = ['#D8402F', '#E8902E', '#C9C23A', '#4CB06A'] as const;
/** A creature that is not the selection gets a bar only this close; the selection at any range. */
export const HP_BAR_RANGE_M = 35;
export const HP_BAR_MAX = 24;
