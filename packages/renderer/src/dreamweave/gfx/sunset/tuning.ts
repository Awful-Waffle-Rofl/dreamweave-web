/**
 * Sunset (Enhanced graphics effect): every owner-tunable look constant. The model (model.ts) and the later shader wiring read these;
 * nothing else in the sunset code carries a look number. Colours are never stored here: they come from the live retail sun, fog and
 * ambient of the active day group.
 */

/** Sun elevation (degrees) at and above which the sunset strength S is 0: the curve starts rising below this. */
export const SUNSET_E_START_DEG = 12;
/** Sun elevation (degrees) of the horizon, where S has reached SUNSET_S_AT_HORIZON. */
export const SUNSET_E_HORIZON_DEG = 0;
/** S when the sun's centre sits on the horizon. */
export const SUNSET_S_AT_HORIZON = 0.7;
/** Sun elevation (degrees) where S first reaches 1 (the deepest sunset colour). */
export const SUNSET_E_PEAK_DEG = -10;
/** Sun elevation (degrees) down to which S is held at 1; below it S falls toward night. */
export const SUNSET_E_HOLD_DEG = -18;
/** Sun elevation (degrees) at and below which S is 0 again (full night). */
export const SUNSET_E_END_DEG = -26;
/** Weather factor W by day-group name; a name not listed (and the empty name) counts as 1. Cloudy and Rainy mute the sunset. */
export const SUNSET_WEATHER: Readonly<Record<string, number>> = Object.freeze({ Sunny: 1, Clear: 1, Cloudy: 0.35, Rainy: 0.35 });
/** Sun colour saturation for the glow (1 = the retail sun colour as is). */
export const SUNSET_GLOW_SATURATION = 1.4;
/** How far the glow is pulled toward the fog colour at S = 1, so the horizon band meets the fog (0 = none, 1 = the fog colour). */
export const SUNSET_FOG_PULL = 0.6;
/** Upper colour: how far the saturated sun colour is mixed toward the ambient colour (0 = glow colour, 1 = ambient). */
export const SUNSET_UPPER_AMBIENT = 0.6;
/** Anti-sun belt colour: how far the saturated sun colour is mixed toward the ambient colour. */
export const SUNSET_BELT_AMBIENT = 0.5;
/** Display-space Rec. 709 luma cap per sunset colour; kept below BLOOM_SKY_CEILING so the sunset sky never blooms as a source. */
export const SUNSET_MAX_LUMA = 1.0;
/** Sun-side weight is full within this view-to-sun azimuth (degrees). */
export const SUNSET_SIDE_INNER_DEG = 20;
/** Sun-side weight has fallen to SUNSET_SIDE_TAIL beyond this azimuth (degrees). */
export const SUNSET_SIDE_OUTER_DEG = 90;
/** Sun-side weight left in the soft tail around the rest of the sky. */
export const SUNSET_SIDE_TAIL = 0.15;
/** Half width (degrees of azimuth) of the anti-sun belt opposite the sun. */
export const SUNSET_ANTI_HALF_DEG = 60;
/** View elevation (degrees) up to which the sky is the glow colour; above it the glow blends to the upper colour. */
export const SUNSET_H_GLOW_DEG = 8;
/** View elevation (degrees) by which the sunset has faded out of the sky. */
export const SUNSET_H_TOP_DEG = 30;
/** Largest sun-side mix weight (how far the sky is pushed to the sunset colours on the sun's side). */
export const SUNSET_SUN_MIX = 0.85;
/** Largest anti-sun belt mix weight. */
export const SUNSET_BELT_MIX = 0.25;
/** Clouds: how far the cloud colour mixes toward the glow tint. */
export const SUNSET_CLOUD_GLOW_MIX = 0.6;
/** Clouds: how far the cloud colour mixes toward the upper tint. */
export const SUNSET_CLOUD_UPPER_MIX = 0.12;
/** Clouds: extra brightness gain on glow-lit clouds. */
export const SUNSET_CLOUD_GLOW_GAIN = 0.3;
