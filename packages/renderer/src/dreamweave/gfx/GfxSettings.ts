// STUB - replaced by the settings track
/**
 * Placeholder for the settings track's GfxSettings.ts so the pipeline track compiles on its own:
 * a controller that stays at 'classic' (the pipeline fully off). Same entry signature as the real one.
 */
import { NO_EFFECTS, type GfxController, type GfxState } from './contract.js';

export interface GfxSettingsDeps {
  storage?: Storage | null;
  isSoftware?: () => boolean;
}

export function createGfxSettings(_deps: GfxSettingsDeps = {}): GfxController {
  const state: GfxState = { chosen: 'classic', active: 'classic', effects: NO_EFFECTS };
  return {
    get: () => state,
    subscribe: () => () => {},
    setPreset: () => {},
    setEffects: () => {},
    shed: () => false,
    restore: () => false,
  };
}
