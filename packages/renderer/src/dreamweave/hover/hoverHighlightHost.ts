/**
 * Live switches for the hover highlight, as a gfx feature installer: `__ac.gfxDebug.set('hoverStyle', 2)` from the console on a debug page (a detached bag on a deployed page).
 * It has no frame hook and listens to no effects: the highlight is not a GfxEffects key on purpose (Classic forces NO_EFFECTS and a slow-frame preset drop would switch a gfx
 * key off, and the owner wants the look to hold). Each set writes the record and persists to the settings module; installing loads the stored look into the record.
 *
 *   hoverStyle 0 off, 1 tint (above 1 clamps to 1)   hoverStrength 0..4    hoverR / hoverG / hoverB 0..1    hoverPulse Hz 0..20    hoverWithHeld on/off    info 'hover'
 */
import { hoverHighlightRecord, type HoverHighlightRecord } from '@ac/world-geom/records/hoverHighlight.js';
import type { GfxFeatureInstaller, GfxRuntime } from '../gfx/runtime.js';
import { applySettingsToRecord, readHoverHighlightSettings, settingsOfRecord, writeHoverHighlightSettings } from './hoverHighlightSettings.js';

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export function installHoverHighlightFor(rec: HoverHighlightRecord): GfxFeatureInstaller {
  return (rt: GfxRuntime): void => {
    applySettingsToRecord(rec, readHoverHighlightSettings());
    const persist = (): void => writeHoverHighlightSettings(settingsOfRecord(rec));
    const value = (name: string, set: (v: number) => void): void => {
      rt.debugValue?.(name, (v) => { set(v); persist(); });
    };
    value('hoverStyle', (v) => { rec.style = Math.round(clamp(v, 0, 1)); });
    value('hoverStrength', (v) => { rec.strength = clamp(v, 0, 4); });
    value('hoverR', (v) => { rec.r = clamp(v, 0, 1); });
    value('hoverG', (v) => { rec.g = clamp(v, 0, 1); });
    value('hoverB', (v) => { rec.b = clamp(v, 0, 1); });
    value('hoverPulse', (v) => { rec.pulseHz = clamp(v, 0, 20); });
    rt.debugSwitch('hoverWithHeld', (on) => { rec.withHeld = on; persist(); });
    rt.debugInfo('hover', () => ({ guid: rec.guid, handles: rec.handleCount, style: rec.style, strength: rec.strength, rgb: [rec.r, rec.g, rec.b], pulseHz: rec.pulseHz, withHeld: rec.withHeld }));
  };
}

export const installHoverHighlight: GfxFeatureInstaller = installHoverHighlightFor(hoverHighlightRecord);
