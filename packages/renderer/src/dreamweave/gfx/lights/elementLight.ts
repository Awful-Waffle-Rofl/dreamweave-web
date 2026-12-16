/**
 * Element light colours: the UiEffects element bits (ACE UiEffects.cs) and the colour each one lights with. Two consumers: the spell projectile tint
 * (spellLightTint.ts) and the elemental weapon glow, which acgl2 draws again (dreamweave/acgl2/weaponGlow.ts, docs/acgl2-dropped-enhanced.md section 7).
 */

/** UiEffects element bits (ACE UiEffects.cs). */
export const UI_EFFECTS_FIRE = 0x20;
export const UI_EFFECTS_LIGHTNING = 0x40;
export const UI_EFFECTS_FROST = 0x80;
export const UI_EFFECTS_ACID = 0x100;

/**
 * An element's light colour (rgb 0..1), or null for none. One element per item: Fire, then Lightning,
 * Frost, Acid.
 */
export function elementLightColor(uiEffects: number | undefined): readonly [number, number, number] | null {
  const u = uiEffects ?? 0;
  if (u & UI_EFFECTS_FIRE) return [1.0, 0.55, 0.22];      // orange
  if (u & UI_EFFECTS_LIGHTNING) return [0.72, 0.55, 1.0]; // violet
  if (u & UI_EFFECTS_FROST) return [0.5, 0.75, 1.0];      // pale blue
  if (u & UI_EFFECTS_ACID) return [0.45, 1.0, 0.4];       // green
  return null;
}
