/**
 * Falling rain drops (acgl2 rain/RainPass.ts) in place of retail's two scrolling rain sheets: on for Low, Medium and High, never under Classic or with no Enhanced
 * Graphics at all (owner ruling 2027-01-01). No Config row: the character option Disable Most Weather Effects turns all rain off, and Classic is the way back to the sheets.
 */
import type { GfxController, GfxPreset } from './contract.js';

export function rainDropsOn(active: GfxPreset): boolean { return active !== 'classic'; }

/** The answer for each frame. The active preset is kept from the controller's notices, because `get()` builds a new state on every call. */
export function createRainDrops(gfx: Pick<GfxController, 'get' | 'subscribe'>): () => boolean {
  let on = rainDropsOn(gfx.get().active);
  gfx.subscribe((s) => { on = rainDropsOn(s.active); });
  return () => on;
}
