/**
 * Live switches for the hover highlight, as a gfx feature installer: `__ac.gfxDebug.set('hoverStyle', 2)` from the console on a debug page (a detached bag on a deployed page).
 * It has no frame hook, and the effects listener only re-reads the preset for the default style: the highlight is not a GfxEffects key on purpose (Classic forces NO_EFFECTS and a slow-frame preset drop would switch a gfx
 * key off, and the owner wants the look to hold). Each set writes the record and persists to the settings module; installing loads the stored look into the record.
 *
 *   hoverStyle 0 off, 1 tint (above 1 clamps to 1; an explicit choice, wins over the preset)   hoverStrength 0..4    hoverR / hoverG / hoverB 0..1    hoverPulse Hz 0..20    hoverWithHeld on/off    info 'hover'
 */
import { hoverHighlightRecord, type HoverHighlightRecord } from '@ac/world-geom/records/hoverHighlight.js';
import type { GfxPreset } from '../gfx/contract.js';
import type { GfxFeatureInstaller, GfxRuntime } from '../gfx/runtime.js';
import { applySettingsToRecord, onHoverHighlightChange, readHoverHighlightSettings, settingsOfRecord, writeHoverHighlightSettings } from './hoverHighlightSettings.js';

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export function installHoverHighlightFor(rec: HoverHighlightRecord): GfxFeatureInstaller {
  return (rt: GfxRuntime): void => {
    // The preset the player chose (a shed keeps it); Classic when the runtime cannot say.
    const preset = (): GfxPreset => { try { return rt.state?.().chosen ?? 'classic'; } catch { return 'classic'; } };
    const refresh = (): void => applySettingsToRecord(rec, readHoverHighlightSettings(), preset());
    refresh();
    // No explicit choice: the style follows the preset. onEffects fires on every preset change (each preset's effects differ, and Classic emits NO_EFFECTS).
    rt.onEffects?.(refresh);
    onHoverHighlightChange(refresh);
    const persist = (): void => writeHoverHighlightSettings(settingsOfRecord(rec));
    const value = (name: string, set: (v: number) => void): void => {
      rt.debugValue?.(name, (v) => { set(v); persist(); });
    };
    rt.debugValue?.('hoverStyle', (v) => {
      const style = Math.round(clamp(v, 0, 1));
      writeHoverHighlightSettings({ ...readHoverHighlightSettings(), style, explicit: true }); // a console set is an explicit choice
      rec.style = style;
    });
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
